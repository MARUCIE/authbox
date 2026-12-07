import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// The store imports its siblings without a file extension, as Next.js resolves
// them; this resolve hook maps those specifiers to the .ts files so plain Node
// can load the module, here and in the child process below.
const resolveTsHook = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from "node:module";
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith(".") && !/\\.[cm]?[jt]s$/.test(specifier)) {
        try {
          return next(specifier + ".ts", context);
        } catch {}
      }
      return next(specifier, context);
    }
  });
`)}`;
await import(resolveTsHook);

const storeUrl = new URL("./public-telemetry-store.ts", import.meta.url).href;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "public-telemetry-"));
const logFile = path.join(dir, "events.ndjson");
const ROTATE_BYTES = 10 * 1024 * 1024;

// Seed a log already at the rotation size before the store reads its path.
fs.writeFileSync(logFile, `${"x".repeat(ROTATE_BYTES)}\n`);
process.env.AUTH_BOX_CONSOLE_TELEMETRY_FILE = logFile;
const { recordPublicEvent, getPublicTelemetryAnalytics, FLUSH_DELAY_MS, MAX_PENDING_LINES } = (await import(storeUrl)) as typeof import("./public-telemetry-store.ts");

const readLines = (file: string) =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf-8").split("\n").filter(Boolean) : [];

test("events are written in batches off the request path, with rotation kept", (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/a" });
  assert.equal(fs.statSync(logFile).size, ROTATE_BYTES + 1, "nothing written while recording");
  assert.equal(fs.existsSync(`${logFile}.1`), false);

  t.mock.timers.tick(FLUSH_DELAY_MS - 1);
  assert.equal(fs.existsSync(`${logFile}.1`), false, "not flushed before the delay");
  t.mock.timers.tick(1);
  assert.equal(fs.statSync(`${logFile}.1`).size, ROTATE_BYTES + 1, "full log rotated");
  assert.deepEqual(readLines(logFile).map((line) => JSON.parse(line).id), [first.id]);

  const more = [
    recordPublicEvent({ event: "PUBLIC_CTA_CLICK", route: "/b" }),
    recordPublicEvent({ event: "PUBLIC_CTA_CLICK", route: "/c" }),
    recordPublicEvent({ event: "PUBLIC_COMPARE_CLICK", route: "/d" })
  ];
  assert.equal(readLines(logFile).length, 1);
  t.mock.timers.tick(FLUSH_DELAY_MS);
  assert.deepEqual(
    readLines(logFile).map((line) => JSON.parse(line).id),
    [first.id, ...more.map((event) => event.id)]
  );
});

test("a full queue is written at once, without waiting for the timer", (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const before = readLines(logFile).length;
  for (let i = 0; i < MAX_PENDING_LINES - 1; i++) {
    recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/burst" });
  }
  assert.equal(readLines(logFile).length, before, "below the cap nothing is written yet");
  recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/burst" });
  assert.equal(readLines(logFile).length, before + MAX_PENDING_LINES);
  t.mock.timers.tick(FLUSH_DELAY_MS);
  assert.equal(readLines(logFile).length, before + MAX_PENDING_LINES, "nothing left pending");
});

test("every caller's labels are typed and length-capped in the store", () => {
  // The page passes query values straight through; a repeated key arrives as
  // an array and an unbounded value would become a counter key and a log line.
  const recorded = recordPublicEvent({
    event: "ONBOARDING_ENTRY_VIEW",
    route: "x".repeat(1000),
    source: "s".repeat(20000),
    persona: ["p"] as unknown as string,
    tenantId: ["a", "b"] as unknown as string
  });
  assert.equal(recorded.source, "s".repeat(64));
  assert.equal(recorded.persona, "unknown");
  assert.equal(recorded.tenant_id, "public");
  assert.equal(recorded.route, `/${"x".repeat(256)}`);
  assert.doesNotThrow(() => getPublicTelemetryAnalytics({ tenantId: "a", source: "s", persona: "p" }));
});

test("a log line with non-string labels is loaded without breaking the filters", () => {
  const poisonedFile = path.join(dir, "poisoned.ndjson");
  const ts = new Date().toISOString();
  fs.writeFileSync(
    poisonedFile,
    [
      { event: "ONBOARDING_ENTRY_VIEW", route: "/platforms/new", source: "x", persona: "p", tenant_id: ["a", "b"], ts },
      { event: "ONBOARDING_ENTRY_VIEW", route: "/platforms/new", source: ["y"], persona: "p", tenant_id: "t", ts },
      { event: "ONBOARDING_ENTRY_VIEW", route: "/platforms/new", source: "docs", persona: "p", tenant_id: "t", ts }
    ]
      .map((line) => JSON.stringify(line))
      .join("\n") + "\n"
  );
  const script = `
    const { getPublicTelemetryAnalytics } = await import(${JSON.stringify(storeUrl)});
    const byTenant = getPublicTelemetryAnalytics({ tenantId: "public" });
    const bySource = getPublicTelemetryAnalytics({ source: "docs" });
    console.log(JSON.stringify([byTenant.event_count, bySource.event_count]));
  `;
  const run = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--no-warnings",
      "--import",
      resolveTsHook,
      "--input-type=module",
      "-e",
      script
    ],
    { env: { ...process.env, AUTH_BOX_CONSOLE_TELEMETRY_FILE: poisonedFile }, encoding: "utf-8" }
  );
  assert.equal(run.status, 0, run.stderr);
  // The array tenant falls back to the default tenant; the array source line is dropped.
  assert.deepEqual(JSON.parse(run.stdout.trim()), [1, 1]);
});

test("events still pending are written when the process exits", () => {
  const exitFile = path.join(dir, "exit.ndjson");
  const script = `
    const { recordPublicEvent } = await import(${JSON.stringify(storeUrl)});
    recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/x" });
    recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/y" });
    process.exit(0);
  `;
  const run = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--no-warnings",
      "--import",
      resolveTsHook,
      "--input-type=module",
      "-e",
      script
    ],
    { env: { ...process.env, AUTH_BOX_CONSOLE_TELEMETRY_FILE: exitFile }, encoding: "utf-8" }
  );
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(readLines(exitFile).map((line) => JSON.parse(line).route), ["/x", "/y"]);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
