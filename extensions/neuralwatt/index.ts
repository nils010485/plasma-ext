import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createPlasmaInspect,
  createPlasmaNetwork,
  createPlasmaSettings,
  createPlasmaUi,
  createPlasmaWorkspaceWidgets,
  type PlasmaPermissions,
} from "./plasma-ext-sdk";
import {
  buildEnergyWidgetData,
  canQueryOrigin,
  createNeuralwattSseTap,
  type EnergyUnitMode,
  extractEnergyFromStreamEvent,
  extractResponseIdFromStreamData,
  extractSubagentEnergyRecordsFromJsonl,
  extractSubagentWakeJobs,
  formatEnergy,
  formatJoules,
  formatUsd,
  hostOfUrl,
  isNeuralwattHost,
  isNeuralwattModel,
  type ModelLike,
  NeuralwattApiClient,
  type NeuralwattQuotaSnapshot,
  type NeuralwattStreamCapture,
  type NeuralwattUsageEnergy,
  type NeuralwattUsageSummary,
  originOfUrl,
  parseQuotaResponse,
  parseUsageEnergy,
  parseUsageSummary,
  type RawEnergyPayload,
  recordKey,
  type RequestEnergyRecord,
  summarizeRecords,
} from "./src/neuralwatt-api";

const EXT_ID = "neuralwatt";
const WIDGET_ID = "energy";
const CHIP_SLOT = "energy";
const ENTRY_TYPE_ENERGY = "plasma-neuralwatt-energy";
const FETCH_TAP_SYMBOL = Symbol.for("plasma-neuralwatt.fetchTap");

const PERMS: PlasmaPermissions = {
  network: ["api.neuralwatt.com", "*.neuralwatt.com"],
  exec: [],
};

interface PendingStreamCapture {
  responseId?: string;
  energy?: RawEnergyPayload;
  costUsd?: number;
}

interface FetchTapState {
  origFetch: typeof globalThis.fetch;
  wrappedFetch: typeof globalThis.fetch;
  onCapture: ((cap: NeuralwattStreamCapture) => void) | null;
}

function extractRequestUrlAndMethod(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): { url: string; method: string } {
  if (typeof input === "string") {
    return { url: input, method: (init?.method ?? "GET").toUpperCase() };
  }
  if (input instanceof URL) {
    return { url: input.href, method: (init?.method ?? "GET").toUpperCase() };
  }
  return { url: input.url, method: (init?.method ?? input.method ?? "GET").toUpperCase() };
}

function installFetchTap(onCapture: (cap: NeuralwattStreamCapture) => void): () => void {
  const g = globalThis as unknown as Record<symbol, FetchTapState | undefined>;
  let state = g[FETCH_TAP_SYMBOL];

  if (!state && typeof globalThis.fetch === "function") {
    const origFetch = globalThis.fetch.bind(globalThis);
    const wrappedFetch: typeof globalThis.fetch = async (input, init) => {
      const { url, method } = extractRequestUrlAndMethod(input, init);
      const resp = await origFetch(input, init);
      if (method !== "POST" || !resp.ok || !resp.body) return resp;
      if (!isNeuralwattHost(hostOfUrl(url))) return resp;

      const ct = (resp.headers.get("content-type") ?? "").toLowerCase();
      if (ct.includes("text/event-stream")) {
        const tap = createNeuralwattSseTap((cap) => state?.onCapture?.(cap));
        return new Response(resp.body.pipeThrough(tap), {
          status: resp.status,
          statusText: resp.statusText,
          headers: resp.headers,
        });
      }
      if (ct.includes("application/json")) {
        void resp
          .clone()
          .json()
          .then((json) => {
            const extracted = extractEnergyFromStreamEvent(json);
            if (extracted) state?.onCapture?.(extracted);
          })
          .catch(() => {});
      }
      return resp;
    };
    state = { origFetch, wrappedFetch, onCapture };
    g[FETCH_TAP_SYMBOL] = state;
    globalThis.fetch = wrappedFetch;
  } else if (state) {
    state.onCapture = onCapture;
  }

  return () => {
    if (!state) return;
    if (state.onCapture === onCapture) state.onCapture = null;
  };
}

