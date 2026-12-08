import fs from "node:fs";
import path from "node:path";
import { isPublicEventName, type PublicEventName } from "./public-telemetry-events";
import { MAX_LABEL_LENGTH, MAX_ROUTE_LENGTH, clip } from "./public-telemetry-input";

export type PublicTelemetryEvent = {
  id: string;
  event: PublicEventName;
  route: string;
  source: string;
  persona: string;
  tenant_id: string;
  ts: string;
  metadata?: Record<string, string>;
};

type TelemetryCounters = Record<PublicEventName, number>;
type TelemetryMapCounter = Record<string, number>;

export type PublicTelemetryQuery = {
  windowMinutes?: number;
  source?: string;
  persona?: string;
  route?: string;
  tenantId?: string;
  bucketMinutes?: number;
  recentLimit?: number;
};

type ResolvedTelemetryQuery = {
  windowMinutes: number;
  source?: string;
  persona?: string;
  route?: string;
  tenantId?: string;
  bucketMinutes: number;
  recentLimit: number;
};

export type FunnelAlert = {
  code: string;
  level: "info" | "warn";
  message: string;
  observed: number;
  threshold: number;
  unit: "percent" | "count";
};

const MAX_RECENT_EVENTS = 500;
// Counter maps are keyed by client-supplied strings; past this many distinct
// keys new ones are counted together under OTHER_KEY.
const MAX_COUNTER_KEYS = 1000;
const OTHER_KEY = "(other)";
// The event log is rotated to <file>.1 once it reaches this size.
const MAX_LOG_BYTES = 10 * 1024 * 1024;
const telemetryFilePath =
  process.env.AUTH_BOX_CONSOLE_TELEMETRY_FILE ||
  path.join(process.cwd(), "outputs", "telemetry", "public-events.ndjson");
const DEFAULT_WINDOW_MINUTES = 24 * 60;
const DEFAULT_BUCKET_MINUTES = 60;
const DEFAULT_RECENT_LIMIT = 20;
const MINUTES_PER_WEEK = 7 * 24 * 60;
const DEFAULT_TENANT_ID = "public";

function createEmptyCounters(): TelemetryCounters {
  return {
    PUBLIC_PAGE_VIEW: 0,
    PUBLIC_CTA_CLICK: 0,
    PUBLIC_COMPARE_CLICK: 0,
    ONBOARDING_ENTRY_VIEW: 0,
    PLATFORM_CREATE_SUCCESS: 0
  };
}

const counters: TelemetryCounters = createEmptyCounters();

const routeCounters: TelemetryMapCounter = Object.create(null);
const sourceCounters: TelemetryMapCounter = Object.create(null);
const tenantCounters: TelemetryMapCounter = Object.create(null);
const events: PublicTelemetryEvent[] = [];
let loadedFromDisk = false;

// Every label becomes a counter key, a kept event and a log line, and callers
// pass client-controlled values (a JSON body, a page's query string, where a
// repeated key is an array), so the store types and caps them for all callers.
function normalizeLabels(input: { route?: unknown; source?: unknown; persona?: unknown; tenantId?: unknown }) {
  return {
    route: normalizeRoute(clip(input.route, MAX_ROUTE_LENGTH)),
    source: clip(input.source, MAX_LABEL_LENGTH) ?? "unknown",
    persona: clip(input.persona, MAX_LABEL_LENGTH) ?? "unknown",
    tenant_id: clip(input.tenantId, MAX_LABEL_LENGTH) ?? DEFAULT_TENANT_ID
  };
}

function normalizeRoute(route?: string): string {
  if (!route) {
    return "/";
  }
  if (route.startsWith("/")) {
    return route;
  }
  return `/${route}`;
}

function toPercent(numerator: number, denominator: number): number {
  if (denominator <= 0) {
    return 0;
  }
  return Number(((numerator / denominator) * 100).toFixed(2));
}

function incrementMapValue(map: TelemetryMapCounter, key: string) {
  const slot = key in map || Object.keys(map).length < MAX_COUNTER_KEYS ? key : OTHER_KEY;
  map[slot] = (map[slot] || 0) + 1;
}

function incrementCounters(counterMap: TelemetryCounters, eventName: PublicEventName) {
  counterMap[eventName] += 1;
}

function applyEvent(eventRecord: PublicTelemetryEvent) {
  incrementCounters(counters, eventRecord.event);
  incrementMapValue(routeCounters, eventRecord.route);
  incrementMapValue(sourceCounters, eventRecord.source);
  incrementMapValue(tenantCounters, eventRecord.tenant_id);

  events.push(eventRecord);
  if (events.length > MAX_RECENT_EVENTS) {
    events.shift();
  }
}

