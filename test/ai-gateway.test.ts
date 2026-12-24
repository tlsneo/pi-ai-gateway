import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import aiGatewayExtension, {
  applyOverrides,
  borrowMeta,
  buildCatalogIndex,
  buildOpenAIResponsesModelIds,
  configPath,
  createGatewayConfig,
  filterModelIds,
  findPiAiDataDir,
  gatewayCommand,
  loadCache,
  loadConfig,
  normalizeBaseUrl,
  parseGatewayConfig,
  refreshGateways,
  registerGateway,
  resolveModelApi,
  saveCache,
  saveConfig,
  toPositiveInt,
  validateGateway,
  type ModelMeta,
} from "../extensions/ai-gateway.ts";
import {
  ZERO_COST,
  findCatalogCost,
  findModelsDevCost,
  parseNewApiPricing,
  parseNewApiRatioCatalog,
  parseTieredBillingExpr,
  resolveModelCost,
} from "../src/pricing.ts";

// ---------------------------------------------------------------------------
// command menu
// ---------------------------------------------------------------------------

test("extension: registers gateway command", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gateway-command-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousWarn = console.warn;
  process.env.PI_CODING_AGENT_DIR = dir;
  console.warn = () => {};
  const commands: string[] = [];
  const events: string[] = [];

  try {
    await aiGatewayExtension({
      registerCommand(name: string) {
        commands.push(name);
      },
      on(name: string) { events.push(name); },
    } as unknown as Parameters<typeof aiGatewayExtension>[0]);

    assert.deepEqual(commands, ["ai-gateway"]);
    assert.deepEqual(events, ["session_start", "model_select"]);
  } finally {
    console.warn = previousWarn;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gatewayCommand: blank args opens an interactive menu", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gateway-menu-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const menus: string[][] = [];

  try {
    await gatewayCommand({} as Parameters<typeof gatewayCommand>[0], "", {
      hasUI: true,
      ui: {
        select: async (_title: string, options: string[]) => {
          menus.push(options);
          return undefined;
        },
        notify() {},
        setStatus() {},
      },
    } as unknown as Parameters<typeof gatewayCommand>[2]);

    assert.deepEqual(menus[0], ["Add gateway", "List gateways", "Help"]);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("overrides TUI: saves extended levels, preserves metadata, and re-registers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gateway-thinking-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  saveCache({ gw: ["test-thinking"] });

  try {
    for (const scenario of [
      { choice: "Enable xhigh only", xhigh: "xhigh", max: null },
      { choice: "Enable max only", xhigh: null, max: "max" },
      { choice: "Enable xhigh + max", xhigh: "xhigh", max: "max" },
      { choice: "Disable xhigh / max", xhigh: null, max: null },
      { choice: "Keep", xhigh: null, max: null },
      { choice: "Keep", xhigh: "provider-xhigh", max: null, existing: true },
      { choice: "Enable xhigh + max", xhigh: "provider-xhigh", max: "max", existing: true },
      { choice: undefined, cancelled: true },
      { choice: "Keep", disable: true },
    ]) {
      const initial: Partial<ModelMeta> = {
        reasoning: scenario.existing ?? false,
        contextWindow: 250000,
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        thinkingLevelMap: {
          off: "none", minimal: null, low: null, high: "provider-high",
          xhigh: scenario.existing ? "provider-xhigh" : null, max: null,
        },
      };
      saveConfig({ gateways: [{
        name: "gw", baseUrl: "https://gateway.example/v1", apiKey: "sk-test",
        overrides: { "test-thinking": initial, untouched: { maxTokens: 42 } },
      }] });
      const before = fs.readFileSync(configPath(), "utf8");
      let registered: ModelMeta | undefined;
      let levelsPrompted = false;
      const pi = {
        registerProvider(_name: string, config: { models: ModelMeta[] }) {
          registered = config.models[0];
        },
      } as unknown as Parameters<typeof gatewayCommand>[0];
      const ctx = {
        hasUI: true,
        ui: {
          async select(title: string, choices: string[]) {
            if (title === "AI Gateway overrides") return "Add override";
            if (title === "Select model for gw") return "test-thinking";
            if (title.startsWith("API routing:") || title.startsWith("Model input")) return "Keep";
            if (title === "Thinking support") return choices[scenario.existing ? 0 : scenario.disable ? 2 : 1];
            assert.match(title, /^Extended thinking levels/);
            assert.ok(choices.includes("Enable max only"));
            levelsPrompted = true;
            return scenario.choice;
          },
          async input(title: string) {
            return title.startsWith("Model ID") ? "test-thinking" : "";
          },
          notify() {},
          setStatus() {},
        },
      } as unknown as Parameters<typeof gatewayCommand>[2];

      await gatewayCommand(pi, "overrides", ctx);
      assert.equal(levelsPrompted, !scenario.disable);
      if (scenario.cancelled || (scenario.existing && scenario.choice === "Keep")) {
        assert.equal(fs.readFileSync(configPath(), "utf8"), before);
        assert.equal(registered, undefined);
        continue;
      }
      const overrides = loadConfig().gateways[0].overrides!;
      assert.deepEqual(overrides.untouched, { maxTokens: 42 });
      const saved = overrides["test-thinking"];
      assert.equal(registered?.reasoning, !scenario.disable);
      assert.equal(saved.contextWindow, initial.contextWindow);
      assert.deepEqual(saved.cost, initial.cost);
      const expectedMap = scenario.disable ? initial.thinkingLevelMap : {
        ...initial.thinkingLevelMap, xhigh: scenario.xhigh, max: scenario.max,
      };
      assert.deepEqual(saved.thinkingLevelMap, expectedMap);
      assert.deepEqual(registered?.thinkingLevelMap, expectedMap);
    }
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// parseGatewayConfig
// ---------------------------------------------------------------------------

test("parseGatewayConfig: accepts a valid config", () => {
  const r = parseGatewayConfig(JSON.stringify({ gateways: [{ name: "newapi", baseUrl: "https://x/v1", apiKey: "sk-1" }] }));
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.value.gateways.length, 1);
});

test("parseGatewayConfig: rejects broken JSON", () => {
  const r = parseGatewayConfig("{ not json");
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /JSON/);
});

test("parseGatewayConfig: rejects non-object top level", () => {
  assert.equal(parseGatewayConfig("[1,2]").ok, false);
  assert.equal(parseGatewayConfig("null").ok, false);
});

test("parseGatewayConfig: rejects non-array gateways", () => {
  assert.equal(parseGatewayConfig('{"gateways": "x"}').ok, false);
});

test("parseGatewayConfig: missing gateways defaults to empty array", () => {
  const r = parseGatewayConfig("{}");
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.value.gateways, []);
});

// ---------------------------------------------------------------------------
// validateGateway
// ---------------------------------------------------------------------------

test("validateGateway: accepts a valid gateway", () => {
  assert.equal(validateGateway({ name: "newapi", baseUrl: "https://x/v1", apiKey: "sk-1" }), null);
});

test("validateGateway: rejects invalid names", () => {
  assert.ok(validateGateway({ name: "bad name!", baseUrl: "https://x/v1", apiKey: "sk-1" }));
  assert.ok(validateGateway({ name: "", baseUrl: "https://x/v1", apiKey: "sk-1" }));
});

test("validateGateway: rejects names colliding with built-in providers", () => {
  assert.match(validateGateway({ name: "openai", baseUrl: "https://x/v1", apiKey: "sk-1" }), /collides with a built-in/);
  assert.match(validateGateway({ name: "deepseek", baseUrl: "https://x/v1", apiKey: "sk-1" }), /collides with a built-in/);
});

test("validateGateway: rejects bad baseUrl / empty key", () => {
  assert.ok(validateGateway({ name: "gw", baseUrl: "ftp://x", apiKey: "sk-1" }));
  assert.ok(validateGateway({ name: "gw", baseUrl: "https://x/v1", apiKey: "" }));
});

test("validateGateway: accepts auto API routing and rejects unknown modes", () => {
  assert.equal(validateGateway({ name: "gw", baseUrl: "https://x/v1", apiKey: "sk-1", apiRouting: "auto" }), null);
  const invalid = { name: "gw", baseUrl: "https://x/v1", apiKey: "sk-1", apiRouting: "random" } as unknown as Parameters<typeof validateGateway>[0];
  assert.match(validateGateway(invalid) ?? "", /apiRouting/);
});

// ---------------------------------------------------------------------------
// normalizeBaseUrl
// ---------------------------------------------------------------------------

test("normalizeBaseUrl: appends /v1 and strips trailing slashes", () => {
  assert.equal(normalizeBaseUrl("https://x.com"), "https://x.com/v1");
  assert.equal(normalizeBaseUrl("https://x.com/"), "https://x.com/v1");
  assert.equal(normalizeBaseUrl("https://x.com/v1/"), "https://x.com/v1");
  assert.equal(normalizeBaseUrl("https://x.com/v1"), "https://x.com/v1");
});

// ---------------------------------------------------------------------------
// filterModelIds
// ---------------------------------------------------------------------------

test("filterModelIds: removes noise models", () => {
  const ids = ["gpt-5.6-sol", "gpt-image-2", "text-embedding-3", "tts-1", "whisper-1", "rerank-model"];
  assert.deepEqual(filterModelIds(ids), ["gpt-5.6-sol"]);
});

// ---------------------------------------------------------------------------
// buildCatalogIndex / borrowMeta
// ---------------------------------------------------------------------------

test("findPiAiDataDir: resolves hoisted and nested pi-ai from the running Pi entry", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gateway-pi-"));
  const originalEntry = process.argv[1];
  t.after(() => {
    process.argv[1] = originalEntry;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const agent = path.join(dir, "node_modules", "@earendil-works", "pi-coding-agent");
  const cli = path.join(agent, "dist", "bundle", "cli.js");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, "");
  process.argv[1] = cli;
  if (process.platform !== "win32") {
    process.argv[1] = path.join(dir, "pi");
    fs.symlinkSync(cli, process.argv[1]);
  }

  for (const root of [dir, agent]) {
    const pkg = path.join(root, "node_modules", "@earendil-works", "pi-ai");
    const data = path.join(pkg, "dist", "providers", "data");
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ exports: { ".": { import: "./dist/index.js" } } }));
    assert.equal(findPiAiDataDir(), fs.realpathSync(data));
  }
});

function makeFixtureDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gateway-test-"));
  fs.writeFileSync(
    path.join(dir, "a.json"),
    JSON.stringify({
      "openai-completions": [
        {
          id: "alpha",
          reasoning: true,
          input: ["text"],
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200000,
          maxTokens: 8192,
        },
        { id: "beta", reasoning: false },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(dir, "b.json"),
    JSON.stringify({
      "openai-completions": [
        {
          id: "alpha",
          reasoning: true,
          input: ["text", "image"],
          thinkingLevelMap: { high: "high", max: "max" },
          compat: { thinkingFormat: "deepseek" },
          contextWindow: 272000,
          maxTokens: 16384,
          cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
        },
      ],
    }),
  );
  fs.writeFileSync(path.join(dir, "bad.json"), "{ broken json");
  fs.writeFileSync(path.join(dir, "weird.json"), JSON.stringify({ "openai-completions": "not-an-array" }));
  fs.writeFileSync(
    path.join(dir, "obj.json"),
    JSON.stringify({
      "openai-completions": {
        "gamma": { id: "gamma", reasoning: true, input: ["text"], contextWindow: 262144, maxTokens: 32768, cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } },
      },
    }),
  );
  return dir;
}

function makeOpenAIResponsesFixtureDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gateway-openai-test-"));
  fs.writeFileSync(
    path.join(dir, "openai.json"),
    JSON.stringify({
      "openai-responses": {
        "gpt-5.6-sol": { id: "gpt-5.6-sol", provider: "openai", api: "openai-responses" },
        "gpt-oss-120b": { id: "gpt-oss-120b", provider: "proxy", api: "openai-responses" },
        "chat-only": { id: "chat-only", provider: "openai", api: "openai-completions" },
      },
    }),
  );
  return dir;
}

