import {
  networkAllowed,
  type PlasmaNetwork,
  type PlasmaWidgetData,
  type WidgetBlock,
  type WidgetListRow,
} from "../plasma-ext-sdk";

export type EnergyUnitMode = "kwh" | "auto" | "wh";

export interface ModelLike {
  id?: string;
  name?: string;
  provider?: string;
  baseUrl?: string;
  api?: string;
}

export interface RawEnergyPayload {
  energy_joules?: number;
  energy_kwh?: number;
  energy_kwh_charged?: number;
  avg_power_watts?: number;
  duration_seconds?: number;
  attribution_method?: string;
  attribution_ratio?: number;
  measurement_available?: boolean;
  carbon_g_co2eq?: number;
  grid_carbon_intensity_gco2perkwhr?: number;
  grid_id?: string;
  carbon_source?: string;
}

export interface RequestEnergyRecord {
  /** Assistant message timestamp (unique key for Plasma InspectRequestRecord). */
  messageId: number;
  responseId?: string;
  model: string;
  provider: string;
  timestamp: number;
  energyJoules: number;
  energyKwh: number;
  energyKwhCharged?: number;
  avgPowerWatts?: number;
  durationSeconds?: number;
  carbonGCo2eq?: number;
  gridId?: string;
  costUsd?: number;
  measurementAvailable: boolean;
  attributionMethod?: string;
  subagentJobId?: string;
  subagentAgent?: string;
}

export interface NeuralwattQuotaSnapshot {
  creditsRemainingUsd?: number;
  totalCreditsUsd?: number;
  accountingMethod?: string;
  rateLimitTier?: string;
  subscriptionPlan?: string;
  subscriptionStatus?: string;
  subscriptionKwhIncluded?: number;
  subscriptionKwhUsed?: number;
  subscriptionKwhRemaining?: number;
  dailyFreeKwhIncluded?: number;
  dailyFreeKwhUsed?: number;
  dailyFreeKwhRemaining?: number;
  dailyFreeResetAt?: string;
  dailyFreeModels?: string[];
  monthEnergyKwh?: number;
  monthCostUsd?: number;
  lifetimeEnergyKwh?: number;
}

export interface NeuralwattUsageSummary {
  energyKwhConsumed?: number;
  energyKwhCharged?: number;
  totalCostUsd?: number;
  accountingMethod?: string;
  carbonGCo2eq?: number;
}

export interface NeuralwattUsageEnergyBucket {
  date: string;
  requests: number;
  requestsWithEnergy: number;
  energyKwh: number;
  energyKwhCharged?: number;
  energyJoules: number;
  carbonGCo2eq?: number;
}

export interface NeuralwattUsageEnergy {
  periodStart?: string;
  periodEnd?: string;
  requests: number;
  requestsWithEnergy: number;
  energyKwh: number;
  energyKwhCharged?: number;
  energyJoules: number;
  carbonGCo2eq?: number;
  daily: NeuralwattUsageEnergyBucket[];
}

export interface NeuralwattStreamCapture {
  responseId?: string;
  energy?: RawEnergyPayload;
  costUsd?: number;
}

export interface NeuralwattUsageRequestRow {
  id?: string;
  request_id?: string;
  response_id?: string;
  created_at?: string;
  timestamp?: number;
  model?: string;
  energy_joules?: number;
  energy_kwh?: number;
  energy_kwh_charged?: number;
  avg_power_watts?: number;
  duration_seconds?: number;
  carbon_g_co2eq?: number;
  cost_usd?: number;
  total_cost_usd?: number;
  measurement_available?: boolean;
}

export interface NeuralwattStatePayload {
  active: boolean;
  provider: string;
  model: string;
  sessionKwh: number;
  sessionKwhCharged: number;
  sessionJoules: number;
  sessionCarbonG: number;
  sessionCostUsd: number;
  lastWatts?: number;
  requestsMeasured: number;
  requestsTotal: number;
  accountingMethod?: string;
  updatedAt: number;
}

const NEURALWATT_ALLOWED_HOSTS = ["api.neuralwatt.com", "*.neuralwatt.com"] as const;

