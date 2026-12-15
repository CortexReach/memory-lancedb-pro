import { createHash } from "node:crypto";
import { isMemoryActiveAt, isMemoryExpired, parseSmartMetadata } from "./smart-metadata.js";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { readdir, stat } from "node:fs/promises";
import { resolveOpenClawStateDir } from "./openclaw-paths.js";
import {
  parseCanonicalCorpusMetadata,
  type CanonicalCorpusConfig,
  type CanonicalCorpusIndexer,
} from "./corpus-indexer.js";

type MemorySource = "memory" | "sessions";

type MemoryOriginClass = "owner" | "agent" | "untrusted" | "system";

const CURATED_MEMORY_ROOT_FILES = new Set(["MEMORY.md", "memory.md", "USER.md"]);
const SYSTEM_MEMORY_ROOT_FILES = new Set(["DREAMS.md"]);
const SYSTEM_MEMORY_SUBDIRS = new Set(["dreaming", ".dreams"]);

export function classifyWorkspaceMemoryPath(workspaceDir: string, relativePath: string): MemoryOriginClass {
  const workspaceRoot = resolve(workspaceDir);
  const insideWorkspace = relative(workspaceRoot, resolve(workspaceRoot, relativePath));
  if (!insideWorkspace || insideWorkspace === ".." || insideWorkspace.startsWith(`..${sep}`)) {
    return "untrusted";
  }
  const segments = insideWorkspace.split(sep);
  const [first, second] = segments;
  if (segments.length === 1) {
    if (CURATED_MEMORY_ROOT_FILES.has(first)) return "agent";
    if (SYSTEM_MEMORY_ROOT_FILES.has(first)) return "system";
    return "untrusted";
  }
  if (first !== "memory") return "untrusted";
  if (SYSTEM_MEMORY_SUBDIRS.has(second)) return "system";
  return insideWorkspace.endsWith(".md") ? "agent" : "untrusted";
}

type MemoryEmbeddingProbeResult = {
  ok: boolean;
  error?: string;
  checked?: boolean;
  cached?: boolean;
  checkedAtMs?: number;
  cacheExpiresAtMs?: number;
};

type MemoryReadResult = {
  text: string;
  path: string;
  workspaceDir?: string;
  truncated?: boolean;
  from?: number;
  lines?: number;
  nextFrom?: number;
};

type MemorySearchResult = {
  path: string;
  workspaceDir?: string;
  agentId?: string;
  startLine: number;
  endLine: number;
  score: number;
  vectorScore?: number;
  textScore?: number;
  snippet: string;
  source: MemorySource;
  citation?: string;
};

type MemorySearchManager = {
  search(
    query: string,
    opts?: {
      maxResults?: number;
      minScore?: number;
      sessionKey?: string;
      sources?: MemorySource[];
    },
  ): Promise<MemorySearchResult[]>;
  readFile(params: { relPath: string; workspaceDir?: string; from?: number; lines?: number }): Promise<MemoryReadResult>;
  status(): Record<string, unknown>;
  sync?(params?: { reason?: string; force?: boolean; sessionFiles?: string[] }): Promise<void>;
  getCachedEmbeddingAvailability?(): MemoryEmbeddingProbeResult | null;
  probeEmbeddingAvailability(): Promise<MemoryEmbeddingProbeResult>;
  probeVectorStoreAvailability?(): Promise<boolean>;
  probeVectorAvailability(): Promise<boolean>;
  close?(): Promise<void>;
};

type MemoryRuntimeStatus = {
  embeddingAvailable: boolean;
  retrievalAvailable: boolean;
  embeddingError?: string;
  retrievalError?: string;
  files?: number;
  chunks?: number;
};