test("buildCatalogIndex: picks the fullest entry for duplicate ids", () => {
  const catalog = buildCatalogIndex(makeFixtureDir());
  const alpha = catalog.get("alpha");
  assert.ok(alpha);
  assert.equal(alpha.contextWindow, 272000);
  assert.ok(alpha.thinkingLevelMap);
  assert.ok(alpha.compat && alpha.compat.thinkingFormat === "deepseek");
  assert.ok(catalog.has("beta"));
});

test("buildCatalogIndex: silently skips broken files", () => {
  const catalog = buildCatalogIndex(makeFixtureDir());
  assert.ok(catalog.has("alpha"));
  assert.equal(catalog.size, 3);
});

test("buildCatalogIndex: supports object shape { apiType: { id: entry } }", () => {
  const catalog = buildCatalogIndex(makeFixtureDir());
  const gamma = catalog.get("gamma");
  assert.ok(gamma);
  assert.equal(gamma.contextWindow, 262144);
  assert.equal(gamma.reasoning, true);
});

test("buildCatalogIndex: missing directory returns empty", () => {
  assert.equal(buildCatalogIndex("/nonexistent/dir").size, 0);
});

test("buildOpenAIResponsesModelIds: reads only canonical OpenAI Responses models", () => {
  const ids = buildOpenAIResponsesModelIds(makeOpenAIResponsesFixtureDir());
  assert.deepEqual([...ids], ["gpt-5.6-sol"]);
  assert.equal(ids.has("gpt-oss-120b"), false);
  assert.equal(ids.has("chat-only"), false);
});

