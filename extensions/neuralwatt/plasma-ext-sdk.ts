/**
 * plasma-ext-sdk: pi-face SDK for Plasma bundled extensions. VENDORED
 * single-file module (`cp` it): extensions pack per-directory into pi's npm
 * dir, so a sibling import cannot resolve. Wire contract =
 * `src/lib/extension-protocol.ts` (a mismatched payload is dropped SILENTLY).
 * Agent dir = PI_CODING_AGENT_DIR ?? ~/.pi/agent. Activations arrive as the pi
 * command `/ext_action <extId> <actionId>` (toast id, `chip:<slot>`, `cmd:<id>`).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type UiToastLevel = "info" | "success" | "warning" | "error";
export type UiChipLevel = "ok" | "warn" | "crit";
export type UiChipKind = "meter" | "text";
export type UiContextSlotId = "cost";

export interface UiContextSlotOptions {
	slot: UiContextSlotId;
	/** Short uppercase tile label, ≤16 chars (e.g. "CONS."). */
	label: string;
	/** Formatted display value, ≤32 chars (e.g. "0.0014 kWh"). */
	value: string;
	/** Optional tooltip detail, ≤160 chars. */
	hint?: string;
}

export interface UiInspectRowMetric {
	/** Column header label, ≤12 chars (e.g. "kWh"). */
	column: string;
	/** Compact desktop cell text, ≤24 chars. */
	value: string;
	/** Optional compact inline string for mobile rows, ≤32 chars. */
	compact?: string;
}

export interface UiInspectSection {
	/** Section title, ≤48 chars. */
	title: string;
	/** Key/value cells (≤12 items). */
	items?: Array<{ label: string; value: string; highlight?: boolean }>;
	/** Fallback text when measurement is unavailable (≤120 chars). */
	emptyText?: string;
}

export interface UiInspectSummaryTotal {
	/** Kebab-case metric id unique within the extension, ≤32 chars. */
	id: string;
	/** Summary tile label, ≤32 chars. */
	label: string;
	/** Finite numeric contribution for this request. */
	value: number;
	/** Unit suffix, ≤12 chars (e.g. "kWh"). */
	unit?: string;
	secondaryValue?: number;
	secondaryUnit?: string;
}

export interface UiInspectRequestOptions {
	/** Assistant message timestamp (unique InspectRequestRecord id). */
	messageId: number;
	/** Authoritative per-request billed cost (USD), used when model cost is 0. */
	costUsd?: number;
	rowMetric?: UiInspectRowMetric;
	section?: UiInspectSection;
	summaryTotals?: UiInspectSummaryTotal[];
}

/** Toast options: `extId` comes from createPlasmaUi, not the payload. */
export interface UiToastOptions {
	level: UiToastLevel;
	/** ≤280 chars. */
	text: string;
	/** Default 6000, clamped to 1500..60000 by the UI. */
	ttlMs?: number;
	/** ≤3 actions; click returns as `/ext_action <extId> <actionId>`. */
	actions?: Array<{ id: string; label: string }>;
}

/** Chip options: one chip per (extId, slot), replaced on update. */
export interface UiChipOptions {
	/** Kebab-case id, ≤48 chars. */
	slot: string;
	kind: UiChipKind;
	level: UiChipLevel;
	/** Tooltip, ≤24 chars. */
	label?: string;
	/** kind "meter": required together with max, 0 ≤ value. */
	value?: number;
	/** kind "meter": required together with value, max > 0. */
	max?: number;
	/** kind "text": required, ≤32 chars. */
	text?: string;
}

/** Notify surface of pi's ExtensionContext: deliberately minimal so the SDK
 * is testable without a pi runtime. */
export type ExtNotifyFn = (message: string, level?: "info" | "warning" | "error") => void;

/** SDK contract version. A manifest declaring `sdk.minVersion` above a
 * Plasma's own version is refused at install time; the installer also injects
 * this file, so the running copy always matches. Mirrored by the Rust
 * `EXT_SDK_VERSION` (`extensions/ext-sdk-version.test.ts`). */
export const PLASMA_EXT_SDK_VERSION = "1.6.0";

/** ui protocol limits: mirrored by the GUI coercers; kept in sync by
 * `extensions/ext-ui-protocol-parity.test.ts`. */
export const UI_LIMITS = {
	EXT_ID: 64,
	TOAST_TEXT: 280,
	TOAST_ACTIONS: 3,
	TOAST_ACTION_ID: 64,
	TOAST_ACTION_LABEL: 40,
	TTL_DEFAULT: 6000,
	TTL_MIN: 1500,
	TTL_MAX: 60000,
	CHIP_SLOT: 48,
	CHIP_LABEL: 24,
	CHIP_TEXT: 32,
	MAX_CHIPS_PER_EXT: 16,
	CONTEXT_SLOT_LABEL: 16,
	CONTEXT_SLOT_VALUE: 32,
	CONTEXT_SLOT_HINT: 160,
	INSPECT_COL: 12,
	INSPECT_VAL: 24,
	INSPECT_COMPACT: 32,
	INSPECT_SECTION_TITLE: 48,
	INSPECT_SECTION_ITEMS: 12,
	INSPECT_ITEM_LABEL: 32,
	INSPECT_ITEM_VALUE: 64,
	INSPECT_EMPTY_TEXT: 120,
	INSPECT_SUMMARY_TOTALS: 4,
	INSPECT_TOTAL_ID: 32,
	INSPECT_TOTAL_LABEL: 32,
	INSPECT_TOTAL_UNIT: 12,
} as const;

export const UI_ENVELOPE_PREFIX = "__ui_v2:";

function str(v: unknown, max: number, what: string): string {
	if (typeof v !== "string" || v.length === 0 || v.length > max) {
		throw new Error(`plasma-ext-sdk: ${what} must be a non-empty string of ≤${max} chars`);
	}
	return v;
}

function num(v: unknown): number {
	if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("plasma-ext-sdk: expected a finite number");
	return v;
}

/** Wrap a payload in the versioned envelope the GUI dispatches on. The extId
 * lives ONLY here: a payload can never claim another extension's identity. */
function envelope(
	extId: string,
	type:
		| "toast"
		| "chip"
		| "chip.remove"
		| "widget"
		| "widget.remove"
		| "context.slot"
		| "context.slot.remove"
		| "inspect.request",
	payload: Record<string, unknown>,
): string {
	return `${UI_ENVELOPE_PREFIX}${JSON.stringify({ v: 2, extId, type, payload })}`;
}

/** Build the `__ui_v2:` toast notify string. Throws on contract violations
 * (fail fast in the extension instead of a dropped UI update). */
export function buildToastNotify(extId: string, opts: UiToastOptions): string {
	const id = str(extId, UI_LIMITS.EXT_ID, "extId");
	const level = opts?.level;
	if (level !== "info" && level !== "success" && level !== "warning" && level !== "error") {
		throw new Error("plasma-ext-sdk: toast level must be info|success|warning|error");
	}
	const payload: Record<string, unknown> = { level, text: str(opts.text, UI_LIMITS.TOAST_TEXT, "toast text") };
	if (opts.ttlMs !== undefined) payload.ttlMs = num(opts.ttlMs);
	if (opts.actions !== undefined) {
		if (!Array.isArray(opts.actions) || opts.actions.length > UI_LIMITS.TOAST_ACTIONS) {
			throw new Error(`plasma-ext-sdk: toast actions must be an array of ≤${UI_LIMITS.TOAST_ACTIONS} items`);
		}
		payload.actions = opts.actions.map((a) => ({
			id: str(a?.id, UI_LIMITS.TOAST_ACTION_ID, "action id"),
			label: str(a?.label, UI_LIMITS.TOAST_ACTION_LABEL, "action label"),
		}));
	}
	return envelope(id, "toast", payload);
}

