/**
 * ai-gateway — generic OpenAI-compatible gateway provider registration extension.
 *
 * Registers any OpenAI-compatible gateway (newapi, one-api, etc.) as a Pi provider:
 *   - Loads models and prices from disk; /ai-gateway fetch refreshes them on demand
 *   - Borrows capabilities from Pi's built-in model catalog
 *   - Uses gateway-published /api/pricing when available; optional presets fill missing prices
 *   - Optionally routes canonical OpenAI models through the Responses API
 *   - Models missing from the catalog get safe defaults without blocking registration
 *   - Automatically filters out non-chat models (image/embedding/audio/tts/rerank)
 *   - Per-gateway failure isolation + cache fallback, Pi startup never breaks
 *
 * Config: ~/.pi/agent/ai-gateway.json (see ai-gateway.example.json)
 * Commands: /ai-gateway add|list|fetch|remove|test|overrides|speed|classifier|set-price
 */

import fs from "node:fs";
import { findPackageJSON } from "node:module";
import os from "node:os";
import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ProviderConfig,
  ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import {
  BASELLM_PRICE_PRESET_URL,
  MODELS_DEV_PRICE_PRESET_URL,
  ZERO_COST,
  buildModelsDevCatalog,
  findCatalogCost,
  normalizeCost,
  parseNewApiPricing,
  parseNewApiPricingModelIds,
  parseNewApiRatioCatalog,
  type ModelCost,
  type PriceCatalog,
  type PricePreset,
} from "../src/pricing.ts";

// ===========================================================================
// Constants
// ===========================================================================

const CONFIG_FILENAME = "ai-gateway.json";
const CACHE_FILENAME = "ai-gateway-cache.json";
const DEFAULT_AGENT_DIR = path.join(".pi", "agent");
const FETCH_TIMEOUT_MS = 8000;
const NOISE_PATTERN = /image|embedding|audio|tts|rerank|dall-e|whisper/i;
const DEFAULT_API = "openai-completions";
const OPENAI_RESPONSES_API = "openai-responses";
const OPENAI_CATALOG_FILENAME = "openai.json";
const DEFAULT_API_ROUTING = "auto";
const SPEED_LABELS = { off: "Off", fast: "Fast", ultrafast: "Ultrafast" } as const;
const CLASSIFIER_APIS = {
  "typesafe-system-one": "TypeSafe System One (/v1/systemone)",
  "openai-decisions": "OpenAI Decisions (/v1/decisions)",
} as const;
const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_TOKENS = 16384;
const PRICING_FETCH_TIMEOUT_MS = 5000;
const PRESET_FETCH_TIMEOUT_MS = 8000;

/** Gateway names colliding with built-in providers are rejected (prevents accidental replacement). */
const BUILTIN_PROVIDERS = new Set([
  "amazon-bedrock",
  "ant-ling",
  "anthropic",
  "azure-openai-responses",
  "cerebras",
  "cloudflare-ai-gateway",
  "cloudflare-workers-ai",
  "deepseek",
  "fireworks",
  "github-copilot",
  "google",
  "google-vertex",
  "groq",
  "huggingface",
  "kimi-coding",
  "minimax",
  "minimax-cn",
  "mistral",
  "moonshotai",
  "moonshotai-cn",
  "nvidia",
  "openai",
  "openai-codex",
  "opencode",
  "opencode-go",
  "openrouter",
  "qwen-token-plan",
  "qwen-token-plan-cn",
  "together",
  "typesafe",
  "vercel-ai-gateway",
  "xai",
  "xiaomi",
  "xiaomi-token-plan-ams",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-sgp",
  "zai",
  "zai-coding-cn",
]);

// ===========================================================================
// Section 1: config — read/write ~/.pi/agent/ai-gateway.json
// ===========================================================================

export type ApiRoutingMode = "auto";
export type ModelSpeed = keyof typeof SPEED_LABELS;

interface ClassifierConfig {
  api: keyof typeof CLASSIFIER_APIS;
  contextWindow?: number;
  input?: ModelMeta["input"];
}

export interface GatewayConfig {
  name: string;
  baseUrl: string;
  apiKey: string;
  /** Optional gateway-wide API override. Model overrides take precedence; otherwise overrides apiRouting. */
  api?: string;
  /** Per-model protocol routing. New gateways default to "auto". */
  apiRouting?: ApiRoutingMode;
  headers?: Record<string, string>;
  /** Optional fallback source used only when the gateway does not publish a model price. */
  pricePreset?: PricePreset;
  /** Optional per-model metadata overrides, e.g. { "gpt-5.6-sol": { "contextWindow": 272000 } } */
  overrides?: Record<string, Partial<ModelMeta>>;
  /** Exact model ids mapped to requested speed tiers, independent of metadata overrides. */
  speed?: Record<string, ModelSpeed>;
  /** Native classifiers are explicit and independent of chat discovery and overrides. */
  classifiers?: Record<string, ClassifierConfig>;
}

export interface GatewayFile {
  gateways: GatewayConfig[];
}

/** Agent config directory: PI_CODING_AGENT_DIR takes precedence, default ~/.pi/agent */
export function agentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR;
  if (envDir) return envDir.replace(/^~/, os.homedir());
  return path.join(os.homedir(), DEFAULT_AGENT_DIR);
}

export function configPath(): string {
  return path.join(agentDir(), CONFIG_FILENAME);
}

export function cachePath(): string {
  return path.join(agentDir(), CACHE_FILENAME);
}

export function parseGatewayConfig(raw: string): { ok: true; value: GatewayFile } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: `JSON parse failed: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "top level must be an object with a gateways array" };
  }
  const gateways = (parsed as { gateways?: unknown }).gateways ?? [];
  if (!Array.isArray(gateways)) {
    return { ok: false, error: "gateways must be an array" };
  }
  return { ok: true, value: { gateways: gateways as GatewayConfig[] } };
}

/** Validate a single gateway; returns an error message, or null when valid. */
export function validateGateway(gw: GatewayConfig): string | null {
  if (!gw.name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(gw.name)) {
    return `name "${gw.name}" invalid: must start with an alphanumeric and may contain - _`;
  }
  if (BUILTIN_PROVIDERS.has(gw.name)) {
    return `name "${gw.name}" collides with a built-in Pi provider; rejected to prevent accidental replacement`;
  }
  if (!gw.baseUrl || !/^https?:\/\//.test(gw.baseUrl)) {
    return `baseUrl "${gw.baseUrl}" invalid: must start with http(s)://`;
  }
  if (!gw.apiKey) {
    return "apiKey must not be empty";
  }
  if (gw.api !== undefined && typeof gw.api !== "string") {
    return "api must be a string";
  }
  if (gw.apiRouting !== undefined && gw.apiRouting !== "auto") {
    return 'apiRouting must be "auto"';
  }
  if (gw.pricePreset !== undefined && gw.pricePreset !== "models-dev" && gw.pricePreset !== "basellm") {
    return 'pricePreset must be "models-dev" or "basellm"';
  }
  if (gw.speed !== undefined) {
    if (gw.speed === null || typeof gw.speed !== "object" || Array.isArray(gw.speed)) {
      return "speed must be an object { modelId: off | fast | ultrafast }";
    }
    for (const [id, speed] of Object.entries(gw.speed)) {
      if (!id.trim() || id !== id.trim() || !isModelSpeed(speed)) {
        return "speed entries require a non-empty, trimmed model id and off, fast, or ultrafast";
      }
      const error = modelSpeedError(id, undefined, speed);
      if (error) return error;
    }
  }
  if (gw.classifiers !== undefined) {
    if (!gw.classifiers || typeof gw.classifiers !== "object" || Array.isArray(gw.classifiers)) {
      return "classifiers must be an object keyed by model id";
    }
    for (const [id, model] of Object.entries(gw.classifiers)) {
      if (!id.trim() || id !== id.trim() || !model || typeof model !== "object" || Array.isArray(model)) {
        return "classifiers entries require a non-empty, trimmed model id and an object";
      }
      if (typeof model.api !== "string" || !Object.hasOwn(CLASSIFIER_APIS, model.api)) {
        return `Classifier api for "${id}" must be typesafe-system-one or openai-decisions.`;
      }
      if (model.contextWindow !== undefined && (!Number.isSafeInteger(model.contextWindow) || model.contextWindow <= 0)) {
        return `Classifier contextWindow for "${id}" must be a positive integer.`;
      }
      if (model.input !== undefined && !isModelInput(model.input)) {
        return `Classifier input for "${id}" must be ["text"] or ["text", "image"].`;
      }
    }
  }
  if (gw.overrides !== undefined) {
    if (gw.overrides === null || typeof gw.overrides !== "object" || Array.isArray(gw.overrides)) {
      return "overrides must be an object { modelId: { contextWindow?: number, ... } }";
    }
    for (const [id, override] of Object.entries(gw.overrides)) {
      if (!id.trim() || id !== id.trim() || override === null || typeof override !== "object" || Array.isArray(override)) {
        return "overrides entries require a non-empty, trimmed model id and an object";
      }
      if (override.api !== undefined && override.api !== DEFAULT_API && override.api !== OPENAI_RESPONSES_API) {
        return `Override api for "${id}" must be openai-completions or openai-responses (omit to follow gateway).`;
      }
      if (override.input !== undefined && !isModelInput(override.input)) {
        return `Override input for "${id}" must be ["text"] or ["text", "image"].`;
      }
    }
  }
  return null;
}