test("buildOpenAIResponsesModelIds: missing or malformed catalog safely returns empty", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gateway-openai-test-"));
  assert.equal(buildOpenAIResponsesModelIds(dir).size, 0);
  fs.writeFileSync(path.join(dir, "openai.json"), "{ broken json");
  assert.equal(buildOpenAIResponsesModelIds(dir).size, 0);
});

test("resolveModelApi: auto routes canonical OpenAI models and keeps other models on completions", () => {
  const ids = new Set(["gpt-5.6-sol"]);
  assert.equal(resolveModelApi({ apiRouting: "auto" }, "gpt-5.6-sol", ids), "openai-responses");
  assert.equal(resolveModelApi({ apiRouting: "auto" }, "claude-sonnet-4-6", ids), "openai-completions");
  assert.equal(resolveModelApi({ apiRouting: "auto" }, "gpt-oss-120b", ids), "openai-completions");
});

test("resolveModelApi: explicit gateway API takes precedence over automatic routing", () => {
  const ids = new Set(["gpt-5.6-sol"]);
  assert.equal(resolveModelApi({ api: "openai-completions", apiRouting: "auto" }, "gpt-5.6-sol", ids), "openai-completions");
  assert.equal(resolveModelApi({ api: "openai-responses" }, "claude-sonnet-4-6", ids), "openai-responses");
});

test("borrowMeta: borrows metadata for known models", () => {
  const catalog = buildCatalogIndex(makeFixtureDir());
  const meta = borrowMeta(catalog, "alpha");
  assert.deepEqual(meta.input, ["text", "image"]);
  assert.deepEqual(applyOverrides("alpha", meta, { alpha: { input: ["text"] } }).input, ["text"]);
  assert.equal(meta.reasoning, true);
  assert.equal(meta.maxTokens, 16384);
});