export function buildChipNotify(extId: string, opts: UiChipOptions): string {
	const slot = str(opts?.slot, 48, "chip slot");
	if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slot)) {
		throw new Error("plasma-ext-sdk: chip slot must be kebab-case");
	}
	const kind = opts.kind;
	if (kind !== "meter" && kind !== "text") throw new Error("plasma-ext-sdk: chip kind must be meter|text");
	const level = opts.level;
	if (level !== "ok" && level !== "warn" && level !== "crit") {
		throw new Error("plasma-ext-sdk: chip level must be ok|warn|crit");
	}
	const id = str(extId, UI_LIMITS.EXT_ID, "extId");
	const payload: Record<string, unknown> = { slot, kind, level };
	if (opts.label !== undefined) payload.label = str(opts.label, UI_LIMITS.CHIP_LABEL, "chip label");
	if (kind === "meter") {
		const value = num(opts.value);
		const max = num(opts.max);
		if (value < 0) throw new Error("plasma-ext-sdk: meter value must be ≥ 0");
		if (max <= 0) throw new Error("plasma-ext-sdk: meter max must be > 0");
		payload.value = value;
		payload.max = max;
	} else {
		payload.text = str(opts.text, UI_LIMITS.CHIP_TEXT, "chip text");
	}
	return envelope(id, "chip", payload);
}

export function buildChipRemoveNotify(extId: string, slot: string): string {
	return envelope(str(extId, UI_LIMITS.EXT_ID, "extId"), "chip.remove", {
		slot: str(slot, UI_LIMITS.CHIP_SLOT, "chip slot"),
		remove: true,
	});
}

export function buildContextSlotNotify(extId: string, opts: UiContextSlotOptions): string {
	const id = str(extId, UI_LIMITS.EXT_ID, "extId");
	if (opts?.slot !== "cost") {
		throw new Error("plasma-ext-sdk: context slot must be 'cost'");
	}
	const payload: Record<string, unknown> = {
		slot: opts.slot,
		label: str(opts.label, UI_LIMITS.CONTEXT_SLOT_LABEL, "context slot label"),
		value: str(opts.value, UI_LIMITS.CONTEXT_SLOT_VALUE, "context slot value"),
	};
	if (opts.hint !== undefined && opts.hint.length > 0) {
		payload.hint = str(opts.hint, UI_LIMITS.CONTEXT_SLOT_HINT, "context slot hint");
	}
	return envelope(id, "context.slot", payload);
}

export function buildContextSlotRemoveNotify(extId: string, slot: UiContextSlotId): string {
	if (slot !== "cost") {
		throw new Error("plasma-ext-sdk: context slot must be 'cost'");
	}
	return envelope(str(extId, UI_LIMITS.EXT_ID, "extId"), "context.slot.remove", { slot });
}

export function buildInspectRequestNotify(
	extId: string,
	opts: UiInspectRequestOptions,
): string {
	const id = str(extId, UI_LIMITS.EXT_ID, "extId");
	const messageId = num(opts?.messageId);
	const payload: Record<string, unknown> = { messageId };
	if (opts.costUsd !== undefined) {
		const cost = num(opts.costUsd);
		if (cost < 0) throw new Error("plasma-ext-sdk: inspect costUsd must be >= 0");
		payload.costUsd = cost;
	}
	if (opts.rowMetric !== undefined) {
		const rm = opts.rowMetric;
		const rowMetric: Record<string, unknown> = {
			column: str(rm.column, UI_LIMITS.INSPECT_COL, "inspect rowMetric column"),
			value: str(rm.value, UI_LIMITS.INSPECT_VAL, "inspect rowMetric value"),
		};
		if (rm.compact !== undefined) {
			rowMetric.compact = str(rm.compact, UI_LIMITS.INSPECT_COMPACT, "inspect rowMetric compact");
		}
		payload.rowMetric = rowMetric;
	}
	if (opts.section !== undefined) {
		const s = opts.section;
		const section: Record<string, unknown> = {
			title: str(s.title, UI_LIMITS.INSPECT_SECTION_TITLE, "inspect section title"),
		};
		if (s.items !== undefined) {
			if (!Array.isArray(s.items) || s.items.length > UI_LIMITS.INSPECT_SECTION_ITEMS) {
				throw new Error(
					`plasma-ext-sdk: inspect section items must be an array of ≤${UI_LIMITS.INSPECT_SECTION_ITEMS}`,
				);
			}
			section.items = s.items.map((item) => ({
				label: str(item?.label, UI_LIMITS.INSPECT_ITEM_LABEL, "inspect item label"),
				value: str(item?.value, UI_LIMITS.INSPECT_ITEM_VALUE, "inspect item value"),
				...(item?.highlight === true ? { highlight: true } : {}),
			}));
		}
		if (s.emptyText !== undefined) {
			section.emptyText = str(s.emptyText, UI_LIMITS.INSPECT_EMPTY_TEXT, "inspect section emptyText");
		}
		payload.section = section;
	}
	if (opts.summaryTotals !== undefined) {
		if (
			!Array.isArray(opts.summaryTotals) ||
			opts.summaryTotals.length > UI_LIMITS.INSPECT_SUMMARY_TOTALS
		) {
			throw new Error(
				`plasma-ext-sdk: inspect summaryTotals must be an array of ≤${UI_LIMITS.INSPECT_SUMMARY_TOTALS}`,
			);
		}
		payload.summaryTotals = opts.summaryTotals.map((tot) => {
			const totalId = str(tot?.id, UI_LIMITS.INSPECT_TOTAL_ID, "inspect summary id");
			if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(totalId)) {
				throw new Error("plasma-ext-sdk: inspect summary id must be kebab-case");
			}
			const out: Record<string, unknown> = {
				id: totalId,
				label: str(tot?.label, UI_LIMITS.INSPECT_TOTAL_LABEL, "inspect summary label"),
				value: num(tot?.value),
			};
			if (tot.unit !== undefined) {
				out.unit = str(tot.unit, UI_LIMITS.INSPECT_TOTAL_UNIT, "inspect summary unit");
			}
			if (tot.secondaryValue !== undefined) {
				out.secondaryValue = num(tot.secondaryValue);
			}
			if (tot.secondaryUnit !== undefined) {
				out.secondaryUnit = str(
					tot.secondaryUnit,
					UI_LIMITS.INSPECT_TOTAL_UNIT,
					"inspect summary secondaryUnit",
				);
			}
			return out;
		});
	}
	return envelope(id, "inspect.request", payload);
}

export interface PlasmaUi {
	toast(opts: UiToastOptions): void;
	chip(opts: UiChipOptions): void;
	chipRemove(slot: string): void;
	contextSlot(opts: UiContextSlotOptions): void;
	contextSlotRemove(slot: UiContextSlotId): void;
}

/** Bind the UI facade to an extension id and a notify function (usually
 * `(msg, level) => ctx.ui.notify(msg, level ?? "info")`). All failures throw
 * synchronously; a broken payload should be a loud extension bug, not a
 * silently dropped UI update. */