const RATE_LIMIT_CONCURRENCY: Record<string, number> = {
  trial: 2,
  paid: 3,
  basic: 3,
  standard: 5,
  pro: 10,
  max: 15,
};

function finiteOrUndefined(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function strOrUndefined(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export function hostOfUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function originOfUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function isNeuralwattHost(host: string | null | undefined): boolean {
  if (!host) return false;
  const h = host.toLowerCase();
  return h === "api.neuralwatt.com" || h.endsWith(".neuralwatt.com");
}

export function isNeuralwattModel(model: ModelLike | null | undefined): boolean {
  if (!model) return false;
  const host = hostOfUrl(model.baseUrl);
  if (host) {
    return isNeuralwattHost(host);
  }
  return typeof model.provider === "string" && model.provider.toLowerCase().includes("neuralwatt");
}

export function canQueryOrigin(origin: string | null, networkPerms: readonly string[]): boolean {
  if (!origin) return false;
  const host = hostOfUrl(origin);
  if (!host) return false;
  return networkAllowed(networkPerms, host) && networkAllowed(NEURALWATT_ALLOWED_HOSTS, host);
}

function normalizeRawEnergyPayload(e: Record<string, unknown>): RawEnergyPayload {
  const energyKwh = finiteOrUndefined(e.energy_kwh);
  const energyJoules = finiteOrUndefined(e.energy_joules);
  const avail =
    typeof e.measurement_available === "boolean"
      ? e.measurement_available
      : energyKwh !== undefined || energyJoules !== undefined;

  return {
    energy_joules: energyJoules ?? (energyKwh !== undefined ? energyKwh * 3_600_000 : undefined),
    energy_kwh: energyKwh ?? (energyJoules !== undefined ? energyJoules / 3_600_000 : undefined),
    energy_kwh_charged: finiteOrUndefined(e.energy_kwh_charged),
    avg_power_watts: finiteOrUndefined(e.avg_power_watts),
    duration_seconds: finiteOrUndefined(e.duration_seconds),
    attribution_method: strOrUndefined(e.attribution_method),
    attribution_ratio: finiteOrUndefined(e.attribution_ratio),
    measurement_available: avail,
    carbon_g_co2eq: finiteOrUndefined(e.carbon_g_co2eq),
    grid_carbon_intensity_gco2perkwhr: finiteOrUndefined(e.grid_carbon_intensity_gco2perkwhr),
    grid_id: strOrUndefined(e.grid_id),
    carbon_source: strOrUndefined(e.carbon_source),
  };
}

export function extractResponseIdFromStreamData(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const obj = data as Record<string, unknown>;
  const responseObj =
    obj.response && typeof obj.response === "object"
      ? (obj.response as Record<string, unknown>)
      : undefined;
  const messageObj =
    obj.message && typeof obj.message === "object"
      ? (obj.message as Record<string, unknown>)
      : undefined;
  return (
    strOrUndefined(obj.id) ??
    strOrUndefined(responseObj?.id) ??
    strOrUndefined(messageObj?.id)
  );
}

/** Parse a Neuralwatt SSE comment line (`: energy {...}`), which standard
 *  OpenAI/Anthropic SSE decoders discard before `provider_stream_event`. */
export function parseSseEnergyComment(line: string): RawEnergyPayload | null {
  const match = line.match(/^:\s*energy\b\s*:?\s*(\{.*\})\s*$/i);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return normalizeRawEnergyPayload(parsed as Record<string, unknown>);
  } catch {
    return null;
  }
}

/** Create a pass-through `TransformStream` that inspects SSE lines for
 *  Neuralwatt `: energy {...}` comments and JSON `data:` chunks without
 *  altering or buffering the downstream byte stream. */
export function createNeuralwattSseTap(
  onCapture: (capture: NeuralwattStreamCapture) => void,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let buffer = "";
  const state: NeuralwattStreamCapture = {};

  function processLine(rawLine: string): void {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line) return;

    if (line.startsWith(":")) {
      const energy = parseSseEnergyComment(line);
      if (energy) {
        state.energy = energy;
        onCapture({ ...state });
      }
      return;
    }

    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      try {
        const parsed = JSON.parse(payload) as unknown;
        const rid = extractResponseIdFromStreamData(parsed);
        if (rid && !state.responseId) {
          state.responseId = rid;
        }
        const extracted = extractEnergyFromStreamEvent(parsed);
        if (extracted) {
          if (extracted.responseId) state.responseId = extracted.responseId;
          if (extracted.energy) state.energy = extracted.energy;
          if (extracted.costUsd !== undefined) state.costUsd = extracted.costUsd;
          onCapture({ ...state });
        }
      } catch {
      }
    }
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      buffer += decoder.decode(chunk, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        processLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
      }
    },
    flush() {
      buffer += decoder.decode();
      if (buffer.length > 0) {
        processLine(buffer);
        buffer = "";
      }
    },
  });
}