export default function (pi: ExtensionAPI) {
  const settings = createPlasmaSettings(EXT_ID);
  const net = createPlasmaNetwork(EXT_ID, PERMS);
  const client = new NeuralwattApiClient(net);

  const records: RequestEnergyRecord[] = [];
  const seenKeys = new Set<string>();
  const ingestedSubagentJobs = new Set<string>();
  const capturesByResponseId = new Map<string, PendingStreamCapture>();
  let pendingCapture: PendingStreamCapture | null = null;
  let quotaSnap: NeuralwattQuotaSnapshot | null = null;
  let usageSummary: NeuralwattUsageSummary | null = null;
  let usageEnergy: NeuralwattUsageEnergy | null = null;
  let lastAccountSyncAt = 0;
  let lastEnergySyncAt = 0;
  let alertFiredForSession = false;
  let activeModel: ModelLike | undefined;
  let latestCtx: ExtensionContext | null = null;

  function recordStreamCapture(cap: NeuralwattStreamCapture): void {
    if (cap.responseId) {
      const prev = capturesByResponseId.get(cap.responseId);
      const byId: PendingStreamCapture = {
        responseId: cap.responseId,
        energy: cap.energy ?? prev?.energy,
        costUsd: cap.costUsd ?? prev?.costUsd,
      };
      capturesByResponseId.set(cap.responseId, byId);
      if (capturesByResponseId.size > 32) {
        const oldest = capturesByResponseId.keys().next().value;
        if (oldest !== undefined) capturesByResponseId.delete(oldest);
      }
      pendingCapture = byId;
    } else {
      pendingCapture = {
        responseId: pendingCapture?.responseId,
        energy: cap.energy ?? pendingCapture?.energy,
        costUsd: cap.costUsd ?? pendingCapture?.costUsd,
      };
    }
  }

  const offFetchTap = installFetchTap(recordStreamCapture);

  function readDisplayConfig(): {
    showChip: boolean;
    unit: EnergyUnitMode;
    pollAccount: boolean;
    alertKwh: number;
  } {
    const raw = settings.readSettings() ?? {};
    const unitRaw = raw["energy-unit"];
    const unit: EnergyUnitMode =
      unitRaw === "auto" || unitRaw === "wh" || unitRaw === "kwh" ? unitRaw : "auto";
    const alertNum = Number(raw["session-alert-kwh"]);
    return {
      showChip: raw["show-topbar-chip"] !== false,
      unit,
      pollAccount: raw["poll-account-metrics"] !== false,
      alertKwh: Number.isFinite(alertNum) && alertNum > 0 ? alertNum : 0,
    };
  }

  function notifyFn(ctx: ExtensionContext) {
    return (msg: string, level?: "info" | "warning" | "error") =>
      ctx.ui.notify(msg, level ?? "info");
  }

  function emitStateAndWidget(ctx: ExtensionContext | null): void {
    if (!ctx?.hasUI) return;
    const active = isNeuralwattModel(activeModel);
    const cfg = readDisplayConfig();
    const agg = summarizeRecords(records);

    try {
      const ui = createPlasmaUi(EXT_ID, notifyFn(ctx));
      if (active) {
        const noTelemetry = agg.requestsTotal > 0 && agg.requestsMeasured === 0;
        const value = noTelemetry ? "—" : formatEnergy(agg.sessionKwh, cfg.unit).slice(0, 24);
        const hintParts: string[] = [];
        if (noTelemetry) {
          hintParts.push("Hardware energy telemetry unavailable for these requests");
        } else {
          hintParts.push(
            `${formatEnergy(agg.sessionKwh, cfg.unit)} (${formatJoules(agg.sessionJoules)})`,
          );
          if (cfg.unit !== "kwh" && agg.sessionKwh > 0) {
            hintParts.push(formatEnergy(agg.sessionKwh, "kwh"));
          }
          if (agg.sessionKwhCharged > 0 && Math.abs(agg.sessionKwhCharged - agg.sessionKwh) > 1e-9) {
            hintParts.push(`charged ${formatEnergy(agg.sessionKwhCharged, cfg.unit)}`);
          }
          if (agg.sessionCarbonG > 0) hintParts.push(`${agg.sessionCarbonG.toFixed(2)} g CO₂e`);
          if (agg.sessionCostUsd > 0) hintParts.push(`billed ${formatUsd(agg.sessionCostUsd)}`);
        }
        ui.contextSlot({
          slot: "cost",
          label: "CONS.",
          value,
          hint: hintParts.join(" · ").slice(0, 160),
        });
      } else {
        ui.contextSlotRemove("cost");
      }

      if (active && cfg.showChip) {
        const text =
          agg.requestsMeasured > 0 ? formatEnergy(agg.sessionKwh, cfg.unit) : "Neuralwatt";
        ui.chip({
          slot: CHIP_SLOT,
          kind: "text",
          level: "ok",
          label: "Neuralwatt energy",
          text: text.slice(0, 32),
        });
      } else {
        ui.chipRemove(CHIP_SLOT);
      }

      if (
        active &&
        cfg.alertKwh > 0 &&
        !alertFiredForSession &&
        agg.sessionKwh >= cfg.alertKwh
      ) {
        alertFiredForSession = true;
        ui.toast({
          level: "warning",
          text: `Neuralwatt session energy reached ${formatEnergy(agg.sessionKwh, cfg.unit)}`,
        });
      }
    } catch {
      // UI envelope caps never interrupt the turn
    }

    try {
      const widgets = createPlasmaWorkspaceWidgets(EXT_ID, notifyFn(ctx));
      widgets.update(
        WIDGET_ID,
        buildEnergyWidgetData({
          active,
          model: activeModel?.id ?? "",
          records,
          quota: quotaSnap,
          summary: usageSummary,
          usageEnergy,
          unit: cfg.unit,
        }),
      );
    } catch {
      // Widget payload caps never interrupt the turn
    }
  }

  function emitInspectRecord(ctx: ExtensionContext | null, rec: RequestEnergyRecord): void {
    if (!ctx?.hasUI) return;
    const cfg = readDisplayConfig();
    const rowValue = rec.measurementAvailable
      ? formatEnergy(rec.energyKwh, cfg.unit).slice(0, 24)
      : "—";
    const compactValue = rec.measurementAvailable
      ? formatEnergy(rec.energyKwh, cfg.unit).slice(0, 32)
      : undefined;

    const items: Array<{ label: string; value: string; highlight?: boolean }> = [];
    if (rec.measurementAvailable) {
      items.push({
        label: "Energy",
        value: `${formatEnergy(rec.energyKwh, cfg.unit)} (${formatJoules(rec.energyJoules)})`.slice(
          0,
          48,
        ),
        highlight: true,
      });
      if (typeof rec.energyKwhCharged === "number") {
        items.push({
          label: "Charged",
          value: formatEnergy(rec.energyKwhCharged, cfg.unit).slice(0, 48),
        });
      }
      if (typeof rec.avgPowerWatts === "number" && rec.avgPowerWatts > 0) {
        items.push({
          label: "Avg power",
          value: `${rec.avgPowerWatts.toFixed(1)} W`.slice(0, 48),
        });
      }
      if (typeof rec.durationSeconds === "number" && rec.durationSeconds > 0) {
        items.push({
          label: "Duration",
          value: `${rec.durationSeconds.toFixed(2)} s`.slice(0, 48),
        });
      }
      if (typeof rec.carbonGCo2eq === "number" && rec.carbonGCo2eq > 0) {
        items.push({
          label: "Carbon",
          value: `${rec.carbonGCo2eq.toFixed(4)} g CO₂e`.slice(0, 48),
        });
      }
      if (rec.gridId) {
        items.push({ label: "Grid", value: rec.gridId.slice(0, 48) });
      }
      if (rec.attributionMethod) {
        items.push({ label: "Attribution", value: rec.attributionMethod.slice(0, 48) });
      }
    }

    const hasEnergyTotals =
      rec.measurementAvailable || rec.energyKwh > 0 || rec.energyJoules > 0;

    try {
      createPlasmaInspect(EXT_ID, notifyFn(ctx)).record({
        messageId: rec.messageId,
        ...(typeof rec.costUsd === "number" &&
        Number.isFinite(rec.costUsd) &&
        rec.costUsd >= 0
          ? { costUsd: rec.costUsd }
          : {}),
        rowMetric: {
          column: "Energy",
          value: rowValue,
          ...(compactValue ? { compact: compactValue } : {}),
        },
        section: {
          title: "Energy & carbon",
          ...(items.length > 0
            ? { items }
            : { emptyText: "Hardware telemetry unavailable for this request" }),
        },
        ...(hasEnergyTotals
          ? {
              summaryTotals: [
                {
                  id: "energy",
                  label: "Session energy",
                  value: rec.energyKwh,
                  unit: "kWh",
                  secondaryValue: rec.energyJoules,
                  secondaryUnit: "J",
                },
              ],
            }
          : {}),
      });
    } catch {
    }
  }

  async function syncAccountAndReconcile(
    ctx: ExtensionContext,
    opts?: { force?: boolean },
  ): Promise<void> {
    if (!ctx.hasUI) return;
    const cfg = readDisplayConfig();
    if (!cfg.pollAccount && !opts?.force) return;
    if (!isNeuralwattModel(activeModel)) return;
    const origin = originOfUrl(activeModel?.baseUrl) ?? "https://api.neuralwatt.com";
    if (!canQueryOrigin(origin, PERMS.network)) return;

    const now = Date.now();
    if (!opts?.force && now - lastAccountSyncAt < 15_000) return;
    lastAccountSyncAt = now;

    let apiKey: string | undefined;
    try {
      const provider = activeModel?.provider;
      if (provider && ctx.modelRegistry) {
        apiKey = await ctx.modelRegistry.getApiKeyForProvider(provider);
      }
    } catch {
      apiKey = undefined;
    }
    if (!apiKey) return;

    const qJson = await client.getJson(`${origin}/v1/quota`, apiKey);
    const parsedQ = parseQuotaResponse(qJson);
    if (parsedQ) quotaSnap = parsedQ;

    const sumJson = await client.getJson(`${origin}/v1/usage/summary`, apiKey);
    const parsedSum = parseUsageSummary(sumJson);
    if (parsedSum) usageSummary = parsedSum;

    // `/v1/usage/energy` is cached server-side for up to 30 seconds.
    if (opts?.force || now - lastEnergySyncAt >= 30_000) {
      lastEnergySyncAt = now;
      const today = new Date().toISOString().slice(0, 10);
      const energyJson = await client.getJson(
        `${origin}/v1/usage/energy?start_date=${today}&end_date=${today}`,
        apiKey,
      );
      const parsedEnergy = parseUsageEnergy(energyJson);
      if (parsedEnergy) usageEnergy = parsedEnergy;
    }

    emitStateAndWidget(ctx);
  }

  function ingestSubagentSessionFile(
    jobId: string,
    sessionFile: string,
    agent?: string,
    opts?: { persist?: boolean },
  ): number {
    if (!jobId || !sessionFile || ingestedSubagentJobs.has(jobId)) return 0;
    let raw: string;
    try {
      raw = fs.readFileSync(sessionFile, "utf8");
    } catch {
      return 0;
    }
    ingestedSubagentJobs.add(jobId);
    const extracted = extractSubagentEnergyRecordsFromJsonl(raw, jobId, agent);
    let added = 0;
    for (const rec of extracted) {
      const key = recordKey(rec);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      records.push(rec);
      added++;
      if (opts?.persist !== false) {
        try {
          pi.appendEntry(ENTRY_TYPE_ENERGY, rec);
        } catch {
          // Never break completion
        }
      }
    }
    return added;
  }

  function restoreFromSessionBranch(ctx: ExtensionContext): void {
    records.length = 0;
    seenKeys.clear();
    ingestedSubagentJobs.clear();
    pendingCapture = null;
    alertFiredForSession = false;

    const branch = ctx.sessionManager.getBranch();
    for (const entry of branch) {
      if (entry.type !== "custom") continue;
      const customType = (entry as { customType?: string }).customType;
      if (customType !== ENTRY_TYPE_ENERGY) continue;
      const data = (entry as { data?: unknown }).data as RequestEnergyRecord | undefined;
      if (!data || typeof data.messageId !== "number") continue;
      const key = recordKey(data);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      if (data.subagentJobId) ingestedSubagentJobs.add(data.subagentJobId);
      records.push(data);
      if (!data.subagentJobId) {
        emitInspectRecord(ctx, data);
      }
    }

    // Catch-up for subagent wakes in the branch whose energy wasn't yet ingested
    // into the parent session (e.g. if the extension was enabled after the run).
    for (const entry of branch) {
      const msg = (entry as { message?: { role?: string; customType?: string; details?: unknown } }).message;
      const customType = msg?.customType ?? (entry as { customType?: string }).customType;
      const details = msg?.details ?? (entry as { details?: unknown }).details;
      if (customType !== "wait-wake") continue;
      for (const job of extractSubagentWakeJobs(details)) {
        ingestSubagentSessionFile(job.jobId, job.sessionFile, job.agent);
      }
    }
  }

  const offSettings = settings.onSettingsChanged(() => {
    if (!latestCtx) return;
    for (const rec of records) {
      if (!rec.subagentJobId) emitInspectRecord(latestCtx, rec);
    }
    emitStateAndWidget(latestCtx);
  });

  const offSubagentComplete =
    pi.events?.on?.("plasma:subagent_complete", (data) => {
      const payload = (data ?? {}) as {
        jobId?: unknown;
        sessionFile?: unknown;
        agent?: unknown;
      };
      if (typeof payload.jobId !== "string" || typeof payload.sessionFile !== "string") return;
      const added = ingestSubagentSessionFile(
        payload.jobId,
        payload.sessionFile,
        typeof payload.agent === "string" ? payload.agent : undefined,
      );
      if (added > 0 && latestCtx) {
        emitStateAndWidget(latestCtx);
      }
    }) ?? (() => {});

  pi.on("session_start", async (_event, ctx) => {
    latestCtx = ctx;
    activeModel = ctx.model as ModelLike | undefined;
    settings.refresh();
    restoreFromSessionBranch(ctx);
    emitStateAndWidget(ctx);
    void syncAccountAndReconcile(ctx, { force: true });
  });

  pi.on("session_tree", async (_event, ctx) => {
    latestCtx = ctx;
    activeModel = ctx.model as ModelLike | undefined;
    restoreFromSessionBranch(ctx);
    emitStateAndWidget(ctx);
  });

  pi.on("session_shutdown", async () => {
    offSettings();
    offSubagentComplete();
    offFetchTap();
    latestCtx = null;
  });

  pi.on("model_select", (event, ctx) => {
    latestCtx = ctx;
    activeModel = event.model as ModelLike;
    emitStateAndWidget(ctx);
    if (isNeuralwattModel(activeModel)) {
      void syncAccountAndReconcile(ctx, { force: true });
    }
  });

  pi.on("provider_stream_event", (event, ctx) => {
    latestCtx = ctx;
    activeModel = (ctx.model as ModelLike | undefined) ?? activeModel;
    if (!isNeuralwattModel(activeModel)) return;
    const rid = extractResponseIdFromStreamData(event.data);
    const extracted = extractEnergyFromStreamEvent(event.data);
    if (!extracted && !rid) return;
    recordStreamCapture({
      responseId: extracted?.responseId ?? rid,
      energy: extracted?.energy,
      costUsd: extracted?.costUsd,
    });
  });

  pi.on("message_end", (event, ctx) => {
    latestCtx = ctx;
    const msg = event.message as {
      role?: string;
      timestamp?: number;
      provider?: string;
      model?: string;
      responseId?: string;
      usage?: { cost?: { total?: number } };
    };
    if (msg?.role !== "assistant" || typeof msg.timestamp !== "number") return;

    const captureById = msg.responseId ? capturesByResponseId.get(msg.responseId) : undefined;
    if (msg.responseId) capturesByResponseId.delete(msg.responseId);
    const capture = captureById ?? pendingCapture;
    if (!captureById || pendingCapture?.responseId === msg.responseId) {
      pendingCapture = null;
    }

    const currentModel = (ctx.model as ModelLike | undefined) ?? activeModel;
    const isNw =
      isNeuralwattModel(currentModel) ||
      (typeof msg.provider === "string" && msg.provider.toLowerCase().includes("neuralwatt")) ||
      capture?.energy !== undefined;
    if (!isNw) {
      return;
    }

    const energy = capture?.energy;
    const modelCost = msg.usage?.cost?.total;
    const costUsd =
      capture?.costUsd ??
      (typeof modelCost === "number" && modelCost > 0 ? modelCost : undefined);

    const subagentJobId = process.env.PLASMA_SUBAGENT_JOB_ID || undefined;
    const record: RequestEnergyRecord = {
      messageId: msg.timestamp,
      responseId: msg.responseId ?? capture?.responseId,
      model: msg.model ?? currentModel?.id ?? "",
      provider: msg.provider ?? currentModel?.provider ?? "",
      timestamp: msg.timestamp,
      energyJoules: energy?.energy_joules ?? 0,
      energyKwh: energy?.energy_kwh ?? 0,
      energyKwhCharged: energy?.energy_kwh_charged,
      avgPowerWatts: energy?.avg_power_watts,
      durationSeconds: energy?.duration_seconds,
      carbonGCo2eq: energy?.carbon_g_co2eq,
      gridId: energy?.grid_id,
      costUsd,
      measurementAvailable: energy?.measurement_available === true,
      attributionMethod: energy?.attribution_method,
      ...(subagentJobId ? { subagentJobId } : {}),
    };

    const key = recordKey(record);
    const existingIdx = records.findIndex((r) => recordKey(r) === key);
    seenKeys.add(key);
    if (existingIdx >= 0) records[existingIdx] = record;
    else records.push(record);

    try {
      pi.appendEntry(ENTRY_TYPE_ENERGY, record);
    } catch {
      // Never break message completion
    }

    if (!subagentJobId) {
      emitInspectRecord(ctx, record);
    }
    emitStateAndWidget(ctx);
  });

  pi.on("turn_end", (_event, ctx) => {
    latestCtx = ctx;
    if (isNeuralwattModel(activeModel)) {
      void syncAccountAndReconcile(ctx);
    }
  });

  pi.registerCommand("ext_action", {
    description: "Plasma extension-UI return channel (widgets, chips, palette commands)",
    handler: async (args, ctx) => {
      latestCtx = ctx;
      const [target, action = ""] = (args ?? "").trim().split(/\s+/);
      if (target !== EXT_ID) return;

      if (
        action === "cmd:refresh-usage" ||
        action === "widget:energy:refresh" ||
        action === "chip:energy"
      ) {
        await syncAccountAndReconcile(ctx, { force: true });
        if (ctx.hasUI) {
          const cfg = readDisplayConfig();
          const agg = summarizeRecords(records);
          createPlasmaUi(EXT_ID, notifyFn(ctx)).toast({
            level: "info",
            text: `Neuralwatt: ${formatEnergy(agg.sessionKwh, cfg.unit)} (${formatJoules(agg.sessionJoules)})${agg.sessionCostUsd > 0 ? ` · ${formatUsd(agg.sessionCostUsd)}` : ""}`,
          });
        }
        return;
      }

      if (action === "cmd:session-summary" || action === "widget:energy:summary") {
        if (!ctx.hasUI) return;
        const cfg = readDisplayConfig();
        const agg = summarizeRecords(records);
        const parts = [
          `Energy: ${formatEnergy(agg.sessionKwh, cfg.unit)} (${formatJoules(agg.sessionJoules)})`,
        ];
        if (agg.sessionCarbonG > 0) parts.push(`CO₂e: ${agg.sessionCarbonG.toFixed(2)} g`);
        if (agg.sessionCostUsd > 0) parts.push(`Cost: ${formatUsd(agg.sessionCostUsd)}`);
        if (quotaSnap?.creditsRemainingUsd !== undefined) {
          parts.push(`Credits: ${formatUsd(quotaSnap.creditsRemainingUsd)}`);
        }
        createPlasmaUi(EXT_ID, notifyFn(ctx)).toast({
          level: "info",
          text: parts.join(" · "),
        });
      }
    },
  });
}