export function createPlasmaUi(extId: string, notify: ExtNotifyFn): PlasmaUi {
	return {
		toast: (opts) => notify(buildToastNotify(extId, opts), "info"),
		chip: (opts) => notify(buildChipNotify(extId, opts), "info"),
		chipRemove: (slot) => notify(buildChipRemoveNotify(extId, slot), "info"),
		contextSlot: (opts) => notify(buildContextSlotNotify(extId, opts), "info"),
		contextSlotRemove: (slot) => notify(buildContextSlotRemoveNotify(extId, slot), "info"),
	};
}

export interface PlasmaInspect {
	record(opts: UiInspectRequestOptions): void;
}

export function createPlasmaInspect(extId: string, notify: ExtNotifyFn): PlasmaInspect {
	return {
		record: (opts) => notify(buildInspectRequestNotify(extId, opts), "info"),
	};
}

// ── Permission helpers (honest posture) ─────────────────────────────
//
// The pi-face is TRUSTED CODE: nothing here sandboxes it, and a Node extension
// can fetch/spawn regardless. These helpers exist so an extension can honour its
// own declared permissions instead of silently exceeding them: defence in
// depth, not isolation. The matching rules are exact ports of the Rust gates
// (`ext_registry::network_allowed` / `quota::exec_allowed`), kept honest by
// `extensions/network-parity.test.ts` over a shared fixture corpus.

/** Does this network permission list allow contacting `host`?
 *
 * Exact entries match verbatim; `*.example.com` matches subdomains at any depth
 * but NEVER the apex; matching is case-insensitive; an empty list allows
 * nothing. (Port of `ext_registry::network_allowed`.) */
export function networkAllowed(network: readonly string[] | undefined, host: string): boolean {
	const target = host.trim().toLowerCase();
	return (network ?? []).some((entry) => {
		const lowered = entry.toLowerCase();
		const suffix = lowered.startsWith("*.") ? lowered.slice(2) : null;
		return suffix !== null ? target.endsWith(`.${suffix}`) : lowered === target;
	});
}

/** Is this binary declared in `permissions.exec`? (Exact match: port of
 * `quota::exec_allowed`.) */
export function execAllowed(exec: readonly string[] | undefined, binary: string): boolean {
	return (exec ?? []).some((entry) => entry === binary);
}

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1", "[::1]"];

/** Permissions as `ext_perms` reports them (resolved from the manifest by
 * Plasma). Pass this instead of re-parsing `plasma-extension.json`. */
export interface PlasmaPermissions {
	network: string[];
	exec: string[];
}

export interface PlasmaNetwork {
	fetch(url: string, init?: RequestInit): Promise<Response>;
}

/** Build a `fetch` bound to the extension's declared network permissions:
 * throws BEFORE the request when the host is not allowed, and refuses plain
 * `http` unless the target is loopback. */
export function createPlasmaNetwork(
	extId: string,
	perms: PlasmaPermissions,
	fetchImpl: typeof fetch = fetch,
): PlasmaNetwork {
	return {
		fetch: async (url, init) => {
			let parsed: URL;
			try {
				parsed = new URL(url);
			} catch {
				throw new Error(`plasma-ext-sdk: invalid URL for ${extId}: ${url}`);
			}
			const host = parsed.hostname;
			if (!networkAllowed(perms.network, host)) {
				throw new Error(
					`plasma-ext-sdk: ${extId} has no network permission for '${host}' (declare it in permissions.network)`,
				);
			}
			const loopback = LOOPBACK_HOSTS.includes(host.toLowerCase());
			if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
				throw new Error(
					`plasma-ext-sdk: ${extId} may only use https (http is allowed on loopback only): ${parsed.protocol}//${host}`,
				);
			}
			return fetchImpl(url, init);
		},
	};
}

export interface PlasmaExecResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

/** Spawns the binary: injectable so tests never fork a process. */
export type PlasmaExecRunner = (binary: string, args: string[]) => Promise<PlasmaExecResult>;

/** Default runner: `node:child_process` imported lazily (the SDK stays free of
 * side-effectful top-level imports, so it can be bundled/checked anywhere). */
const spawnRunner: PlasmaExecRunner = async (binary, args) => {
	// Typed loosely on purpose: the SDK ships without @types/node.
	const cp = (await import("node:child_process")) as unknown as {
		spawn: (
			file: string,
			argv: string[],
			opts: Record<string, unknown>,
		) => {
			stdout?: { on(event: "data", cb: (chunk: unknown) => void): void };
			stderr?: { on(event: "data", cb: (chunk: unknown) => void): void };
			on(event: "error", cb: (err: Error) => void): void;
			on(event: "close", cb: (code: number | null) => void): void;
		};
	};
	return new Promise<PlasmaExecResult>((resolve, reject) => {
		const child = cp.spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
};

export interface PlasmaExec {
	run(binary: string, args: string[]): Promise<PlasmaExecResult>;
}

/** Build a `run` bound to the extension's declared `permissions.exec`: throws
 * BEFORE spawning when the binary is not declared. */
export function createPlasmaExec(
	extId: string,
	perms: PlasmaPermissions,
	runner: PlasmaExecRunner = spawnRunner,
): PlasmaExec {
	return {
		run: async (binary, args) => {
			if (!execAllowed(perms.exec, binary)) {
				throw new Error(
					`plasma-ext-sdk: ${extId} has no exec permission for '${binary}' (declare it in permissions.exec)`,
				);
			}
			return runner(binary, args);
		},
	};
}

// ── Declared services facade (contributes.services) ─────────────────
//
// Plasma does not bind the port; the extension's pi-face does. Announcing the
// state is what puts the endpoint in Settings and (implicitly) a chip in the
// topbar, so an extension can flip it to "down" when its server stops.

export interface PlasmaServiceState {
	status: "up" | "down";
	/** Port actually bound (must be the declared one for the recipes to be true). */
	port: number;
	/** Last ≥4 chars of the service key: NEVER the key itself. */
	keyHint?: string;
}

export function buildServiceNotify(
	extId: string,
	serviceId: string,
	state: PlasmaServiceState,
): string {
	const id = str(extId, UI_LIMITS.EXT_ID, "extId");
	const service = str(serviceId, 48, "serviceId");
	if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(service)) {
		throw new Error("plasma-ext-sdk: serviceId must be kebab-case");
	}
	if (state.status !== "up" && state.status !== "down") {
		throw new Error("plasma-ext-sdk: service status must be up|down");
	}
	const port = num(state.port);
	if (!Number.isInteger(port) || port < 1024 || port > 65535) {
		throw new Error("plasma-ext-sdk: service port must be an integer in 1024..=65535");
	}
	if (state.keyHint !== undefined && (state.keyHint.length === 0 || state.keyHint.length > 8)) {
		throw new Error("plasma-ext-sdk: keyHint must be a 1..=8 char fingerprint");
	}
	const payload: Record<string, unknown> = {
		extId: id,
		serviceId: service,
		status: state.status,
		port,
		startedAt: Date.now(),
	};
	if (state.keyHint !== undefined) payload.keyHint = state.keyHint;
	return `__ui_service:${JSON.stringify(payload)}`;
}

export interface PlasmaServices {
	announce(serviceId: string, state: PlasmaServiceState): void;
}

export function createPlasmaServices(extId: string, notify: ExtNotifyFn): PlasmaServices {
	return {
		announce: (serviceId, state) => notify(buildServiceNotify(extId, serviceId, state), "info"),
	};
}

/** Panel payload caps: mirrored by the GUI coercer (`PANEL_LIMITS`). */
export const PANEL_LIMITS = {
	PANEL_ID: 48,
	MAX_ROWS: 200,
	MAX_POINTS: 240,
	MAX_CELLS: 32,
	MAX_CELL_CHARS: 200,
	MAX_PAYLOAD_BYTES: 64 * 1024,
} as const;

/** Content of one panel push: `rows` for table/list panels, `points`
 * (`[epochMs, value]`) for series panels; never both. */
export interface PlasmaPanelData {
	rows?: Array<Record<string, string | number | boolean | null>>;
	points?: Array<[number, number]>;
}

/** Build the `__ui_panel:{json}` notify string. Throws on contract violations
 * (the GUI would drop the push and report it). */
export function buildPanelNotify(extId: string, panelId: string, data: PlasmaPanelData): string {
	const id = str(extId, UI_LIMITS.EXT_ID, "extId");
	const panel = str(panelId, PANEL_LIMITS.PANEL_ID, "panelId");
	if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(panel)) {
		throw new Error("plasma-ext-sdk: panelId must be kebab-case");
	}
	if (data.rows !== undefined && data.points !== undefined) {
		throw new Error("plasma-ext-sdk: a panel push carries rows OR points, never both");
	}
	const payload: Record<string, unknown> = { extId: id, panelId: panel, updatedAt: Date.now() };
	if (data.rows !== undefined) {
		if (!Array.isArray(data.rows) || data.rows.length > PANEL_LIMITS.MAX_ROWS) {
			throw new Error(`plasma-ext-sdk: panel rows must be an array of ≤${PANEL_LIMITS.MAX_ROWS} rows`);
		}
		payload.rows = data.rows;
	} else if (data.points !== undefined) {
		if (!Array.isArray(data.points) || data.points.length > PANEL_LIMITS.MAX_POINTS) {
			throw new Error(`plasma-ext-sdk: panel points must be an array of ≤${PANEL_LIMITS.MAX_POINTS} pairs`);
		}
		for (const point of data.points) {
			if (!Array.isArray(point) || point.length !== 2) {
				throw new Error("plasma-ext-sdk: each point must be a [timestamp, value] pair");
			}
			num(point[0]);
			num(point[1]);
		}
		payload.points = data.points;
	} else {
		throw new Error("plasma-ext-sdk: a panel push needs rows or points");
	}
	const message = `__ui_panel:${JSON.stringify(payload)}`;
	if (message.length > PANEL_LIMITS.MAX_PAYLOAD_BYTES) {
		throw new Error(
			`plasma-ext-sdk: panel payload is ${message.length} bytes, over the ${PANEL_LIMITS.MAX_PAYLOAD_BYTES} byte cap`,
		);
	}
	return message;
}