function ensureLoadedFromDisk() {
  if (loadedFromDisk) {
    return;
  }
  loadedFromDisk = true;

  try {
    if (!fs.existsSync(telemetryFilePath)) {
      return;
    }

    const payload = fs.readFileSync(telemetryFilePath, "utf-8");
    if (!payload.trim()) {
      return;
    }

    const lines = payload.split("\n").filter((line) => line.trim().length > 0);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as Partial<PublicTelemetryEvent>;
        if (
          !parsed ||
          !parsed.event ||
          !isPublicEventName(parsed.event) ||
          typeof parsed.route !== "string" ||
          typeof parsed.source !== "string" ||
          typeof parsed.persona !== "string" ||
          typeof parsed.ts !== "string"
        ) {
          continue;
        }

        applyEvent({
          id: parsed.id || crypto.randomUUID(),
          event: parsed.event,
          ...normalizeLabels({ ...parsed, tenantId: parsed.tenant_id }),
          ts: parsed.ts,
          metadata: parsed.metadata
        });
      } catch {
        // Skip malformed persisted lines.
      }
    }
  } catch {
    // Telemetry should not break request flow.
  }
}

// Persistence is batched: a request only queues its line, and the queue is
// written with one append per flush instead of a blocking mkdir/stat/append
// per event. The write stays synchronous so it can also run from the process
// "exit" handler, where asynchronous I/O never completes.
export const FLUSH_DELAY_MS = 250;
// A burst that fills the queue is written at once, so memory stays bounded.
export const MAX_PENDING_LINES = 1000;
let pendingLines: string[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let exitHookInstalled = false;

function flushPendingLines() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pendingLines.length === 0) {
    return;
  }
  const batch = pendingLines.join("");
  pendingLines = [];
  try {
    fs.mkdirSync(path.dirname(telemetryFilePath), { recursive: true });
    if (fs.existsSync(telemetryFilePath) && fs.statSync(telemetryFilePath).size >= MAX_LOG_BYTES) {
      fs.renameSync(telemetryFilePath, `${telemetryFilePath}.1`);
    }
    fs.appendFileSync(telemetryFilePath, batch, "utf-8");
  } catch {
    // Ignore persistence failures to keep business flow unaffected.
  }
}

function persistEvent(eventRecord: PublicTelemetryEvent) {
  pendingLines.push(`${JSON.stringify(eventRecord)}\n`);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", flushPendingLines);
  }
  if (pendingLines.length >= MAX_PENDING_LINES) {
    flushPendingLines();
    return;
  }
  if (!flushTimer) {
    flushTimer = setTimeout(flushPendingLines, FLUSH_DELAY_MS);
    flushTimer.unref?.();
  }
}

export function recordPublicEvent(input: {
  event: PublicEventName;
  route?: unknown;
  source?: unknown;
  persona?: unknown;
  tenantId?: unknown;
  metadata?: Record<string, string>;
  ts?: string;
}): PublicTelemetryEvent {
  ensureLoadedFromDisk();

  const eventRecord: PublicTelemetryEvent = {
    id: crypto.randomUUID(),
    event: input.event,
    ...normalizeLabels(input),
    ts: input.ts || new Date().toISOString(),
    metadata: input.metadata
  };

  applyEvent(eventRecord);
  persistEvent(eventRecord);

  return eventRecord;
}

export function getDualFunnelMetrics() {
  ensureLoadedFromDisk();
  return buildDualFunnelMetrics(counters);
}

export function getTelemetryPersistenceInfo() {
  ensureLoadedFromDisk();

  return {
    file_path: telemetryFilePath,
    loaded_from_disk: loadedFromDisk,
    file_exists: fs.existsSync(telemetryFilePath),
    recent_events_in_memory: events.length
  };
}

