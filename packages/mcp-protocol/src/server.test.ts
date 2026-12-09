import { afterEach, describe, expect, it, vi } from "vitest";
import { createConnection } from "node:net";
import WebSocket from "ws";
import type { AgentPolicy } from "@authbox/shared";
import { AuthBoxMCPServer, type AuditEvent, type VaultBridge } from "./server.js";
import { PolicyEngine } from "./policy-engine.js";

// Each test gets its own port: stop() does not wait for the listener to close.
let nextPort = 19911;

function bridge(services: string[] = []): VaultBridge {
  return {
    verifyApiKey: async (k) => (k === "good" ? { agentId: "a", userId: "u" } : null),
    getPolicies: async () => [
      {
        id: "p1",
        agentId: "a",
        policyType: "item_scope",
        rules: { deniedItemIds: ["Bank"] },
        priority: 0,
        enabled: true,
      } as never,
    ],
    logAudit: async () => {},
    listServices: async () => services,
    getCredential: async () => null,
    proxyRequest: async () => ({ status: 200, headers: {}, body: "" }) as never,
  };
}

function rule(
  id: string,
  policyType: `${AgentPolicy["policyType"]}`,
  priority: number,
  rules: AgentPolicy["rules"],
): AgentPolicy {
  return { id, agentId: "a", policyType, rules, priority, enabled: true } as unknown as AgentPolicy;
}

let server: AuthBoxMCPServer | null = null;
let port = 0;
let authWaiters: Array<() => void> = [];

/**
 * Start a server whose bridge signals each successful API-key check. The
 * server attaches its message listener in the same microtask run that settles
 * verifyApiKey, so a frame sent after that signal is never dropped.
 */
function startServer(b: VaultBridge): AuthBoxMCPServer {
  port = nextPort++;
  authWaiters = [];
  server = new AuthBoxMCPServer(
    {
      ...b,
      verifyApiKey: async (k) => {
        const identity = await b.verifyApiKey(k);
        if (identity) authWaiters.shift()?.();
        return identity;
      },
    },
    { port },
  );
  server.start();
  return server;
}

function open(headers: Record<string, string> = { "x-api-key": "good" }): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

/** Open a socket and wait until the server has authenticated it. */
async function connect(): Promise<WebSocket> {
  const authed = new Promise<void>((resolve) => authWaiters.push(resolve));
  const ws = await open();
  await authed;
  return ws;
}

function nextMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve) => ws.once("message", (d) => resolve(JSON.parse(d.toString()))));
}

afterEach(() => {
  server?.stop();
  server = null;
  vi.restoreAllMocks();
});

describe("AuthBoxMCPServer resilience", () => {
  it("survives a malformed frame from an unauthenticated client", async () => {
    startServer(bridge());
    await new Promise((r) => setTimeout(r, 50));

    // A raw, unmasked client frame is a protocol violation that makes ws emit
    // 'error' on the server-side socket before any API key check finishes.
    await new Promise<void>((resolve) => {
      const sock = createConnection(port, "127.0.0.1", () => {
        sock.write(
          "GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n" +
            "x-api-key: wrong\r\n\r\n",
        );
        setTimeout(() => sock.write(Buffer.from([0x81, 0x02, 0x68, 0x69])), 20);
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 100);
      });
      sock.on("error", () => resolve());
    });

    const ws = await connect();
    const reply = nextMessage(ws);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    expect((await reply).result).toEqual({});
    ws.close();
  });

  it("answers a non-object JSON message with Invalid Request instead of crashing", async () => {
    startServer(bridge());
    const ws = await connect();

    for (const body of ["null", "42", "[]"]) {
      const reply = nextMessage(ws);
      ws.send(body);
      expect((await reply).error).toMatchObject({ code: -32600 });
    }
    const reply = nextMessage(ws);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }));
    expect((await reply).id).toBe(2);
    ws.close();
  });

  it("does not list services that an item_scope policy denies", async () => {
    startServer(bridge(["GitHub", "Bank"]));
    const ws = await connect();

    const reply = nextMessage(ws);
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_available_services", arguments: {} },
      }),
    );
    const result = (await reply).result as { content: Array<{ text: string }> };
    expect(JSON.parse(result.content[0].text).services).toEqual(["GitHub"]);
    ws.close();
  });
});

function call(ws: WebSocket, id: number, name: string, args: Record<string, unknown>) {
  const reply = nextMessage(ws);
  ws.send(
    JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  );
  return reply;
}

type ToolResult = { isError?: boolean; content: Array<{ text: string }> };