export interface PlasmaPanels {
	/** Push the whole content of one declared panel (last push wins). */
	update(panelId: string, data: PlasmaPanelData): void;
}

export function createPlasmaPanels(extId: string, notify: ExtNotifyFn): PlasmaPanels {
	return {
		update: (panelId, data) => notify(buildPanelNotify(extId, panelId, data), "info"),
	};
}

// ── Workspace widget facade (contributes.workspaceWidgets) ─────────
//
// Widget content is a STRICT JSON vocabulary (metric / text / meter /
// sparkline / list blocks): the app renders it with its own cards and
// motion, so no HTML, Markdown, URL or code ever reaches a renderer. Every
// builder validates the whole tree BEFORE emitting — unknown keys included —
// so a typo fails loud here instead of rendering half a card.

/** Widget payload caps: mirrored by the GUI coercer (`WIDGET_LIMITS`). */
export const WIDGET_LIMITS = {
	EXT_ID: 64,
	WIDGET_ID: 48,
	SUMMARY_BLOCKS: 4,
	DETAIL_BLOCKS: 12,
	LIST_ROWS: 10,
	SPARKLINE_POINTS: 60,
	ACTIONS: 3,
	ACTION_ID: 48,
	ACTION_LABEL: 40,
	METRIC_LABEL: 64,
	METRIC_VALUE: 200,
	METRIC_UNIT: 16,
	METRIC_HINT: 120,
	TEXT: 500,
	METER_LABEL: 64,
	SPARKLINE_LABEL: 64,
	ROW_ID: 48,
	ROW_PRIMARY: 120,
	ROW_SECONDARY: 240,
	MAX_PAYLOAD_BYTES: 32 * 1024,
} as const;

export type WidgetTone = "default" | "ok" | "warn" | "crit";
export type WidgetStatus = "idle" | "ok" | "warn" | "crit" | "loading";

export interface WidgetListRow {
	/** Kebab-case, ≤48: the row's key and its action key. */
	id: string;
	primary: string;
	secondary?: string;
	tone?: WidgetTone;
	/** Kebab-case, ≤48; clicking the row returns
	 *  `/ext_action <extId> widget:<widgetId>:<actionId>:<rowId>`. */
	actionId?: string;
}

export type WidgetBlock =
	| {
			type: "metric";
			label: string;
			value: string | number;
			unit?: string;
			hint?: string;
			tone?: WidgetTone;
	  }
	| { type: "text"; text: string; tone?: WidgetTone }
	| { type: "meter"; label: string; value: number; max: number; tone?: WidgetTone }
	| { type: "sparkline"; label?: string; points: Array<[number, number]>; tone?: WidgetTone }
	| { type: "list"; rows: WidgetListRow[] };

/** Whole-state push (`update`): the last one wins, there is no diffing. */
export interface PlasmaWidgetData {
	status?: WidgetStatus;
	/** 1..=4 blocks, always visible. */
	summary: WidgetBlock[];
	/** 1..=12 blocks behind the chevron; absent = no chevron. */
	details?: WidgetBlock[];
	/** ≤3 root buttons; a click returns
	 *  `/ext_action <extId> widget:<widgetId>:<actionId>`. */
	actions?: Array<{ id: string; label: string }>;
}

const WIDGET_KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const WIDGET_TONES = ["default", "ok", "warn", "crit"] as const;
const WIDGET_STATUSES = ["idle", "ok", "warn", "crit", "loading"] as const;
const BLOCK_KEYS: Record<string, readonly string[]> = {
	metric: ["type", "label", "value", "unit", "hint", "tone"],
	text: ["type", "text", "tone"],
	meter: ["type", "label", "value", "max", "tone"],
	sparkline: ["type", "label", "points", "tone"],
	list: ["type", "rows"],
};
const ROW_KEYS = ["id", "primary", "secondary", "tone", "actionId"];
const ACTION_KEYS = ["id", "label"];
const PAYLOAD_KEYS = ["status", "summary", "details", "actions"];

function widgetKebab(v: unknown, max: number, what: string): string {
	const value = str(v, max, what);
	if (!WIDGET_KEBAB.test(value)) throw new Error(`plasma-ext-sdk: ${what} must be kebab-case`);
	return value;
}

function widgetEnum<T extends string>(v: unknown, allowed: readonly T[], what: string): T {
	if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) {
		throw new Error(`plasma-ext-sdk: ${what} must be ${allowed.join("|")}`);
	}
	return v as T;
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], what: string): void {
	for (const key of Object.keys(obj)) {
		if (!allowed.includes(key)) {
			throw new Error(`plasma-ext-sdk: unknown ${what} field '${key}'`);
		}
	}
}

