// Limits for the unauthenticated public telemetry endpoint. Anyone can post to
// it, and every string becomes a counter key, a kept event and a line in the
// event log, so each field is cut to a fixed size.

export const MAX_BODY_BYTES = 8 * 1024;
export const MAX_ROUTE_LENGTH = 256;
export const MAX_LABEL_LENGTH = 64;
export const MAX_METADATA_ENTRIES = 20;
export const MAX_METADATA_VALUE_LENGTH = 256;

export function clip(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  return Array.from(trimmed).slice(0, max).join("");
}

export function normalizeMetadata(input: unknown): Record<string, string> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }

  const entries: Array<[string, string]> = [];
  for (const [rawKey, value] of Object.entries(input)) {
    if (entries.length >= MAX_METADATA_ENTRIES) {
      break;
    }
    const key = clip(rawKey, MAX_LABEL_LENGTH);
    if (!key || value === null || value === undefined) {
      continue;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      entries.push([key, Array.from(String(value)).slice(0, MAX_METADATA_VALUE_LENGTH).join("")]);
    }
  }

  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

// A client clock may lag by up to a week (queued offline events) or run a
// minute fast; anything further out would skew the dashboard's time windows
// and trend buckets.
export const MAX_TIMESTAMP_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_TIMESTAMP_LEAD_MS = 60 * 1000;

/**
 * A client timestamp is kept only if it parses and falls within
 * [now - 7 days, now + 60 s]; otherwise (undefined) the server's time is used.
 */
export function normalizeTimestamp(value: unknown, nowMs: number = Date.now()): string | undefined {
  if (typeof value !== "string" || value.length > 40) {
    return undefined;
  }
  const at = Date.parse(value);
  if (Number.isNaN(at) || at < nowMs - MAX_TIMESTAMP_AGE_MS || at > nowMs + MAX_TIMESTAMP_LEAD_MS) {
    return undefined;
  }
  return new Date(at).toISOString();
}

/**
 * Read a request body as text, giving up (null) as soon as it passes `max`
 * bytes, whether or not the client sent a Content-Length.
 */
export async function readBodyLimited(body: ReadableStream<Uint8Array> | null, max: number): Promise<string | null> {
  if (!body) {
    return "";
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

// Next.js hands a repeated query key (?a=1&a=2) to a page as an array.
type SearchParamValue = string | string[] | undefined;

export type NewPlatformSearchParams = {
  created?: SearchParamValue;
  error?: SearchParamValue;
  source?: SearchParamValue;
  tenant_id?: SearchParamValue;
};

function singleValue(value: SearchParamValue): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * What /platforms/new reads from its query string. Only a single string value
 * counts; a repeated key falls back to the default. Next.js has already
 * URL-decoded each value, so `error` is shown as given: decoding it again would
 * throw a URIError on text like "%zz" and fail the page. Length caps are left
 * to recordPublicEvent, which applies them to every caller.
 */
export function readNewPlatformSearchParams(params?: NewPlatformSearchParams) {
  return {
    source: singleValue(params?.source) ?? "direct",
    tenantId: singleValue(params?.tenant_id) ?? "public",
    errorMessage: singleValue(params?.error) ?? ""
  };
}
