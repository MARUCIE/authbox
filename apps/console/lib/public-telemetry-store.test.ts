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

test("analytics rank routes, sources and tenants of the loaded events, and the funnel counts every event", () => {
  const rankedFile = path.join(dir, "ranked.ndjson");
  const ts = new Date().toISOString();
  const line = (event: string, route: string, source: string, tenant_id: string) =>
    JSON.stringify({ event, route, source, persona: "p", tenant_id, ts });
  fs.writeFileSync(
    rankedFile,
    [
      line("PUBLIC_PAGE_VIEW", "/a", "docs", "t1"),
      line("PUBLIC_PAGE_VIEW", "/a", "docs", "t1"),
      line("PUBLIC_CTA_CLICK", "/b", "ads", "t2"),
      line("ONBOARDING_ENTRY_VIEW", "/a", "docs", "t1"),
      line("PLATFORM_CREATE_SUCCESS", "/c", "docs", "t2")
    ].join("\n") + "\n"
  );
  const script = `
    const { getPublicTelemetryAnalytics, getDualFunnelMetrics } = await import(${JSON.stringify(storeUrl)});
    const all = getPublicTelemetryAnalytics();
    const t2 = getPublicTelemetryAnalytics({ tenantId: "t2" });
    console.log(JSON.stringify({
      routes: all.topRoutes, sources: all.topSources, tenants: all.topTenants,
      t2Routes: t2.topRoutes, funnel: getDualFunnelMetrics()
    }));
  `;
  const run = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--import", resolveTsHook, "--input-type=module", "-e", script],
    { env: { ...process.env, AUTH_BOX_CONSOLE_TELEMETRY_FILE: rankedFile }, encoding: "utf-8" }
  );
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim()), {
    routes: [
      { route: "/a", count: 3 },
      { route: "/b", count: 1 },
      { route: "/c", count: 1 }
    ],
    sources: [
      { source: "docs", count: 4 },
      { source: "ads", count: 1 }
    ],
    tenants: [
      { tenant_id: "t1", count: 3 },
      { tenant_id: "t2", count: 2 }
    ],
    t2Routes: [
      { route: "/b", count: 1 },
      { route: "/c", count: 1 }
    ],
    funnel: {
      seo_funnel: { page_views: 2, cta_clicks: 1, cta_ctr_percent: 50 },
      product_funnel: { onboarding_entries: 1, platform_create_success: 1, completion_rate_percent: 100 }
    }
  });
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

// The signal children keep themselves alive with a timer, so a swallowed
// signal would never end them: the timeout turns that into a failed assertion
// (death by SIGKILL) instead of a hung suite.
const CHILD_TIMEOUT_MS = 20_000;

function runChild(script: string, file: string) {
  return spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--import", resolveTsHook, "--input-type=module", "-e", script],
    {
      env: { ...process.env, AUTH_BOX_CONSOLE_TELEMETRY_FILE: file },
      encoding: "utf-8",
      timeout: CHILD_TIMEOUT_MS,
      killSignal: "SIGKILL"
    }
  );
}

function runStoreChild(script: string, file: string) {
  return runChild(`const { recordPublicEvent } = await import(${JSON.stringify(storeUrl)});\n${script}`, file);
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`pending events are written on ${signal} and the signal still ends the process`, () => {
    const file = path.join(dir, `${signal}.ndjson`);
    const run = runStoreChild(
      `
      setInterval(() => {}, 1000);
      recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/s1" });
      recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/s2" });
      process.kill(process.pid, ${JSON.stringify(signal)});
      `,
      file
    );
    assert.equal(run.signal, signal, `expected death by ${signal}: ${run.stderr}`);
    assert.deepEqual(readLines(file).map((line) => JSON.parse(line).route), ["/s1", "/s2"]);
  });
}