export function extractEnergyFromStreamEvent(data: unknown): NeuralwattStreamCapture | null {
  if (!data || typeof data !== "object") return null;
  const obj = data as Record<string, unknown>;
  const responseObj =
    obj.response && typeof obj.response === "object"
      ? (obj.response as Record<string, unknown>)
      : undefined;
  const messageObj =
    obj.message && typeof obj.message === "object"
      ? (obj.message as Record<string, unknown>)
      : undefined;
  const deltaObj =
    obj.delta && typeof obj.delta === "object"
      ? (obj.delta as Record<string, unknown>)
      : undefined;
  const usageObj =
    obj.usage && typeof obj.usage === "object"
      ? (obj.usage as Record<string, unknown>)
      : undefined;

  const responseId = extractResponseIdFromStreamData(data);

  const rawEnergy =
    (obj.energy && typeof obj.energy === "object" ? obj.energy : undefined) ??
    (responseObj?.energy && typeof responseObj.energy === "object"
      ? responseObj.energy
      : undefined) ??
    (messageObj?.energy && typeof messageObj.energy === "object"
      ? messageObj.energy
      : undefined) ??
    (deltaObj?.energy && typeof deltaObj.energy === "object" ? deltaObj.energy : undefined) ??
    (usageObj?.energy && typeof usageObj.energy === "object" ? usageObj.energy : undefined);

  const costUsd =
    finiteOrUndefined(obj.cost_usd) ??
    finiteOrUndefined(usageObj?.cost_usd) ??
    finiteOrUndefined(responseObj?.cost_usd);

  if (!rawEnergy && costUsd === undefined) return null;

  const energy = normalizeRawEnergyPayload((rawEnergy ?? {}) as Record<string, unknown>);
  return { responseId, energy, costUsd };
}

export function formatEnergy(kwh: number, unit: EnergyUnitMode = "kwh"): string {
  if (!Number.isFinite(kwh) || kwh <= 0) {
    return unit === "kwh" ? "0.0000 kWh" : "0 Wh";
  }
  if (unit === "wh" || (unit === "auto" && kwh < 0.01)) {
    const wh = kwh * 1000;
    if (wh < 0.1) {
      const mwh = wh * 1000;
      return mwh < 10 ? `${mwh.toFixed(2)} mWh` : `${mwh.toFixed(1)} mWh`;
    }
    if (wh < 10) return `${wh.toFixed(2)} Wh`;
    return `${wh.toFixed(1)} Wh`;
  }
  if (kwh < 0.0001) return `${kwh.toFixed(6)} kWh`;
  if (kwh < 0.01) return `${kwh.toFixed(4)} kWh`;
  if (kwh < 1) return `${kwh.toFixed(3)} kWh`;
  return `${kwh.toFixed(2)} kWh`;
}