test("borrowMeta: falls back to safe defaults for unknown models", () => {
  const catalog = buildCatalogIndex(makeFixtureDir());
  const meta = borrowMeta(catalog, "hy3-preview");
  assert.equal(meta.reasoning, false);
  assert.deepEqual(meta.input, ["text"]);
  assert.equal(meta.contextWindow, 128000);
  assert.equal(meta.cost.input, 0);
});

// ---------------------------------------------------------------------------
// applyOverrides
// ---------------------------------------------------------------------------

test("applyOverrides: overrides fields of the specified model", () => {
  const base = { reasoning: true, input: ["text"] as const, cost: { input: 5, output: 30, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1050000, maxTokens: 128000 };
  const meta = applyOverrides("gpt-5.6-sol", base, { "gpt-5.6-sol": { contextWindow: 272000 } });
  assert.equal(meta.contextWindow, 272000);
  assert.equal(meta.maxTokens, 128000);
  assert.equal(meta.reasoning, true);
});

test("applyOverrides: leaves unspecified models untouched", () => {
  const base = { reasoning: false, input: ["text"] as const, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16384 };
  const meta = applyOverrides("other-model", base, { "gpt-5.6-sol": { contextWindow: 272000 } });
  assert.equal(meta.contextWindow, 128000);
});

test("applyOverrides: returns base unchanged when overrides are undefined", () => {
  const base = { reasoning: false, input: ["text"] as const, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16384 };
  assert.equal(applyOverrides("x", base, undefined), base);
});

test("validateGateway: rejects invalid overrides", () => {
  const gw = { name: "gw", baseUrl: "https://x/v1", apiKey: "sk-1", overrides: "bad" } as unknown as Parameters<typeof validateGateway>[0];
  assert.ok(validateGateway(gw));
});

test("validateGateway: model input requires text and optionally image", () => {
  const gw = { name: "gw", baseUrl: "https://x/v1", apiKey: "sk-1" };
  assert.equal(validateGateway({ ...gw, overrides: { alias: { input: ["text"] } } }), null);
  assert.equal(validateGateway({ ...gw, overrides: { alias: { input: ["text", "image"] } } }), null);
  for (const input of [null, "image", [], ["image"], ["text", "audio"], ["text", "text"], ["text", "image", "image"]]) {
    const overrides = { alias: { input } } as unknown as Parameters<typeof validateGateway>[0]["overrides"];
    assert.match(validateGateway({ ...gw, overrides }) ?? "", /input.*alias/);
  }
});

test("validateGateway: accepts supported price presets and rejects unknown ones", () => {
  assert.equal(validateGateway({ name: "gw", baseUrl: "https://x/v1", apiKey: "sk-1", pricePreset: "models-dev" }), null);
  assert.equal(validateGateway({ name: "gw", baseUrl: "https://x/v1", apiKey: "sk-1", pricePreset: "basellm" }), null);
  const invalid = { name: "gw", baseUrl: "https://x/v1", apiKey: "sk-1", pricePreset: "mystery" } as unknown as Parameters<typeof validateGateway>[0];
  assert.match(validateGateway(invalid) ?? "", /pricePreset/);
});

// ---------------------------------------------------------------------------
// pricing
// ---------------------------------------------------------------------------

test("parseNewApiPricing: converts gateway ratios to per-million-token prices", () => {
  const prices = parseNewApiPricing({
    success: true,
    data: [{
      model_name: "model-a",
      quota_type: 0,
      model_ratio: 1.25,
      completion_ratio: 6,
      cache_ratio: 0.1,
      create_cache_ratio: 1.25,
    }],
  }, 500_000);

  assert.deepEqual(prices.get("model-a"), {
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    cacheWrite: 3.125,
  });
});

test("parseTieredBillingExpr: converts NewAPI context tiers to Pi cost tiers", () => {
  const cost = parseTieredBillingExpr(
    'len <= 272000 ? tier("short", p * 5 + c * 30 + cr * 0.5 + cc * 6.25) : tier("long", p * 10 + c * 45 + cr * 1 + cc * 12.5)',
  );

  assert.deepEqual(cost, {
    input: 5,
    output: 30,
    cacheRead: 0.5,
    cacheWrite: 6.25,
    tiers: [{
      inputTokensAbove: 272000,
      input: 10,
      output: 45,
      cacheRead: 1,
      cacheWrite: 12.5,
    }],
  });
});

test("parseTieredBillingExpr: supports multiple increasing context tiers", () => {
  const cost = parseTieredBillingExpr(
    'len <= 32000 ? tier("small", p * 1 + c * 2) : len <= 256000 ? tier("medium", p * 3 + c * 4) : tier("large", p * 5 + c * 6)',
  );

  assert.deepEqual(cost?.tiers, [
    { inputTokensAbove: 32000, input: 3, output: 4, cacheRead: 0, cacheWrite: 0 },
    { inputTokensAbove: 256000, input: 5, output: 6, cacheRead: 0, cacheWrite: 0 },
  ]);
});

test("parseNewApiRatioCatalog: provides a case-insensitive BaseLLM preset", () => {
  const prices = parseNewApiRatioCatalog({
    success: true,
    data: {
      model_ratio: { "MiniMax-M3": 0.15 },
      completion_ratio: { "MiniMax-M3": 4 },
      cache_ratio: { "MiniMax-M3": 0.2 },
      model_price: {},
      billing_mode: {},
      billing_expr: {},
    },
  });

  assert.deepEqual(findCatalogCost(prices, "minimax-m3"), {
    input: 0.3,
    output: 1.2,
    cacheRead: 0.06,
    cacheWrite: 0,
  });
});

test("findModelsDevCost: prefers the model lab price over zero-cost token plans", () => {
  const payload = {
    "alibaba-token-plan": {
      models: {
        "qwen3.8-max": { cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 } },
      },
    },
    alibaba: {
      models: {
        "qwen3.8-max": { cost: { input: 2, output: 6, cache_read: 0.25, cache_write: 2.5 } },
      },
    },
  };

  assert.deepEqual(findModelsDevCost(payload, "qwen3.8-max"), {
    input: 2,
    output: 6,
    cacheRead: 0.25,
    cacheWrite: 2.5,
  });
});

