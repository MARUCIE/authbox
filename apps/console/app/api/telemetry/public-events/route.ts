import { NextResponse } from "next/server";
import { isPublicEventName } from "../../../../lib/public-telemetry-events";
import { recordPublicEvent } from "../../../../lib/public-telemetry-store";
import {
  MAX_BODY_BYTES,
  normalizeMetadata,
  normalizeTimestamp,
  readBodyLimited
} from "../../../../lib/public-telemetry-input";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type PublicEventRequestBody = {
  event?: unknown;
  route?: unknown;
  source?: unknown;
  persona?: unknown;
  tenant_id?: unknown;
  metadata?: unknown;
  ts?: unknown;
};

export async function POST(request: Request) {
  const tooLarge = NextResponse.json(
    { code: "PAYLOAD_TOO_LARGE", message: "Telemetry events are limited to 8 KB." },
    { status: 413 }
  );
  if (Number(request.headers.get("content-length") || 0) > MAX_BODY_BYTES) {
    return tooLarge;
  }

  let payload: PublicEventRequestBody;

  try {
    const text = await readBodyLimited(request.body, MAX_BODY_BYTES);
    if (text === null) {
      return tooLarge;
    }
    payload = JSON.parse(text) as PublicEventRequestBody;
  } catch {
    return NextResponse.json(
      { code: "INVALID_JSON", message: "Request body must be valid JSON." },
      { status: 400 }
    );
  }

  const event = typeof payload?.event === "string" ? payload.event : "";
  if (!isPublicEventName(event)) {
    return NextResponse.json(
      { code: "INVALID_EVENT", message: "Unsupported telemetry event." },
      { status: 400 }
    );
  }

  const recorded = recordPublicEvent({
    event,
    // recordPublicEvent types and caps these labels.
    route: payload.route,
    source: payload.source,
    persona: payload.persona,
    tenantId: payload.tenant_id,
    metadata: normalizeMetadata(payload.metadata),
    ts: normalizeTimestamp(payload.ts)
  });

  return NextResponse.json(
    {
      request_id: crypto.randomUUID(),
      status: "accepted",
      event_id: recorded.id
    },
    { status: 202 }
  );
}