function optionalText(obj: Record<string, unknown>, key: string, max: number, what: string): void {
	if (obj[key] !== undefined) str(obj[key], max, `${what} ${key}`);
}

function validateRow(row: unknown, index: number): void {
	const what = `list row ${index}`;
	if (!row || typeof row !== "object" || Array.isArray(row)) {
		throw new Error(`plasma-ext-sdk: ${what} must be an object`);
	}
	const record = row as Record<string, unknown>;
	rejectUnknownKeys(record, ROW_KEYS, what);
	widgetKebab(record.id, WIDGET_LIMITS.ROW_ID, `${what} id`);
	str(record.primary, WIDGET_LIMITS.ROW_PRIMARY, `${what} primary`);
	optionalText(record, "secondary", WIDGET_LIMITS.ROW_SECONDARY, what);
	if (record.actionId !== undefined) {
		widgetKebab(record.actionId, WIDGET_LIMITS.ACTION_ID, `${what} actionId`);
	}
	if (record.tone !== undefined) widgetEnum(record.tone, WIDGET_TONES, `${what} tone`);
}

function validateBlock(block: unknown, index: number, where: string): void {
	const what = `${where} block ${index}`;
	if (!block || typeof block !== "object" || Array.isArray(block)) {
		throw new Error(`plasma-ext-sdk: ${what} must be an object`);
	}
	const record = block as Record<string, unknown>;
	const type = record.type;
	if (typeof type !== "string" || !(type in BLOCK_KEYS)) {
		throw new Error(`plasma-ext-sdk: ${what} type must be metric|text|meter|sparkline|list`);
	}
	rejectUnknownKeys(record, BLOCK_KEYS[type], what);
	if (record.tone !== undefined) widgetEnum(record.tone, WIDGET_TONES, `${what} tone`);
	switch (type) {
		case "metric": {
			str(record.label, WIDGET_LIMITS.METRIC_LABEL, `${what} label`);
			const value = record.value;
			if (typeof value === "number") {
				if (!Number.isFinite(value)) throw new Error(`plasma-ext-sdk: ${what} value must be finite`);
			} else if (typeof value === "string") {
				if (value.length > WIDGET_LIMITS.METRIC_VALUE) {
					throw new Error(`plasma-ext-sdk: ${what} value must be ≤${WIDGET_LIMITS.METRIC_VALUE} chars`);
				}
			} else {
				throw new Error(`plasma-ext-sdk: ${what} value must be a string or a finite number`);
			}
			optionalText(record, "unit", WIDGET_LIMITS.METRIC_UNIT, what);
			optionalText(record, "hint", WIDGET_LIMITS.METRIC_HINT, what);
			break;
		}
		case "text":
			str(record.text, WIDGET_LIMITS.TEXT, `${what} text`);
			break;
		case "meter": {
			str(record.label, WIDGET_LIMITS.METER_LABEL, `${what} label`);
			const value = num(record.value);
			const max = num(record.max);
			if (value < 0) throw new Error(`plasma-ext-sdk: ${what} value must be >= 0`);
			if (max <= 0) throw new Error(`plasma-ext-sdk: ${what} max must be > 0`);
			break;
		}
		case "sparkline": {
			optionalText(record, "label", WIDGET_LIMITS.SPARKLINE_LABEL, what);
			const points = record.points;
			if (
				!Array.isArray(points) ||
				points.length === 0 ||
				points.length > WIDGET_LIMITS.SPARKLINE_POINTS
			) {
				throw new Error(
					`plasma-ext-sdk: ${what} points must be an array of 1..=${WIDGET_LIMITS.SPARKLINE_POINTS} pairs`,
				);
			}
			for (const point of points) {
				if (!Array.isArray(point) || point.length !== 2) {
					throw new Error(`plasma-ext-sdk: ${what} points must be [timestamp, value] pairs`);
				}
				num(point[0]);
				num(point[1]);
			}
			break;
		}
		case "list": {
			const rows = record.rows;
			if (!Array.isArray(rows) || rows.length === 0 || rows.length > WIDGET_LIMITS.LIST_ROWS) {
				throw new Error(
					`plasma-ext-sdk: ${what} rows must be an array of 1..=${WIDGET_LIMITS.LIST_ROWS} rows`,
				);
			}
			rows.forEach((row, rowIndex) => validateRow(row, rowIndex));
			break;
		}
	}
}

function validateBlocks(blocks: unknown, min: number, max: number, what: string): void {
	if (!Array.isArray(blocks) || blocks.length < min || blocks.length > max) {
		throw new Error(`plasma-ext-sdk: ${what} must be an array of ${min}..=${max} blocks`);
	}
	blocks.forEach((block, index) => validateBlock(block, index, what));
}

/** Build the `__ui_v2:` `widget` notify (whole-state push). Throws on any
 *  contract violation, unknown keys included. */
export function buildWidgetNotify(extId: string, widgetId: string, data: PlasmaWidgetData): string {
	const id = str(extId, WIDGET_LIMITS.EXT_ID, "extId");
	const widget = widgetKebab(widgetId, WIDGET_LIMITS.WIDGET_ID, "widgetId");
	if (!data || typeof data !== "object" || Array.isArray(data)) {
		throw new Error("plasma-ext-sdk: widget data must be an object");
	}
	const input = data as unknown as Record<string, unknown>;
	rejectUnknownKeys(input, PAYLOAD_KEYS, "widget");
	if (input.status !== undefined) widgetEnum(input.status, WIDGET_STATUSES, "widget status");
	validateBlocks(input.summary, 1, WIDGET_LIMITS.SUMMARY_BLOCKS, "summary");
	if (input.details !== undefined) {
		validateBlocks(input.details, 1, WIDGET_LIMITS.DETAIL_BLOCKS, "details");
	}
	if (input.actions !== undefined) {
		const actions = input.actions;
		if (!Array.isArray(actions) || actions.length === 0 || actions.length > WIDGET_LIMITS.ACTIONS) {
			throw new Error(
				`plasma-ext-sdk: widget actions must be an array of 1..=${WIDGET_LIMITS.ACTIONS} actions`,
			);
		}
		for (const [index, action] of actions.entries()) {
			const what = `action ${index}`;
			if (!action || typeof action !== "object" || Array.isArray(action)) {
				throw new Error(`plasma-ext-sdk: ${what} must be an object`);
			}
			const record = action as Record<string, unknown>;
			rejectUnknownKeys(record, ACTION_KEYS, what);
			widgetKebab(record.id, WIDGET_LIMITS.ACTION_ID, `${what} id`);
			str(record.label, WIDGET_LIMITS.ACTION_LABEL, `${what} label`);
		}
	}
	const payload: Record<string, unknown> = { widgetId: widget, updatedAt: Date.now() };
	for (const key of PAYLOAD_KEYS) {
		if (input[key] !== undefined) payload[key] = input[key];
	}
	if (Buffer.byteLength(JSON.stringify(payload), "utf8") > WIDGET_LIMITS.MAX_PAYLOAD_BYTES) {
		throw new Error(
			`plasma-ext-sdk: widget payload is over the ${WIDGET_LIMITS.MAX_PAYLOAD_BYTES} byte cap`,
		);
	}
	return envelope(id, "widget", payload);
}