export function formatJoules(joules: number): string {
  if (!Number.isFinite(joules) || joules <= 0) return "0 J";
  if (joules >= 1000) return `${(joules / 1000).toFixed(2)} kJ`;
  if (joules >= 10) return `${joules.toFixed(1)} J`;
  return `${joules.toFixed(2)} J`;
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function recordKey(
  rec: Pick<RequestEnergyRecord, "messageId" | "subagentJobId">,
): string {
  return `${rec.subagentJobId ?? "main"}:${rec.messageId}`;
}

/** Extract `plasma-neuralwatt-energy` records produced by a specific subagent job
 *  from its JSONL session file. Filtering by `subagentJobId === jobId` excludes
 *  entries inherited via `context: "fork"` or `fromJob`. */
export function extractSubagentEnergyRecordsFromJsonl(
  jsonlContent: string,
  jobId: string,
  agent?: string,
): RequestEnergyRecord[] {
  if (!jsonlContent || !jobId) return [];
  const out: RequestEnergyRecord[] = [];
  const seen = new Set<number>();
  for (const line of jsonlContent.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as {
        type?: string;
        customType?: string;
        data?: unknown;
      };
      if (entry.type !== "custom" || entry.customType !== "plasma-neuralwatt-energy") continue;
      const d = entry.data as Partial<RequestEnergyRecord> | undefined;
      if (!d || typeof d.messageId !== "number" || d.subagentJobId !== jobId) continue;
      if (seen.has(d.messageId)) continue;
      seen.add(d.messageId);
      out.push({
        messageId: d.messageId,
        ...(d.responseId ? { responseId: d.responseId } : {}),
        model: typeof d.model === "string" ? d.model : "",
        provider: typeof d.provider === "string" ? d.provider : "",
        timestamp: typeof d.timestamp === "number" ? d.timestamp : d.messageId,
        energyJoules: typeof d.energyJoules === "number" && Number.isFinite(d.energyJoules) ? d.energyJoules : 0,
        energyKwh: typeof d.energyKwh === "number" && Number.isFinite(d.energyKwh) ? d.energyKwh : 0,
        ...(typeof d.energyKwhCharged === "number" && Number.isFinite(d.energyKwhCharged)
          ? { energyKwhCharged: d.energyKwhCharged }
          : {}),
        ...(typeof d.avgPowerWatts === "number" && Number.isFinite(d.avgPowerWatts)
          ? { avgPowerWatts: d.avgPowerWatts }
          : {}),
        ...(typeof d.durationSeconds === "number" && Number.isFinite(d.durationSeconds)
          ? { durationSeconds: d.durationSeconds }
          : {}),
        ...(typeof d.carbonGCo2eq === "number" && Number.isFinite(d.carbonGCo2eq)
          ? { carbonGCo2eq: d.carbonGCo2eq }
          : {}),
        ...(typeof d.gridId === "string" && d.gridId ? { gridId: d.gridId } : {}),
        ...(typeof d.costUsd === "number" && Number.isFinite(d.costUsd) ? { costUsd: d.costUsd } : {}),
        measurementAvailable: d.measurementAvailable === true,
        ...(typeof d.attributionMethod === "string" && d.attributionMethod
          ? { attributionMethod: d.attributionMethod }
          : {}),
        subagentJobId: jobId,
        ...((agent ?? d.subagentAgent) ? { subagentAgent: agent ?? d.subagentAgent } : {}),
      });
    } catch {
    }
  }
  return out;
}

/** Extract subagent wake jobs (`{ jobId, sessionFile, agent }`) from a
 *  `wait-wake` message's `details` (single or coalesced `merged` batch). */
export function extractSubagentWakeJobs(
  details: unknown,
): Array<{ jobId: string; sessionFile: string; agent?: string }> {
  if (!details || typeof details !== "object") return [];
  const d = details as Record<string, unknown>;
  const rawJobs =
    d.merged === true && Array.isArray(d.jobs) ? d.jobs : [details];
  const out: Array<{ jobId: string; sessionFile: string; agent?: string }> = [];
  for (const item of rawJobs) {
    if (!item || typeof item !== "object") continue;
    const w = item as Record<string, unknown>;
    if (w.kind !== "subagent" || typeof w.jobId !== "string" || !w.jobId) continue;
    const res = w.result && typeof w.result === "object"
      ? (w.result as Record<string, unknown>)
      : undefined;
    if (!res || typeof res.sessionFile !== "string" || !res.sessionFile) continue;
    out.push({
      jobId: w.jobId,
      sessionFile: res.sessionFile,
      ...(typeof res.agent === "string" && res.agent ? { agent: res.agent } : {}),
    });
  }
  return out;
}

