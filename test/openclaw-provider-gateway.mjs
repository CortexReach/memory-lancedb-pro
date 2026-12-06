
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { MemoryStore } from "../dist/src/store.js";

const run = promisify(execFile);
const cli = process.env.OPENCLAW_TEST_ENTRY;
if (!cli) throw new Error("Set OPENCLAW_TEST_ENTRY to the official OpenClaw entry file.");
const root = path.resolve(import.meta.dirname, "..");
const state = await mkdtemp(path.join(tmpdir(), "memory-pro-gateway-"));
const config = path.join(state, "openclaw.json");
const dbPath = path.join(state, "db");
const workspace = path.join(state, "workspace");
await mkdir(workspace);
const token = randomBytes(24).toString("hex");
const env = {
  ...process.env,
  OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: config, OPENCLAW_HOME: state,
  OPENCLAW_GATEWAY_TOKEN: token, OPENCLAW_SKIP_CHANNELS: "1", OPENCLAW_DISABLE_BONJOUR: "1",
};
const bind = (server) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve(server.address().port));
});
const probe = createServer();
const port = await bind(probe);
await new Promise(resolve => probe.close(resolve));
const embed = createServer(async (req, res) => {
  const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString("utf8"));
  const inputs = Array.isArray(body.input) ? body.input : [body.input];
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ object: "list", data: inputs.map((_, index) => ({
    object: "embedding", index, embedding: [1, 0, 0, 0],
  })), model: body.model, usage: { prompt_tokens: 1, total_tokens: 1 } }));
});
const embedPort = await bind(embed);
let gateway;
let logs = "";
try {
  await writeFile(config, JSON.stringify({
    gateway: { mode: "local", bind: "loopback", port, auth: { mode: "token", token },
      controlUi: { enabled: false } },
    agents: { defaults: { workspace } },
    plugins: { allow: ["memory-lancedb-pro"], load: { paths: [root] },
      slots: { memory: "memory-lancedb-pro" },
      entries: { "memory-lancedb-pro": { enabled: true, config: {
        embedding: { provider: "openai-compatible", apiKey: "mock", model: "mock-embed-4d",
          baseURL: "http://127.0.0.1:" + embedPort + "/v1", dimensions: 4 },
        dbPath, autoCapture: false, autoRecall: false, smartExtraction: false,
        canonicalCorpus: { enabled: false }, sessionStrategy: "none",
        retrieval: { mode: "vector", rerank: "none", minScore: 0, hardMinScore: 0 },
      } } },
    },
  }));
  const store = new MemoryStore({ dbPath, vectorDim: 4 });
  await store.store({ text: "Synthetic customs record\nReference DDI-821", scope: "global",
    importance: 0.9, category: "fact", vector: [1, 0, 0, 0] });
  await store.destroy();
  gateway = spawn(process.execPath, [cli, "gateway", "run"], {
    env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [gateway.stdout, gateway.stderr]) {
    stream.on("data", chunk => { logs = (logs + chunk).slice(-12_000); });
  }
  const rpc = async (method, params) => {
    const { stdout, stderr } = await run(process.execPath, [cli, "gateway", "call", method,
      "--json", "--url", "ws://127.0.0.1:" + port, "--token", token,
      "--timeout", "8000", "--params", JSON.stringify(params)], { env, timeout: 20_000, windowsHide: true });
    const jsonAt = stdout.indexOf("{");
    if (jsonAt < 0) throw new Error(stdout + stderr);
    return JSON.parse(stdout.slice(jsonAt));
  };
  let listening = false;
  for (let i = 0; i < 150 && gateway.exitCode === null; ++i) {
    try {
      const response = await fetch("http://127.0.0.1:" + port + "/healthz");
      if (response.ok) { listening = true; break; }
    } catch {}
    await wait(400);
  }
  assert.ok(listening, "Isolated Gateway failed to start: " + logs);
  const status = await rpc("memory.status", { agentId: "main" });
  assert.equal(status.providerId, "memory-lancedb-pro");
  const result = await rpc("memory.search", { version: 2, agentId: "main",
    query: "DDI-821", minScore: 0, maxResults: 3 });
  const hit = result.hits.find(item => item.excerpt.includes("DDI-821"));
  assert.equal(hit.reference.providerId, "memory-lancedb-pro");
  assert.ok(hit.reference.revision);
  const read = await rpc("memory.get", { agentId: "main", reference: hit.reference, from: 2, lines: 1 });
  assert.equal(read.text, "Reference DDI-821");
  console.log("OpenClaw Gateway native memory.status, memory.search v2 and memory.get passed");
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  if (gateway?.exitCode === null) gateway.kill();
  embed.closeAllConnections();
  await new Promise(resolve => embed.close(resolve));
}