/** Build the `__ui_v2:` `widget.remove` notify: clears the pushed data only
 *  (the declaration and the user's pin survive). Idempotent. */
export function buildWidgetRemoveNotify(extId: string, widgetId: string): string {
	return envelope(str(extId, WIDGET_LIMITS.EXT_ID, "extId"), "widget.remove", {
		widgetId: widgetKebab(widgetId, WIDGET_LIMITS.WIDGET_ID, "widgetId"),
	});
}

export interface PlasmaWorkspaceWidgets {
	/** Push the whole widget state (the last push wins). */
	update(widgetId: string, data: PlasmaWidgetData): void;
	/** Clear the pushed data; the user's pin survives. */
	remove(widgetId: string): void;
}

export function createPlasmaWorkspaceWidgets(
	extId: string,
	notify: ExtNotifyFn,
): PlasmaWorkspaceWidgets {
	return {
		update: (widgetId, data) => notify(buildWidgetNotify(extId, widgetId, data), "info"),
		remove: (widgetId) => notify(buildWidgetRemoveNotify(extId, widgetId), "info"),
	};
}

// ── Settings facade (contributes.settingsSections) ─────────────────
//
// The Plasma UI persists an extension's declarative settings at
// `<agentDir>/ext-settings/<extId>.json` (shape `{ "values": { itemId: value } }`,
// schema-validated + owner-only on the Plasma side). The agent dir resolves
// the same way for the desktop app and plasmd on one machine
// (PI_CODING_AGENT_DIR is set by both hosts to <data>/plasma/pi-agent), so the
// pi face reads its OWN settings file directly with node:fs; no ctx API,
// works from any cwd. Secrets come back in PLAINTEXT (the file is the
// extension's own storage); never log them.

/** Injectable seams of [`createPlasmaSettings`]: tests pass fakes, the
 * defaults hit the real filesystem. */
export interface PlasmaSettingsOptions {
	/** Overrides the resolved agent dir (PI_CODING_AGENT_DIR ?? ~/.pi/agent). */
	agentDir?: string;
	/** Revision polling interval of `onSettingsChanged` (default 1000 ms). */
	pollMs?: number;
	/** UTF-8 file reader; must throw when the file is missing. */
	readFile?: (filePath: string) => string;
	/** mtime probe in ms epoch, or null when the file is missing. */
	statMtimeMs?: (filePath: string) => number | null;
}

export type PlasmaSettingsListener = (
	prev: Record<string, unknown> | null,
	next: Record<string, unknown> | null,
) => void;

export interface PlasmaSettings {
	/** Current values (the `values` object of the settings file), or null when
	 * no file exists yet / the file is corrupt (treat as "all defaults"). */
	readSettings(): Record<string, unknown> | null;
	/** Register a change callback. pi extensions have NO fs watcher, so
	 * changes are detected by polling `<extId>.rev` (written by Plasma after
	 * every save; mtime of the JSON is the fallback for older Plasma builds),
	 * default every second, running only while at least one callback is
	 * registered, plus [`PlasmaSettings.refresh`]. Call it from `session_start`
	 * to catch changes made while the session was closed. Several changes
	 * between two probes arrive as ONE callback carrying the first `prev` and
	 * the last `next`. Returns an unsubscribe function. */
	onSettingsChanged(cb: PlasmaSettingsListener): () => void;
	refresh(): void;
}

/** Resolve the pi agent dir the same way pi does: env first (both Plasma
 * hosts set it), fallback to the default pi location. */
function resolveAgentDir(env: Record<string, string | undefined> = process.env): string {
	return env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
}

export function createPlasmaSettings(extId: string, opts: PlasmaSettingsOptions = {}): PlasmaSettings {
	if (!/^[a-z0-9][a-z0-9-]*$/.test(extId)) {
		throw new Error("plasma-ext-sdk: extId must be kebab-case");
	}
	const readFile = opts.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
	const statMtimeMs = opts.statMtimeMs ?? ((p: string) => {
		try {
			return fs.statSync(p).mtimeMs;
		} catch {
			return null;
		}
	});
	const pollMs = opts.pollMs ?? 1000;
	const settingsDir = () => path.join(opts.agentDir ?? resolveAgentDir(), "ext-settings");
	const filePath = () => path.join(settingsDir(), `${extId}.json`);
	const revisionPath = () => path.join(settingsDir(), `${extId}.rev`);

	const listeners = new Set<PlasmaSettingsListener>();
	let timer: ReturnType<typeof setInterval> | null = null;
	let lastStamp: string | number | null | undefined;
	let lastValues: Record<string, unknown> | null = null;

	/** Cheap change probe: the revision file Plasma bumps after every save,
	 * falling back to the JSON's mtime on Plasma builds that predate it. */
	const stamp = (): string | number | null => {
		try {
			return readFile(revisionPath()).trim();
		} catch {
			return statMtimeMs(filePath());
		}
	};

	const probe = (): void => {
		const current = stamp();
		if (lastStamp === undefined) {
			lastStamp = current;
			return;
		}
		if (current === lastStamp) return;
		lastStamp = current;
		// One callback per probe: N writes between two polls collapse into a
		// single (prev, next) pair.
		const next = readValues();
		const prev = lastValues;
		lastValues = next;
		for (const cb of listeners) cb(prev, next);
	};

	const stopTimer = (): void => {
		if (timer !== null) {
			clearInterval(timer);
			timer = null;
		}
	};

	const readValues = (): Record<string, unknown> | null => {
		let raw: string;
		try {
			raw = readFile(filePath());
		} catch {
			return null;
		}
		try {
			const parsed = JSON.parse(raw) as { values?: unknown };
			const values =
				parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.values : undefined;
			return values && typeof values === "object" && !Array.isArray(values)
				? (values as Record<string, unknown>)
				: null;
		} catch {
			return null;
		}
	};

	return {
		readSettings: readValues,
		onSettingsChanged(cb: PlasmaSettingsListener): () => void {
			listeners.add(cb);
			if (timer === null) {
				lastStamp = stamp();
				lastValues = readValues();
				timer = setInterval(probe, pollMs);
				timer.unref?.();
			}
			return () => {
				listeners.delete(cb);
				if (listeners.size === 0) stopTimer();
			};
		},
		refresh(): void {
			probe();
		},
	};
}

// Context facade (cwd / session / git / model / permission mode). All of it is
// knowable without new plumbing: cwd = process.cwd() (pi runs per-session);
// agentDir = PI_CODING_AGENT_DIR ?? ~/.pi/agent; session + model come from ctx
// (bind the sessionManager thunks at session_start); gitBranch = pure fs walk up
// reading .git/HEAD (symbolic ref → name, detached → "HEAD", none → null).
// permissionMode / autonomyMode are NOT on ctx: the same read-only fallback chain
// plasma-permissions uses — live registry (__plasmaPermissionModes /
// __plasmaAutonomyModes), then the per-session file, then the agentDir mirror.

export interface PlasmaContextModel {
	id: string;
	name: string | null;
	provider: string | null;
}

/** Everything `createPlasmaContext().get()` can know right now. Fields are
 * null-tolerant by design: the SDK never fakes a value it cannot source. */