/** Normalize baseUrl: strip trailing slashes, append /v1 when missing. */
export function normalizeBaseUrl(url: string): string {
  let u = url.trim().replace(/\/+$/, "");
  if (!/\/v1$/i.test(u)) u += "/v1";
  return u;
}

export function loadConfig(): GatewayFile {
  const p = configPath();
  if (!fs.existsSync(p)) return { gateways: [] };
  const parsed = parseGatewayConfig(fs.readFileSync(p, "utf8"));
  return parsed.ok ? parsed.value : { gateways: [] };
}

/** Atomic config write (tmp + rename), permissions tightened to 600. */
export function saveConfig(file: GatewayFile): void {
  const p = configPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, p);
  try {
    fs.chmodSync(p, 0o600);
  } catch {
    // chmod failure must not block (e.g. Windows)
  }
}

// ===========================================================================
// Section 2: catalog — borrow metadata from Pi's built-in model catalog
// ===========================================================================

export interface ModelMeta {
  /** Explicit per-model routing, set only by user overrides, never borrowed from the metadata catalog. */
  api?: "openai-completions" | "openai-responses";
  name?: string;
  reasoning: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  input: ("text" | "image")[];
  cost: ModelCost;
  contextWindow: number;
  maxTokens: number;
  compat?: Record<string, unknown>;
}

const DEFAULT_META: ModelMeta = {
  reasoning: false,
  input: ["text"],
  cost: ZERO_COST,
  contextWindow: DEFAULT_CONTEXT_WINDOW,
  maxTokens: DEFAULT_MAX_TOKENS,
};

/** Locate pi-ai's built-in model data directory; returns null when not found (all defaults then apply). */
export function findPiAiDataDir(): string | null {
  // Prefer Pi's own dependency (nested or hoisted); pi-ai does not export ./package.json.
  for (const entry of [process.argv[1], import.meta.filename]) {
    if (!entry) continue;
    try {
      const manifest = findPackageJSON("@earendil-works/pi-ai", fs.realpathSync(entry));
      if (!manifest) continue;
      const dir = path.join(path.dirname(manifest), "dist", "providers", "data");
      if (fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return dir;
    } catch {
      // The entry or its pi-ai package may be unavailable in embedded hosts.
    }
  }
  return null;
}

/** Read canonical OpenAI model ids that Pi declares for the standard Responses API. */
export function buildOpenAIResponsesModelIds(dataDir: string): Set<string> {
  const ids = new Set<string>();
  if (!dataDir) return ids;
  const file = path.join(dataDir, OPENAI_CATALOG_FILENAME);
  if (!fs.existsSync(file)) return ids;

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return ids;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return ids;

  for (const bucket of Object.values(raw as Record<string, unknown>)) {
    const entries = Array.isArray(bucket)
      ? bucket
      : bucket !== null && typeof bucket === "object"
        ? Object.values(bucket as Record<string, unknown>)
        : [];
    for (const entry of entries) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      const model = entry as { id?: unknown; api?: unknown; provider?: unknown };
      if (model.provider === "openai" && model.api === OPENAI_RESPONSES_API && typeof model.id === "string") {
        ids.add(model.id);
      }
    }
  }
  return ids;
}

/** Metadata completeness score: when the same id appears under multiple providers, pick the fullest entry. */
export function metaCompleteness(m: ModelMeta): number {
  let score = 0;
  const tlm = m.thinkingLevelMap;
  if (tlm) {
    for (const v of Object.values(tlm)) {
      if (v !== null && v !== undefined) {
        score += 3;
        break;
      }
    }
  }
  if (m.compat && typeof m.compat.thinkingFormat === "string") score += 2;
  if (m.reasoning) score += 2;
  if (m.cost && m.cost.input > 0) score += 1;
  return score;
}

function isModelInput(input: unknown): input is ModelMeta["input"] {
  return Array.isArray(input) && input.includes("text") &&
    (input.length === 1 || (input.length === 2 && input.includes("image")));
}

function toMeta(m: Record<string, unknown>): ModelMeta {
  const cost = m.cost as Partial<ModelMeta["cost"]> | undefined;
  return {
    name: typeof m.name === "string" ? m.name : undefined,
    reasoning: m.reasoning === true,
    thinkingLevelMap: m.thinkingLevelMap as ModelMeta["thinkingLevelMap"] | undefined,
    input: isModelInput(m.input) ? m.input : DEFAULT_META.input,
    cost: normalizeCost(cost) ?? ZERO_COST,
    contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : DEFAULT_CONTEXT_WINDOW,
    maxTokens: typeof m.maxTokens === "number" ? m.maxTokens : DEFAULT_MAX_TOKENS,
    compat: m.compat as Record<string, unknown> | undefined,
  };
}

/** Build an id → metadata index. Supports both file shapes:
 *  { "<api-type>": [model...] }          (array form)
 *  { "<api-type>": { "<model-id>": m } } (object form, used by the real built-in catalog) */
export function buildCatalogIndex(dataDir: string): Map<string, ModelMeta> {
  const index = new Map<string, ModelMeta>();
  if (!fs.existsSync(dataDir)) return index;

  const indexEntry = (entry: unknown): void => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
    const { id, type } = entry as { id?: unknown; type?: unknown };
    if (typeof id !== "string" || (type !== undefined && type !== "chat")) return;
    const meta = toMeta(entry as Record<string, unknown>);
    const existing = index.get(id);
    if (!existing || metaCompleteness(meta) > metaCompleteness(existing)) {
      index.set(id, meta);
    }
  };

  for (const f of fs.readdirSync(dataDir)) {
    if (!f.endsWith(".json")) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(dataDir, f), "utf8"));
    } catch {
      continue;
    }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    for (const key of Object.keys(raw as Record<string, unknown>)) {
      const value = (raw as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const entry of value) indexEntry(entry);
      } else if (value !== null && typeof value === "object") {
        for (const id of Object.keys(value as Record<string, unknown>)) {
          indexEntry((value as Record<string, unknown>)[id]);
        }
      }
    }
  }
  return index;
}

/** Borrow metadata: use the catalog entry when present, otherwise safe defaults. */
export function borrowMeta(catalog: Map<string, ModelMeta>, id: string): ModelMeta {
  const found = catalog.get(id);
  return found ?? DEFAULT_META;
}

/** Apply user overrides: shallow-merge the configured fields onto the base metadata. */
export function applyOverrides(
  id: string,
  base: ModelMeta,
  overrides: Record<string, Partial<ModelMeta>> | undefined,
): ModelMeta {
  if (!overrides) return base;
  const o = overrides[id];
  return o && typeof o === "object" ? { ...base, ...o } : base;
}

// ===========================================================================
// Section 3: gateway — fetch model list + filter + cache fallback
// ===========================================================================

export function mergeModelIds(primary: string[], secondary: string[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const id of [...primary, ...secondary]) {
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(id);
  }
  return merged;
}

/** Remove non-chat noise models (image/embedding/audio/tts/rerank...). */
export function filterModelIds(ids: string[]): string[] {
  return ids.filter((id) => !NOISE_PATTERN.test(id));
}

/** Remove the OpenAI-compatible /v1 suffix to address gateway-owned REST endpoints. */
export function gatewayRootUrl(url: string): string {
  return normalizeBaseUrl(url).replace(/\/v1$/i, "");
}