function normalizeTextFilter(value?: string): string | undefined {
  if (!value) {
    return undefined;
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function normalizePositiveInt(
  value: number | undefined,
  fallback: number,
  minValue: number,
  maxValue: number
): number {
  if (typeof value !== "number" || Number.isNaN(value) || value <= 0) {
    return fallback;
  }
  return Math.min(maxValue, Math.max(minValue, Math.floor(value)));
}

function resolveTelemetryQuery(input?: PublicTelemetryQuery): ResolvedTelemetryQuery {
  return {
    windowMinutes: normalizePositiveInt(
      input?.windowMinutes,
      DEFAULT_WINDOW_MINUTES,
      1,
      MINUTES_PER_WEEK
    ),
    source: normalizeTextFilter(input?.source),
    persona: normalizeTextFilter(input?.persona),
    route: normalizeTextFilter(input?.route),
    tenantId: normalizeTextFilter(input?.tenantId),
    bucketMinutes: normalizePositiveInt(
      input?.bucketMinutes,
      DEFAULT_BUCKET_MINUTES,
      1,
      24 * 60
    ),
    recentLimit: normalizePositiveInt(input?.recentLimit, DEFAULT_RECENT_LIMIT, 1, 200)
  };
}

function parseEventTime(ts: string): number | null {
  const ms = Date.parse(ts);
  return Number.isNaN(ms) ? null : ms;
}

function buildDualFunnelMetrics(counterMap: TelemetryCounters) {
  const seoViews = counterMap.PUBLIC_PAGE_VIEW;
  const seoCtaClicks = counterMap.PUBLIC_CTA_CLICK;
  const onboardingEntries = counterMap.ONBOARDING_ENTRY_VIEW;
  const platformCreates = counterMap.PLATFORM_CREATE_SUCCESS;

  return {
    seo_funnel: {
      page_views: seoViews,
      cta_clicks: seoCtaClicks,
      cta_ctr_percent: toPercent(seoCtaClicks, seoViews)
    },
    product_funnel: {
      onboarding_entries: onboardingEntries,
      platform_create_success: platformCreates,
      completion_rate_percent: toPercent(platformCreates, onboardingEntries)
    }
  };
}

function aggregateFromEvents(inputEvents: PublicTelemetryEvent[]) {
  const aggregateCounters = createEmptyCounters();
  const aggregateRouteCounters: TelemetryMapCounter = Object.create(null);
  const aggregateSourceCounters: TelemetryMapCounter = Object.create(null);
  const aggregateTenantCounters: TelemetryMapCounter = Object.create(null);

  for (const eventItem of inputEvents) {
    incrementCounters(aggregateCounters, eventItem.event);
    incrementMapValue(aggregateRouteCounters, eventItem.route);
    incrementMapValue(aggregateSourceCounters, eventItem.source);
    incrementMapValue(aggregateTenantCounters, eventItem.tenant_id);
  }

  return {
    counters: aggregateCounters,
    routeCounters: aggregateRouteCounters,
    sourceCounters: aggregateSourceCounters,
    tenantCounters: aggregateTenantCounters
  };
}

function buildTopEntries(map: TelemetryMapCounter, limit: number) {
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));
}

function buildTrend(
  filteredEvents: PublicTelemetryEvent[],
  bucketMinutes: number
): Array<{
  bucket_start: string;
  bucket_epoch_ms: number;
  metrics: ReturnType<typeof buildDualFunnelMetrics>;
  counters: TelemetryCounters;
}> {
  const bucketMs = bucketMinutes * 60 * 1000;
  const bucketMap = new Map<number, TelemetryCounters>();

  for (const eventItem of filteredEvents) {
    const tsMs = parseEventTime(eventItem.ts);
    if (tsMs === null) {
      continue;
    }
    const bucketStart = Math.floor(tsMs / bucketMs) * bucketMs;
    const current = bucketMap.get(bucketStart) || createEmptyCounters();
    incrementCounters(current, eventItem.event);
    bucketMap.set(bucketStart, current);
  }

  return Array.from(bucketMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([bucketStart, bucketCounters]) => ({
      bucket_start: new Date(bucketStart).toISOString(),
      bucket_epoch_ms: bucketStart,
      metrics: buildDualFunnelMetrics(bucketCounters),
      counters: bucketCounters
    }));
}

function parseThreshold(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
}