test("with an application SIGTERM handler the store flushes and leaves the exit to it", () => {
  const file = path.join(dir, "app-handler.ndjson");
  const run = runStoreChild(
    `
    const keepAlive = setInterval(() => {}, 1000);
    recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/h" });
    process.on("SIGTERM", () => {
      clearInterval(keepAlive);
      process.exitCode = 7;
    });
    process.kill(process.pid, "SIGTERM");
    `,
    file
  );
  assert.equal(run.signal, null, "the store must not re-raise over an application handler");
  assert.equal(run.status, 7, run.stderr);
  assert.deepEqual(readLines(file).map((line) => JSON.parse(line).route), ["/h"]);
});

test("an application once-handler registered before the store's hooks keeps control of the exit", () => {
  // The store installs its hooks on the first event, so a handler the
  // application registers at startup is already there; Node removes a once
  // wrapper before calling it, which must not make the store think it is alone.
  const file = path.join(dir, "app-once-handler.ndjson");
  const run = runStoreChild(
    `
    const keepAlive = setInterval(() => {}, 1000);
    process.once("SIGTERM", () => {
      setTimeout(() => {
        clearInterval(keepAlive);
        process.exitCode = 7;
      }, 50);
    });
    recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/o" });
    process.kill(process.pid, "SIGTERM");
    `,
    file
  );
  assert.equal(run.signal, null, "the store must not re-raise over an application handler");
  assert.equal(run.status, 7, run.stderr);
  assert.deepEqual(readLines(file).map((line) => JSON.parse(line).route), ["/o"]);
});

test("two loaded copies of the store flush both buffers and still let SIGTERM end the process", () => {
  // Bundler duplication or dev re-evaluation can load the module twice; the
  // copies must not count each other as an application handler.
  const file = path.join(dir, "two-copies.ndjson");
  const run = runChild(
    `
    setInterval(() => {}, 1000);
    const a = await import(${JSON.stringify(`${storeUrl}?copy=a`)});
    const b = await import(${JSON.stringify(`${storeUrl}?copy=b`)});
    a.recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/a" });
    b.recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/b" });
    process.kill(process.pid, "SIGTERM");
    `,
    file
  );
  assert.equal(run.signal, "SIGTERM", `expected death by SIGTERM: ${run.stderr}`);
  assert.deepEqual(readLines(file).map((line) => JSON.parse(line).route).sort(), ["/a", "/b"]);
});

test("a library that re-raises only when it is the sole listener still ends the process", () => {
  // signal-exit (used through onExit by execa, write-file-atomic, rollup, ...)
  // re-raises only when every listener for the signal is its own
  // (listeners.length === its count). The store must not count as a listener
  // to it, or each waits for the other and the signal is swallowed.
  const file = path.join(dir, "polite-library.ndjson");
  const run = runStoreChild(
    `
    setInterval(() => {}, 1000);
    const polite = () => {
      if (process.listeners("SIGTERM").length === 1) {
        process.removeListener("SIGTERM", polite);
        process.kill(process.pid, "SIGTERM");
      }
    };
    process.on("SIGTERM", polite);
    recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/p" });
    process.kill(process.pid, "SIGTERM");
    `,
    file
  );
  assert.equal(run.signal, "SIGTERM", `expected death by SIGTERM: ${run.stderr}`);
  assert.deepEqual(readLines(file).map((line) => JSON.parse(line).route), ["/p"]);
});

test("an application once-handler prepended after the store's hooks keeps control of the exit", () => {
  // The store installs its hooks on the first event, at request time; a
  // handler the application prepends later runs first, and Node has removed
  // its once wrapper by the time the store's listener runs.
  const file = path.join(dir, "app-prepended-once.ndjson");
  const run = runStoreChild(
    `
    const keepAlive = setInterval(() => {}, 1000);
    recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/q" });
    process.prependOnceListener("SIGTERM", () => {
      setTimeout(() => {
        clearInterval(keepAlive);
        process.exitCode = 7;
      }, 50);
    });
    process.kill(process.pid, "SIGTERM");
    `,
    file
  );
  assert.equal(run.signal, null, "the store must not re-raise over an application handler");
  assert.equal(run.status, 7, run.stderr);
  assert.deepEqual(readLines(file).map((line) => JSON.parse(line).route), ["/q"]);
});