async function fetchJson(url: string, timeoutMs: number, headers?: Record<string, string>): Promise<unknown> {
  const res = await fetch(url, {
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`);
  return res.json();
}

interface GatewayPriceInfo {
  prices: PriceCatalog;
  modelIds: string[];
}

async function fetchGatewayPriceInfo(gw: GatewayConfig): Promise<GatewayPriceInfo> {
  const root = gatewayRootUrl(gw.baseUrl);
  try {
    const [pricingResult, statusResult] = await Promise.allSettled([
      fetchJson(`${root}/api/pricing`, PRICING_FETCH_TIMEOUT_MS),
      fetchJson(`${root}/api/status`, PRICING_FETCH_TIMEOUT_MS),
    ]);
    if (pricingResult.status !== "fulfilled") return { prices: new Map(), modelIds: [] };
    const status = statusResult.status === "fulfilled" && statusResult.value && typeof statusResult.value === "object"
      ? statusResult.value as { data?: { quota_per_unit?: unknown } }
      : undefined;
    const quotaPerUnit = typeof status?.data?.quota_per_unit === "number" && status.data.quota_per_unit > 0
      ? status.data.quota_per_unit
      : 500_000;
    return {
      prices: parseNewApiPricing(pricingResult.value, quotaPerUnit),
      modelIds: parseNewApiPricingModelIds(pricingResult.value),
    };
  } catch {
    return { prices: new Map(), modelIds: [] };
  }
}

const presetPayloads = new Map<PricePreset, Promise<unknown>>();

export function clearPresetPriceCache(): void {
  presetPayloads.clear();
}

async function fetchPresetPayload(preset: PricePreset): Promise<unknown> {
  const existing = presetPayloads.get(preset);
  if (existing) return existing;
  const url = preset === "models-dev" ? MODELS_DEV_PRICE_PRESET_URL : BASELLM_PRICE_PRESET_URL;
  const request = fetchJson(url, PRESET_FETCH_TIMEOUT_MS).catch((error) => {
    presetPayloads.delete(preset);
    throw error;
  });
  presetPayloads.set(preset, request);
  return request;
}

async function fetchPresetPrices(preset: PricePreset | undefined, modelIds: string[]): Promise<PriceCatalog> {
  if (!preset) return new Map();
  try {
    const payload = await fetchPresetPayload(preset);
    return preset === "models-dev"
      ? buildModelsDevCatalog(payload, modelIds)
      : parseNewApiRatioCatalog(payload);
  } catch (error) {
    console.warn(`[ai-gateway] Price preset ${preset} unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return new Map();
  }
}

export async function fetchModelIds(gw: GatewayConfig): Promise<string[]> {
  const url = `${normalizeBaseUrl(gw.baseUrl)}/models`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${gw.apiKey}`,
    ...(gw.headers ?? {}),
  };
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) {
    throw new Error(`GET ${url} → HTTP ${res.status}`);
  }
  const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
  if (!Array.isArray(body?.data)) throw new Error("Invalid model list: expected a data array");
  const ids = body.data.map((m) => m?.id).filter((id): id is string => typeof id === "string" && !!id.trim());
  if (body.data.length && !ids.length) throw new Error("Invalid model list: no valid IDs");
  return ids;
}

interface CachedModel {
  id: string;
  cost?: ModelCost;
  pricePreset?: PricePreset;
}

// Older snapshots contain only model IDs. Never persist credentials or manual overrides here.
function cachedModels(entries: unknown): CachedModel[] {
  if (!Array.isArray(entries)) return [];
  const models: CachedModel[] = [];
  for (const entry of entries) {
    const id = typeof entry === "string" ? entry : entry?.id;
    if (typeof id !== "string" || !id.trim() || NOISE_PATTERN.test(id)) continue;
    const cost = normalizeCost(entry.cost);
    if (entry.pricePreset && entry.pricePreset !== "models-dev" && entry.pricePreset !== "basellm") {
      models.push({ id });
    } else {
      models.push({ id, cost, pricePreset: entry.pricePreset });
    }
  }
  return models;
}

function readModelCache(): Record<string, CachedModel[]> {
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath(), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).map(([name, entries]) => [name, cachedModels(entries)]));
  } catch {
    return {};
  }
}

export function loadCache(): Record<string, string[]> {
  return Object.fromEntries(Object.entries(readModelCache()).map(([name, models]) => [name, models.map((m) => m.id)]));
}

export function saveCache(cache: Record<string, string[] | CachedModel[]>): boolean {
  try {
    const p = cachePath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, p);
    return true;
  } catch (error) {
    console.warn(`[ai-gateway] Could not save model cache: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function clearGatewayCache(name: string): void {
  const cache = readModelCache();
  if (!Object.hasOwn(cache, name)) return;
  delete cache[name];
  saveCache(cache);
}

export function resolveModelApi(
  gateway: Pick<GatewayConfig, "api" | "apiRouting" | "overrides">,
  modelId: string,
  openAIResponsesModelIds: ReadonlySet<string>,
): ProviderConfig["api"] {
  const modelApi = gateway.overrides?.[modelId]?.api;
  if (modelApi !== undefined) return modelApi;
  if (gateway.api !== undefined) return gateway.api as ProviderConfig["api"];
  if (gateway.apiRouting === "auto" && openAIResponsesModelIds.has(modelId)) return OPENAI_RESPONSES_API;
  return DEFAULT_API;
}

function isModelSpeed(value: unknown): value is ModelSpeed {
  return typeof value === "string" && Object.hasOwn(SPEED_LABELS, value);
}

function modelSpeedError(id: string, api: string | undefined, speed: ModelSpeed): string | null {
  if (speed === "off") return null;
  if (!/^gpt-/i.test(id) || /^gpt-oss(?:-|$)/i.test(id) || NOISE_PATTERN.test(id)) {
    return "Speed tiers require a GPT chat model id (excluding gpt-oss).";
  }
  if (speed === "ultrafast" && api !== undefined && api !== OPENAI_RESPONSES_API) {
    return "Ultrafast requires openai-responses; the configured protocol is not changed automatically.";
  }
  if (api !== undefined && api !== DEFAULT_API && api !== OPENAI_RESPONSES_API) {
    return `Speed tiers are not supported for API "${api}".`;
  }
  return null;
}

export function updateSpeedStatus(ctx: ExtensionContext): void {
  const model = ctx.model;
  const isGateway = model && loadConfig().gateways.some((gw) => gw.name === model.provider);
  // Read the registered request parameters, not a saved setting that may have failed to apply.
  const tier = isGateway ? model.samplingParams?.service_tier : undefined;
  ctx.ui.setStatus("ai-gateway-speed", tier === "priority" ? "⚡ Fast" : tier === "ultrafast" ? "⚡⚡ Ultrafast" : undefined);
}

function toProviderModel(
  id: string,
  meta: ModelMeta,
  apiOverride?: ProviderConfig["api"],
): ProviderModelConfig {
  return {
    id,
    name: meta.name ?? id,
    ...(apiOverride ? { api: apiOverride } : {}),
    reasoning: meta.reasoning,
    ...(meta.thinkingLevelMap ? { thinkingLevelMap: meta.thinkingLevelMap } : {}),
    input: meta.input,
    cost: meta.cost,
    contextWindow: meta.contextWindow,
    maxTokens: meta.maxTokens,
    ...(meta.compat ? { compat: meta.compat } : {}),
  };
}

export interface RegisterResult {
  ok: boolean;
  gateway: string;
  modelCount: number;
  degraded: boolean;
  error?: string;
}

function classifierCount(gw: GatewayConfig): number {
  return Object.keys(gw.classifiers ?? {}).length;
}

/**
 * Register a gateway as a Pi provider. On failure, prefer the cached model list;
 * with no usable cache, return an error (caller decides whether to skip).
 */
export async function registerGateway(
  pi: ExtensionAPI,
  gw: GatewayConfig,
  catalog: Map<string, ModelMeta>,
  cache: Record<string, string[] | CachedModel[]>,
  openAIResponsesModelIds: ReadonlySet<string> = new Set(),
): Promise<RegisterResult> {
  const gatewayPriceInfoPromise = fetchGatewayPriceInfo(gw);
  let ids: string[];
  try {
    ids = await fetchModelIds(gw);
  } catch (e) {
    const cached = cachedModels(cache[gw.name]);
    if (cached.length || classifierCount(gw)) registerModels(pi, gw, catalog, cached, openAIResponsesModelIds);
    return {
      ok: cached.length > 0, gateway: gw.name, modelCount: cached.length, degraded: cached.length > 0,
      error: e instanceof Error ? e.message : String(e),
    };
  }

  const gatewayPriceInfo = await gatewayPriceInfoPromise;
  const filtered = filterModelIds(mergeModelIds(ids, gatewayPriceInfo.modelIds));
  const presetPrices = await fetchPresetPrices(gw.pricePreset, filtered);
  const snapshot = filtered.map((id) => {
    const cost = findCatalogCost(gatewayPriceInfo.prices, id);
    if (cost) return { id, cost };
    return { id, cost: findCatalogCost(presetPrices, id), pricePreset: gw.pricePreset };
  });
  registerModels(pi, gw, catalog, snapshot, openAIResponsesModelIds);
  if (!saveCache({ ...readModelCache(), [gw.name]: snapshot })) {
    return {
      ok: false, gateway: gw.name, modelCount: snapshot.length, degraded: false,
      error: "Models registered for this session, but the cache could not be saved.",
    };
  }
  return { ok: true, gateway: gw.name, modelCount: snapshot.length, degraded: false };
}

/** Apply current local settings to a snapshot without fetching or rewriting it. */
function registerModels(
  pi: ExtensionAPI,
  gw: GatewayConfig,
  catalog: Map<string, ModelMeta>,
  snapshot: CachedModel[],
  openAIResponsesModelIds: ReadonlySet<string>,
): void {
  const providerApi = (gw.api as ProviderConfig["api"]) ?? DEFAULT_API;
  const models: ProviderModelConfig[] = snapshot.map(({ id, cost, pricePreset }) => {
    const override = gw.overrides?.[id];
    const meta = applyOverrides(id, borrowMeta(catalog, id), gw.overrides);
    const modelApi = resolveModelApi(gw, id, openAIResponsesModelIds);
    const cachedCost = !pricePreset || pricePreset === gw.pricePreset ? cost : undefined;
    const model = toProviderModel(id, {
      ...meta,
      cost: normalizeCost(override?.cost) ?? cachedCost ?? ZERO_COST,
    }, modelApi === providerApi ? undefined : modelApi);
    const speed = gw.speed?.[id];
    if (speed === "fast" || speed === "ultrafast") {
      const error = modelSpeedError(id, modelApi, speed);
      if (error) {
        console.warn(`[ai-gateway] Speed not applied to "${gw.name}/${id}": ${error}`);
      } else {
        return {
          ...model,
          samplingParams: { service_tier: speed === "fast" ? "priority" : "ultrafast" },
          ...(speed === "ultrafast" ? { headers: { "OpenAI-Service-Tier": "ultrafast" } } : {}),
        };
      }
    }
    return model;
  });

  // Pi replaces the provider's entire model list, including other model types.
  for (const [id, classifier] of Object.entries(gw.classifiers ?? {})) {
    models.push({
      type: "classifier", id, name: id, api: classifier.api,
      input: classifier.input ?? ["text"],
      contextWindow: classifier.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      cost: ZERO_COST,
    });
  }

  const config: ProviderConfig = {
    name: gw.name,
    baseUrl: normalizeBaseUrl(gw.baseUrl),
    apiKey: gw.apiKey,
    api: providerApi,
    ...(gw.headers && Object.keys(gw.headers).length > 0 ? { headers: gw.headers } : {}),
    models,
  };

  pi.registerProvider(gw.name, config);
}

// ===========================================================================
// Section 4: index — extension entry point
// ===========================================================================

export async function gatewayCommand(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext): Promise<void> {
  const trimmed = args.trim();
  if (!trimmed) return openGatewayMenu(pi, ctx);

  const [sub, ...rest] = trimmed.split(/\s+/);
  switch (sub ?? "") {
    case "add":
      return addGateway(ctx);
    case "list":
      return listGateways(ctx);
    case "fetch":
    case "update":
    case "refresh":
      await refreshGateways(pi, ctx, rest[0]);
      return;
    case "remove":
      return removeGatewayCommand(ctx, rest[0]);
    case "test":
      return testGatewayCommand(ctx, rest[0]);
    case "overrides":
      return rest.length === 0 && ctx.hasUI
        ? openOverridesMenu(pi, ctx)
        : overridesCommand(pi, ctx, rest.join(" "));
    case "speed":
      return rest.length === 0 && ctx.hasUI
        ? openSpeedMenu(pi, ctx)
        : speedCommand(pi, ctx, rest);
    case "classifier":
      return openClassifierMenu(pi, ctx);
    case "set-price":
      return setPriceCommand(pi, ctx, rest);
    case "help":
      return showGatewayHelp(ctx);
    default:
      return showGatewayHelp(ctx);
  }
}

function mainMenuChoices(): string[] {
  return loadConfig().gateways.length === 0
    ? ["Add gateway", "List gateways", "Help"]
    : [
      "Fetch models/prices",
      "List gateways",
      "Add gateway",
      "Test gateway",
      "Prices",
      "Overrides",
      "Speed",
      "Classifier",
      "Remove gateway",
      "Help",
    ];
}

function gatewayMenuTitle(): string {
  const config = loadConfig();
  const cache = loadCache();
  const lines = [
    "AI Gateway",
    "",
    `Config: ${configPath()}`,
    `Gateways: ${config.gateways.length}`,
  ];
  if (config.gateways.length === 0) {
    lines.push("  none");
  } else {
    for (const gw of config.gateways) {
      const cached = cache[gw.name];
      lines.push(`  • ${gw.name}: ${cached?.length ?? 0} cached models, ${classifierCount(gw)} classifiers`);
    }
  }
  lines.push("", "Choose an action:");
  return lines.join("\n");
}

async function openGatewayMenu(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
  if (!ctx.hasUI) return showGatewayHelp(ctx);

  while (true) {
    const choice = await ctx.ui.select(gatewayMenuTitle(), mainMenuChoices());
    if (!choice) return;
    if (choice === "Fetch models/prices") await refreshGatewaysFromMenu(pi, ctx);
    if (choice === "List gateways") await listGateways(ctx);
    if (choice === "Add gateway") await addGateway(ctx);
    if (choice === "Test gateway") await testGatewayCommand(ctx);
    if (choice === "Prices") await openPriceMenu(pi, ctx);
    if (choice === "Overrides") await openOverridesMenu(pi, ctx);
    if (choice === "Speed") await openSpeedMenu(pi, ctx);
    if (choice === "Classifier") await openClassifierMenu(pi, ctx);
    if (choice === "Remove gateway") await removeGatewayCommand(ctx);
    if (choice === "Help") showGatewayHelp(ctx);
  }
}

async function refreshGatewaysFromMenu(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
  const gateways = loadConfig().gateways;
  if (gateways.length <= 1) {
    await refreshGateways(pi, ctx, gateways[0]?.name);
    return;
  }
  const choice = await ctx.ui.select("Fetch models/prices", ["All gateways", ...gateways.map((g) => g.name)]);
  if (!choice) return;
  await refreshGateways(pi, ctx, choice === "All gateways" ? undefined : choice);
}

async function testGatewayCommand(ctx: ExtensionCommandContext, name?: string): Promise<void> {
  if (!name && !ctx.hasUI) {
    ctx.ui.notify("Usage: /ai-gateway test <name>", "warning");
    return;
  }
  const gw = name ? loadConfig().gateways.find((g) => g.name === name) : await pickGateway(ctx);
  if (!gw) {
    if (name) ctx.ui.notify(`Gateway "${name}" is not in the config`, "warning");
    return;
  }

  ctx.ui.setStatus("ai-gateway", `Testing ${gw.name}...`);
  try {
    const ids = await fetchModelIds(gw);
    const filtered = filterModelIds(ids);
    ctx.ui.notify(`Gateway "${gw.name}" OK: ${ids.length} models total, ${filtered.length} usable`, "info");
  } catch (e) {
    ctx.ui.notify(`Gateway "${gw.name}" connection failed: ${e instanceof Error ? e.message : String(e)}`, "error");
  } finally {
    ctx.ui.setStatus("ai-gateway", undefined);
  }
}

async function removeGatewayCommand(ctx: ExtensionCommandContext, name?: string): Promise<void> {
  if (!name && !ctx.hasUI) {
    ctx.ui.notify("Usage: /ai-gateway remove <name>", "warning");
    return;
  }
  const gw = name ? loadConfig().gateways.find((g) => g.name === name) : await pickGateway(ctx);
  if (!gw) {
    if (name) ctx.ui.notify(`Gateway "${name}" does not exist`, "warning");
    return;
  }
  if (!name && !(await ctx.ui.confirm(`Remove gateway: ${gw.name}`, "Remove it from ai-gateway.json?"))) return;

  const config = loadConfig();
  saveConfig({ gateways: config.gateways.filter((g) => g.name !== gw.name) });
  clearGatewayCache(gw.name);
  updateSpeedStatus(ctx);
  ctx.ui.notify(`Removed gateway "${gw.name}". Restart Pi for it to fully take effect`, "info");
}

async function openPriceMenu(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
  if (!ctx.hasUI) return setPriceCommand(pi, ctx, []);
  const choice = await ctx.ui.select("AI Gateway prices", [
    "Show prices",
    "Set fallback preset",
    "Set manual model price",
    "Remove manual model price",
  ]);
  if (choice === "Show prices") await setPriceCommand(pi, ctx, ["show"]);
  if (choice === "Set fallback preset") await setPriceCommand(pi, ctx, ["preset"]);
  if (choice === "Set manual model price") await setPriceCommand(pi, ctx, ["manual"]);
  if (choice === "Remove manual model price") await setPriceCommand(pi, ctx, ["remove"]);
}

async function openOverridesMenu(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
  if (!ctx.hasUI) return overridesCommand(pi, ctx, "");
  const choice = await ctx.ui.select("AI Gateway overrides", ["List overrides", "Add override", "Remove override"]);
  if (choice === "List overrides") await overridesCommand(pi, ctx, "list");
  if (choice === "Add override") await overridesCommand(pi, ctx, "add");
  if (choice === "Remove override") await overridesCommand(pi, ctx, "remove");
}

async function pickModelId(ctx: ExtensionCommandContext, gw: GatewayConfig): Promise<string | undefined> {
  const cached = loadCache()[gw.name];
  const manual = "Enter model ID manually";
  const choice = Array.isArray(cached) && cached.length
    ? await ctx.ui.select(`Select model for ${gw.name}`, [...cached, manual]) : manual;
  return choice === manual ? ctx.ui.input("Model ID (e.g. gpt-6-luna)") : choice;
}

async function openClassifierMenu(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
  const { ui } = ctx;
  const action = ctx.hasUI ? await ui.select("AI Gateway classifiers", [
    "List classifiers", "Add classifier", "Edit classifier", "Test classifier", "Remove classifier",
  ]) : "List classifiers";
  if (!action) return;
  const gw = await pickGateway(ctx);
  if (!gw) return;
  const error = validateGateway(gw);
  if (error) return ui.notify(error, "error");
  let classifiers: Record<string, ClassifierConfig> = { ...gw.classifiers };
  const ids = Object.keys(classifiers);
  const adding = action === "Add classifier";
  if (!adding && !ids.length) return ui.notify(`No classifiers configured for "${gw.name}".`, "info");
  if (action === "List classifiers") {
    const lines = Object.entries(classifiers).map(([id, m]) =>
      `• ${id}: ${m.api}, ${m.contextWindow ?? DEFAULT_CONTEXT_WINDOW} tokens, ${(m.input ?? ["text"]).join(" + ")}`);
    return ui.notify(`Classifiers for "${gw.name}":\n${lines.join("\n")}`, "info");
  }

  const id = adding ? (await pickModelId(ctx, gw))?.trim() : await ui.select(`${action}: ${gw.name}`, ids);
  if (id === undefined) return;
  if (!id) return ui.notify("A non-empty model ID is required.", "warning");
  const current = Object.hasOwn(classifiers, id) ? classifiers[id] : undefined;
  if (adding && current) return ui.notify(`"${id}" already exists. Choose Edit classifier.`, "warning");
  if (action === "Test classifier") return testClassifier(ctx, gw, id);
  const removing = action === "Remove classifier";
  if (removing) {
    if (!await ui.confirm(`Remove classifier: ${gw.name}/${id}`, "This does not remove the chat model.")) return;
    delete classifiers[id];
  } else {
    const apis = Object.keys(CLASSIFIER_APIS) as ClassifierConfig["api"][];
    const labels = apis.map((api) => CLASSIFIER_APIS[api] + (current?.api === api ? " (current)" : ""));
    const choice = await ui.select(`Classifier API: ${gw.name}/${id}`, labels);
    if (!choice) return;
    const api = apis[labels.indexOf(choice)];
    const provider = api === "openai-decisions" ? "openai" : "typesafe";
    const suggested = current?.contextWindow ??
      ctx.modelRegistry?.findOfType?.("classifier", provider, id)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    const value = await ui.input(`Context window (Enter for ${suggested})`, String(suggested));
    if (value === undefined) return;
    const contextWindow = value.trim() ? toPositiveInt(value) : suggested;
    if (!contextWindow) return ui.notify("Context window must be a positive integer", "error");
    const inputs = ["Text only", "Text + image (Vision)"];
    if (current?.input?.includes("image")) inputs.reverse();
    const input = await ui.select("Classifier input", inputs);
    if (!input) return;
    classifiers = {
      ...classifiers,
      [id]: { api, contextWindow, input: input === "Text only" ? ["text"] : ["text", "image"] },
    };
  }

  const next = { ...gw, classifiers: Object.keys(classifiers).length ? classifiers : undefined };
  try {
    updateGateway(next);
  } catch (e) {
    return ui.notify(`Classifier was not saved: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
  if (!next.classifiers && !loadCache()[gw.name]?.length) {
    try {
      pi.unregisterProvider(gw.name);
    } catch (e) {
      return ui.notify(`Classifier removed from config. Retry /reload: ${e instanceof Error ? e.message : String(e)}`, "warning");
    }
  } else if (!await reregister(pi, next, ctx)) {
    return ui.notify("Classifier configuration saved but not applied. Retry /reload.", "warning");
  }
  ui.notify(`${removing ? "Removed" : "Saved"} classifier "${gw.name}/${id}".`, "info");
}

async function testClassifier(ctx: ExtensionCommandContext, gw: GatewayConfig, id: string): Promise<void> {
  const { ui, modelRegistry } = ctx;
  const model = modelRegistry?.findOfType?.("classifier", gw.name, id);
  if (!model || model.api !== gw.classifiers?.[id]?.api || model.baseUrl !== normalizeBaseUrl(gw.baseUrl)) {
    return ui.notify(`Classifier "${gw.name}/${id}" is not registered as configured. Use Pi 1.11+ and /reload.`, "warning");
  }
  const message = "The login API returns HTTP 502.";
  const warning = model.baseUrl.startsWith("http:") ? "\nHTTP sends the API key without encryption." : "";
  if (!await ui.confirm(`Test ${gw.name}/${id} (${model.api})`, `Send one potentially billable request: "${message}"${warning}`)) return;
  ui.setStatus("ai-gateway", `Testing ${gw.name}/${id}...`);
  const started = Date.now();
  const criteria = { product: "Product feature requests", technical: "Technical failures" };
  try {
    const result = await modelRegistry.classify(model, {
      state: { message },
      questions: { department: { type: "choice", instructions: "Which team should handle this ticket?", criteria } },
    }, { signal: ctx.signal, timeoutMs: FETCH_TIMEOUT_MS, maxRetries: 0 });
    if (result.stopReason !== "stop") {
      return ui.notify(`Classifier test failed: ${result.errorMessage ?? result.stopReason}`, "error");
    }
    const answer = result.answers.department;
    if (answer?.type !== "choice" || !Object.hasOwn(criteria, answer.choice)) {
      return ui.notify("Classifier test failed: invalid department answer.", "error");
    }
    const usage = result.usage ? `, ${result.usage.totalTokens} tokens` : "";
    ui.notify(`${gw.name}/${id}: ${answer.choice} (confidence ${answer.confidence}, ${Date.now() - started} ms${usage})\n` +
      `Probabilities: ${JSON.stringify(answer.probabilities)}`, "info");
  } catch (e) {
    ui.notify(`Classifier test failed: ${e instanceof Error ? e.message : String(e)}`, "error");
  } finally {
    ui.setStatus("ai-gateway", undefined);
  }
}

async function openSpeedMenu(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
  const choice = await ctx.ui.select("AI Gateway speed", ["List speeds", "Add / update speed", "Remove speed"]);
  if (choice === "List speeds") await speedCommand(pi, ctx, ["list"]);
  if (choice === "Add / update speed") await speedCommand(pi, ctx, ["add"]);
  if (choice === "Remove speed") await speedCommand(pi, ctx, ["remove"]);
}

async function speedCommand(pi: ExtensionAPI, ctx: ExtensionCommandContext, args: string[]): Promise<void> {
  const [action = "list", rawModelId, rawSpeed] = args;
  if (!["list", "add", "remove"].includes(action) || args.length > (action === "add" ? 3 : action === "remove" ? 2 : 1)) {
    ctx.ui.notify("Usage: /ai-gateway speed list | add [modelID] [off|fast|ultrafast] | remove [modelID]", "warning");
    return;
  }
  const gw = await pickGateway(ctx);
  if (!gw) return;
  let speed = { ...gw.speed };
  const ids = Object.keys(speed);

  if (action === "list") {
    ctx.ui.notify(ids.length === 0
      ? `No speed settings configured for gateway "${gw.name}".`
      : `Speed settings for "${gw.name}" (requested, not backend-confirmed):\n` +
        ids.map((id) => `• ${id}: ${SPEED_LABELS[speed[id]]}`).join("\n"), "info");
    return;
  }

  let modelId: string | undefined = rawModelId;
  if (modelId === undefined && ctx.hasUI) {
    if (action === "add") {
      modelId = await ctx.ui.input("Model ID (e.g. gpt-5.5)");
    } else {
      if (ids.length === 0) {
        ctx.ui.notify(`No speed settings configured for gateway "${gw.name}".`, "info");
        return;
      }
      const choices = ids.map((id) => `${id} — ${SPEED_LABELS[speed[id]]}`);
      const choice = await ctx.ui.select("Remove model speed", choices);
      if (choice === undefined) return;
      modelId = ids[choices.indexOf(choice)];
    }
    if (modelId === undefined) return;
  }
  modelId = modelId?.trim();
  if (!modelId) {
    ctx.ui.notify("A non-empty model ID is required.", "warning");
    return;
  }

  if (action === "remove") {
    if (!Object.hasOwn(speed, modelId)) {
      ctx.ui.notify(`No speed setting configured for model "${modelId}".`, "warning");
      return;
    }
    delete speed[modelId];
  } else {
    let mode: unknown = rawSpeed;
    if (mode === undefined && ctx.hasUI) {
      const modes = Object.keys(SPEED_LABELS) as ModelSpeed[];
      const current = speed[modelId] ?? "off";
      const choices = modes.map((value) => `${SPEED_LABELS[value]}${value === current ? " (current)" : ""}`);
      const choice = await ctx.ui.select(
        `Speed: ${gw.name}/${modelId}\nRequests a service tier; backend eligibility and extra charges may apply.`, choices,
      );
      if (choice === undefined) return;
      mode = modes[choices.indexOf(choice)];
    }
    if (!isModelSpeed(mode)) {
      ctx.ui.notify("Speed must be off, fast, or ultrafast.", "warning");
      return;
    }
    const registered = ctx.modelRegistry?.find(gw.name, modelId);
    const responsesIds = buildOpenAIResponsesModelIds(findPiAiDataDir() ?? "");
    const discovered = registered !== undefined || (loadCache()[gw.name] ?? []).includes(modelId);
    const api = discovered || gw.overrides?.[modelId]?.api !== undefined || gw.api !== undefined || responsesIds.has(modelId)
      ? resolveModelApi(gw, modelId, responsesIds) : undefined;
    const error = modelSpeedError(modelId, api, mode);
    if (error) {
      ctx.ui.notify(error, "warning");
      return;
    }
    speed = { ...speed, [modelId]: mode };
    if (!discovered) {
      ctx.ui.notify(`Model "${modelId}" has not been discovered; this setting applies once it is available on a compatible API.`, "warning");
    }
  }

  const next = { ...gw, speed: Object.keys(speed).length > 0 ? speed : undefined };
  try {
    updateGateway(next);
  } catch (error) {
    ctx.ui.notify(`Speed setting was not saved: ${error instanceof Error ? error.message : String(error)}`, "error");
    return;
  }
  const applied = await reregister(pi, next, ctx);
  const change = action === "remove" ? "Removed speed setting" : `Saved ${SPEED_LABELS[speed[modelId]]} request mode`;
  ctx.ui.notify(`${change} for "${gw.name}/${modelId}". ` + (applied
    ? "Subsequent requests use the updated configuration; backend tier application is not confirmed."
    : "Configuration saved, but could not be applied; retry /ai-gateway fetch."), applied ? "info" : "warning");
}

function showGatewayHelp(ctx: ExtensionCommandContext): void {
  ctx.ui.notify(
    "Usage:\n" +
      "  /ai-gateway                 Open interactive menu\n" +
      "  /ai-gateway add             Add gateway\n" +
      "  /ai-gateway list            List gateways\n" +
      "  /ai-gateway fetch [name]    Refetch models/prices\n" +
      "  /ai-gateway test <name>     Test gateway\n" +
      "  /ai-gateway remove <name>   Remove gateway\n" +
      "  /ai-gateway overrides       Model metadata overrides\n" +
      "  /ai-gateway speed           Model speed settings (list | add | remove)\n" +
      "  /ai-gateway classifier      Manage and test native classifiers\n" +
      "  /ai-gateway set-price       Prices and presets",
    "info",
  );
}

export interface RefreshResult {
  requested: number;
  ok: number;
  failed: number;
  modelCount: number;
}

export async function refreshGateways(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  name?: string,
): Promise<RefreshResult> {
  const config = loadConfig();
  if (config.gateways.length === 0) {
    ctx.ui.notify("No gateways configured. Run /ai-gateway add first", "warning");
    return { requested: 0, ok: 0, failed: 0, modelCount: 0 };
  }

  const targetName = name?.trim();
  const targets = targetName ? config.gateways.filter((g) => g.name === targetName) : config.gateways;
  if (targetName && targets.length === 0) {
    ctx.ui.notify(`Gateway "${targetName}" is not in the config`, "warning");
    return { requested: 0, ok: 0, failed: 0, modelCount: 0 };
  }

  clearPresetPriceCache();
  const dataDir = findPiAiDataDir() ?? "";
  const catalog = buildCatalogIndex(dataDir);
  const openAIResponsesModelIds = buildOpenAIResponsesModelIds(dataDir);
  const summary: RefreshResult = { requested: targets.length, ok: 0, failed: 0, modelCount: 0 };

  ctx.ui.setStatus("ai-gateway", `Fetching ${targetName ?? `${targets.length} gateways`}...`);
  try {
    for (const gw of targets) {
      const err = validateGateway(gw);
      if (err) {
        summary.failed += 1;
        ctx.ui.notify(`Skipping gateway "${gw.name ?? "(unnamed)"}": ${err}`, "error");
        continue;
      }

      const result = await registerGateway(pi, gw, catalog, readModelCache(), openAIResponsesModelIds);
      if (result.ok && !result.degraded) {
        summary.ok += 1;
        summary.modelCount += result.modelCount;
        ctx.ui.notify(`Gateway "${result.gateway}" refreshed: ${result.modelCount} models/prices`, "info");
      } else if (result.degraded) {
        summary.failed += 1;
        ctx.ui.notify(`Gateway "${result.gateway}" refresh failed: ${result.error}. Using ${result.modelCount} cached models.`, "warning");
      } else {
        summary.failed += 1;
        ctx.ui.notify(`Gateway "${result.gateway}" refresh failed: ${result.error}`, "error");
      }
    }

    if (targets.length > 1) {
      ctx.ui.notify(
        `Fetch complete: ${summary.ok}/${summary.requested} gateways, ${summary.modelCount} models` +
          (summary.failed ? `, ${summary.failed} failed` : ""),
        summary.failed ? "warning" : "info",
      );
    }
    return summary;
  } finally {
    ctx.ui.setStatus("ai-gateway", undefined);
    updateSpeedStatus(ctx);
  }
}

// ---------------------------------------------------------------------------
// /ai-gateway set-price — configure gateway price discovery and fallbacks
// ---------------------------------------------------------------------------

function updateGateway(gateway: GatewayConfig): void {
  const config = loadConfig();
  saveConfig({ gateways: config.gateways.map((item) => (item.name === gateway.name ? gateway : item)) });
}

function parseNonNegativeNumber(value: string): number | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const number = Number(trimmed);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

async function setPriceCommand(pi: ExtensionAPI, ctx: ExtensionCommandContext, args: string[]): Promise<void> {
  const gw = await pickGateway(ctx);
  if (!gw) return;
  const [action = "show", ...rest] = args;

  switch (action) {
    case "show": {
      const manual = Object.entries(gw.overrides ?? {}).filter(([, override]) => override.cost !== undefined);
      const lines = [
        `Gateway: ${gw.name}`,
        `Fallback preset: ${gw.pricePreset ?? "none"}`,
        `Manual model prices: ${manual.length}`,
        ...manual.map(([id, override]) => `• ${id}: ${JSON.stringify(override.cost)}`),
      ];
      ctx.ui.notify(lines.join("\n"), "info");
      return;
    }
    case "preset": {
      let value: string | undefined = rest[0]?.toLowerCase();
      if (!value && ctx.hasUI) {
        value = (await ctx.ui.select("Price fallback preset", ["none", "models-dev", "basellm"])) ?? undefined;
      }
      if (value !== "none" && value !== "models-dev" && value !== "basellm") {
        ctx.ui.notify("Usage: /ai-gateway set-price preset <none|models-dev|basellm>", "warning");
        return;
      }
      const next: GatewayConfig = { ...gw, pricePreset: value === "none" ? undefined : value };
      updateGateway(next);
      ctx.ui.notify(`Price fallback for "${gw.name}" set to ${value}.` +
        (next.pricePreset ? ` Run /ai-gateway fetch ${gw.name} to download prices.` : ""), "info");
      await reregister(pi, next, ctx);
      return;
    }
    case "manual": {
      let [modelId, inputRaw, outputRaw, cacheReadRaw, cacheWriteRaw] = rest as Array<string | undefined>;
      if (!modelId && ctx.hasUI) modelId = (await ctx.ui.input("Model ID (e.g. gpt-5.6-sol)")) ?? undefined;
      if (!modelId) return;

      if (inputRaw === undefined && ctx.hasUI) inputRaw = (await ctx.ui.input("Input USD per 1M tokens", "0")) ?? undefined;
      if (outputRaw === undefined && ctx.hasUI) outputRaw = (await ctx.ui.input("Output USD per 1M tokens", "0")) ?? undefined;
      if (cacheReadRaw === undefined && ctx.hasUI) cacheReadRaw = (await ctx.ui.input("Cache read USD per 1M tokens", "0")) ?? undefined;
      if (cacheWriteRaw === undefined && ctx.hasUI) cacheWriteRaw = (await ctx.ui.input("Cache write USD per 1M tokens", "0")) ?? undefined;

      const parsed = [inputRaw, outputRaw, cacheReadRaw ?? "0", cacheWriteRaw ?? "0"].map((value) =>
        parseNonNegativeNumber(value ?? ""),
      );
      if (parsed.some((value) => value === null)) {
        ctx.ui.notify("Prices must be non-negative numbers", "error");
        return;
      }
      const [input, output, cacheRead, cacheWrite] = parsed as number[];
      const overrides = { ...(gw.overrides ?? {}) };
      overrides[modelId] = {
        ...(overrides[modelId] ?? {}),
        cost: { input, output, cacheRead, cacheWrite },
      };
      const next = { ...gw, overrides };
      updateGateway(next);
      ctx.ui.notify(`Saved manual price for "${modelId}"; re-registering...`, "info");
      await reregister(pi, next, ctx);
      return;
    }
    case "remove": {
      const overrides = { ...(gw.overrides ?? {}) };
      let modelId: string | undefined = rest[0];
      if (!modelId && ctx.hasUI) {
        const manual = Object.entries(overrides).flatMap(([id, override]) => override.cost ? [id] : []);
        if (manual.length === 0) {
          ctx.ui.notify(`No manual prices configured for gateway "${gw.name}"`, "info");
          return;
        }
        modelId = (await ctx.ui.select("Remove manual model price", manual)) ?? undefined;
      }
      if (!modelId) {
        ctx.ui.notify("Usage: /ai-gateway set-price remove <modelID>", "warning");
        return;
      }
      const current = overrides[modelId];
      if (!current?.cost) {
        ctx.ui.notify(`No manual price configured for "${modelId}"`, "warning");
        return;
      }
      const { cost: _cost, ...metadataOverride } = current;
      if (Object.keys(metadataOverride).length > 0) overrides[modelId] = metadataOverride;
      else delete overrides[modelId];
      const next = { ...gw, overrides: Object.keys(overrides).length > 0 ? overrides : undefined };
      updateGateway(next);
      ctx.ui.notify(`Removed manual price for "${modelId}"; re-registering...`, "info");
      await reregister(pi, next, ctx);
      return;
    }
    default:
      ctx.ui.notify(
        "Usage: /ai-gateway set-price [show|preset <none|models-dev|basellm>|manual <modelID> <input> <output> [cacheRead] [cacheWrite]|remove <modelID>]",
        "info",
      );
  }
}

// ---------------------------------------------------------------------------
// /ai-gateway overrides — interactively configure per-model metadata overrides
// ---------------------------------------------------------------------------

/** Parse a positive integer; returns null when invalid. */
export function toPositiveInt(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Pick the target gateway: return it directly when there's only one, otherwise show a selector. */
async function pickGateway(ctx: ExtensionCommandContext): Promise<GatewayConfig | null> {
  const config = loadConfig();
  if (config.gateways.length === 0) {
    ctx.ui.notify("No gateways configured. Run /ai-gateway add first", "warning");
    return null;
  }
  if (config.gateways.length === 1) return config.gateways[0];
  if (!ctx.hasUI) {
    ctx.ui.notify("Multiple gateways configured. Use /ai-gateway in interactive mode to select one.", "warning");
    return null;
  }
  const picked = await ctx.ui.select("Select gateway", config.gateways.map((g) => g.name));
  if (!picked) return null;
  return config.gateways.find((g) => g.name === picked) ?? null;
}

async function overridesCommand(pi: ExtensionAPI, ctx: ExtensionCommandContext, args: string): Promise<void> {
  const { ui } = ctx;
  const gw = await pickGateway(ctx);
  if (!gw) return;
  const trimmed = args.trim();
  const [sub, ...rest] = trimmed ? trimmed.split(/\s+/) : ["list"];
  const config = loadConfig();
  const current = config.gateways.find((g) => g.name === gw.name) ?? gw;

  switch (sub ?? "list") {
    case "list": {
      const ov = current.overrides ?? {};
      const keys = Object.keys(ov);
      if (keys.length === 0) {
        ui.notify(`No overrides configured for gateway "${current.name}". Run /ai-gateway overrides add`, "info");
        return;
      }
      const lines = keys.map((id) => `• ${id}: ${JSON.stringify(ov[id])}`);
      ui.notify(`Overrides for gateway "${current.name}":\n${lines.join("\n")}`, "info");
      return;
    }
    case "remove": {
      const ov = { ...(current.overrides ?? {}) };
      let modelId: string | undefined = rest[0];
      if (!modelId && ctx.hasUI) {
        const keys = Object.keys(ov);
        if (keys.length === 0) {
          ui.notify(`No overrides configured for gateway "${current.name}"`, "info");
          return;
        }
        modelId = (await ui.select("Remove model override", keys)) ?? undefined;
      }
      if (!modelId) {
        ui.notify("Usage: /ai-gateway overrides remove <modelID>", "warning");
        return;
      }
      if (!(modelId in ov)) {
        ui.notify(`No override configured for model "${modelId}"`, "warning");
        return;
      }
      delete ov[modelId];
      const next = { ...current, overrides: Object.keys(ov).length > 0 ? ov : undefined };
      saveConfig({ gateways: config.gateways.map((g) => (g.name === next.name ? next : g)) });
      ui.notify(`Removed override for "${modelId}", re-registering...`, "info");
      await reregister(pi, next, ctx);
      return;
    }
    case "add":
      return overridesAdd(pi, ctx, current, rest);
    default:
      ui.notify("Usage: /ai-gateway overrides list | add [modelID] [contextWindow] [maxTokens] | remove <modelID>", "info");
  }
}

/** Re-register a gateway so config changes take effect immediately (no restart needed). */
async function reregister(pi: ExtensionAPI, gw: GatewayConfig, ctx: ExtensionCommandContext): Promise<boolean> {
  ctx.ui.setStatus("ai-gateway", `Re-registering ${gw.name}...`);
  try {
    const error = validateGateway(gw);
    if (error) throw new Error(error);
    const cached = readModelCache()[gw.name] ?? [];
    if (!cached.length && !classifierCount(gw)) {
      ctx.ui.notify(`No cached models for "${gw.name}". Run /ai-gateway fetch ${gw.name}.`, "warning");
      return false;
    }
    const dataDir = findPiAiDataDir() ?? "";
    registerModels(pi, gw, buildCatalogIndex(dataDir), cached, buildOpenAIResponsesModelIds(dataDir));
    ctx.ui.notify(`Gateway "${gw.name}" re-registered: ${cached.length} chat models, ${classifierCount(gw)} classifiers`, "info");
    return true;
  } catch (error) {
    ctx.ui.notify(`Re-registration failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    return false;
  } finally {
    ctx.ui.setStatus("ai-gateway", undefined);
    updateSpeedStatus(ctx);
  }
}

async function overridesAdd(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  gw: GatewayConfig,
  args: string[],
): Promise<void> {
  const { ui } = ctx;
  const catalog = buildCatalogIndex(findPiAiDataDir() ?? "");
  const currentOv = { ...(gw.overrides ?? {}) };

  // Argument form: /ai-gateway overrides add <modelID> [contextWindow] [maxTokens]
  let modelId: string | undefined = args[0];
  const argCtx = toPositiveInt(args[1] ?? "");
  const argMax = toPositiveInt(args[2] ?? "");

  if (!modelId && ctx.hasUI) modelId = await pickModelId(ctx, gw);
  if (!modelId) return;
  modelId = modelId.trim();
  if (!modelId) {
    ui.notify("A non-empty model ID is required.", "warning");
    return;
  }

  const catalogBase = borrowMeta(catalog, modelId);
  const existingOverride = currentOv[modelId] ?? {};
  const base = applyOverrides(modelId, catalogBase, currentOv);
  const curCtx = base.contextWindow;
  const curMax = base.maxTokens;
  const curReasoning = base.reasoning;
  let api = existingOverride.api;
  if (ctx.hasUI) {
    const values = [undefined, DEFAULT_API, OPENAI_RESPONSES_API] as const;
    const labels = ["Auto (follow gateway)", "Chat Completions (/v1/chat/completions)", "Responses (/v1/responses)"];
    const choices = ["Keep", ...labels.map((label, i) => `${label}${values[i] === api ? " (current)" : ""}`)];
    const choice = await ui.select(
      `API routing: ${gw.name}/${modelId} (effective: ${resolveModelApi(gw, modelId, buildOpenAIResponsesModelIds(findPiAiDataDir() ?? ""))})\nAuto removes the model API override and follows gateway routing. The backend must support the selected API.`,
      choices,
    );
    if (choice === undefined) return;
    if (choice !== "Keep") api = values[choices.indexOf(choice) - 1];
  }

  let contextWindow: number | undefined;
  if (argCtx !== null) {
    contextWindow = argCtx;
  } else if (ctx.hasUI) {
    const input = await ui.input(
      `Context window (current ${curCtx}, Enter to keep, e.g. 272000)`,
      String(curCtx),
    );
    if (input === undefined) return;
    if (input.trim() !== "") {
      const n = toPositiveInt(input);
      if (n === null) {
        ui.notify("Context window must be a positive integer", "error");
        return;
      }
      contextWindow = n;
    }
  }

  let maxTokens: number | undefined;
  if (argMax !== null) {
    maxTokens = argMax;
  } else if (ctx.hasUI) {
    const input = await ui.input(`Max output tokens (current ${curMax}, Enter to keep)`, String(curMax));
    if (input === undefined) return;
    if (input.trim() !== "") {
      const n = toPositiveInt(input);
      if (n === null) {
        ui.notify("maxTokens must be a positive integer", "error");
        return;
      }
      maxTokens = n;
    }
  }

  let reasoning: boolean | undefined;
  if (ctx.hasUI) {
    const choice = await ui.select("Thinking support", [
      "Keep",
      `true (current ${curReasoning})`,
      `false (current ${curReasoning})`,
    ]);
    if (choice === undefined) return;
    if (choice.startsWith("true")) reasoning = true;
    else if (choice.startsWith("false")) reasoning = false;
  }

  const ov: Partial<ModelMeta> = {};
  if (contextWindow !== undefined) ov.contextWindow = contextWindow;
  if (maxTokens !== undefined) ov.maxTokens = maxTokens;
  if (reasoning !== undefined) ov.reasoning = reasoning;
  if (ctx.hasUI && (reasoning ?? curReasoning)) {
    const choice = await ui.select(
      `Extended thinking levels (current xhigh: ${base.thinkingLevelMap?.xhigh ?? "unsupported"}, max: ${base.thinkingLevelMap?.max ?? "unsupported"})\nOnly enable levels supported by your gateway/model. Lower-level mappings are preserved.`,
      ["Keep", "Disable xhigh / max", "Enable xhigh only", "Enable max only", "Enable xhigh + max"],
    );
    if (choice === undefined) return;
    if (choice !== "Keep") {
      ov.thinkingLevelMap = {
        ...base.thinkingLevelMap,
        xhigh: choice === "Enable xhigh only" || choice === "Enable xhigh + max"
          ? base.thinkingLevelMap?.xhigh ?? "xhigh" : null,
        max: choice === "Enable max only" || choice === "Enable xhigh + max"
          ? base.thinkingLevelMap?.max ?? "max" : null,
      };
    }
  }

  let input: ModelMeta["input"] | undefined;
  if (ctx.hasUI) {
    const current = isModelInput(base.input) ? base.input.join(" + ") : "invalid";
    const choice = await ui.select(`Model input (current: ${current})`, ["Keep", "Text only", "Text + image (Vision)"]);
    if (choice === undefined) return;
    if (choice === "Text only") input = ["text"];
    if (choice === "Text + image (Vision)") input = ["text", "image"];
  }

  currentOv[modelId] = Object.keys(ov).length > 0
    ? stripRedundant({ [modelId]: { ...existingOverride, ...ov } }, catalog)[modelId] ?? {}
    : { ...existingOverride };
  if (api === undefined) delete currentOv[modelId].api;
  else currentOv[modelId].api = api;
  if (input) currentOv[modelId].input = input;
  if (Object.keys(currentOv[modelId]).length === 0) delete currentOv[modelId];

  const changed = api !== existingOverride.api || input !== undefined || Object.keys(ov).length > 0;
  if (!changed) {
    ui.notify("No changes", "info");
    return;
  }
  const next = { ...gw, overrides: Object.keys(currentOv).length > 0 ? currentOv : undefined };
  try {
    updateGateway(next);
  } catch (error) {
    ui.notify(`Override was not saved: ${error instanceof Error ? error.message : String(error)}`, "error");
    return;
  }
  const applied = await reregister(pi, next, ctx);
  ui.notify(`Saved override for "${gw.name}/${modelId}". ` + (applied
    ? "Subsequent requests use the updated configuration."
    : "Configuration saved, but could not be applied; retry /ai-gateway fetch."), applied ? "info" : "warning");
}

/** Drop overrides that match the catalog value, keeping the config clean. */
function stripRedundant(
  overrides: Record<string, Partial<ModelMeta>>,
  catalog: Map<string, ModelMeta>,
): Record<string, Partial<ModelMeta>> {
  const cleaned: Record<string, Partial<ModelMeta>> = {};
  for (const [id, ov] of Object.entries(overrides)) {
    const base = borrowMeta(catalog, id);
    const diff: Partial<ModelMeta> = {};
    for (const key of Object.keys(ov) as Array<keyof ModelMeta>) {
      // Keep explicit protocol intent even when today's gateway/catalog default matches.
      if (key === "api") {
        if (ov.api !== undefined) diff.api = ov.api;
        continue;
      }
      if (key === "cost") {
        if (ov.cost !== undefined) diff.cost = ov.cost;
        continue;
      }
      if (key === "name" && ov.name !== undefined && ov.name !== base.name) diff.name = ov.name;
      else if (key === "reasoning" && ov.reasoning !== undefined && ov.reasoning !== base.reasoning) diff.reasoning = ov.reasoning;
      else if (key === "thinkingLevelMap" && ov.thinkingLevelMap !== undefined && ov.thinkingLevelMap !== base.thinkingLevelMap) diff.thinkingLevelMap = ov.thinkingLevelMap;
      else if (key === "input" && ov.input !== undefined) diff.input = ov.input;
      else if (key === "contextWindow" && ov.contextWindow !== undefined && ov.contextWindow !== base.contextWindow) diff.contextWindow = ov.contextWindow;
      else if (key === "maxTokens" && ov.maxTokens !== undefined && ov.maxTokens !== base.maxTokens) diff.maxTokens = ov.maxTokens;
      else if (key === "compat" && ov.compat !== undefined && ov.compat !== base.compat) diff.compat = ov.compat;
    }
    if (Object.keys(diff).length > 0) cleaned[id] = diff;
  }
  return cleaned;
}

export function createGatewayConfig(name: string, baseUrl: string, apiKey: string): GatewayConfig {
  return {
    name: name.trim(),
    baseUrl: baseUrl.trim(),
    apiKey: apiKey.trim(),
    apiRouting: DEFAULT_API_ROUTING,
  };
}

async function addGateway(ctx: ExtensionCommandContext): Promise<void> {
  const { ui } = ctx;
  if (!ctx.hasUI) {
    ui.notify("Interactive wizard is not supported in this mode. Edit ~/.pi/agent/ai-gateway.json directly", "warning");
    return;
  }

  const name = await ui.input("Gateway name (models will show as name/modelID, e.g. newapi)");
  if (!name) return;

  const baseUrlInput = await ui.input("Base URL (e.g. https://your-gateway.com/v1)");
  if (!baseUrlInput) return;

  const apiKey = await ui.input("API Key (written to the local config file, permissions 600)");
  if (!apiKey) return;

  const gw = createGatewayConfig(name, baseUrlInput, apiKey);
  const err = validateGateway(gw);
  if (err) {
    ui.notify(`Invalid config: ${err}`, "error");
    return;
  }

  const config = loadConfig();
  if (config.gateways.some((g) => g.name === gw.name)) {
    const replace = await ui.confirm("Gateway already exists", `Overwrite "${gw.name}"?`);
    if (!replace) return;
    config.gateways = config.gateways.filter((g) => g.name !== gw.name);
  }
  config.gateways.push(gw);
  saveConfig(config);
  clearGatewayCache(gw.name);
  ui.notify(`Saved gateway "${gw.name}". Choose Classifier or Fetch models/prices (/ai-gateway fetch ${gw.name}).`, "info");
}

async function listGateways(ctx: ExtensionCommandContext): Promise<void> {
  const config = loadConfig();
  if (config.gateways.length === 0) {
    ctx.ui.notify("No gateways configured. Run /ai-gateway add, or edit ~/.pi/agent/ai-gateway.json", "info");
    return;
  }
  const cache = loadCache();
  const lines = config.gateways.map((g) => {
    const cached = cache[g.name];
    const modelInfo = cached && cached.length > 0 ? `${cached.length} models (cached)` : "not fetched";
    const priceInfo = g.pricePreset ? `price fallback ${g.pricePreset}` : "gateway prices only";
    return `• ${g.name} → ${normalizeBaseUrl(g.baseUrl)}（${modelInfo}; ${classifierCount(g)} classifiers; ${priceInfo}; fetch: /ai-gateway fetch ${g.name}）`;
  });
  if (!findPiAiDataDir()) {
    lines.push("Pi's built-in model catalog was not found. Using default metadata and your overrides.");
  }
  ctx.ui.notify(`${config.gateways.length} gateways configured:\n${lines.join("\n")}`, "info");
}

export default async function (pi: ExtensionAPI): Promise<void> {
  const command = {
    description: "Manage AI gateways",
    handler: (args: string, ctx: ExtensionCommandContext) => gatewayCommand(pi, args, ctx),
  };
  pi.registerCommand("ai-gateway", command);
  pi.on("session_start", (_event, ctx) => updateSpeedStatus(ctx));
  pi.on("model_select", (_event, ctx) => updateSpeedStatus(ctx));

  const config = loadConfig();
  if (!config.gateways.length) return;

  const cache = readModelCache();
  const dataDir = findPiAiDataDir() ?? "";
  const catalog = buildCatalogIndex(dataDir);
  const openAIResponsesModelIds = buildOpenAIResponsesModelIds(dataDir);

  for (const gw of config.gateways) {
    const err = validateGateway(gw);
    if (err) {
      console.error(`[ai-gateway] Skipping gateway "${gw.name ?? "(unnamed)"}": ${err}`);
      continue;
    }
    const cached = cache[gw.name] ?? [];
    if (!cached.length && !classifierCount(gw)) continue;
    try {
      registerModels(pi, gw, catalog, cached, openAIResponsesModelIds);
    } catch (e) {
      console.error(`[ai-gateway] Gateway "${gw.name}" error: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