test("resolveModelCost: manual overrides gateway prices, then configured presets fill gaps", () => {
  const gateway = new Map([["priced", { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }]]);
  const preset = new Map([
    ["priced", { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 }],
    ["fallback", { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 }],
  ]);

  assert.deepEqual(resolveModelCost("priced", gateway, preset), gateway.get("priced"));
  assert.deepEqual(resolveModelCost("fallback", gateway, preset), preset.get("fallback"));
  assert.deepEqual(resolveModelCost("unknown", gateway, preset), ZERO_COST);
});

test("registerGateway: applies live /api/pricing and lets a manual cost override win", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gateway-pricing-"));
  const previousFetch = globalThis.fetch;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let registeredModels: Array<{ id: string; cost: unknown }> = [];

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/v1/models")) {
      return new Response(JSON.stringify({ data: [{ id: "gateway-price" }, { id: "manual-price" }] }));
    }
    if (url.endsWith("/api/status")) {
      return new Response(JSON.stringify({ success: true, data: { quota_per_unit: 500_000 } }));
    }
    if (url.endsWith("/api/pricing")) {
      return new Response(JSON.stringify({
        success: true,
        data: [
          { model_name: "gateway-price", quota_type: 0, model_ratio: 1, completion_ratio: 4 },
          { model_name: "manual-price", quota_type: 0, model_ratio: 2, completion_ratio: 3 },
          { model_name: "pricing-only", quota_type: 0, model_ratio: 3, completion_ratio: 5 },
        ],
      }));
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const pi = {
      registerProvider(_name: string, config: { models: Array<{ id: string; cost: unknown }> }) {
        registeredModels = config.models;
      },
    } as unknown as Parameters<typeof registerGateway>[0];
    const result = await registerGateway(pi, {
      name: "gw",
      baseUrl: "https://gateway.example/v1",
      apiKey: "sk-test",
      overrides: {
        "manual-price": { cost: { input: 9, output: 10, cacheRead: 1, cacheWrite: 2 } },
      },
    }, new Map(), {});

    assert.equal(result.ok, true);
    assert.equal(result.modelCount, 3);
    assert.deepEqual(registeredModels.find((model) => model.id === "gateway-price")?.cost, {
      input: 2,
      output: 8,
      cacheRead: 0,
      cacheWrite: 0,
    });
    assert.deepEqual(registeredModels.find((model) => model.id === "manual-price")?.cost, {
      input: 9,
      output: 10,
      cacheRead: 1,
      cacheWrite: 2,
    });
    assert.deepEqual(registeredModels.find((model) => model.id === "pricing-only")?.cost, {
      input: 6,
      output: 30,
      cacheRead: 0,
      cacheWrite: 0,
    });
  } finally {
    globalThis.fetch = previousFetch;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("refreshGateways: refetches models and fallback prices without restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gateway-refresh-"));
  const previousFetch = globalThis.fetch;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let modelFetches = 0;
  let presetFetches = 0;
  let registeredModels: Array<{ id: string; cost: { input: number } }> = [];

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === "https://gateway.example/v1/models") {
      modelFetches += 1;
      return new Response(JSON.stringify({
        data: modelFetches === 1
          ? [{ id: "gpt-test" }]
          : [{ id: "gpt-test" }, { id: "gpt-new" }],
      }));
    }
    if (url === "https://models.dev/api.json") {
      presetFetches += 1;
      return new Response(JSON.stringify({
        openai: {
          models: {
            "gpt-test": { cost: { input: presetFetches, output: presetFetches + 10, cache_read: 0, cache_write: 0 } },
            "gpt-new": { cost: { input: 5, output: 6, cache_read: 0, cache_write: 0 } },
          },
        },
      }));
    }
    return new Response("not found", { status: 404 });
  };

  try {
    saveConfig({ gateways: [{ name: "gw", baseUrl: "https://gateway.example/v1", apiKey: "sk-test", pricePreset: "models-dev" }] });
    const pi = {
      registerProvider(_name: string, config: { models: typeof registeredModels }) {
        registeredModels = config.models;
      },
    } as unknown as Parameters<typeof refreshGateways>[0];
    const ctx = {
      hasUI: false,
      ui: { notify() {}, setStatus() {} },
    } as unknown as Parameters<typeof refreshGateways>[1];

    const first = await refreshGateways(pi, ctx);
    assert.equal(first.ok, 1);
    assert.equal(first.modelCount, 1);
    assert.equal(registeredModels.find((model) => model.id === "gpt-test")?.cost.input, 1);

    const second = await refreshGateways(pi, ctx);
    assert.equal(second.ok, 1);
    assert.equal(second.modelCount, 2);
    assert.equal(registeredModels.find((model) => model.id === "gpt-test")?.cost.input, 2);
    assert.equal(registeredModels.find((model) => model.id === "gpt-new")?.cost.input, 5);
    assert.equal(presetFetches, 2);
    assert.deepEqual(loadCache(), { gw: ["gpt-test", "gpt-new"] });
  } finally {
    globalThis.fetch = previousFetch;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("registerGateway: auto routes OpenAI models while preserving pricing and completions defaults", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gateway-routing-"));
  const previousFetch = globalThis.fetch;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let registeredConfig: {
    api?: string;
    models: Array<{ id: string; api?: string; cost: unknown }>;
  } | undefined;

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/v1/models")) {
      return new Response(JSON.stringify({
        data: [{ id: "gpt-5.6-sol" }, { id: "claude-sonnet-4-6" }, { id: "gpt-oss-120b" }],
      }));
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const pi = {
      registerProvider(_name: string, config: typeof registeredConfig) {
        registeredConfig = config;
      },
    } as unknown as Parameters<typeof registerGateway>[0];

    const result = await registerGateway(
      pi,
      {
        name: "gw",
        baseUrl: "https://gateway.example/v1",
        apiKey: "sk-test",
        apiRouting: "auto",
      },
      new Map(),
      {},
      new Set(["gpt-5.6-sol"]),
    );

    assert.equal(result.ok, true);
    assert.equal(registeredConfig?.api, "openai-completions");
    assert.equal(registeredConfig?.models.find((model) => model.id === "gpt-5.6-sol")?.api, "openai-responses");
    assert.equal(registeredConfig?.models.find((model) => model.id === "claude-sonnet-4-6")?.api, undefined);
    assert.equal(registeredConfig?.models.find((model) => model.id === "gpt-oss-120b")?.api, undefined);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("registerGateway: explicit API disables automatic per-model routing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gateway-routing-"));
  const previousFetch = globalThis.fetch;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  let registeredConfig: { api?: string; models: Array<{ id: string; api?: string }> } | undefined;

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/v1/models")) {
      return new Response(JSON.stringify({ data: [{ id: "gpt-5.6-sol" }] }));
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const pi = {
      registerProvider(_name: string, config: typeof registeredConfig) {
        registeredConfig = config;
      },
    } as unknown as Parameters<typeof registerGateway>[0];

    const result = await registerGateway(
      pi,
      {
        name: "gw",
        baseUrl: "https://gateway.example/v1",
        apiKey: "sk-test",
        api: "openai-completions",
        apiRouting: "auto",
      },
      new Map(),
      {},
      new Set(["gpt-5.6-sol"]),
    );

    assert.equal(result.ok, true);
    assert.equal(registeredConfig?.api, "openai-completions");
    assert.equal(registeredConfig?.models[0]?.api, undefined);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createGatewayConfig: new gateways default to automatic API routing", () => {
  assert.deepEqual(createGatewayConfig("  new-gateway  ", " https://x/v1 ", " sk-test "), {
    name: "new-gateway",
    baseUrl: "https://x/v1",
    apiKey: "sk-test",
    apiRouting: "auto",
  });
});