type MemoryCapabilityParams = {
  dbPath: string;
  vectorDim: number;
  embeddingProvider: string;
  embeddingModel: string;
  workspaceDir: string;
  store?: {
    getById(id: string, scopeFilter?: string[]): Promise<MemoryEntryLike | null>;
    stats(scopeFilter?: string[]): Promise<{ totalCount: number }>;
  };
  canonicalCorpus?: CanonicalCorpusConfig;
  canonicalCorpusIndexer?: Pick<CanonicalCorpusIndexer, "sync" | "readFile">;
  retriever?: {
    retrieve(params: {
      query: string;
      limit: number;
      scopeFilter?: string[];
      signal?: AbortSignal;
      source?: "manual" | "auto-recall" | "cli";
    }): Promise<RetrievalResultLike[]>;
  };
  resolveScopeFilterForAgent?: (agentId: string) => string[] | undefined;
  getRuntimeStatus: () => MemoryRuntimeStatus;
  probeEmbeddingAvailability: () => Promise<MemoryEmbeddingProbeResult>;
  probeVectorAvailability: () => Promise<boolean>;
};

type MemoryEntryLike = {
  id: string;
  text: string;
  category?: string;
  scope?: string;
  importance?: number;
  timestamp?: number;
  metadata?: string;
};

type RetrievalResultLike = {
  entry: MemoryEntryLike;
  score: number;
  sources?: {
    vector?: { score: number; rank?: number };
    bm25?: { score: number; rank?: number };
    fused?: { score: number };
    reranked?: { score: number };
  };
};

type MemoryPublicArtifact = {
  kind: string;
  workspaceDir: string;
  relativePath: string;
  absolutePath: string;
  agentIds: string[];
  contentType: "markdown" | "json" | "text";
};

type MemoryFlushPlan = {
  softThresholdTokens: number;
  forceFlushTranscriptBytes: number;
  reserveTokensFloor: number;
  model?: string;
  prompt: string;
  systemPrompt: string;
  relativePath: string;
};

type OpenClawConfigLike = Record<string, unknown>;

const DEFAULT_FLUSH_SOFT_THRESHOLD_TOKENS = 4000;
const DEFAULT_FLUSH_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
const DEFAULT_FLUSH_RESERVE_TOKENS_FLOOR = 20000;

const MEMORY_FLUSH_TARGET_HINT =
  "Store durable memories through memory_store and, when file-backed notes are available, append only to memory/YYYY-MM-DD.md.";
const MEMORY_FLUSH_READ_ONLY_HINT =
  "Treat MEMORY.md, DREAMS.md, SOUL.md, TOOLS.md, and AGENTS.md as read-only reference files during this flush.";
const MEMORY_FLUSH_APPEND_ONLY_HINT =
  "Do not overwrite or replace existing memory files; append new facts, decisions, preferences, and open loops only.";
const MEMORY_HOST_EVENT_LOG_RELATIVE_PATH = "memory/.dreams/events.jsonl";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return undefined;
}

function parseByteSize(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
  if (typeof value !== "string") return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|kib|mb|mib|gb|gib)?$/i.exec(value.trim());
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = (match[2] ?? "b").toLowerCase();
  const multiplier =
    unit === "gb" || unit === "gib" ? 1024 * 1024 * 1024 :
    unit === "mb" || unit === "mib" ? 1024 * 1024 :
    unit === "kb" || unit === "kib" ? 1024 :
    1;
  return Math.floor(amount * multiplier);
}

function formatDateStamp(nowMs: number, timezone?: string): string {
  if (timezone) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(new Date(nowMs));
      const year = parts.find((part) => part.type === "year")?.value;
      const month = parts.find((part) => part.type === "month")?.value;
      const day = parts.find((part) => part.type === "day")?.value;
      if (year && month && day) return `${year}-${month}-${day}`;
    } catch {
      // Fall back to UTC below.
    }
  }
  return new Date(nowMs).toISOString().slice(0, 10);
}

function resolveTimezone(cfg: OpenClawConfigLike | undefined): string | undefined {
  const agents = isRecord(cfg?.agents) ? cfg.agents : undefined;
  const defaults = isRecord(agents?.defaults) ? agents.defaults : undefined;
  return asString(defaults?.userTimezone);
}

function resolveMemoryFlushConfig(cfg: OpenClawConfigLike | undefined): Record<string, unknown> | undefined {
  const agents = isRecord(cfg?.agents) ? cfg.agents : undefined;
  const defaults = isRecord(agents?.defaults) ? agents.defaults : undefined;
  const compaction = isRecord(defaults?.compaction) ? defaults.compaction : undefined;
  return isRecord(compaction?.memoryFlush) ? compaction.memoryFlush : undefined;
}