export interface PlasmaContextInfo {
	cwd: string;
	agentDir: string;
	/** Absolute path of the session JSONL, or null before session_start /
	 * in contexts with no session manager. */
	sessionFile: string | null;
	/** Session id: pi's `ctx.sessionManager.getSessionId()`, else the
	 * sessionFile basename without extension; null when neither exists. */
	sessionId: string | null;
	/** Current git branch (symbolic HEAD). "HEAD" when detached, null
	 * outside a repo or when .git/HEAD is unreadable. */
	gitBranch: string | null;
	model: PlasmaContextModel | null;
	/** plasma-permissions mode "yolo" | "interactive" | "readonly": resolved
	 * from the live registry / per-session file / mirrored default (see above),
	 * or null when none of these sources is present. The legacy "ask" is read
	 * as "readonly". */
	permissionMode: string | null;
	/** plasma autonomy mode "human" | "auto": resolved from the live registry /
	 * per-session `.autonomy.json` / mirrored default (same chain as
	 * permissionMode), or null when no source is present. */
	autonomyMode: string | null;
}

/** Injectable seams of [`createPlasmaContext`]: tests pass fakes; the
 * defaults hit process.cwd() / process.env / the real filesystem. */
export interface PlasmaContextOptions {
	/** cwd thunk (default `() => process.cwd()`). */
	cwd?: () => string;
	/** Overrides the resolved agent dir (PI_CODING_AGENT_DIR ?? ~/.pi/agent). */
	agentDir?: string;
	/** Env map for the agent-dir resolution (default `process.env`). */
	env?: Record<string, string | undefined>;
	/** Session file thunk: bind at session_start:
	 * `() => ctx.sessionManager?.getSessionFile?.() ?? null`. Default: null. */
	getSessionFile?: () => string | null;
	/** Session id thunk: bind at session_start:
	 * `() => ctx.sessionManager?.getSessionId?.() ?? null`. Default: derived
	 * from the sessionFile basename. */
	getSessionId?: () => string | null;
	/** Model thunk. Bind `() => ctx.model`. Default: null (no model info). */
	getModel?: () => { id?: string; name?: string; provider?: string } | null | undefined;
	/** UTF-8 file reader returning null when missing/unreadable, used for
	 * git resolution and the permission-mode fallbacks. */
	readFileOrNull?: (filePath: string) => string | null;
	/** Path existence probe (used to find the repo root `.git`). */
	pathExists?: (filePath: string) => boolean;
}

export interface PlasmaContext {
	/** Snapshot of everything knowable right now. Cheap: re-read on every
	 * call, so mid-session changes (model switch, branch checkout) are seen. */
	get(): PlasmaContextInfo;
}

const PERMISSION_MODES: ReadonlySet<string> = new Set(["yolo", "interactive", "readonly"]);
const PERMISSION_MODE_REGISTRY_KEY = "__plasmaPermissionModes";
const DEFAULT_PERMISSION_MODE_FILE = ".plasma-permission-mode.json";
const AUTONOMY_MODES: ReadonlySet<string> = new Set(["human", "auto"]);
const AUTONOMY_REGISTRY_KEY = "__plasmaAutonomyModes";
const DEFAULT_AUTONOMY_MODE_FILE = ".plasma-autonomy-mode.json";

/** Resolve the current git branch from a cwd by walking up to the repo root
 * and reading `.git/HEAD` (pure fs). Exported for tests.
 *
 * - symbolic HEAD `ref: refs/heads/<name>` → `<name>` (the branch name is
 *   read straight from HEAD; the ref target sha is not needed);
 * - detached HEAD (raw sha) → `"HEAD"`;
 * - `.git` as a FILE (worktrees/submodules: `gitdir: <path>`) → HEAD is read
 *   from the pointed git dir, relative paths resolve against the worktree;
 * - no repo up to the filesystem root, or an existing repo whose HEAD cannot
 *   be read → null. */