// ---------------------------------------------------------------------------
// toPositiveInt
// ---------------------------------------------------------------------------

test("toPositiveInt: valid and invalid inputs", () => {
  assert.equal(toPositiveInt("272000"), 272000);
  assert.equal(toPositiveInt("  123  "), 123);
  assert.equal(toPositiveInt("0"), null);
  assert.equal(toPositiveInt("-5"), null);
  assert.equal(toPositiveInt("abc"), null);
  assert.equal(toPositiveInt("1.5"), null);
  assert.equal(toPositiveInt(""), null);
});

// ---------------------------------------------------------------------------
// loadConfig / saveConfig (isolated via PI_CODING_AGENT_DIR)
// ---------------------------------------------------------------------------

test("saveConfig/loadConfig round-trip", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gateway-cfg-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const gw = { name: "newapi", baseUrl: "https://x/v1", apiKey: "sk-secret" };
    saveConfig({ gateways: [gw] });
    assert.equal(fs.existsSync(configPath()), true);
    assert.deepEqual(loadConfig(), { gateways: [gw] });
    const mode = fs.statSync(configPath()).mode & 0o777;
    assert.equal(mode, 0o600);
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig: missing file returns empty config", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gateway-cfg-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    assert.deepEqual(loadConfig(), { gateways: [] });
  } finally {
    delete process.env.PI_CODING_AGENT_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