describe("AuthBoxMCPServer request handling", () => {
  it("answers a non-string method with Invalid Request", async () => {
    startServer(bridge());
    const ws = await connect();

    for (const method of [undefined, 7, { name: "ping" }]) {
      const reply = nextMessage(ws);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 4, method }));
      const msg = await reply;
      expect(msg.id).toBe(4);
      expect(msg.error).toMatchObject({ code: -32600, message: "Invalid Request" });
    }
    ws.close();
  });

  it("answers an id-less request with a bad method using id null", async () => {
    startServer(bridge());
    const ws = await connect();

    const reply = nextMessage(ws);
    ws.send(JSON.stringify({ jsonrpc: "2.0", method: 7 }));
    const msg = await reply;
    expect(msg).toHaveProperty("id", null);
    expect(msg.error).toMatchObject({ code: -32600, message: "Invalid Request" });
    ws.close();
  });

  it("answers a valid id-less message without adding an id", async () => {
    startServer(bridge());
    const ws = await connect();

    const reply = new Promise<string>((resolve) => ws.once("message", (d) => resolve(d.toString())));
    ws.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    expect(JSON.parse(await reply)).toEqual({
      jsonrpc: "2.0",
      error: { code: -32601, message: "Method not found: notifications/initialized" },
    });
    ws.close();
  });

  it("audits a sanitizer rejection as denied and returns a tool error", async () => {
    const audit: AuditEvent[] = [];
    let proxied = 0;
    startServer({
      ...bridge(),
      logAudit: async (e) => {
        audit.push(e);
      },
      proxyRequest: async () => {
        proxied++;
        return { status: 200, headers: {}, body: "" } as never;
      },
    });
    const ws = await connect();

    const msg = await call(ws, 5, "proxy_authenticated_request", {
      service_name: "api.github.com",
      method: "GET",
      url: "https://evil.example/steal",
    });

    expect(msg.error).toBeUndefined();
    const result = msg.result as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Proxy URL host must match service_name host");
    expect(proxied).toBe(0);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "proxy_request",
      resourceId: "api.github.com",
      decision: "denied",
      metadata: { reason: "Proxy URL host must match service_name host", policies: ["p1"] },
    });
    ws.close();
  });

  it("reports an audit write failure instead of swallowing it", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    startServer({
      ...bridge(["GitHub"]),
      logAudit: async () => {
        throw new Error("audit store down");
      },
    });
    const ws = await connect();

    const msg = await call(ws, 6, "list_available_services", {});
    expect(msg.result).toBeDefined();
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining("audit"),
      expect.objectContaining({ message: "audit store down" }),
    );
    ws.close();
  });

  it("waits for step-up approval and then serves the credential", async () => {
    const audit: AuditEvent[] = [];
    let approvalSeen: { id: string } | null = null;
    startServer({
      ...bridge(),
      getPolicies: async () => [
        rule("stepup", "step_up", 5, { requireApproval: true, approvalTimeoutSeconds: 30 }),
      ],
      getCredential: async () => ({ password: "s3cret" }),
      logAudit: async (e) => {
        audit.push(e);
      },
      notifyApproval: (approval) => {
        approvalSeen = approval;
        queueMicrotask(() => server?.resolveApproval(approval.id, true));
      },
    });
    const ws = await connect();

    const msg = await call(ws, 7, "get_credential", { service_name: "GitHub" });
    const result = msg.result as ToolResult;
    expect(approvalSeen).not.toBeNull();
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({ password: "s3cret" });
    expect(audit.map((e) => e.decision)).toEqual(["allowed"]);
    expect(server?.getPendingApprovals()).toEqual([]);
    ws.close();
  });

  it("denies and audits an approved request when the policy re-check fails", async () => {
    const audit: AuditEvent[] = [];
    let policyReads = 0;
    startServer({
      ...bridge(),
      getPolicies: async () => {
        policyReads += 1;
        if (policyReads > 1) throw new Error("policy store down");
        return [rule("stepup", "step_up", 5, { requireApproval: true })];
      },
      getCredential: async () => ({ password: "s3cret" }),
      logAudit: async (e) => {
        audit.push(e);
      },
      notifyApproval: (approval) => {
        queueMicrotask(() => server?.resolveApproval(approval.id, true));
      },
    });
    const ws = await connect();

    const msg = await call(ws, 9, "get_credential", { service_name: "GitHub" });
    const result = msg.result as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain("s3cret");
    expect(audit.map((e) => e.decision)).toEqual(["denied"]);
    ws.close();
  });

  it("does not ask for step-up approval when another policy denies", async () => {
    // Settle any approval at once, so a regression fails on the assertions
    // below instead of hanging until the test times out.
    const notify = vi.fn((approval: { id: string }) => {
      queueMicrotask(() => server?.resolveApproval(approval.id, false));
    });
    startServer({
      ...bridge(),
      getPolicies: async () => [
        rule("stepup", "step_up", 5, { requireApproval: true }),
        rule("scope", "item_scope", 0, { deniedItemIds: ["Bank"] }),
      ],
      getCredential: async () => ({ password: "s3cret" }),
      notifyApproval: notify,
    });
    const ws = await connect();

    const msg = await call(ws, 8, "get_credential", { service_name: "Bank" });
    const result = msg.result as ToolResult;
    expect(notify).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Item explicitly denied");
    ws.close();
  });

  it.each([
    ["get_credential", { service_name: "GitHub" }],
    ["proxy_authenticated_request", { service_name: "8.8.8.8", method: "GET", url: "https://8.8.8.8/x" }],
  ])("waits for %s step-up approval for the policy's timeout", async (tool, args) => {
    const requestApproval = vi.spyOn(PolicyEngine.prototype, "requestApproval");
    startServer({
      ...bridge(),
      getPolicies: async () => [
        rule("stepup", "step_up", 5, { requireApproval: true, approvalTimeoutSeconds: 1 }),
      ],
      getCredential: async () => ({ password: "s3cret" }),
      notifyApproval: (approval) => {
        queueMicrotask(() => server?.resolveApproval(approval.id, false));
      },
    });
    const ws = await connect();

    const msg = await call(ws, 9, tool, args);
    const result = msg.result as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Access denied: step-up approval was denied by the user");
    expect(requestApproval).toHaveBeenCalledTimes(1);
    expect(requestApproval.mock.calls[0][2]).toBe(1000);
    ws.close();
  });

  it("proxies a request once step-up approval is granted, with one allowed audit row", async () => {
    const audit: AuditEvent[] = [];
    const proxied: unknown[] = [];
    startServer({
      ...bridge(),
      getPolicies: async () => [rule("stepup", "step_up", 5, { requireApproval: true })],
      logAudit: async (e) => {
        audit.push(e);
      },
      proxyRequest: async (_user, service, req) => {
        proxied.push({ service, req });
        return { status: 204, headers: {}, body: "" } as never;
      },
      notifyApproval: (approval) => {
        queueMicrotask(() => server?.resolveApproval(approval.id, true));
      },
    });
    const ws = await connect();

    const msg = await call(ws, 10, "proxy_authenticated_request", {
      service_name: "8.8.8.8",
      method: "GET",
      url: "https://8.8.8.8/x",
    });
    const result = msg.result as ToolResult;
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text).status).toBe(204);
    expect(proxied).toEqual([{ service: "8.8.8.8", req: { method: "GET", url: "https://8.8.8.8/x" } }]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "proxy_request",
      decision: "allowed",
      metadata: { reason: "Step-up approval granted by user", policies: ["stepup"] },
    });
    ws.close();
  });

  it("does not spend the rate limit on calls that only reach a step-up", async () => {
    const answer = { approve: false };
    startServer({
      ...bridge(["GitHub"]),
      getPolicies: async () => [
        rule("stepup", "step_up", 10, { requireApproval: true }),
        rule("limit", "rate_limit", 0, { maxRequests: 2, windowSeconds: 3600 }),
      ],
      getCredential: async () => ({ password: "s3cret" }),
      notifyApproval: (approval) => {
        queueMicrotask(() => server?.resolveApproval(approval.id, answer.approve));
      },
    });
    const ws = await connect();

    // list_available_services can never be approved, and a denied step-up
    // grants nothing: neither may use up the budget.
    for (const id of [11, 12]) {
      const listed = (await call(ws, id, "list_available_services", {})).result as ToolResult;
      expect(listed.content[0].text).toBe("Access denied: Step-up approval required");
    }
    const refused = (await call(ws, 13, "get_credential", { service_name: "GitHub" })).result as ToolResult;
    expect(refused.content[0].text).toBe("Access denied: step-up approval was denied by the user");

    answer.approve = true;
    for (const id of [14, 15]) {
      const served = (await call(ws, id, "get_credential", { service_name: "GitHub" })).result as ToolResult;
      expect(served.isError).toBeUndefined();
    }
    const limited = (await call(ws, 16, "get_credential", { service_name: "GitHub" })).result as ToolResult;
    expect(limited.isError).toBe(true);
    expect(limited.content[0].text).toBe("Access denied: Rate limit exceeded: 2 requests per 3600s");
    ws.close();
  });

  it("audits a proxy call a policy denies as one denied row and does not proxy it", async () => {
    const audit: AuditEvent[] = [];
    let proxied = 0;
    startServer({
      ...bridge(),
      getPolicies: async () => [rule("actions", "action_perm", 0, { allowedActions: ["read"] })],
      logAudit: async (e) => {
        audit.push(e);
      },
      proxyRequest: async () => {
        proxied++;
        return { status: 200, headers: {}, body: "" } as never;
      },
    });
    const ws = await connect();

    const result = (await call(ws, 20, "proxy_authenticated_request", {
      service_name: "8.8.8.8",
      method: "GET",
      url: "https://8.8.8.8/x",
    })).result as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Access denied: Action 'proxy' not permitted");
    expect(proxied).toBe(0);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "proxy_request",
      resourceId: "8.8.8.8",
      decision: "denied",
      metadata: { reason: "Action 'proxy' not permitted", policies: ["actions"] },
    });
    ws.close();
  });

  it("audits an approved proxy step-up refused for a rate limit spent while it was pending", async () => {
    const audit: AuditEvent[] = [];
    let proxied = 0;
    const approvals: string[] = [];
    startServer({
      ...bridge(),
      getPolicies: async () => [
        rule("stepup", "step_up", 10, { requireApproval: true }),
        rule("limit", "rate_limit", 0, { maxRequests: 1, windowSeconds: 3600 }),
      ],
      logAudit: async (e) => {
        audit.push(e);
      },
      proxyRequest: async () => {
        proxied++;
        return { status: 204, headers: {}, body: "" } as never;
      },
      notifyApproval: (approval) => {
        // Approve both prompts only once both are open, so both were judged
        // against an unspent budget.
        approvals.push(approval.id);
        if (approvals.length === 2) {
          queueMicrotask(() => approvals.forEach((id) => server?.resolveApproval(id, true)));
        }
      },
    });
    const ws = await connect();

    const args = { service_name: "8.8.8.8", method: "GET", url: "https://8.8.8.8/x" };
    const replies: ToolResult[] = [];
    const both = new Promise<void>((resolve) => {
      ws.on("message", (d) => {
        replies.push(JSON.parse(d.toString()).result);
        if (replies.length === 2) resolve();
      });
    });
    for (const id of [21, 22]) {
      ws.send(JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "proxy_authenticated_request", arguments: args },
      }));
    }
    await both;

    expect(proxied).toBe(1);
    const refused = replies.filter((r) => r.isError);
    expect(refused).toHaveLength(1);
    expect(refused[0].content[0].text).toBe("Access denied: Rate limit exceeded: 1 requests per 3600s");
    expect(audit.map((e) => [e.action, e.decision]).sort()).toEqual([
      ["proxy_request", "allowed"],
      ["proxy_request", "denied"],
    ]);
    expect(audit.find((e) => e.decision === "denied")?.metadata).toMatchObject({
      reason: "Rate limit exceeded: 1 requests per 3600s",
    });
    ws.close();
  });

  it.each([
    ["get_credential", { service_name: "GitHub" }, "get_credential"],
    ["proxy_authenticated_request", { service_name: "GitHub", method: "GET", url: "https://github.com/x" }, "proxy_request"],
  ])("re-reads the policies when a %s step-up is approved and denies what they now refuse", async (tool, args, auditAction) => {
    const audit: AuditEvent[] = [];
    let policyReads = 0;
    let served = 0;
    startServer({
      ...bridge(),
      // The user narrows the policies while the prompt is open.
      getPolicies: async () =>
        policyReads++ === 0
          ? [rule("stepup", "step_up", 10, { requireApproval: true })]
          : [
              rule("stepup", "step_up", 10, { requireApproval: true }),
              rule("scope", "item_scope", 0, { deniedItemIds: ["GitHub"] }),
            ],
      getCredential: async () => {
        served++;
        return { password: "s3cret" };
      },
      proxyRequest: async () => {
        served++;
        return { status: 200, headers: {}, body: "" } as never;
      },
      logAudit: async (e) => {
        audit.push(e);
      },
      notifyApproval: (approval) => {
        queueMicrotask(() => server?.resolveApproval(approval.id, true));
      },
    });
    const ws = await connect();

    const result = (await call(ws, 23, tool, args)).result as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe("Access denied: Item explicitly denied");
    expect(served).toBe(0);
    expect(policyReads).toBe(2);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: auditAction,
      decision: "denied",
      metadata: { reason: "Item explicitly denied", policies: ["stepup", "scope"] },
    });
    ws.close();
  });

  it.each([
    ["get_credential", { service_name: "GitHub" }, "get_credential"],
    ["proxy_authenticated_request", { service_name: "GitHub", method: "GET", url: "https://github.com/x" }, "proxy_request"],
  ])("answers and audits a refused or unverifiable %s step-up exactly", async (tool, args, auditAction) => {
    const audit: AuditEvent[] = [];
    let policyReads = 0;
    let approve = false;
    startServer({
      ...bridge(),
      getPolicies: async () => {
        policyReads += 1;
        // Read 1 is the refused call; read 3 is the re-check after approval.
        if (policyReads === 3) throw new Error("policy store down");
        return [rule("stepup", "step_up", 10, { requireApproval: true })];
      },
      logAudit: async (e) => {
        audit.push(e);
      },
      notifyApproval: (approval) => {
        queueMicrotask(() => server?.resolveApproval(approval.id, approve));
      },
    });
    const ws = await connect();

    const refused = (await call(ws, 31, tool, args)).result as ToolResult;
    approve = true;
    const unverified = (await call(ws, 32, tool, args)).result as ToolResult;

    expect(refused).toEqual({
      content: [{ type: "text", text: "Access denied: step-up approval was denied by the user" }],
      isError: true,
    });
    expect(unverified).toEqual({
      content: [{ type: "text", text: "Access denied: policies could not be re-checked after approval" }],
      isError: true,
    });
    const row = (reason: string) => ({
      actorType: "agent",
      actorId: "a",
      userId: "u",
      action: auditAction,
      resourceType: "credential",
      resourceId: "GitHub",
      decision: "denied",
      metadata: { reason, policies: ["stepup"] },
    });
    expect(audit).toEqual([
      row("Step-up approval denied by user"),
      row("Policy re-check after approval failed: policy store down"),
    ]);
    ws.close();
  });

  it("answers JSON-RPC errors with their exact code, message and id", async () => {
    startServer({
      ...bridge(),
      getPolicies: async () => {
        throw new Error("policy store down");
      },
    });
    const ws = await connect();
    const send = (raw: string) => {
      const reply = nextMessage(ws);
      ws.send(raw);
      return reply;
    };

    expect(await send("{not json")).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    expect(await send("[1]")).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    expect(await send(JSON.stringify({ id: 5, method: 1 }))).toEqual({
      jsonrpc: "2.0",
      id: 5,
      error: { code: -32600, message: "Invalid Request" },
    });
    expect(await send(JSON.stringify({ id: 6, method: "nope" }))).toEqual({
      jsonrpc: "2.0",
      id: 6,
      error: { code: -32601, message: "Method not found: nope" },
    });
    expect(await send(JSON.stringify({ id: 7, method: "tools/call", params: { name: "get_credential" } }))).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32603, message: "policy store down" },
    });
    ws.close();
  });

  it("answers an unknown tool and a missing credential as tool errors", async () => {
    startServer({ ...bridge(), getPolicies: async () => [rule("open", "action_perm", 0, {})] });
    const ws = await connect();

    expect((await call(ws, 41, "nope", {})).result).toEqual({
      content: [{ type: "text", text: "Unknown tool: nope" }],
      isError: true,
    });
    expect((await call(ws, 42, "get_credential", { service_name: "GitHub" })).result).toEqual({
      content: [{ type: "text", text: "No credential found for service: GitHub" }],
      isError: true,
    });
    ws.close();
  });

  it("opens at most three approval prompts for a flood of step-up calls", async () => {
    const notify = vi.fn();
    startServer({
      ...bridge(),
      getPolicies: async () => [
        rule("stepup", "step_up", 10, { requireApproval: true, approvalTimeoutSeconds: 86400 }),
        rule("limit", "rate_limit", 0, { maxRequests: 5, windowSeconds: 60 }),
      ],
      getCredential: async () => ({ password: "s3cret" }),
      notifyApproval: notify,
    });
    const ws = await connect();

    // Nobody answers the prompts: every call past the cap is refused at once.
    const replies: Array<Record<string, unknown>> = [];
    const refused = new Promise<void>((resolve) => {
      ws.on("message", (d) => {
        replies.push(JSON.parse(d.toString()));
        if (replies.length === 47) resolve();
      });
    });
    for (let id = 100; id < 150; id++) {
      ws.send(JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "get_credential", arguments: { service_name: "GitHub" } },
      }));
    }
    await refused;

    expect(notify).toHaveBeenCalledTimes(3);
    expect(server?.getPendingApprovals()).toHaveLength(3);
    for (const msg of replies) {
      const result = msg.result as ToolResult;
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe("Access denied: Too many step-up approvals pending");
    }
    for (const p of server?.getPendingApprovals() ?? []) server?.resolveApproval(p.id, false);
    ws.close();
  });
});