export function resolveGitBranch(
	cwd: string,
	readFileOrNull: (filePath: string) => string | null,
	pathExists: (filePath: string) => boolean,
): string | null {
	let dir = path.resolve(cwd);
	for (;;) {
		const gitPath = path.join(dir, ".git");
		if (pathExists(gitPath)) {
			let head = readFileOrNull(path.join(gitPath, "HEAD"));
			if (head === null) {
				// `.git` may be a worktree/submodule pointer file.
				const pointer = readFileOrNull(gitPath);
				const m = pointer ? /^gitdir:\s*(.+)$/m.exec(pointer) : null;
				if (m) head = readFileOrNull(path.join(path.resolve(dir, m[1].trim()), "HEAD"));
			}
			const trimmed = head?.trim();
			if (!trimmed) return null;
			const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(trimmed);
			return ref ? ref[1].trim() : "HEAD";
		}
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/** Persisted data is untrusted; `"ask"` is the legacy spelling of
 * `"readonly"`, normalized at every read boundary. */
function normalizePermissionMode(value: unknown): string | null {
	if (typeof value !== "string") return null;
	if (PERMISSION_MODES.has(value)) return value;
	return value === "ask" ? "readonly" : null;
}

function parseModeFile(raw: string | null, normalize: (value: unknown) => string | null): string | null {
	if (raw === null) return null;
	try {
		const parsed = JSON.parse(raw) as { mode?: unknown };
		return normalize(parsed && typeof parsed === "object" ? parsed.mode : undefined);
	} catch {
		return null;
	}
}

/** Persisted autonomy data is untrusted. */
function normalizeAutonomyMode(value: unknown): string | null {
	if (typeof value !== "string") return null;
	return AUTONOMY_MODES.has(value) ? value : null;
}

/** plasma-permissions' fallback chain, re-read read-only: live registry →
 * per-session `.permissions.json` → mirrored default. Null when absent. */
function resolvePermissionMode(
	sessionFile: string | null,
	agentDir: string,
	readFileOrNull: (filePath: string) => string | null,
): string | null {
	const registry = (globalThis as Record<string, unknown>)[PERMISSION_MODE_REGISTRY_KEY];
	const key = sessionFile ?? "default";
	const live = registry && typeof registry === "object" ? (registry as Record<string, unknown>)[key] : undefined;
	const liveMode = normalizePermissionMode(live);
	if (liveMode !== null) return liveMode;
	if (sessionFile) {
		const perSession = path.join(
			path.dirname(sessionFile),
			`${path.basename(sessionFile, path.extname(sessionFile))}.permissions.json`,
		);
		const mode = parseModeFile(readFileOrNull(perSession), normalizePermissionMode);
		if (mode !== null) return mode;
	}
	return parseModeFile(readFileOrNull(path.join(agentDir, DEFAULT_PERMISSION_MODE_FILE)), normalizePermissionMode);
}

/**
 * With no bindings the facade still answers cwd/agentDir/gitBranch and nulls the rest: it never
 * invents a value.
 */
/** plasma-permissions' autonomy chain, re-read read-only: live registry →
 * per-session `.autonomy.json` → mirrored default. Null when absent. */
function resolveAutonomyMode(
	sessionFile: string | null,
	agentDir: string,
	readFileOrNull: (filePath: string) => string | null,
): string | null {
	const registry = (globalThis as Record<string, unknown>)[AUTONOMY_REGISTRY_KEY];
	const key = sessionFile ?? "default";
	const live = registry && typeof registry === "object" ? (registry as Record<string, unknown>)[key] : undefined;
	const liveMode = normalizeAutonomyMode(live);
	if (liveMode !== null) return liveMode;
	if (sessionFile) {
		const perSession = path.join(
			path.dirname(sessionFile),
			`${path.basename(sessionFile, path.extname(sessionFile))}.autonomy.json`,
		);
		const mode = parseModeFile(readFileOrNull(perSession), normalizeAutonomyMode);
		if (mode !== null) return mode;
	}
	return parseModeFile(readFileOrNull(path.join(agentDir, DEFAULT_AUTONOMY_MODE_FILE)), normalizeAutonomyMode);
}

export function createPlasmaContext(opts: PlasmaContextOptions = {}): PlasmaContext {
	const cwd = opts.cwd ?? (() => process.cwd());
	const agentDir = opts.agentDir ?? resolveAgentDir(opts.env ?? process.env);
	const getSessionFile = opts.getSessionFile ?? (() => null);
	const getModel = opts.getModel ?? (() => null);
	const readFileOrNull = opts.readFileOrNull ?? ((p: string) => {
		try {
			return fs.readFileSync(p, "utf8");
		} catch {
			return null;
		}
	});
	const pathExists = opts.pathExists ?? ((p: string) => fs.existsSync(p));

	return {
		get(): PlasmaContextInfo {
			const dir = cwd();
			const sessionFile = getSessionFile();
			const sessionId = opts.getSessionId
				? opts.getSessionId()
				: sessionFile !== null
					? path.basename(sessionFile, path.extname(sessionFile))
					: null;
			const m = getModel();
			const model: PlasmaContextModel | null =
				m && typeof m.id === "string" && m.id.length > 0
					? {
							id: m.id,
						name: typeof m.name === "string" ? m.name : null,
						provider: typeof m.provider === "string" ? m.provider : null,
					}
					: null;
			return {
				cwd: dir,
				agentDir,
				sessionFile,
				sessionId,
				gitBranch: resolveGitBranch(dir, readFileOrNull, pathExists),
				model,
				permissionMode: resolvePermissionMode(sessionFile, agentDir, readFileOrNull),
				autonomyMode: resolveAutonomyMode(sessionFile, agentDir, readFileOrNull),
			};
		},
	};
}

// ── Storage facade (private persisted key/value store) ─────────────
//
// Path: `<agentDir>/ext-settings/<extId>/storage.json`: the `<extId>/`
// DIRECTORY keeps the extension's private store away from the declarative
// settings VALUES file `<extId>.json` written by Plasma's settings dialog
// (same parent, distinct shapes, no collision: the dialog never enumerates
// the parent dir). Namespacing by extId means two extensions cannot read
// each other's store. Caps: values ≤ 256 KiB serialized (JSON, UTF-8) and
// ≤ 100 keys, enforced with clear throws. Writes are atomic (temp file +
// rename in the same directory). A corrupt file is treated as `{}` with a
// stderr note: a broken cache must not take the extension down.

/** Max serialized size of ONE stored value (JSON, UTF-8 bytes). */
export const PLASMA_STORAGE_MAX_VALUE_BYTES = 256 * 1024;
export const PLASMA_STORAGE_MAX_KEYS = 100;
const STORAGE_MAX_KEY_CHARS = 128;

/** Injectable seams of [`createPlasmaStorage`]: tests pass fakes; the
 * defaults hit the real filesystem. */
export interface PlasmaStorageOptions {
	/** Overrides the resolved agent dir (PI_CODING_AGENT_DIR ?? ~/.pi/agent). */
	agentDir?: string;
	/** UTF-8 file reader; must throw when the file is missing. */
	readFile?: (filePath: string) => string;
	writeFile?: (filePath: string, data: string) => void;
	/** Atomic replace used by the write path (temp → final). */
	rename?: (fromPath: string, toPath: string) => void;
	mkdir?: (dirPath: string) => void;
}

export interface PlasmaStorage {
	/** Stored value for `key`, or null when absent (a stored JSON `null`
	 * reads back as null too: indistinguishable from absent, by design). */
	get<T>(key: string): T | null;
	/** Store a JSON value (≤ 256 KiB serialized; ≤ 100 keys total). Throws on
	 * cap violations, on `undefined` (use `delete`), or on write failure. */
	set(key: string, value: unknown): void;
	/** Remove `key`; no-op (no write) when the key or file is absent. */
	delete(key: string): void;
	/** Shallow copy of the whole store. */
	all(): Record<string, unknown>;
}

/** Bind the private storage facade to an extension id. All operations are
 * synchronous; the first write creates `<agentDir>/ext-settings/<extId>/`. */
export function createPlasmaStorage(extId: string, opts: PlasmaStorageOptions = {}): PlasmaStorage {
	if (!/^[a-z0-9][a-z0-9-]*$/.test(extId)) {
		throw new Error("plasma-ext-sdk: extId must be kebab-case");
	}
	const readFile = opts.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
	const writeFile = opts.writeFile ?? ((p: string, data: string) => fs.writeFileSync(p, data, "utf8"));
	const rename = opts.rename ?? ((from: string, to: string) => fs.renameSync(from, to));
	const mkdir = opts.mkdir ?? ((p: string) => fs.mkdirSync(p, { recursive: true }));
	const filePath = path.join(opts.agentDir ?? resolveAgentDir(), "ext-settings", extId, "storage.json");

	const checkKey = (key: string): void => {
		if (typeof key !== "string" || key.length === 0 || key.length > STORAGE_MAX_KEY_CHARS) {
			throw new Error(`plasma-ext-sdk: storage key must be a non-empty string of ≤${STORAGE_MAX_KEY_CHARS} chars`);
		}
	};

	const load = (): Record<string, unknown> => {
		let raw: string;
		try {
			raw = readFile(filePath);
		} catch {
			return {};
		}
		try {
			const parsed = JSON.parse(raw) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
		}
		process.stderr.write(`plasma-ext-sdk: ${extId} storage.json corrupt, treating as empty\n`);
		return {};
	};

	const save = (record: Record<string, unknown>): void => {
		mkdir(path.dirname(filePath));
		const tmp = `${filePath}.tmp`;
		writeFile(tmp, JSON.stringify(record, null, 2));
		rename(tmp, filePath);
	};

	return {
		get<T>(key: string): T | null {
			checkKey(key);
			const value = load()[key];
			return value === undefined ? null : (value as T);
		},
		set(key: string, value: unknown): void {
			checkKey(key);
			if (value === undefined) {
				throw new Error("plasma-ext-sdk: cannot store undefined, use delete()");
			}
			const serialized = JSON.stringify(value);
			if (serialized === undefined) throw new Error("plasma-ext-sdk: value is not JSON-serializable");
			if (Buffer.byteLength(serialized, "utf8") > PLASMA_STORAGE_MAX_VALUE_BYTES) {
				throw new Error(
					`plasma-ext-sdk: storage value for "${key}" exceeds ${PLASMA_STORAGE_MAX_VALUE_BYTES} bytes serialized`,
			);
			}
			const record = load();
			if (!(key in record) && Object.keys(record).length + 1 > PLASMA_STORAGE_MAX_KEYS) {
				throw new Error(`plasma-ext-sdk: storage exceeds ${PLASMA_STORAGE_MAX_KEYS} keys`);
			}
			record[key] = value;
			save(record);
		},
		delete(key: string): void {
			checkKey(key);
			const record = load();
			if (!(key in record)) return;
			delete record[key];
			save(record);
		},
		all(): Record<string, unknown> {
			return { ...load() };
		},
	};
}
