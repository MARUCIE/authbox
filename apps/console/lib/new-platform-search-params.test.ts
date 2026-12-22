import { test } from "node:test";
import assert from "node:assert/strict";
import { readNewPlatformSearchParams } from "./new-platform-search-params.ts";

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
