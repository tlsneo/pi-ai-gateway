import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import aiGatewayExtension, { gatewayCommand, loadConfig, saveCache, saveConfig } from "../extensions/ai-gateway.ts";

const piPackage = process.env.PI_TEST_PACKAGE_DIR;

test("Pi registry: System One and GPT Decisions send distinct native requests through the classifier menu", {
  skip: piPackage ? false : "Set PI_TEST_PACKAGE_DIR to a Pi 1.11+ installation",
  timeout: 30_000,
}, async (t) => {
  const sdk = await import(pathToFileURL(path.join(piPackage!, "dist/index.js")).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-gateway-classifiers-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const requests: Array<{ url: string; method?: string; headers: Record<string, unknown>; body: Record<string, unknown> }> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url!, method: req.method, headers: req.headers, body: JSON.parse(body || "{}") });
    res.setHeader("content-type", "application/json");
    if (requests.length > 2) return res.writeHead(503).end(JSON.stringify({ error: { message: "Unavailable" } }));
    const answer = { type: "choice", choice: "technical", confidence: 0.92 };
    const probabilities = { technical: 0.97, product: 0.03 };
    const answers = req.url === "/v1/systemone"
      ? { department: { ...answer, probabilities } }
      : [{ name: "department", ...answer, probabilities: Object.entries(probabilities).map(([value, probability]) => ({ value, probability })) }];
    res.end(JSON.stringify({ answers, usage: { input_tokens: 14, output_tokens: 1 } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const luna = "gpt-6-luna";
  saveConfig({ gateways: [{
    name: "gw", apiKey: "sk-local-test", baseUrl, headers: { "X-Gateway": "preserved" },
    api: "openai-responses", speed: { [luna]: "ultrafast" },
    classifiers: { "jev-latest": { api: "typesafe-system-one", contextWindow: 64000 } },
  }] });
  saveCache({ gw: [luna] });
  const runtime = await sdk.ModelRuntime.create({
    authPath: path.join(dir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  const registry = new sdk.ModelRegistry(runtime);
  const pi = {
    registerCommand() {}, on() {}, registerProvider: registry.registerProvider.bind(registry),
  } as unknown as Parameters<typeof aiGatewayExtension>[0];
  const inputs: string[] = [];
  const notices: string[] = [];
  const ctx = {
    modelRegistry: registry, hasUI: true,
    ui: {
      async select(_title: string, choices: string[]) { const input = inputs.shift(); return input && choices.find((c) => c.startsWith(input)); },
      async input() { return ""; }, async confirm() { return inputs.shift() === "yes"; },
      setStatus() {}, notify(message: string) { notices.push(message); },
    },
  } as unknown as Parameters<typeof gatewayCommand>[2];
  async function menu(...answers: string[]) {
    inputs.push(...answers);
    await gatewayCommand(pi, "classifier", ctx);
    assert.deepEqual(inputs, [], notices.join("\n"));
  }

  await aiGatewayExtension(pi);
  await menu("Add", luna, "OpenAI Decisions", "Text only");
  assert.equal(loadConfig().gateways[0].classifiers![luna].contextWindow,
    registry.findOfType("classifier", "openai", luna)?.contextWindow ?? 128000);
  assert.equal(registry.find("gw", luna).api, "openai-responses");
  assert.equal(registry.findOfType("classifier", "gw", luna).api, "openai-decisions");
  assert.equal(registry.find("gw", "jev-latest"), undefined);
  await menu("Test", luna, "no");
  assert.equal(requests.length, 0);
  for (const id of ["jev-latest", luna]) {
    await menu("Test", id, "yes");
    assert.match(notices.at(-1)!, /technical \(confidence 0.92, \d+ ms, 15 tokens\).*\nProbabilities: .*0.97/);
  }
  assert.deepEqual(requests.map((r) => r.url), ["/v1/systemone", "/v1/decisions"]);
  for (const req of requests) {
    assert.equal(req.method, "POST");
    assert.equal(req.headers.authorization, "Bearer sk-local-test");
    assert.equal(req.headers["x-gateway"], "preserved");
    assert.equal(req.headers["openai-service-tier"], undefined);
    assert.equal(req.body.service_tier, undefined);
  }
  const [systemOne, decisions] = requests.map((r) => r.body);
  assert.equal(systemOne.model, "jev-latest");
  assert.deepEqual(systemOne.state, { message: "The login API returns HTTP 502." });
  assert.ok(Object.hasOwn(systemOne.questions as object, "department"));
  assert.equal(decisions.model, luna);
  assert.equal(decisions.input, JSON.stringify(systemOne.state));
  assert.ok(Array.isArray(decisions.questions));
  assert.equal(decisions.questions[0].name, "department");
  await menu("Test", luna, "yes");
  assert.match(notices.at(-1)!, /Classifier test failed: .*Unavailable/i);
  assert.equal(requests.length, 3, "the test should not retry or fall back to chat");
  await runtime.refresh({ allowNetwork: false });
});
