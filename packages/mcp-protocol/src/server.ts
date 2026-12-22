import { WebSocketServer, WebSocket } from "ws";
import type { AgentPolicy } from "@authbox/shared";
import {
  PolicyEngine,
  type AccessRequest,
  type AccessDecision,
  type PendingApproval,
} from "./policy-engine.js";
import { sanitizeProxyRequest } from "./proxy-security.js";
import {
  authboxTools,
  type ProxyRequest,
  type ProxyResponse,
  type ToolCallResult,
} from "./tools.js";

export interface AuditEvent {
  actorType: "agent";
  actorId: string;
  userId: string;
  action: string;
  resourceType?: string;
  resourceId?: string;
  decision: "allowed" | "denied" | "error";
  metadata?: Record<string, unknown>;
}

export interface VaultBridge {
  getCredential(
    userId: string,
    serviceName: string,
  ): Promise<Record<string, string> | null>;
  listServices(userId: string): Promise<string[]>;
  proxyRequest(
    userId: string,
    serviceName: string,
    request: ProxyRequest,
  ): Promise<ProxyResponse>;
  getPolicies(agentId: string): Promise<AgentPolicy[]>;
  verifyApiKey(
    apiKey: string,
  ): Promise<{ agentId: string; userId: string } | null>;
  logAudit(event: AuditEvent): Promise<void>;
  /** Notify the user about a pending step-up approval (e.g., show browser notification). */
  notifyApproval?(approval: PendingApproval): void;
}

interface MCPSession {
  agentId: string;
  userId: string;
  ws: WebSocket;
}

/** A JSON-RPC request as parsed off the wire: `method` is checked before use. */
interface JsonRpcRequest {
  id?: number | string;
  method?: unknown;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  /** Echoes the request's id; left out when the request had none. */
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const MCP_VERSION = "2024-11-05";
/** Largest WebSocket frame accepted. JSON-RPC tool calls are small. */
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const SERVER_NAME = "authbox-vault";
const SERVER_VERSION = "2.0.0";

/** The audit action each credential tool records. */
type CredentialAuditAction = "get_credential" | "proxy_request";

/**
 * How a step-up wait ended: `done` carries the tool's final answer (already
 * audited); `continue` carries the settled decision for the caller to act on.
 */
type StepUpOutcome =
  | { kind: "done"; result: ToolCallResult }
  | { kind: "continue"; decision: AccessDecision };

function toolError(text: string): ToolCallResult {
  return { content: [{ type: "text", text }], isError: true };
}

export class AuthBoxMCPServer {
  private wss: WebSocketServer | null = null;
  private sessions = new Map<WebSocket, MCPSession>();
  private policyEngine = new PolicyEngine();

  constructor(
    private bridge: VaultBridge,
    /**
     * `host` defaults to loopback: the server hands out vault credentials, so
     * it is reachable from other machines only when a caller opts in.
     */
    private options: { port?: number; host?: string } = {},
  ) {
    // Wire step-up approval notifications to the bridge
    this.policyEngine.onApprovalNeeded = (approval) => {
      this.bridge.notifyApproval?.(approval);
    };
  }

  /** Resolve a pending step-up approval (called from the extension UI). */
  resolveApproval(approvalId: string, approved: boolean): boolean {
    return this.policyEngine.resolveApproval(approvalId, approved);
  }

  /** Get pending approvals (for the extension popup to display). */
  getPendingApprovals(): PendingApproval[] {
    return this.policyEngine.getPendingApprovals();
  }

  start(): void {
    const port = this.options.port ?? 19876;

    this.wss = new WebSocketServer({
      port,
      host: this.options.host ?? "127.0.0.1",
      maxPayload: MAX_PAYLOAD_BYTES,
    });

    this.wss.on("connection", (ws, req) => {
      // Listen for socket errors before anything else. Without a listener, one
      // malformed frame on an unauthenticated socket raised an unhandled
      // 'error' event and took the whole process down.
      ws.on("error", () => {
        this.sessions.delete(ws);
      });

      const rawApiKey = req.headers["x-api-key"];
      const apiKey = Array.isArray(rawApiKey) ? undefined : rawApiKey;

      if (!apiKey) {
        ws.close(4001, "API key required");
        return;
      }

      this.authenticate(ws, apiKey);
    });

    // Free memory held by finished rate-limit windows. Live windows are kept:
    // clearing them here used to hand out a fresh budget every 5 minutes.
    const interval = setInterval(
      () => this.policyEngine.pruneExpiredCounters(),
      5 * 60 * 1000,
    );
    this.wss.on("close", () => clearInterval(interval));
  }