export function summarizeRecords(records: readonly RequestEnergyRecord[]): {
  sessionKwh: number;
  sessionKwhCharged: number;
  sessionJoules: number;
  sessionCarbonG: number;
  sessionCostUsd: number;
  lastWatts?: number;
  requestsMeasured: number;
  requestsTotal: number;
} {
  let sessionKwh = 0;
  let sessionKwhCharged = 0;
  let sessionJoules = 0;
  let sessionCarbonG = 0;
  let sessionCostUsd = 0;
  let lastWatts: number | undefined;
  let requestsMeasured = 0;

  for (const r of records) {
    if (r.measurementAvailable) {
      requestsMeasured++;
      sessionKwh += r.energyKwh;
      sessionJoules += r.energyJoules;
      sessionKwhCharged += r.energyKwhCharged ?? r.energyKwh;
    } else if (r.energyKwhCharged !== undefined) {
      sessionKwhCharged += r.energyKwhCharged;
    }
    if (r.carbonGCo2eq !== undefined) sessionCarbonG += r.carbonGCo2eq;
    if (r.costUsd !== undefined) sessionCostUsd += r.costUsd;
    if (r.avgPowerWatts !== undefined) lastWatts = r.avgPowerWatts;
  }

  return {
    sessionKwh,
    sessionKwhCharged,
    sessionJoules,
    sessionCarbonG,
    sessionCostUsd,
    lastWatts,
    requestsMeasured,
    requestsTotal: records.length,
  };
}

export function parseQuotaResponse(raw: unknown): NeuralwattQuotaSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const balance = (o.balance && typeof o.balance === "object"
    ? o.balance
    : {}) as Record<string, unknown>;
  const limits = (o.limits && typeof o.limits === "object"
    ? o.limits
    : {}) as Record<string, unknown>;
  const sub = (o.subscription && typeof o.subscription === "object"
    ? o.subscription
    : {}) as Record<string, unknown>;
  const free = (o.daily_free_energy && typeof o.daily_free_energy === "object"
    ? o.daily_free_energy
    : {}) as Record<string, unknown>;
  const usage = (o.usage && typeof o.usage === "object"
    ? o.usage
    : {}) as Record<string, unknown>;
  const month = (usage.current_month && typeof usage.current_month === "object"
    ? usage.current_month
    : {}) as Record<string, unknown>;
  const lifetime = (usage.lifetime && typeof usage.lifetime === "object"
    ? usage.lifetime
    : {}) as Record<string, unknown>;

  return {
    creditsRemainingUsd: finiteOrUndefined(balance.credits_remaining_usd),
    totalCreditsUsd: finiteOrUndefined(balance.total_credits_usd),
    accountingMethod: strOrUndefined(balance.accounting_method),
    rateLimitTier: strOrUndefined(limits.rate_limit_tier),
    subscriptionPlan: strOrUndefined(sub.plan),
    subscriptionStatus: strOrUndefined(sub.status),
    subscriptionKwhIncluded: finiteOrUndefined(sub.kwh_included),
    subscriptionKwhUsed: finiteOrUndefined(sub.kwh_used),
    subscriptionKwhRemaining: finiteOrUndefined(sub.kwh_remaining),
    dailyFreeKwhIncluded: finiteOrUndefined(free.kwh_included),
    dailyFreeKwhUsed: finiteOrUndefined(free.kwh_used),
    dailyFreeKwhRemaining: finiteOrUndefined(free.kwh_remaining),
    dailyFreeResetAt: strOrUndefined(free.reset_at),
    dailyFreeModels: Array.isArray(free.model_labels)
      ? free.model_labels.filter((m): m is string => typeof m === "string")
      : undefined,
    monthEnergyKwh: finiteOrUndefined(month.energy_kwh),
    monthCostUsd: finiteOrUndefined(month.cost_usd),
    lifetimeEnergyKwh: finiteOrUndefined(lifetime.energy_kwh),
  };
}