test("after leaving a signal to an application handler the store still flushes the next one", () => {
  // The store steps aside for the rest of a dispatch only; once the
  // application drops its handler, a later SIGTERM must still flush and end
  // the process.
  const file = path.join(dir, "second-signal.ndjson");
  const run = runStoreChild(
    `
    setInterval(() => {}, 1000);
    recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/1" });
    const app = () => {
      process.removeListener("SIGTERM", app);
      setTimeout(() => {
        recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/2" });
        process.kill(process.pid, "SIGTERM");
      }, 20);
    };
    process.on("SIGTERM", app);
    process.kill(process.pid, "SIGTERM");
    `,
    file
  );
  assert.equal(run.signal, "SIGTERM", `expected death by SIGTERM: ${run.stderr}`);
  assert.deepEqual(readLines(file).map((line) => JSON.parse(line).route), ["/1", "/2"]);
});

test("a drained event loop writes pending events before any 'exit' listener runs", () => {
  // The beforeExit flush puts the queue on disk while the loop can still run,
  // so an application 'exit' hook registered at startup (before the store's
  // own) already sees every event.
  const file = path.join(dir, "before-exit.ndjson");
  const run = runChild(
    `
    const fs = await import("node:fs");
    process.on("exit", () => {
      const text = fs.existsSync(${JSON.stringify(file)}) ? fs.readFileSync(${JSON.stringify(file)}, "utf-8") : "";
      console.log(text.split("\\n").filter(Boolean).length);
    });
    const { recordPublicEvent } = await import(${JSON.stringify(storeUrl)});
    recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/e" });
    `,
    file
  );
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "1", "the 'exit' listener saw the flushed line");
  assert.deepEqual(readLines(file).map((line) => JSON.parse(line).route), ["/e"]);
});

test("pending events are written when the event loop drains without process.exit", () => {
  const file = path.join(dir, "drain.ndjson");
  const run = runStoreChild(`recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/d" });`, file);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(readLines(file).map((line) => JSON.parse(line).route), ["/d"]);
});

test("a flush that would cross the size limit rotates first, so the log never exceeds it", () => {
  const file = path.join(dir, "rotate.ndjson");
  // Leave room for about one event, then queue a batch of five.
  const seed = `${"x".repeat(ROTATE_BYTES - 300)}\n`;
  fs.writeFileSync(file, seed);
  const run = runStoreChild(
    `
    for (let i = 0; i < 5; i++) recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/r" + i });
    process.exit(0);
    `,
    file
  );
  assert.equal(run.status, 0, run.stderr);
  assert.ok(fs.statSync(file).size <= ROTATE_BYTES, `log is ${fs.statSync(file).size} bytes`);
  assert.ok(fs.statSync(`${file}.1`).size <= ROTATE_BYTES, "rotated log within the limit too");
  const rotated = readLines(`${file}.1`);
  assert.equal(rotated[0], seed.trim(), "old content moved to .1");
  const routes = [...rotated.slice(1), ...readLines(file)].map((line) => JSON.parse(line).route);
  assert.deepEqual(routes, ["/r0", "/r1", "/r2", "/r3", "/r4"], "no event lost or reordered");
});

// Lines of about 21 KB each, as a request body of invalid UTF-8 bytes decodes
// to (every byte becomes a 3-byte U+FFFD): 1000 of them are one flush of about
// 21 MB, which crosses the size limit twice.
const BIG_LINE_PAD = "p".repeat(21_000);
const routesOf = (lines: string[]) => lines.map((line) => (line.startsWith("{") ? JSON.parse(line).route : "seed"));
const burstRoutes = Array.from({ length: MAX_PENDING_LINES }, (_, i) => `/b${i}`);