function buildFunnelAlerts(input: {
  counters: TelemetryCounters;
  metrics: ReturnType<typeof buildDualFunnelMetrics>;
}): {
  has_warning: boolean;
  thresholds: {
    min_cta_ctr_percent: number;
    min_product_completion_percent: number;
    min_seo_views_for_evaluation: number;
    min_onboarding_for_evaluation: number;
  };
  items: FunnelAlert[];
} {
  const minCtaCtrPercent = parseThreshold(
    process.env.AUTH_BOX_FUNNEL_MIN_CTA_CTR_PERCENT,
    3
  );
  const minProductCompletionPercent = parseThreshold(
    process.env.AUTH_BOX_FUNNEL_MIN_COMPLETION_PERCENT,
    20
  );
  const minSeoViewsForEvaluation = parseThreshold(
    process.env.AUTH_BOX_FUNNEL_MIN_SEO_VIEWS_FOR_EVALUATION,
    10
  );
  const minOnboardingForEvaluation = parseThreshold(
    process.env.AUTH_BOX_FUNNEL_MIN_ONBOARDING_FOR_EVALUATION,
    5
  );

  const items: FunnelAlert[] = [];

  if (input.counters.PUBLIC_PAGE_VIEW < minSeoViewsForEvaluation) {
    items.push({
      code: "SEO_SAMPLE_LOW",
      level: "info",
      message: "SEO views are below evaluation threshold.",
      observed: input.counters.PUBLIC_PAGE_VIEW,
      threshold: minSeoViewsForEvaluation,
      unit: "count"
    });
  } else if (input.metrics.seo_funnel.cta_ctr_percent < minCtaCtrPercent) {
    items.push({
      code: "SEO_CTR_BELOW_THRESHOLD",
      level: "warn",
      message: "SEO CTA CTR is below configured threshold.",
      observed: input.metrics.seo_funnel.cta_ctr_percent,
      threshold: minCtaCtrPercent,
      unit: "percent"
    });
  }

  if (input.counters.ONBOARDING_ENTRY_VIEW < minOnboardingForEvaluation) {
    items.push({
      code: "PRODUCT_SAMPLE_LOW",
      level: "info",
      message: "Onboarding entries are below evaluation threshold.",
      observed: input.counters.ONBOARDING_ENTRY_VIEW,
      threshold: minOnboardingForEvaluation,
      unit: "count"
    });
  } else if (
    input.metrics.product_funnel.completion_rate_percent < minProductCompletionPercent
  ) {
    items.push({
      code: "PRODUCT_COMPLETION_BELOW_THRESHOLD",
      level: "warn",
      message: "Platform creation completion is below configured threshold.",
      observed: input.metrics.product_funnel.completion_rate_percent,
      threshold: minProductCompletionPercent,
      unit: "percent"
    });
  }

  return {
    has_warning: items.some((item) => item.level === "warn"),
    thresholds: {
      min_cta_ctr_percent: minCtaCtrPercent,
      min_product_completion_percent: minProductCompletionPercent,
      min_seo_views_for_evaluation: minSeoViewsForEvaluation,
      min_onboarding_for_evaluation: minOnboardingForEvaluation
    },
    items
  };
}

export function getPublicTelemetryAnalytics(input?: PublicTelemetryQuery) {
  ensureLoadedFromDisk();

  const query = resolveTelemetryQuery(input);
  const nowMs = Date.now();
  const lowerSource = query.source?.toLowerCase();
  const lowerPersona = query.persona?.toLowerCase();
  const lowerTenantId = query.tenantId?.toLowerCase();
  const normalizedRoute = query.route ? normalizeRoute(query.route) : undefined;
  const thresholdMs = nowMs - query.windowMinutes * 60 * 1000;

  const filteredEvents = events.filter((eventItem) => {
    const tsMs = parseEventTime(eventItem.ts);
    if (tsMs === null || tsMs < thresholdMs) {
      return false;
    }
    if (lowerSource && eventItem.source.toLowerCase() !== lowerSource) {
      return false;
    }
    if (lowerPersona && eventItem.persona.toLowerCase() !== lowerPersona) {
      return false;
    }
    if (lowerTenantId && eventItem.tenant_id.toLowerCase() !== lowerTenantId) {
      return false;
    }
    if (normalizedRoute && eventItem.route !== normalizedRoute) {
      return false;
    }
    return true;
  });

  const aggregates = aggregateFromEvents(filteredEvents);
  const metrics = buildDualFunnelMetrics(aggregates.counters);
  const alerts = buildFunnelAlerts({
    counters: aggregates.counters,
    metrics
  });

  return {
    query,
    metrics,
    counters: aggregates.counters,
    topRoutes: buildTopEntries(aggregates.routeCounters, 10).map((item) => ({
      route: item.name,
      count: item.count
    })),
    topSources: buildTopEntries(aggregates.sourceCounters, 10).map((item) => ({
      source: item.name,
      count: item.count
    })),
    topTenants: buildTopEntries(aggregates.tenantCounters, 10).map((item) => ({
      tenant_id: item.name,
      count: item.count
    })),
    recentEvents: filteredEvents.slice(-query.recentLimit),
    trend: buildTrend(filteredEvents, query.bucketMinutes),
    alerts,
    event_count: filteredEvents.length
  };
}
