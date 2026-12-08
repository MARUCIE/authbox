#!/usr/bin/env node
// Regression lock for the @authbox/web typecheck/build race (TS6053).
//
// apps/web/tsconfig.json includes ".next/types/**/*.ts", which `next build`
// deletes and rewrites. If turbo schedules @authbox/web#typecheck beside
// @authbox/web#build, tsc can expand the glob and then find the files gone.
// This check reads turbo's task graph (dry run, nothing executes) and fails
// unless web typecheck depends on web build, while packages whose tsconfig
// does not read build output keep typecheck independent of their own build.
//
// Usage: node scripts/turbo_typecheck_order_check.mjs
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const raw = execFileSync(
  "pnpm",
  [
    "exec",
    "turbo",
    "run",
    "typecheck",
    "--filter=@authbox/web",
    "--filter=@authbox/extension",
    "--dry=json",
  ],
  { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
);
const graph = JSON.parse(raw.slice(raw.indexOf("{")));
const deps = (taskId) => {
  const task = graph.tasks.find((t) => t.taskId === taskId);
  if (!task) throw new Error(`task ${taskId} missing from turbo graph`);
  return task.dependencies;
};

const failures = [];
if (!deps("@authbox/web#typecheck").includes("@authbox/web#build")) {
  failures.push(
    "@authbox/web#typecheck must depend on @authbox/web#build (tsconfig reads .next/types, which next build rewrites)",
  );
}
if (deps("@authbox/extension#typecheck").includes("@authbox/extension#build")) {
  failures.push(
    "@authbox/extension#typecheck should not wait for its own build; keep the build dependency scoped to @authbox/web",
  );
}

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log("OK turbo typecheck ordering: web typecheck runs after web build; extension unchanged");
