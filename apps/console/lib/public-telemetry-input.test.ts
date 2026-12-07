import { test } from "node:test";
import assert from "node:assert/strict";
import {
  clip,
  normalizeMetadata,
  normalizeTimestamp,
  readBodyLimited,
  readNewPlatformSearchParams,
  MAX_METADATA_ENTRIES,
  MAX_METADATA_VALUE_LENGTH
} from "./public-telemetry-input.ts";

test("strings are cut to their limit and blanks dropped", () => {
  assert.equal(clip("x".repeat(500), 64)?.length, 64);
  assert.equal(clip("   ", 64), undefined);
  assert.equal(clip(42, 64), undefined);
});

test("metadata keeps a bounded number of short scalar entries", () => {
  const big: Record<string, unknown> = {};
  for (let i = 0; i < 100; i++) big[`k${i}`] = "v".repeat(1000);
  big.nested = { a: 1 };
  const out = normalizeMetadata(big)!;
  assert.equal(Object.keys(out).length, MAX_METADATA_ENTRIES);
  assert.equal(out.k0.length, MAX_METADATA_VALUE_LENGTH);
  assert.equal(normalizeMetadata(["a"]), undefined);
});

test("timestamps must parse", () => {
  const now = Date.parse("2026-11-27T09:00:00Z");
  assert.equal(normalizeTimestamp("2026-11-27T08:00:00Z", now), "2026-11-27T08:00:00.000Z");
  assert.equal(normalizeTimestamp("not a date", now), undefined);
  assert.equal(normalizeTimestamp("x".repeat(100), now), undefined);
});

test("timestamps outside the server window fall back to server time", () => {
  const now = Date.parse("2026-11-27T09:00:00Z");
  const week = 7 * 24 * 60 * 60 * 1000;
  const iso = (ms: number) => new Date(ms).toISOString();
  assert.equal(normalizeTimestamp(iso(now - week), now), iso(now - week));
  assert.equal(normalizeTimestamp(iso(now + 60_000), now), iso(now + 60_000));
  assert.equal(normalizeTimestamp(iso(now - week - 1), now), undefined);
  assert.equal(normalizeTimestamp(iso(now + 60_001), now), undefined);
  assert.equal(normalizeTimestamp("1970-01-01T00:00:00Z", now), undefined);
  assert.equal(normalizeTimestamp("2999-01-01T00:00:00Z", now), undefined);
  // Without an explicit clock the real one is used.
  assert.equal(normalizeTimestamp("2000-01-01T00:00:00Z"), undefined);
});

test("a body is cut off once it passes the limit, without a length header", async () => {
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++;
      controller.enqueue(new Uint8Array(1024));
    }
  });
  assert.equal(await readBodyLimited(endless, 8 * 1024), null);
  assert.ok(pulled < 20, `read ${pulled} chunks`);
  const small = new Blob(["{\"event\":\"x\"}"]).stream();
  assert.equal(await readBodyLimited(small, 8 * 1024), '{"event":"x"}');
});

test("the new-platform page shows its error text as given", () => {
  // Next.js hands the page already-decoded values; a second decode would throw
  // on "%zz" and turn "%41" into "A".
  assert.equal(readNewPlatformSearchParams({ error: "%zz" }).errorMessage, "%zz");
  assert.equal(readNewPlatformSearchParams({ error: "%41" }).errorMessage, "%41");
  assert.equal(readNewPlatformSearchParams(undefined).errorMessage, "");
  assert.deepEqual(readNewPlatformSearchParams({ source: "docs", tenant_id: "t1" }), {
    source: "docs",
    tenantId: "t1",
    errorMessage: ""
  });
  assert.equal(readNewPlatformSearchParams({}).source, "direct");
  assert.equal(readNewPlatformSearchParams({}).tenantId, "public");
});

test("the new-platform page takes only single string values from its query", () => {
  // A repeated key (?tenant_id=a&tenant_id=b) reaches the page as an array.
  const read = readNewPlatformSearchParams({ tenant_id: ["a", "b"], source: ["x"], error: ["e1", "e2"] });
  assert.equal(read.tenantId, "public");
  assert.equal(read.source, "direct");
  assert.equal(read.errorMessage, "");
});