test("a flush larger than the size limit rotates once, so it never evicts the log it just rotated", () => {
  const file = path.join(dir, "big-burst.ndjson");
  fs.writeFileSync(file, `${"x".repeat(ROTATE_BYTES / 2)}\n`);
  const run = runStoreChild(
    `
    const fs = await import("node:fs");
    const file = ${JSON.stringify(file)};
    const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf-8").split("\\n").filter(Boolean) : []);
    const routes = (lines) => lines.map((line) => (line.startsWith("{") ? JSON.parse(line).route : "seed"));
    const snapshot = () => ({
      rotated: routes(read(file + ".1")),
      current: routes(read(file)),
      sizes: [fs.statSync(file + ".1").size, fs.statSync(file).size]
    });
    const keepAlive = setInterval(() => {}, 1000);
    for (let i = 0; i < ${MAX_PENDING_LINES}; i++) {
      recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/b" + i, metadata: { pad: ${JSON.stringify(BIG_LINE_PAD)} } });
    }
    const afterBurst = snapshot();
    setTimeout(() => {
      clearInterval(keepAlive);
      console.log(JSON.stringify({ afterBurst, afterTimer: snapshot() }));
    }, ${FLUSH_DELAY_MS * 2});
    `,
    file
  );
  assert.equal(run.status, 0, run.stderr);
  const { afterBurst, afterTimer } = JSON.parse(run.stdout.trim());

  // The burst's own flush rotated once: the earlier log is still in .1, and
  // every event it wrote is still on disk, in order, from the first one on.
  assert.ok(afterBurst.sizes.every((size: number) => size <= ROTATE_BYTES), `sizes ${afterBurst.sizes}`);
  assert.equal(afterBurst.rotated[0], "seed", "the earlier log survives the burst's flush");
  const written = [...afterBurst.rotated.slice(1), ...afterBurst.current];
  assert.ok(written.length > 0 && written.length < MAX_PENDING_LINES, `wrote ${written.length}`);
  assert.deepEqual(written, burstRoutes.slice(0, written.length), "nothing written was rotated away");

  // The rest stayed queued and the next timed flush wrote it, rotating once more.
  assert.ok(afterTimer.sizes.every((size: number) => size <= ROTATE_BYTES), `sizes ${afterTimer.sizes}`);
  const kept = [...afterTimer.rotated, ...afterTimer.current];
  assert.deepEqual(kept, burstRoutes.slice(MAX_PENDING_LINES - kept.length), "the newest events, in order");
  assert.ok(kept.length > written.length, "the queued remainder reached the disk");
});

test("at exit a queue larger than the size limit is written in full within the limit", () => {
  const file = path.join(dir, "big-exit.ndjson");
  fs.writeFileSync(file, `${"x".repeat(ROTATE_BYTES / 2)}\n`);
  // One event short of the cap, so nothing is written before exit and the
  // final flush alone has to rotate more than once.
  const count = MAX_PENDING_LINES - 1;
  const run = runStoreChild(
    `
    for (let i = 0; i < ${count}; i++) {
      recordPublicEvent({ event: "PUBLIC_PAGE_VIEW", route: "/b" + i, metadata: { pad: ${JSON.stringify(BIG_LINE_PAD)} } });
    }
    process.exit(0);
    `,
    file
  );
  assert.equal(run.status, 0, run.stderr);
  assert.ok(fs.statSync(file).size <= ROTATE_BYTES, `log is ${fs.statSync(file).size} bytes`);
  assert.ok(fs.statSync(`${file}.1`).size <= ROTATE_BYTES, "rotated log within the limit too");
  const kept = routesOf([...readLines(`${file}.1`), ...readLines(file)]);
  assert.ok(kept.length > 0);
  assert.deepEqual(kept, burstRoutes.slice(count - kept.length, count), "the newest events, ending with the last");
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