export function parseUsageSummary(raw: unknown): NeuralwattUsageSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const totals = (o.totals && typeof o.totals === "object"
    ? o.totals
    : o) as Record<string, unknown>;
  return {
    energyKwhConsumed:
      finiteOrUndefined(totals.energy_kwh_consumed) ?? finiteOrUndefined(totals.energy_kwh),
    energyKwhCharged: finiteOrUndefined(totals.energy_kwh_charged),
    totalCostUsd: finiteOrUndefined(totals.total_cost_usd),
    accountingMethod: strOrUndefined(totals.accounting_method),
    carbonGCo2eq: finiteOrUndefined(totals.carbon_g_co2eq),
  };
}

export function parseUsageEnergy(raw: unknown): NeuralwattUsageEnergy | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const period = (o.period && typeof o.period === "object"
    ? o.period
    : {}) as Record<string, unknown>;
  const totals = (o.totals && typeof o.totals === "object"
    ? o.totals
    : undefined) as Record<string, unknown> | undefined;
  if (!totals) return null;

  const daily: NeuralwattUsageEnergyBucket[] = [];
  if (Array.isArray(o.daily)) {
    for (const item of o.daily) {
      if (!item || typeof item !== "object") continue;
      const b = item as Record<string, unknown>;
      const date = strOrUndefined(b.date);
      if (!date) continue;
      daily.push({
        date,
        requests: finiteOrUndefined(b.requests) ?? 0,
        requestsWithEnergy: finiteOrUndefined(b.requests_with_energy) ?? 0,
        energyKwh: finiteOrUndefined(b.energy_kwh) ?? 0,
        energyKwhCharged: finiteOrUndefined(b.energy_kwh_charged),
        energyJoules: finiteOrUndefined(b.energy_joules) ?? 0,
        carbonGCo2eq: finiteOrUndefined(b.carbon_g_co2eq),
      });
    }
  }

  return {
    periodStart: strOrUndefined(period.start),
    periodEnd: strOrUndefined(period.end),
    requests: finiteOrUndefined(totals.requests) ?? 0,
    requestsWithEnergy: finiteOrUndefined(totals.requests_with_energy) ?? 0,
    energyKwh: finiteOrUndefined(totals.energy_kwh) ?? 0,
    energyKwhCharged: finiteOrUndefined(totals.energy_kwh_charged),
    energyJoules: finiteOrUndefined(totals.energy_joules) ?? 0,
    carbonGCo2eq: finiteOrUndefined(totals.carbon_g_co2eq),
    daily,
  };
}

export function parseUsageRequests(raw: unknown): NeuralwattUsageRequestRow[] {
  if (!raw) return [];
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).requests)
      ? ((raw as Record<string, unknown>).requests as unknown[])
      : typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).data)
        ? ((raw as Record<string, unknown>).data as unknown[])
        : [];
  return arr.filter((r): r is NeuralwattUsageRequestRow => !!r && typeof r === "object");
}

/** Rate-limited Neuralwatt REST client honoring the 1 req/s customer ceiling
 *  and `Retry-After` on 429s. */
export class NeuralwattApiClient {
  private lastCallAt = 0;
  private backoffUntil = 0;
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly net: PlasmaNetwork,
    opts?: {
      minIntervalMs?: number;
      now?: () => number;
      sleep?: (ms: number) => Promise<void>;
    },
  ) {
    this.minIntervalMs = opts?.minIntervalMs ?? 1150;
    this.now = opts?.now ?? (() => Date.now());
    this.sleep = opts?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async getJson(url: string, apiKey: string): Promise<unknown | null> {
    const t = this.now();
    if (t < this.backoffUntil) return null;
    const waitMs = Math.max(0, this.lastCallAt + this.minIntervalMs - t);
    if (waitMs > 0) await this.sleep(waitMs);
    this.lastCallAt = this.now();

    let resp: Response;
    try {
      resp = await this.net.fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
        },
      });
    } catch {
      return null;
    }

    if (resp.status === 429) {
      const retryAfter = Number(resp.headers.get("retry-after"));
      const delaySec = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 5;
      this.backoffUntil = this.now() + delaySec * 1000;
      return null;
    }
    if (!resp.ok) return null;
    try {
      return (await resp.json()) as unknown;
    } catch {
      return null;
    }
  }
}

