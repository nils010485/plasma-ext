import { describe, expect, it } from "vitest";
import {
  buildEnergyWidgetData,
  canQueryOrigin,
  createNeuralwattSseTap,
  extractEnergyFromStreamEvent,
  extractSubagentEnergyRecordsFromJsonl,
  extractSubagentWakeJobs,
  formatEnergy,
  formatJoules,
  isNeuralwattHost,
  isNeuralwattModel,
  type NeuralwattStreamCapture,
  parseQuotaResponse,
  parseSseEnergyComment,
  parseUsageEnergy,
  parseUsageRequests,
  parseUsageSummary,
  recordKey,
  type RequestEnergyRecord,
  summarizeRecords,
} from "./src/neuralwatt-api";

describe("plasma-neuralwatt", () => {
  it("detects Neuralwatt models by baseUrl host or provider fallback", () => {
    expect(
      isNeuralwattModel({ provider: "custom", baseUrl: "https://api.neuralwatt.com/v1" }),
    ).toBe(true);
    expect(
      isNeuralwattModel({ provider: "anthropic-nw", baseUrl: "https://api.neuralwatt.com" }),
    ).toBe(true);
    expect(
      isNeuralwattModel({ provider: "sub", baseUrl: "https://eu.neuralwatt.com/v1" }),
    ).toBe(true);
    expect(isNeuralwattModel({ provider: "neuralwatt_korlabs" })).toBe(true);
    expect(isNeuralwattHost("api.neuralwatt.dev")).toBe(false);
    expect(isNeuralwattModel({ provider: "custom", baseUrl: "https://api.neuralwatt.dev/v1" })).toBe(
      false,
    );
    expect(isNeuralwattModel({ provider: "openai", baseUrl: "https://api.openai.com/v1" })).toBe(
      false,
    );
    expect(isNeuralwattModel({ provider: "neuralwatt", baseUrl: "https://api.openai.com/v1" })).toBe(
      false,
    );
    expect(isNeuralwattModel(null)).toBe(false);
  });

  it("gates network origins strictly by manifest permissions", () => {
    const perms = ["api.neuralwatt.com", "*.neuralwatt.com"];
    expect(canQueryOrigin("https://api.neuralwatt.com", perms)).toBe(true);
    expect(canQueryOrigin("https://eu.neuralwatt.com", perms)).toBe(true);
    expect(canQueryOrigin("https://evil.example.com", perms)).toBe(false);
    expect(canQueryOrigin(null, perms)).toBe(false);
  });

  it("extracts energy from OpenAI, Anthropic and Responses stream chunks", () => {
    const openai = extractEnergyFromStreamEvent({
      id: "chatcmpl-1",
      energy: {
        energy_joules: 5.23,
        energy_kwh: 0.00000145,
        avg_power_watts: 45.2,
        duration_seconds: 0.0183,
        carbon_g_co2eq: 0.0004,
        measurement_available: true,
      },
    });
    expect(openai?.responseId).toBe("chatcmpl-1");
    expect(openai?.energy?.energy_joules).toBe(5.23);
    expect(openai?.energy?.energy_kwh).toBe(0.00000145);
    expect(openai?.energy?.avg_power_watts).toBe(45.2);
    expect(openai?.energy?.measurement_available).toBe(true);

    const anthropic = extractEnergyFromStreamEvent({
      type: "message_delta",
      delta: {
        energy: {
          energy_joules: 3.6,
          measurement_available: true,
        },
      },
    });
    expect(anthropic?.energy?.energy_joules).toBe(3.6);
    expect(anthropic?.energy?.energy_kwh).toBeCloseTo(0.000001, 10);

    const unavailable = extractEnergyFromStreamEvent({
      id: "chatcmpl-2",
      energy: { measurement_available: false },
    });
    expect(unavailable?.energy?.measurement_available).toBe(false);
  });

  it("summarizes session records and formats kWh/Wh/J", () => {
    const records: RequestEnergyRecord[] = [
      {
        messageId: 1,
        model: "glm-5.3",
        provider: "neuralwatt",
        timestamp: 1000,
        energyJoules: 3600,
        energyKwh: 0.001,
        energyKwhCharged: 0.00065,
        avgPowerWatts: 50,
        carbonGCo2eq: 0.25,
        costUsd: 0.0012,
        measurementAvailable: true,
      },
      {
        messageId: 2,
        model: "glm-5.3",
        provider: "neuralwatt",
        timestamp: 2000,
        energyJoules: 1800,
        energyKwh: 0.0005,
        avgPowerWatts: 60,
        costUsd: 0.0008,
        measurementAvailable: true,
      },
    ];
    const agg = summarizeRecords(records);
    expect(agg.sessionKwh).toBeCloseTo(0.0015, 8);
    expect(agg.sessionKwhCharged).toBeCloseTo(0.00115, 8);
    expect(agg.sessionJoules).toBe(5400);
    expect(agg.sessionCarbonG).toBeCloseTo(0.25, 6);
    expect(agg.sessionCostUsd).toBeCloseTo(0.002, 6);
    expect(agg.lastWatts).toBe(60);
    expect(agg.requestsMeasured).toBe(2);

    expect(formatEnergy(0.0015, "kwh")).toBe("0.0015 kWh");
    expect(formatEnergy(0.0015, "auto")).toBe("1.50 Wh");
    expect(formatEnergy(0.0000207, "auto")).toBe("20.7 mWh");
    expect(formatEnergy(0.00000145, "auto")).toBe("1.45 mWh");
    expect(formatEnergy(0, "auto")).toBe("0 Wh");
    expect(formatEnergy(0, "kwh")).toBe("0.0000 kWh");
    expect(formatJoules(5400)).toBe("5.40 kJ");
  });

  it("parses Neuralwatt SSE : energy comments and taps split SSE streams unchanged", async () => {
    const parsed = parseSseEnergyComment(
      ': energy {"energy_joules":74.42,"energy_kwh":0.0000207,"avg_power_watts":324.3,"duration_seconds":0.229,"attribution_method":"prorated","attribution_ratio":1.0}',
    );
    expect(parsed?.energy_joules).toBe(74.42);
    expect(parsed?.energy_kwh).toBe(0.0000207);
    expect(parsed?.avg_power_watts).toBe(324.3);
    expect(parsed?.measurement_available).toBe(true);

    const unavailable = parseSseEnergyComment(': energy {"measurement_available": false}');
    expect(unavailable?.measurement_available).toBe(false);
    expect(parseSseEnergyComment(": keepalive")).toBeNull();

    const ssePayload = [
      'data: {"id":"chatcmpl-nw-1","choices":[{"delta":{"content":"Hello"}}]}\n\n',
      'data: {"id":"chatcmpl-nw-1","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
      ': energy {"energy_joules":74.42,"energy_kwh":0.0000207,"avg_power_watts":324.3,"duration_seconds":0.229,"carbon_g_co2eq":0.009}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    const splitAt = ssePayload.indexOf("energy_kwh");
    const enc = new TextEncoder();
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(ssePayload.slice(0, splitAt)));
        c.enqueue(enc.encode(ssePayload.slice(splitAt)));
        c.close();
      },
    });

    const captures: NeuralwattStreamCapture[] = [];
    const tapped = source.pipeThrough(createNeuralwattSseTap((cap) => captures.push(cap)));
    const forwarded = await new Response(tapped).text();

    expect(forwarded).toBe(ssePayload);
    expect(captures).toHaveLength(1);
    expect(captures[0]?.responseId).toBe("chatcmpl-nw-1");
    expect(captures[0]?.energy?.energy_joules).toBe(74.42);
    expect(captures[0]?.energy?.energy_kwh).toBe(0.0000207);
    expect(captures[0]?.energy?.carbon_g_co2eq).toBe(0.009);
    expect(captures[0]?.energy?.measurement_available).toBe(true);
  });

  it("parses /v1/usage/energy period, totals and daily buckets", () => {
    const parsed = parseUsageEnergy({
      period: { start: "2024-11-01", end: "2024-11-30" },
      totals: {
        requests: 1523,
        requests_with_energy: 1520,
        energy_kwh: 0.0234,
        energy_kwh_charged: 0.0198,
        energy_joules: 84240,
        carbon_g_co2eq: 3.7521,
      },
      daily: [
        {
          date: "2024-11-30",
          requests: 52,
          requests_with_energy: 52,
          energy_kwh: 0.00078,
          energy_kwh_charged: 0.00066,
          energy_joules: 2808,
          carbon_g_co2eq: 0.1248,
        },
      ],
    });
    expect(parsed?.requests).toBe(1523);
    expect(parsed?.requestsWithEnergy).toBe(1520);
    expect(parsed?.energyKwh).toBe(0.0234);
    expect(parsed?.carbonGCo2eq).toBe(3.7521);
    expect(parsed?.daily).toHaveLength(1);
    expect(parsed?.daily[0]?.date).toBe("2024-11-30");
  });

  it("parses quota, usage summary and usage requests", () => {
    const q = parseQuotaResponse({
      balance: { credits_remaining_usd: 32.67, total_credits_usd: 52.34, accounting_method: "energy" },
      limits: { rate_limit_tier: "pro" },
      daily_free_energy: {
        kwh_included: 0.15,
        kwh_used: 0.0421,
        kwh_remaining: 0.1079,
        reset_at: "2026-04-17T00:00:00Z",
        model_labels: ["DeepSeek-V4-Flash"],
      },
    });
    expect(q?.creditsRemainingUsd).toBe(32.67);
    expect(q?.dailyFreeKwhIncluded).toBe(0.15);
    expect(q?.dailyFreeModels).toEqual(["DeepSeek-V4-Flash"]);

    const sum = parseUsageSummary({
      energy_kwh_consumed: 0.5,
      energy_kwh_charged: 0.325,
      total_cost_usd: 0.12,
      accounting_method: "energy",
    });
    expect(sum?.energyKwhCharged).toBe(0.325);
    expect(sum?.totalCostUsd).toBe(0.12);

    const reqs = parseUsageRequests({ requests: [{ id: "r1", energy_kwh: 0.001 }] });
    expect(reqs).toHaveLength(1);
  });

  it("builds valid workspace widget blocks", () => {
    const idle = buildEnergyWidgetData({
      active: false,
      model: "",
      records: [],
      quota: null,
      summary: null,
      unit: "kwh",
    });
    expect(idle.status).toBe("idle");
    expect(idle.summary).toHaveLength(1);

    const active = buildEnergyWidgetData({
      active: true,
      model: "glm-5.3",
      records: [
        {
          messageId: 1,
          model: "glm-5.3",
          provider: "neuralwatt",
          timestamp: 1,
          energyJoules: 3600,
          energyKwh: 0.001,
          avgPowerWatts: 48,
          costUsd: 0.001,
          measurementAvailable: true,
        },
        {
          messageId: 2,
          model: "glm-5.3",
          provider: "neuralwatt",
          timestamp: 2,
          energyJoules: 7200,
          energyKwh: 0.002,
          avgPowerWatts: 52,
          costUsd: 0.002,
          measurementAvailable: true,
        },
      ],
      quota: { dailyFreeKwhIncluded: 0.15, dailyFreeKwhUsed: 0.05, dailyFreeKwhRemaining: 0.1 },
      summary: null,
      unit: "kwh",
    });
    expect(active.status).toBe("ok");
    expect(active.summary.length).toBeLessThanOrEqual(4);
    expect(active.details?.length).toBeGreaterThan(0);
  });

  it("extracts subagent energy records by jobId (ignoring forked parent/prior entries) and wake jobs", () => {
    const jsonl = [
      JSON.stringify({ type: "session", id: "child-session-1" }),
      JSON.stringify({
        type: "custom",
        customType: "plasma-neuralwatt-energy",
        data: { messageId: 100, energyKwh: 0.999, energyJoules: 99999, measurementAvailable: true },
      }),
      JSON.stringify({
        type: "custom",
        customType: "plasma-neuralwatt-energy",
        data: {
          messageId: 200,
          subagentJobId: "job-prev",
          energyKwh: 0.5,
          energyJoules: 1800000,
          measurementAvailable: true,
        },
      }),
      JSON.stringify({
        type: "custom",
        customType: "plasma-neuralwatt-energy",
        data: {
          messageId: 300,
          subagentJobId: "job-cur",
          model: "deepseek-v4-flash",
          provider: "neuralwatt",
          energyKwh: 0.0004,
          energyJoules: 1440,
          energyKwhCharged: 0.0003,
          carbonGCo2eq: 0.05,
          costUsd: 0.0006,
          measurementAvailable: true,
        },
      }),
      JSON.stringify({
        type: "custom",
        customType: "plasma-neuralwatt-energy",
        data: {
          messageId: 300,
          subagentJobId: "job-cur",
          energyKwh: 0.0004,
          energyJoules: 1440,
          measurementAvailable: true,
        },
      }),
    ].join("\n");

    const extracted = extractSubagentEnergyRecordsFromJsonl(jsonl, "job-cur", "researcher");
    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toMatchObject({
      messageId: 300,
      subagentJobId: "job-cur",
      subagentAgent: "researcher",
      energyKwh: 0.0004,
      energyJoules: 1440,
      energyKwhCharged: 0.0003,
      carbonGCo2eq: 0.05,
      costUsd: 0.0006,
      measurementAvailable: true,
    });
    expect(recordKey(extracted[0]!)).toBe("job-cur:300");
    expect(recordKey({ messageId: 300 })).toBe("main:300");

    const parentRec: RequestEnergyRecord = {
      messageId: 300,
      model: "glm-5.3",
      provider: "neuralwatt",
      timestamp: 300,
      energyJoules: 3600,
      energyKwh: 0.001,
      measurementAvailable: true,
    };
    const agg = summarizeRecords([parentRec, ...extracted]);
    expect(agg.requestsMeasured).toBe(2);
    expect(agg.sessionKwh).toBeCloseTo(0.0014, 8);
    expect(agg.sessionJoules).toBe(5040);

    const widget = buildEnergyWidgetData({
      active: true,
      model: "glm-5.3",
      records: [parentRec, ...extracted],
      quota: null,
      summary: null,
      unit: "auto",
    });
    expect(widget.summary[0]?.hint).toContain("charged");
    const listBlock = widget.details?.find((b) => b.type === "list");
    expect(listBlock?.type === "list" && listBlock.rows[0]?.primary).toBe(
      "deepseek-v4-flash (researcher)",
    );

    expect(
      extractSubagentWakeJobs({
        kind: "subagent",
        jobId: "j1",
        result: { agent: "a1", sessionFile: "/tmp/run-0/session.jsonl" },
      }),
    ).toEqual([{ jobId: "j1", sessionFile: "/tmp/run-0/session.jsonl", agent: "a1" }]);

    expect(
      extractSubagentWakeJobs({
        merged: true,
        jobs: [
          { kind: "command", jobId: "c1" },
          {
            kind: "subagent",
            jobId: "j2",
            result: { agent: "a2", sessionFile: "/tmp/run-1/session.jsonl" },
          },
        ],
      }),
    ).toEqual([{ jobId: "j2", sessionFile: "/tmp/run-1/session.jsonl", agent: "a2" }]);
  });
});