function ensureFlushHint(text: string, hint: string): string {
  return text.includes(hint) ? text : `${text.trim()}\n\n${hint}`.trim();
}

function buildMemoryFlushText(raw: unknown, fallback: string): string {
  let text = asString(raw) ?? fallback;
  text = ensureFlushHint(text, MEMORY_FLUSH_TARGET_HINT);
  text = ensureFlushHint(text, MEMORY_FLUSH_READ_ONLY_HINT);
  text = ensureFlushHint(text, MEMORY_FLUSH_APPEND_ONLY_HINT);
  return text;
}

function expandUserPath(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

function resolveWorkspacePath(value: string): string {
  return resolve(expandUserPath(value));
}

function defaultWorkspaceDir(): string {
  return join(resolveOpenClawStateDir(), "workspace");
}

function collectConfiguredWorkspaces(cfg: OpenClawConfigLike | undefined): Array<{ workspaceDir: string; agentIds: string[] }> {
  const byWorkspace = new Map<string, Set<string>>();
  const add = (workspaceValue: unknown, agentValue: unknown) => {
    const workspace = asString(workspaceValue);
    if (!workspace) return;
    const agentId = asString(agentValue) ?? "main";
    const workspaceDir = resolveWorkspacePath(workspace);
    const agents = byWorkspace.get(workspaceDir) ?? new Set<string>();
    agents.add(agentId);
    byWorkspace.set(workspaceDir, agents);
  };

  const agents = isRecord(cfg?.agents) ? cfg.agents : undefined;
  const list = Array.isArray(agents?.list) ? agents.list : [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    add(entry.workspace ?? entry.workspaceDir ?? entry.cwd, entry.id);
  }

  const defaults = isRecord(agents?.defaults) ? agents.defaults : undefined;
  add(defaults?.workspace ?? defaults?.workspaceDir ?? defaults?.cwd, "main");

  if (byWorkspace.size === 0) byWorkspace.set(defaultWorkspaceDir(), new Set(["main"]));

  return [...byWorkspace.entries()].map(([workspaceDir, agentIds]) => ({
    workspaceDir,
    agentIds: [...agentIds].sort((left, right) => left.localeCompare(right)),
  }));
}

async function listMarkdownFilesRecursive(rootDir: string): Promise<string[]> {
  const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    const absolutePath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listMarkdownFilesRecursive(absolutePath));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(absolutePath);
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

function classifyArtifactKind(relativePath: string): string {
  if (relativePath === "MEMORY.md") return "memory-root";
  if (relativePath.startsWith("memory/dreaming/")) return "dream-report";
  if (relativePath.startsWith("memory/short-term-promotion/")) return "short-term-promotion";
  if (relativePath.startsWith("memory/")) return "daily-note";
  return "memory-artifact";
}

async function collectPublicArtifactsForWorkspace(params: {
  workspaceDir: string;
  agentIds: string[];
}): Promise<MemoryPublicArtifact[]> {
  const artifacts: MemoryPublicArtifact[] = [];
  const rootEntries = new Set(
    (await readdir(params.workspaceDir, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name),
  );

  if (rootEntries.has("MEMORY.md")) {
    artifacts.push({
      kind: "memory-root",
      workspaceDir: params.workspaceDir,
      relativePath: "MEMORY.md",
      absolutePath: join(params.workspaceDir, "MEMORY.md"),
      agentIds: [...params.agentIds],
      contentType: "markdown",
    });
  }

  for (const absolutePath of await listMarkdownFilesRecursive(join(params.workspaceDir, "memory"))) {
    const relativePath = relative(params.workspaceDir, absolutePath).replace(/\\/g, "/");
    artifacts.push({
      kind: classifyArtifactKind(relativePath),
      workspaceDir: params.workspaceDir,
      relativePath,
      absolutePath,
      agentIds: [...params.agentIds],
      contentType: "markdown",
    });
  }

  const eventLogPath = join(params.workspaceDir, MEMORY_HOST_EVENT_LOG_RELATIVE_PATH);
  const eventLogInfo = await stat(eventLogPath).catch(() => null);
  if (eventLogInfo?.isFile()) {
    artifacts.push({
      kind: "event-log",
      workspaceDir: params.workspaceDir,
      relativePath: MEMORY_HOST_EVENT_LOG_RELATIVE_PATH,
      absolutePath: eventLogPath,
      agentIds: [...params.agentIds],
      contentType: "json",
    });
  }

  return artifacts;
}

const VIRTUAL_MEMORY_PATH_PREFIX = "memory-lancedb-pro/";

function toVirtualMemoryPath(id: string): string {
  return `${VIRTUAL_MEMORY_PATH_PREFIX}${id}.md`;
}

function fromVirtualMemoryPath(input: string): string {
  const trimmed = input.trim();
  if (trimmed.startsWith(VIRTUAL_MEMORY_PATH_PREFIX) && trimmed.endsWith(".md")) {
    return trimmed.slice(VIRTUAL_MEMORY_PATH_PREFIX.length, -3);
  }
  return trimmed;
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

function countLines(text: string): number {
  return Math.max(1, splitLines(text).length);
}

function clampResultLimit(value: unknown): number {
  return Math.max(1, Math.min(20, asPositiveInt(value) ?? 6));
}

function buildCitation(path: string, startLine: number, endLine: number): string {
  return startLine === endLine ? `${path}#L${startLine}` : `${path}#L${startLine}-L${endLine}`;
}

function toGroundedResult(result: RetrievalResultLike): MemorySearchResult {
  const corpus = parseCanonicalCorpusMetadata(result.entry.metadata);
  if (corpus) {
    return {
      path: corpus.path,
      ...(corpus.workspaceDir ? { workspaceDir: corpus.workspaceDir } : {}),
      ...(corpus.agentId ? { agentId: corpus.agentId } : {}),
      startLine: corpus.startLine,
      endLine: corpus.endLine,
      score: result.score,
      vectorScore: result.sources?.vector?.score,
      textScore: result.sources?.bm25?.score,
      snippet: result.entry.text,
      source: corpus.source,
      citation: buildCitation(corpus.path, corpus.startLine, corpus.endLine),
    };
  }

  const path = toVirtualMemoryPath(result.entry.id);
  const endLine = countLines(result.entry.text);
  return {
    path,
    startLine: 1,
    endLine,
    score: result.score,
    vectorScore: result.sources?.vector?.score,
    textScore: result.sources?.bm25?.score,
    snippet: result.entry.text,
    source: "memory",
    citation: buildCitation(path, 1, endLine),
  };
}

function buildReadResult(entry: MemoryEntryLike | null, relPath: string, from?: number, lines?: number): MemoryReadResult {
  if (!entry) return { text: "", path: relPath };

  const fileLines = splitLines(entry.text);
  const start = Math.max(1, Math.floor(from ?? 1));
  const lineCount = Math.max(1, Math.floor(lines ?? fileLines.length));
  const selected = fileLines.slice(start - 1, start - 1 + lineCount);
  const moreRemain = start - 1 + lineCount < fileLines.length;
  return {
    text: selected.join("\n"),
    path: relPath,
    from: start,
    lines: selected.length,
    ...(moreRemain ? { truncated: true, nextFrom: start + selected.length } : {}),
  };
}

async function createMemoryLanceSearchManager(params: MemoryCapabilityParams, agentId: string): Promise<MemorySearchManager> {
  const scopeFilter = params.resolveScopeFilterForAgent?.(agentId);
  let files: number | undefined;
  let chunks: number | undefined;
  let vectorAvailable: boolean | undefined;
  let vectorError: string | undefined;
  let embeddingProbe: MemoryEmbeddingProbeResult | null = null;

  const refreshStats = async () => {
    if (!params.store) return;
    const stats = await params.store.stats(scopeFilter);
    files = stats.totalCount;
    chunks = stats.totalCount;
  };

  await refreshStats().catch(() => undefined);

  return {
    async search(query, opts) {
      if (!params.retriever) return [];
      const trimmed = query.trim();
      if (!trimmed) return [];
      const requestedSources = opts?.sources?.length ? new Set(opts.sources) : null;
      if (params.canonicalCorpus?.enabled && params.canonicalCorpus.syncOnSearch) {
        await params.canonicalCorpusIndexer?.sync({ reason: "search" }).catch(() => undefined);
      }

      const results = await params.retriever.retrieve({
        query: trimmed,
        limit: requestedSources ? clampResultLimit(opts?.maxResults) * 3 : clampResultLimit(opts?.maxResults),
        scopeFilter,
        source: "manual",
      });
      const minScore = typeof opts?.minScore === "number" ? opts.minScore : undefined;
      await refreshStats().catch(() => undefined);
      return results
        .filter((result) => minScore === undefined || result.score >= minScore)
        .map(toGroundedResult)
        .filter((result) => !requestedSources || requestedSources.has(result.source))
        .slice(0, clampResultLimit(opts?.maxResults));
    },
    async readFile(readParams: { relPath: string; workspaceDir?: string; from?: number; lines?: number }) {
      if (params.canonicalCorpus?.enabled) {
        const corpusRead = await params.canonicalCorpusIndexer?.readFile(
          readParams.relPath,
          readParams.from,
          readParams.lines,
          readParams.workspaceDir,
        );
        if (corpusRead) return corpusRead;
      }

      if (!params.store) return { text: "", path: readParams.relPath };
      const id = fromVirtualMemoryPath(readParams.relPath);
      const virtualPath = toVirtualMemoryPath(id);
      const entry = await params.store.getById(id, scopeFilter);
      return buildReadResult(entry, virtualPath, readParams.from, readParams.lines);
    },
    status() {
      const status = params.getRuntimeStatus();
      return {
        backend: "builtin",
        provider: "memory-lancedb-pro",
        requestedProvider: params.embeddingProvider,
        model: params.embeddingModel,
        files: files ?? status.files,
        chunks: chunks ?? status.chunks,
        dirty: false,
        workspaceDir: params.workspaceDir,
        dbPath: params.dbPath,
        sources: params.canonicalCorpus?.includeSessionTranscripts ? ["memory", "sessions"] : ["memory"],
        sourceCounts: [
          {
            source: "memory",
            files: files ?? status.files ?? 0,
            chunks: chunks ?? status.chunks ?? 0,
          },
        ],
        fts: {
          enabled: true,
          available: status.retrievalAvailable,
          ...(status.retrievalError ? { error: status.retrievalError } : {}),
        },
        vector: {
          enabled: true,
          available: vectorAvailable ?? status.retrievalAvailable,
          storeAvailable: vectorAvailable ?? status.retrievalAvailable,
          semanticAvailable: status.embeddingAvailable,
          dims: params.vectorDim,
          ...(vectorError ?? status.retrievalError ? { loadError: vectorError ?? status.retrievalError } : {}),
        },
        custom: {
          plugin: "memory-lancedb-pro",
          embeddingError: status.embeddingError,
          retrievalError: status.retrievalError,
          startupHealth: {
            embedding: {
              available: status.embeddingAvailable,
              ...(status.embeddingError ? { error: status.embeddingError } : {}),
            },
            retrieval: {
              available: status.retrievalAvailable,
              ...(status.retrievalError ? { error: status.retrievalError } : {}),
            },
          },
          virtualPathPrefix: VIRTUAL_MEMORY_PATH_PREFIX,
          canonicalCorpus: {
            enabled: params.canonicalCorpus?.enabled === true,
            syncOnSearch: params.canonicalCorpus?.syncOnSearch === true,
            includeSessionTranscripts: params.canonicalCorpus?.includeSessionTranscripts === true,
            includeDreamingArtifacts: params.canonicalCorpus?.includeDreamingArtifacts === true,
          },
        },
      };
    },
    getCachedEmbeddingAvailability() {
      if (embeddingProbe) return { ...embeddingProbe, cached: true };
      const status = params.getRuntimeStatus();
      return { ok: status.embeddingAvailable, ...(status.embeddingError ? { error: status.embeddingError } : {}), cached: true };
    },
    async probeEmbeddingAvailability() {
      embeddingProbe = await params.probeEmbeddingAvailability();
      return embeddingProbe;
    },
    async probeVectorStoreAvailability() {
      return await params.probeVectorAvailability();
    },
    async probeVectorAvailability() {
      try {
        vectorAvailable = await params.probeVectorAvailability();
        vectorError = undefined;
        await refreshStats().catch(() => undefined);
        return vectorAvailable;
      } catch (err) {
        vectorAvailable = false;
        vectorError = err instanceof Error ? err.message : String(err);
        return false;
      }
    },
    async sync(syncParams) {
      if (params.canonicalCorpus?.enabled) {
        await params.canonicalCorpusIndexer?.sync({
          reason: syncParams?.reason ?? "runtime",
          force: syncParams?.force,
        });
      }
      await refreshStats();
    },
    async close() {},
  };
}

export function buildMemoryLancePromptSection(params: {
  availableTools: Set<string>;
  citationsMode?: "off" | string;
}): string[] {
  const hasRecall = params.availableTools.has("memory_recall") || params.availableTools.has("memory_search");
  const hasStore = params.availableTools.has("memory_store");
  if (!hasRecall && !hasStore) return [];

  const lines = ["## Memory Recall"];
  if (hasRecall) {
    lines.push(
      "Before answering questions about prior work, decisions, dates, people, preferences, or todos, query memory-lancedb-pro and ground the answer in retrieved memories when confidence is high.",
    );
  }
  if (hasStore) {
    lines.push(
      "When the user gives durable preferences, decisions, facts, corrections, or reusable project context, store them with memory_store.",
    );
  }
  if (params.citationsMode === "off") {
    lines.push("Citations are disabled: do not mention memory paths or line numbers unless the user explicitly asks.");
  } else {
    lines.push("When grounded file-backed memory results are available, include concise source references when they help verification.");
  }
  lines.push("");
  return lines;
}

export function buildMemoryLanceFlushPlan(params: {
  cfg?: OpenClawConfigLike;
  nowMs?: number;
} = {}): MemoryFlushPlan | null {
  const flushConfig = resolveMemoryFlushConfig(params.cfg);
  if (flushConfig?.enabled === false) return null;

  const nowMs = Number.isFinite(params.nowMs) ? params.nowMs! : Date.now();
  const dateStamp = formatDateStamp(nowMs, resolveTimezone(params.cfg));
  const relativePath = `memory/${dateStamp}.md`;
  const prompt = buildMemoryFlushText(
    flushConfig?.prompt,
    [
      "Pre-compaction memory flush.",
      MEMORY_FLUSH_TARGET_HINT,
      MEMORY_FLUSH_READ_ONLY_HINT,
      MEMORY_FLUSH_APPEND_ONLY_HINT,
      "If there is nothing durable to store, reply with NO_REPLY.",
    ].join(" "),
  ).replaceAll("YYYY-MM-DD", dateStamp);
  const systemPrompt = buildMemoryFlushText(
    flushConfig?.systemPrompt,
    [
      "Pre-compaction memory flush turn.",
      "Capture only durable memories before the session compacts.",
      MEMORY_FLUSH_TARGET_HINT,
      MEMORY_FLUSH_READ_ONLY_HINT,
      MEMORY_FLUSH_APPEND_ONLY_HINT,
      "Usually NO_REPLY is correct when no new durable memory exists.",
    ].join(" "),
  ).replaceAll("YYYY-MM-DD", dateStamp);

  return {
    softThresholdTokens: asPositiveInt(flushConfig?.softThresholdTokens) ?? DEFAULT_FLUSH_SOFT_THRESHOLD_TOKENS,
    forceFlushTranscriptBytes: parseByteSize(flushConfig?.forceFlushTranscriptBytes) ?? DEFAULT_FLUSH_TRANSCRIPT_BYTES,
    reserveTokensFloor: asPositiveInt(
      isRecord(params.cfg?.agents) && isRecord(params.cfg.agents.defaults) && isRecord(params.cfg.agents.defaults.compaction)
        ? params.cfg.agents.defaults.compaction.reserveTokensFloor
        : undefined,
    ) ?? DEFAULT_FLUSH_RESERVE_TOKENS_FLOOR,
    model: asString(flushConfig?.model),
    prompt,
    systemPrompt,
    relativePath,
  };
}

export function createMemoryLancePublicArtifactsProvider() {
  return {
    async listArtifacts(params: { cfg?: OpenClawConfigLike }): Promise<MemoryPublicArtifact[]> {
      const artifacts: MemoryPublicArtifact[] = [];
      for (const workspace of collectConfiguredWorkspaces(params.cfg)) {
        artifacts.push(...await collectPublicArtifactsForWorkspace(workspace));
      }

      const seen = new Set<string>();
      return artifacts
        .filter((artifact) => {
          const key = `${artifact.workspaceDir}\0${artifact.relativePath}\0${artifact.kind}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .sort((left, right) =>
          left.workspaceDir.localeCompare(right.workspaceDir) ||
          left.relativePath.localeCompare(right.relativePath) ||
          left.kind.localeCompare(right.kind),
        );
    },
  };
}


type NativeReference = { providerId: string; id: string; revision?: string; fragment?: string };
type NativeAudience = {
  kind: "owner-private" | "conversation";
  agentId: string;
};
type NativeOpen = {
  agentId: string;
  purpose?: "default" | "status" | "cli";
  context: {
    authority:
      | { kind: "operator"; scopes: readonly string[] }
      | { kind: "session"; sandboxed: boolean; audience?: NativeAudience }
      | { kind: "host" };
    assertCurrent(): void;
    signal?: AbortSignal;
  };
};
type NativeSearch = {
  query: string;
  maxResults?: number;
  minScore?: number;
  sources?: MemorySource[];
  cursor?: string;
  activeProjectKeys?: readonly string[];
};

const NATIVE_PROVIDER_ID = "memory-lancedb-pro";

function memoryReference(entry: MemoryEntryLike): NativeReference {
  // Stable row IDs may be updated in place. Bind a cited revision to the text.
  return {
    providerId: NATIVE_PROVIDER_ID,
    id: entry.id,
    revision: createHash("sha256").update(entry.text).digest("hex"),
  };
}

function createNativeProviderRuntime(params: MemoryCapabilityParams) {
  return {
    async open({ agentId, purpose, context }: NativeOpen) {
      context.assertCurrent();
      context.signal?.throwIfAborted();
      const { authority } = context;
      const canRead = purpose !== "status" && (
        (authority.kind === "operator" && authority.scopes.some(
          (scope) => scope === "operator.read" || scope === "operator.admin" || scope === "operator.write",
        )) ||
        (authority.kind === "session" && !authority.sandboxed &&
          authority.audience?.kind === "owner-private" && authority.audience.agentId === agentId)
      );
      const canSearchSessions = params.canonicalCorpus?.enabled === true &&
        params.canonicalCorpus.includeSessionTranscripts === true;
      const sources: readonly MemorySource[] = canSearchSessions ? ["memory", "sessions"] : ["memory"];
      let closed = false;
      const assertCurrent = () => {
        if (closed) throw new Error("Memory provider lease closed.");
        context.assertCurrent();
        context.signal?.throwIfAborted();
      };
      const resolveScopes = () => {
        assertCurrent();
        if (!canRead) throw new Error("Memory access denied.");
        // undefined is the store's internal bypass sentinel, not a host read grant.
        const filter = params.resolveScopeFilterForAgent?.(agentId);
        return filter?.length ? [...filter] : [];
      };
      const readSource = (entry: MemoryEntryLike, scopes: readonly string[]): MemorySource | null => {
        if (!entry.scope || !scopes.includes(entry.scope)) return null;
        const lifecycle = parseSmartMetadata(entry.metadata);
        if (!isMemoryActiveAt(lifecycle) || isMemoryExpired(lifecycle)) return null;
        const corpus = parseCanonicalCorpusMetadata(entry.metadata);
        // Canonical corpus provenance is narrower than the general scope ACL.
        if (corpus?.agentId && corpus.agentId !== agentId) return null;
        if (corpus?.source === "sessions") {
          return canSearchSessions && corpus.agentId === agentId ? "sessions" : null;
        }
        return "memory";
      };
      const provider = {
        capabilities: { sources, pagination: false, projectFilter: false, candidates: [] as const },
        async search(request: NativeSearch) {
          const scopes = resolveScopes();
          const requested = request.sources?.length ? request.sources : sources;
          if (requested.some((source) => !sources.includes(source)) ||
              request.cursor !== undefined || request.activeProjectKeys?.length) {
            throw new Error("Unsupported memory search option.");
          }
          const query = request.query.trim();
          if (!query || scopes.length === 0) return { hits: [], coverage: "complete" as const };
          if (!params.retriever) throw new Error("Memory retrieval is unavailable.");
          const limit = clampResultLimit(request.maxResults);
          let candidates: RetrievalResultLike[];
          try {
            candidates = await params.retriever.retrieve({
              query,
              limit: Math.min(20, limit * 3),
              scopeFilter: scopes,
              signal: context.signal,
            });
          } catch {
            assertCurrent();
            throw new Error("Memory search failed. Check the Gateway log.");
          }
          const currentScopes = resolveScopes();
          const hits = candidates.flatMap((result) => {
            const source = readSource(result.entry, currentScopes);
            if (!source || !requested.includes(source) || !Number.isFinite(result.score) ||
                result.score < (request.minScore ?? 0)) return [];
            const reference = memoryReference(result.entry);
            const excerpt = result.entry.text.slice(0, 2_000).replace(/[\uD800-\uDBFF]$/, "");
            return [{ reference, excerpt, score: result.score, source,
              citations: [{ label: NATIVE_PROVIDER_ID + ":" + reference.id, reference }] }];
          }).slice(0, limit);
          return { hits };
        },
        async get(request: { reference: NativeReference; from?: number; lines?: number }) {
          const scopes = resolveScopes();
          const ref = request.reference;
          if (scopes.length === 0 || ref.providerId !== NATIVE_PROVIDER_ID ||
              ref.fragment !== undefined || !ref.id || ref.id.length > 256) {
            return { status: "not_found" as const };
          }
          if (!params.store) throw new Error("Memory store is unavailable.");
          let entry: MemoryEntryLike | null;
          try {
            entry = await params.store.getById(ref.id, scopes);
          } catch {
            assertCurrent();
            throw new Error("Memory read failed. Check the Gateway log.");
          }
          const currentScopes = resolveScopes();
          if (!entry || entry.id !== ref.id || !readSource(entry, currentScopes)) {
            return { status: "not_found" as const };
          }
          const reference = memoryReference(entry);
          if (ref.revision !== undefined && ref.revision !== reference.revision) {
            return { status: "not_found" as const };
          }
          const { text, from, lines, truncated, nextFrom } = buildReadResult(
            entry, "", request.from, Math.min(250, request.lines ?? 250),
          );
          return { status: "ok" as const, reference, text, from, lines, truncated, nextFrom };
        },
        async health() {
          assertCurrent();
          const status = params.getRuntimeStatus();
          if (!params.store || !params.retriever || !status.retrievalAvailable) {
            return { status: "unavailable" as const, message: "Memory retrieval is unavailable." };
          }
          return status.embeddingAvailable
            ? { status: "ready" as const }
            : { status: "degraded" as const, message: "Memory embedding is unavailable." };
        },
        async close() { closed = true; },
      };
      return { provider };
    },
  };
}

export function createOpenClawMemoryCapability(params: MemoryCapabilityParams) {
  const managers = new Set<MemorySearchManager>();
  return {
    promptBuilder: buildMemoryLancePromptSection,
    flushPlanResolver: buildMemoryLanceFlushPlan,
    providerRuntime: createNativeProviderRuntime(params),
    runtime: {
      async getMemorySearchManager(runtimeParams: { agentId?: string }) {
        const manager = await createMemoryLanceSearchManager(params, runtimeParams.agentId ?? "main");
        managers.add(manager);
        return { manager };
      },
      resolveMemoryBackendConfig() {
        return { backend: "builtin" as const };
      },
      async classifyWorkspaceMemoryPaths(runtimeParams: {
        agentId: string;
        workspaceDir: string;
        relativePaths: string[];
      }) {
        return runtimeParams.relativePaths.map((relativePath) => ({
          relativePath,
          originClass: classifyWorkspaceMemoryPath(runtimeParams.workspaceDir, relativePath),
        }));
      },
      async closeAllMemorySearchManagers() {
        await Promise.all([...managers].map(async (manager) => {
          await manager.close?.();
        }));
        managers.clear();
      },
    },
    publicArtifacts: createMemoryLancePublicArtifactsProvider(),
  };
}