export function buildEnergyWidgetData(opts: {
  active: boolean;
  model: string;
  records: readonly RequestEnergyRecord[];
  quota: NeuralwattQuotaSnapshot | null;
  summary: NeuralwattUsageSummary | null;
  usageEnergy?: NeuralwattUsageEnergy | null;
  unit: EnergyUnitMode;
}): PlasmaWidgetData {
  const actions = [
    { id: "refresh", label: "Refresh" },
    { id: "summary", label: "Summary" },
  ];

  if (!opts.active) {
    return {
      status: "idle",
      summary: [{ type: "text", text: "Select a Neuralwatt model to track real-time energy." }],
      actions: [{ id: "refresh", label: "Check" }],
    };
  }

  const agg = summarizeRecords(opts.records);
  const unitLabel = opts.unit === "wh" || (opts.unit === "auto" && agg.sessionKwh < 0.01) ? "Wh" : "kWh";
  const energyDisplay =
    agg.requestsTotal === 0
      ? "0"
      : formatEnergy(agg.sessionKwh, opts.unit).replace(/\s+(k?Wh|mWh)$/i, "");
  const energyUnit =
    agg.requestsTotal === 0
      ? unitLabel
      : (formatEnergy(agg.sessionKwh, opts.unit).match(/(k?Wh|mWh)$/i)?.[1] ?? "kWh");

  const energyHintParts = [
    `${formatJoules(agg.sessionJoules)} · ${agg.requestsMeasured}/${agg.requestsTotal} reqs`,
  ];
  if (agg.sessionKwhCharged > 0 && Math.abs(agg.sessionKwhCharged - agg.sessionKwh) > 1e-9) {
    energyHintParts.push(`charged ${formatEnergy(agg.sessionKwhCharged, opts.unit)}`);
  }

  const summary: WidgetBlock[] = [
    {
      type: "metric",
      label: "Session energy",
      value: energyDisplay,
      unit: energyUnit,
      hint: energyHintParts.join(" · "),
      tone: agg.requestsMeasured > 0 ? "ok" : "default",
    },
    {
      type: "metric",
      label: agg.sessionCostUsd > 0 ? "Session cost" : "Credits",
      value:
        agg.sessionCostUsd > 0
          ? formatUsd(agg.sessionCostUsd)
          : opts.quota?.creditsRemainingUsd !== undefined
            ? formatUsd(opts.quota.creditsRemainingUsd)
            : "—",
      hint:
        opts.quota?.accountingMethod || opts.summary?.accountingMethod
          ? `${opts.quota?.accountingMethod ?? opts.summary?.accountingMethod} billing`
          : opts.model,
    },
  ];

  // Sparkline of recent per-request energy in mWh (readable at small scales).
  const measured = opts.records.filter((r) => r.measurementAvailable).slice(-40);
  if (measured.length >= 2) {
    summary.push({
      type: "sparkline",
      label: "Energy / req (mWh)",
      points: measured.map((r, i) => [r.timestamp + i, Number((r.energyKwh * 1000 * 1000).toFixed(4))]),
      tone: "ok",
    });
  }

  if (opts.quota?.dailyFreeKwhIncluded && opts.quota.dailyFreeKwhIncluded > 0) {
    const used =
      opts.quota.dailyFreeKwhUsed ??
      Math.max(0, opts.quota.dailyFreeKwhIncluded - (opts.quota.dailyFreeKwhRemaining ?? 0));
    const ratio = used / opts.quota.dailyFreeKwhIncluded;
    summary.push({
      type: "meter",
      label: "Daily free kWh",
      value: Number(used.toFixed(4)),
      max: Number(opts.quota.dailyFreeKwhIncluded.toFixed(4)),
      tone: ratio >= 0.85 ? "crit" : ratio >= 0.5 ? "warn" : "ok",
    });
  } else if (opts.quota?.subscriptionKwhIncluded && opts.quota.subscriptionKwhIncluded > 0) {
    const used =
      opts.quota.subscriptionKwhUsed ??
      Math.max(0, opts.quota.subscriptionKwhIncluded - (opts.quota.subscriptionKwhRemaining ?? 0));
    const ratio = used / opts.quota.subscriptionKwhIncluded;
    summary.push({
      type: "meter",
      label: "Plan kWh",
      value: Number(used.toFixed(3)),
      max: Number(opts.quota.subscriptionKwhIncluded.toFixed(3)),
      tone: ratio >= 0.85 ? "crit" : ratio >= 0.5 ? "warn" : "ok",
    });
  }

  const details: WidgetBlock[] = [];
  if (agg.lastWatts !== undefined) {
    details.push({
      type: "metric",
      label: "Last power",
      value: Number(agg.lastWatts.toFixed(1)),
      unit: "W",
    });
  }
  if (agg.sessionCarbonG > 0) {
    details.push({
      type: "metric",
      label: "Session CO₂e",
      value: agg.sessionCarbonG < 1 ? agg.sessionCarbonG.toFixed(3) : agg.sessionCarbonG.toFixed(2),
      unit: "g",
    });
  }
  if (opts.usageEnergy && opts.usageEnergy.energyKwh > 0) {
    details.push({
      type: "metric",
      label: "Today energy",
      value: formatEnergy(opts.usageEnergy.energyKwh, opts.unit),
      hint: [
        `${opts.usageEnergy.requestsWithEnergy}/${opts.usageEnergy.requests} measured`,
        opts.usageEnergy.carbonGCo2eq !== undefined
          ? `${opts.usageEnergy.carbonGCo2eq.toFixed(2)} g CO₂e`
          : undefined,
      ]
        .filter(Boolean)
        .join(" · "),
    });
  }
  if (opts.quota?.monthEnergyKwh !== undefined) {
    details.push({
      type: "metric",
      label: "Month energy",
      value: Number(opts.quota.monthEnergyKwh.toFixed(3)),
      unit: "kWh",
      hint: opts.quota.monthCostUsd !== undefined ? formatUsd(opts.quota.monthCostUsd) : undefined,
    });
  }
  if (opts.quota?.rateLimitTier) {
    const slots = RATE_LIMIT_CONCURRENCY[opts.quota.rateLimitTier.toLowerCase()];
    details.push({
      type: "metric",
      label: "Rate tier",
      value: opts.quota.rateLimitTier,
      hint: slots ? `${slots} concurrent · ${opts.quota.rateLimitTier === "trial" ? "75k" : "1M"} TPM` : undefined,
    });
  }
  if (opts.quota?.dailyFreeModels && opts.quota.dailyFreeModels.length > 0) {
    details.push({
      type: "text",
      text: `Free promo models: ${opts.quota.dailyFreeModels.join(", ")}`,
    });
  }

  const recent = opts.records.slice(-5).reverse();
  if (recent.length > 0) {
    const rows: WidgetListRow[] = recent.map((r, idx) => ({
      id: `req-${r.messageId}-${idx}`,
      primary: r.subagentAgent ? `${r.model} (${r.subagentAgent})` : r.model,
      secondary: [
        r.measurementAvailable ? formatEnergy(r.energyKwh, opts.unit) : "est.",
        r.avgPowerWatts !== undefined ? `${r.avgPowerWatts.toFixed(0)} W` : undefined,
        r.costUsd !== undefined ? formatUsd(r.costUsd) : undefined,
      ]
        .filter(Boolean)
        .join(" · "),
      tone: r.measurementAvailable ? "ok" : "default",
    }));
    details.push({ type: "list", rows });
  }

  return {
    status: agg.requestsTotal > 0 ? "ok" : "idle",
    summary: summary.slice(0, 4),
    ...(details.length > 0 ? { details: details.slice(0, 12) } : {}),
    actions,
  };
}