  stop(): void {
    if (this.wss) {
      for (const ws of this.sessions.keys()) {
        ws.close(1000, "Server shutting down");
      }
      this.sessions.clear();
      this.wss.close();
      this.wss = null;
    }
  }

  private async authenticate(ws: WebSocket, apiKey: string): Promise<void> {
    try {
      const identity = await this.bridge.verifyApiKey(apiKey);
      if (!identity) {
        ws.close(4003, "Invalid API key");
        return;
      }

      const session: MCPSession = {
        agentId: identity.agentId,
        userId: identity.userId,
        ws,
      };

      this.sessions.set(ws, session);

      ws.on("message", (data) => {
        this.handleMessage(session, data.toString()).catch(() => {
          ws.close(1011, "Internal error");
        });
      });

      ws.on("close", () => {
        this.sessions.delete(ws);
      });
    } catch {
      ws.close(4500, "Authentication error");
    }
  }

  private async handleMessage(session: MCPSession, raw: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.sendError(session.ws, null, -32700, "Parse error");
      return;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.sendError(session.ws, null, -32600, "Invalid Request");
      return;
    }

    const { id, method, params } = parsed as JsonRpcRequest;

    if (typeof method !== "string") {
      this.sendError(session.ws, id ?? null, -32600, "Invalid Request");
      return;
    }

    try {
      let result: unknown;

      switch (method) {
        case "initialize":
          result = this.handleInitialize();
          break;
        case "tools/list":
          result = this.handleToolsList();
          break;
        case "tools/call":
          result = await this.handleToolCall(session, params ?? {});
          break;
        case "ping":
          result = {};
          break;
        default:
          this.sendError(session.ws, id, -32601, `Method not found: ${method}`);
          return;
      }

      this.send(session.ws, { jsonrpc: "2.0", id, result });
    } catch (err) {
      this.sendError(
        session.ws,
        id,
        -32603,
        err instanceof Error ? err.message : "Internal error",
      );
    }
  }

  private handleInitialize(): unknown {
    return {
      protocolVersion: MCP_VERSION,
      capabilities: {
        tools: {},
      },
      serverInfo: {
        name: SERVER_NAME,
        version: SERVER_VERSION,
      },
    };
  }

  private handleToolsList(): unknown {
    return {
      tools: authboxTools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    };
  }

  private async handleToolCall(
    session: MCPSession,
    params: Record<string, unknown>,
  ): Promise<ToolCallResult> {
    const toolName = params.name as string;
    const args = (params.arguments ?? {}) as Record<string, unknown>;

    const policies = await this.bridge.getPolicies(session.agentId);

    switch (toolName) {
      case "get_credential":
        return this.toolGetCredential(session, policies, args);
      case "proxy_authenticated_request":
        return this.toolProxyRequest(session, policies, args);
      case "list_available_services":
        return this.toolListServices(session, policies);
      default:
        return toolError(`Unknown tool: ${toolName}`);
    }
  }

  private async toolGetCredential(
    session: MCPSession,
    policies: AgentPolicy[],
    args: Record<string, unknown>,
  ): Promise<ToolCallResult> {
    const serviceName = args.service_name as string;
    const fields = args.fields as string[] | undefined;

    const request: AccessRequest = {
      agentId: session.agentId,
      action: "read",
      itemId: serviceName,
    };

    const stepUp = await this.settleStepUp(
      session,
      request,
      this.policyEngine.evaluate(policies, request),
      "get_credential",
      serviceName,
    );
    if (stepUp.kind === "done") return stepUp.result;
    const { decision } = stepUp;

    await this.logAccess(session, "get_credential", serviceName, decision);

    if (!decision.allowed) {
      return toolError(`Access denied: ${decision.reason}`);
    }

    const credential = await this.bridge.getCredential(
      session.userId,
      serviceName,
    );
    if (!credential) {
      return toolError(`No credential found for service: ${serviceName}`);
    }

    // Filter fields if requested
    const filtered = fields
      ? Object.fromEntries(
          Object.entries(credential).filter(([k]) => fields.includes(k)),
        )
      : credential;

    return {
      content: [{ type: "text", text: JSON.stringify(filtered) }],
    };
  }

