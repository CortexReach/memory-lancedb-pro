
import assert from "node:assert/strict";
import { test } from "node:test";
import jitiFactory from "jiti";

const jiti = jitiFactory(import.meta.url, { interopDefault: true });
const { createOpenClawMemoryCapability } = jiti("../src/openclaw-memory-capability.ts");

function harness({ resolveScopes = () => ["agent:main"], beforeSearchReturn } = {}) {
  const row = { id: "m-1", scope: "agent:main", text: "First\nSecond\nThird", metadata: "{}" };
  const shared = { id: "m-2", scope: "agent:main", text: "Low ranking note", metadata: "{}" };
  const calls = [];
  const capability = createOpenClawMemoryCapability({
    dbPath: "/private/db", workspaceDir: "/private/workspace", vectorDim: 3,
    embeddingProvider: "test", embeddingModel: "mock",
    getRuntimeStatus: () => ({
      embeddingAvailable: true, retrievalAvailable: true, retrievalError: "/private/log",
    }),
    probeEmbeddingAvailability: async () => ({ ok: true }),
    probeVectorAvailability: async () => true,
    resolveScopeFilterForAgent: resolveScopes,
    retriever: {
      async retrieve(params) {
        calls.push(["search", params]);
        await beforeSearchReturn?.();
        return [{ entry: row, score: 0.95 }, { entry: shared, score: 0.30 }];
      },
    },
    store: {
      async getById(id, scopes) {
        calls.push(["get", id, scopes]);
        return id === row.id ? row : null;
      },
      async stats() { return { totalCount: 0 }; },
    },
  });
  const open = async ({
    authority = { kind: "operator", scopes: ["operator.read"] },
    purpose, signal, assertCurrent = () => {},
  } = {}) => (await capability.providerRuntime.open({
    cfg: {}, agentId: "main", purpose, context: { authority, assertCurrent, signal },
  })).provider;
  return { row, calls, capability, open };
}

test("new and old runtimes are both registered; search and get use scoped row references", async () => {
  const { open, capability, calls, row } = harness();
  assert.equal(typeof capability.runtime.getMemorySearchManager, "function");
  const provider = await open();
  assert.deepEqual(provider.capabilities.sources, ["memory"]);
  const { hits } = await provider.search({ query: "example", maxResults: 3, minScore: 0.5 });
  assert.equal(hits.length, 1);
  const { reference } = hits[0];
  assert.equal(reference.providerId, "memory-lancedb-pro");
  assert.equal(reference.id, "m-1");
  assert.deepEqual(calls[0][1].scopeFilter, ["agent:main"]);
  const read = await provider.get({ reference, from: 2, lines: 1 });
  assert.deepEqual([read.status, read.text, read.nextFrom], ["ok", "Second", 3]);
  assert.deepEqual(calls[1], ["get", "m-1", ["agent:main"]]);
  row.text += "\nUpdated";
  assert.deepEqual(await provider.get({ reference }), { status: "not_found" });
});

test("owner-private sessions stay scoped; host status is safe and does not fetch memories", async () => {
  const { open, calls } = harness();
  const provider = await open({ authority: {
    kind: "session", sandboxed: false, audience: { kind: "owner-private", agentId: "main" },
  } });
  assert.equal((await provider.search({ query: "example" })).hits.length, 2);
  calls.length = 0;
  const status = await open({ authority: { kind: "host" }, purpose: "status" });
  assert.deepEqual(await status.health(), { status: "ready" });
  await assert.rejects(status.search({ query: "example" }), /access denied/);
  assert.deepEqual(calls, []);
});

test("scope is required and close releases only the current lease", async () => {
  const { open, calls } = harness({ resolveScopes: () => undefined });
  const first = await open();
  const second = await open();
  assert.deepEqual((await first.search({ query: "example" })).hits, []);
  assert.deepEqual(calls, []);
  await first.close();
  await assert.rejects(first.health(), /lease closed/);
  assert.deepEqual(await second.health(), { status: "ready" });
});

test("authority is rechecked after async retrieval; abort reaches the retriever", async () => {
  let live = true;
  const controller = new AbortController();
  const { open, calls } = harness({ beforeSearchReturn: () => { live = false; } });
  const provider = await open({ signal: controller.signal, assertCurrent() {
    if (!live) throw new Error("Stale caller");
  } });
  await assert.rejects(provider.search({ query: "example" }), /Stale caller/);
  assert.equal(calls[0][1].signal, controller.signal);
});