  private async toolProxyRequest(
    session: MCPSession,
    policies: AgentPolicy[],
    args: Record<string, unknown>,
  ): Promise<ToolCallResult> {
    const serviceName = args.service_name as string;

    const request: AccessRequest = {
      agentId: session.agentId,
      action: "proxy",
      itemId: serviceName,
    };

    const stepUp = await this.settleStepUp(
      session,
      request,
      this.policyEngine.evaluate(policies, request),
      "proxy_request",
      serviceName,
    );
    if (stepUp.kind === "done") return stepUp.result;
    const { decision } = stepUp;

    if (!decision.allowed) {
      await this.logAccess(session, "proxy_request", serviceName, decision);
      return toolError(`Access denied: ${decision.reason}`);
    }

    // Sanitize before the "allowed" audit row is written, so a request the
    // SSRF/host-binding checks block is audited as denied, never as allowed.
    let proxyReq: ProxyRequest;
    try {
      proxyReq = await sanitizeProxyRequest(serviceName, {
        method: args.method as string,
        url: args.url as string,
        headers: args.headers as Record<string, string> | undefined,
        body: args.body as string | undefined,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : "Proxy request blocked";
      await this.logAccess(session, "proxy_request", serviceName, {
        allowed: false,
        reason,
        appliedPolicies: decision.appliedPolicies,
      });
      return toolError(`Proxy request blocked: ${reason}`);
    }

    await this.logAccess(session, "proxy_request", serviceName, decision);

    try {
      const response = await this.bridge.proxyRequest(
        session.userId,
        serviceName,
        proxyReq,
      );

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: response.status,
              headers: response.headers,
              body: response.body,
            }),
          },
        ],
      };
    } catch (err) {
      return toolError(
        `Proxy request failed: ${err instanceof Error ? err.message : "Unknown error"}`,
      );
    }
  }

  /**
   * When `decision` waits on step-up, ask the user and settle it. A refusal or
   * timeout is audited here and returned as the tool's answer (`done`). On
   * approval the request is judged again on freshly read policies, since the
   * prompt can stay open for up to a day, and that can still deny; the caller
   * audits the `continue` decision. Any other decision continues unchanged.
   */
  private async settleStepUp(
    session: MCPSession,
    request: AccessRequest,
    decision: AccessDecision,
    auditAction: CredentialAuditAction,
    resourceId: string,
  ): Promise<StepUpOutcome> {
    if (decision.allowed || !decision.pendingApprovalId) {
      return { kind: "continue", decision };
    }

    const approved = await this.policyEngine.requestApproval(
      decision.pendingApprovalId,
      request,
      decision.approvalTimeoutMs,
    );
    if (!approved) {
      await this.logAccess(session, auditAction, resourceId, {
        ...decision,
        reason: "Step-up approval denied by user",
      });
      return {
        kind: "done",
        result: toolError("Access denied: step-up approval was denied by the user"),
      };
    }

    let freshPolicies: AgentPolicy[];
    try {
      freshPolicies = await this.bridge.getPolicies(session.agentId);
    } catch (err) {
      // Fail closed, and still leave an audit row for the approved request.
      await this.logAccess(session, auditAction, resourceId, {
        ...decision,
        allowed: false,
        reason: `Policy re-check after approval failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
      return {
        kind: "done",
        result: toolError("Access denied: policies could not be re-checked after approval"),
      };
    }
    return {
      kind: "continue",
      decision: this.policyEngine.commitStepUp(freshPolicies, request, decision),
    };
  }

  private async toolListServices(
    session: MCPSession,
    policies: AgentPolicy[],
  ): Promise<ToolCallResult> {
    const request: AccessRequest = {
      agentId: session.agentId,
      action: "read",
    };

    const decision = this.policyEngine.evaluate(policies, request);
    await this.logAccess(session, "list_services", undefined, decision);

    if (!decision.allowed) {
      return toolError(`Access denied: ${decision.reason}`);
    }

    // Policy item scopes name services, so hide the ones this agent may not use.
    const services = this.policyEngine.visibleItems(
      policies,
      await this.bridge.listServices(session.userId),
    );

    return {
      content: [{ type: "text", text: JSON.stringify({ services }) }],
    };
  }

  private async logAccess(
    session: MCPSession,
    action: string,
    resourceId: string | undefined,
    decision: AccessDecision,
  ): Promise<void> {
    try {
      await this.bridge.logAudit({
        actorType: "agent",
        actorId: session.agentId,
        userId: session.userId,
        action,
        resourceType: "credential",
        resourceId,
        decision: decision.allowed ? "allowed" : "denied",
        metadata: {
          reason: decision.reason,
          policies: decision.appliedPolicies,
        },
      });
    } catch (err) {
      // A failed audit write must not break the request flow, but a silently
      // dead audit trail in a credential vault has to be visible.
      console.error("[authbox-mcp] audit log write failed:", err);
    }
  }

  private sendError(
    ws: WebSocket,
    id: JsonRpcResponse["id"],
    code: number,
    message: string,
  ): void {
    this.send(ws, { jsonrpc: "2.0", id, error: { code, message } });
  }

  private send(ws: WebSocket, message: JsonRpcResponse): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }
}
