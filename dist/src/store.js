/**
 * LanceDB Storage Layer with Multi-Scope Support
 */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, accessSync, constants, mkdirSync, realpathSync, lstatSync, unlinkSync, writeFileSync, } from "node:fs";
import { access as accessAsync, lstat as lstatAsync, mkdir as mkdirAsync, realpath as realpathAsync, rmdir as rmdirAsync, stat as statAsync, unlink as unlinkAsync, writeFile as writeFileAsync, } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { matchesMemoryCategoryFilter, resolveCategoryFilterCandidates } from "./memory-categories.js";
import { drainManualRecallMetadata, ManualRecallMetadataBatchSettledError, } from "./manual-recall-metadata-queue.js";
import { RedisLockAcquisitionError, RedisLockLeaseIntegrityError, RedisLockManager, RedisLockUnavailableError, } from "./redis-lock.js";
import { buildSmartMetadata, isMemoryActiveAt, parseSmartMetadata, stringifySmartMetadata } from "./smart-metadata.js";
import { LEGACY_FTS_COLUMN, SEARCH_TEXT_COLUMN, buildSearchText } from "./search-text.js";
// ============================================================================
// LanceDB Dynamic Import
// ============================================================================
let lancedbImportPromise = null;
const requireCJS = createRequire(import.meta.url);
// =========================================================================
// Cross-Process File Lock (proper-lockfile)
// =========================================================================
let lockfileModule = null;
async function loadLockfile() {
    if (!lockfileModule) {
        lockfileModule = await import("proper-lockfile");
    }
    return lockfileModule;
}
/** For unit testing: override the lockfile module with a mock. */
export function __setLockfileModuleForTests(module) {
    lockfileModule = module;
}
export const loadLanceDB = async () => {
    if (!lancedbImportPromise) {
        // @lancedb/lancedb's napi-rs loader (dist/native.js) detects musl via
        // process.report.getReport(). The report's network section performs
        // reverse-DNS lookups for every network interface, synchronously on the
        // calling thread; on hosts with several interfaces and a slow or flaky
        // DNS path (measured on WSL2 + Tailscale) this blocks the event loop for
        // 110-250s on the FIRST LanceDB load — the host app's HTTP server and
        // pollers freeze with CPU at 0% (main thread stuck in poll()). Excluding
        // the network section turns the measured 235s hang into ~3ms and loses
        // nothing: isMusl() only reads report.header.glibcVersionRuntime.
        try {
            process.report.excludeNetwork = true;
        }
        catch {
            /* Node < 22 without the flag — keep the previous behavior */
        }
        // Use a createRequire-built require() so LanceDB's CommonJS native bindings
        // keep Windows-safe CJS semantics while still working in pure ESM runtimes.
        // Do not name this binding "require": bundlers may rewrite bare require()
        // calls to their ESM shim, which is what broke OpenClaw 2026.5+ loading.
        lancedbImportPromise = Promise.resolve(requireCJS("@lancedb/lancedb"));
    }
    try {
        return await lancedbImportPromise;
    }
    catch (err) {
        throw new Error(`memory-lancedb-pro: failed to load LanceDB. ${String(err)}`, { cause: err });
    }
};
// ============================================================================
// Utility Functions
// ============================================================================
function clampInt(value, min, max) {
    if (!Number.isFinite(value))
        return min;
    return Math.min(max, Math.max(min, Math.floor(value)));
}
const LEGACY_STABLE_MEMORY_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/;
const LEGACY_SECONDS_TIMESTAMP_MAX = 1_000_000_000_000;
function isLegacyStableMemoryId(id) {
    return LEGACY_STABLE_MEMORY_ID_REGEX.test(id);
}
const MAX_SAFE_TIMESTAMP_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
export function normalizeMemoryTimestamp(value, fallback = Date.now()) {
    const raw = value instanceof Date
        ? value.getTime()
        : typeof value === "bigint"
            // LanceDB returns int64 columns as BigInt. Convert inside the safe-integer
            // bound so out-of-range values clamp deterministically instead of silently
            // losing precision through Number()'s float rounding.
            ? Number(value > MAX_SAFE_TIMESTAMP_BIGINT
                ? MAX_SAFE_TIMESTAMP_BIGINT
                : value < 0n
                    ? 0n
                    : value)
            : typeof value === "number"
                ? value
                : Number(value);
    if (!Number.isFinite(raw) || raw <= 0) {
        return fallback;
    }
    const timestamp = Math.floor(raw);
    return timestamp < LEGACY_SECONDS_TIMESTAMP_MAX ? timestamp * 1000 : timestamp;
}
/**
 * Normalize legacy v1.x importance scale (1-5 integers) to v2+ scale (0~1 floats)
 *
 * Mapping:
 *   1 → 0.20   2 → 0.40   3 → 0.60   4 → 0.80   5 → 0.95
 *
 * Values already in 0~1 range pass through unchanged.
 * Use ONLY where the data is known to be legacy (migrate / importEntry / backfill).
 * For generic v2+ read paths, use clampImportance instead to avoid double-normalization
 * corruption (e.g. 99 -> 1.0 -> 0.20).
 *
 * NOTE: 1.0 is indistinguishable from legacy integer 1 in JS (Number.isInteger(1.0) === true),
 * so legacy-v1 callers must be aware that legitimate 1.0 will map to 0.20. This trade-off is
 * only safe in legacy import contexts; v2+ data flows through clampImportance.
 */
export function normalizeLegacyImportance(value) {
    // Guard against NaN / Infinity / -Infinity from corrupted data
    if (typeof value !== "number" || !Number.isFinite(value))
        return 0.7;
    // Legacy v1.x integer scale (1-5) → v2+ 0~1
    if (Number.isInteger(value) && value >= 1 && value <= 5) {
        return [null, 0.20, 0.40, 0.60, 0.80, 0.95][value];
    }
    // Non-legacy float (incl. v2+ 0~1) — pass through with clamp as defensive bound
    return Math.max(0.0, Math.min(1.0, value));
}
/**
 * Clamp a value to the v2+ 0~1 range, preserving legitimate v2+ values like 1.0.
 * Use on ALL read paths (search, list, getById, update, etc.) to avoid
 * double-normalization corruption.
 *
 * Idempotent: clampImportance(clampImportance(x)) === clampImportance(x).
 */
export function clampImportance(value) {
    if (typeof value !== "number" || !Number.isFinite(value))
        return 0.7;
    return Math.max(0.0, Math.min(1.0, value));
}
/**
 * @deprecated Use normalizeLegacyImportance (for legacy data) or clampImportance
 * (for v2+ data) based on data provenance. This wrapper is kept for backward
 * compatibility and routes to clampImportance (v2+ 0~1 semantics). The previous
 * behavior routed to legacy normalization, which surprised callers expecting
 * generic v2 clamp semantics (see PR #828 review).
 */
export function normalizeImportance(value) {
    return clampImportance(value);
}
function normalizePredicateTimestamp(value) {
    const raw = value instanceof Date
        ? value.getTime()
        : typeof value === "number"
            ? value
            : Number(value);
    if (!Number.isFinite(raw) || raw <= 0) {
        return null;
    }
    return normalizeMemoryTimestamp(raw);
}
function isLegacySecondTimestamp(value) {
    const raw = value instanceof Date
        ? value.getTime()
        : typeof value === "number"
            ? value
            : Number(value);
    return Number.isFinite(raw) && raw > 0 && Math.floor(raw) < LEGACY_SECONDS_TIMESTAMP_MAX;
}
function timestampBeforePredicate(column, value) {
    const maxTimestamp = normalizePredicateTimestamp(value);
    if (maxTimestamp == null) {
        return "(FALSE)";
    }
    const legacySecondsCutoff = Math.ceil(maxTimestamp / 1000);
    return `((${column} >= ${LEGACY_SECONDS_TIMESTAMP_MAX} AND ${column} < ${maxTimestamp}) OR ` +
        `(${column} > 0 AND ${column} < ${LEGACY_SECONDS_TIMESTAMP_MAX} AND ${column} < ${legacySecondsCutoff}))`;
}
function parseMetadataObject(value) {
    if (typeof value === "string" && value.trim()) {
        try {
            const parsed = JSON.parse(value);
            return parsed && typeof parsed === "object" && !Array.isArray(parsed)
                ? parsed
                : {};
        }
        catch {
            return null;
        }
    }
    else if (value && typeof value === "object" && !Array.isArray(value)) {
        return { ...value };
    }
    else {
        return {};
    }
}
function metadataHasLegacySecondTimestamp(value) {
    const metadata = parseMetadataObject(value);
    return metadata != null &&
        Object.prototype.hasOwnProperty.call(metadata, "last_accessed_at") &&
        isLegacySecondTimestamp(metadata.last_accessed_at);
}
function normalizeLegacyTimestampMetadata(value) {
    const metadata = parseMetadataObject(value);
    if (metadata == null) {
        return typeof value === "string" ? value : "{}";
    }
    if (Object.prototype.hasOwnProperty.call(metadata, "last_accessed_at")) {
        metadata.last_accessed_at = normalizeMemoryTimestamp(metadata.last_accessed_at, 0);
    }
    return JSON.stringify(metadata);
}
function isCanonicalCorpusMetadata(value) {
    const metadata = parseMetadataObject(value);
    return metadata?.openclaw_corpus === true;
}
function escapeSqlLiteral(value) {
    return value.replace(/'/g, "''");
}
// Null-aware SQL equality matcher for a string column: a NULL group value must
// match with IS NULL, never with "= NULL".
function sqlStringMatcher(column, value) {
    return value === null || value === undefined
        ? `${column} IS NULL`
        : `${column} = '${escapeSqlLiteral(value)}'`;
}
// Exact decimal string of a stored timestamp column value. Legacy Int64
// columns arrive as BigInt, and Number() rounds past 2^53, so a matcher
// derived from the rounded double could never equal the stored value again
// (retryable forever). Both Int64 and Double decimals parse exactly as
// unquoted SQL literals, so grouping and matching use the raw value's own
// decimal string; numbers are the identity conversion (String of the stored
// double). Metadata derivation keeps normalizeMemoryTimestamp's deterministic
// clamp — only identity matching needs the exact value.
function exactTimestampString(raw) {
    if (raw === null || raw === undefined)
        return null;
    if (typeof raw === "bigint")
        return raw.toString();
    return String(Number(raw));
}
// JS-side counterpart used to classify persisted rows against those matchers
// (string columns and the exact-decimal timestamp literal alike).
function nullAwareValueEquals(value, expected) {
    if (expected === null || expected === undefined) {
        return value === null || value === undefined;
    }
    return value === expected;
}
function normalizeSearchText(value) {
    return value.toLowerCase().trim();
}
function hasValidEntryScope(scope) {
    return typeof scope === "string" && scope.trim().length > 0;
}
function isExplicitDenyAllScopeFilter(scopeFilter) {
    return Array.isArray(scopeFilter) && scopeFilter.length === 0;
}
// A NULL/undefined row scope must never be treated as if it were literally
// "global" for ACL purposes: list/vectorSearch/bm25Search/stats/fetchForCompaction
// all deny a NULL-scope row against any real scope filter (no more "OR scope IS
// NULL"), so ID-based lookups must apply the same deny-by-default rule against
// the row's real (uncoerced) scope, not a display-only "global" fallback that a
// filter containing "global" would spuriously match.
function isRowScopeAccessible(realScope, scopeFilter) {
    if (!scopeFilter || scopeFilter.length === 0)
        return true;
    if (!realScope)
        return false;
    return scopeFilter.includes(realScope);
}
function ftsIndexColumn(idx) {
    const candidate = idx;
    const columns = Array.isArray(candidate?.columns) ? candidate.columns.map(String) : [];
    if (columns.includes(SEARCH_TEXT_COLUMN))
        return SEARCH_TEXT_COLUMN;
    if (columns.includes(LEGACY_FTS_COLUMN))
        return LEGACY_FTS_COLUMN;
    if (candidate?.indexType === "FTS")
        return columns[0] ?? LEGACY_FTS_COLUMN;
    return null;
}
function isFtsIndex(idx) {
    return ftsIndexColumn(idx) !== null;
}
function ftsIndexName(idx) {
    const name = idx?.name;
    return typeof name === "string" && name ? name : `${ftsIndexColumn(idx) ?? LEGACY_FTS_COLUMN}_idx`;
}
function hasFtsIndex(indices) {
    return Array.isArray(indices) && indices.some(isFtsIndex);
}
function preferredFtsColumn(indices) {
    if (!Array.isArray(indices))
        return null;
    const columns = indices.map(ftsIndexColumn).filter((column) => column !== null);
    if (columns.includes(SEARCH_TEXT_COLUMN))
        return SEARCH_TEXT_COLUMN;
    return columns[0] ?? null;
}
function scoreLexicalHit(query, candidates) {
    const normalizedQuery = normalizeSearchText(query);
    if (!normalizedQuery)
        return 0;
    let score = 0;
    for (const candidate of candidates) {
        const normalized = normalizeSearchText(candidate.text);
        if (!normalized)
            continue;
        if (normalized.includes(normalizedQuery)) {
            score = Math.max(score, Math.min(0.95, 0.72 + normalizedQuery.length * 0.02) * candidate.weight);
        }
    }
    return score;
}
function parseBooleanEnvFlag(value) {
    return /^(1|true|yes|on)$/i.test((value ?? "").trim());
}
function toNumberVector(value) {
    if (!value || typeof value !== "object")
        return [];
    const maybeArrayLike = value;
    if (typeof maybeArrayLike.length !== "number" || maybeArrayLike.length < 0) {
        return [];
    }
    const vector = Array.from(maybeArrayLike, (item) => Number(item));
    return vector.every(Number.isFinite) ? vector : [];
}
function cosineSimilarity(left, right) {
    if (!Array.isArray(left) || left.length === 0 || right.length !== left.length)
        return 0;
    let dot = 0;
    let leftNorm = 0;
    let rightNorm = 0;
    for (let index = 0; index < left.length; index++) {
        const l = Number(left[index]);
        const r = Number(right[index]);
        if (!Number.isFinite(l) || !Number.isFinite(r))
            return 0;
        dot += l * r;
        leftNorm += l * l;
        rightNorm += r * r;
    }
    const denominator = Math.sqrt(leftNorm) * Math.sqrt(rightNorm);
    if (denominator <= 0)
        return 0;
    return Math.max(-1, Math.min(1, dot / denominator));
}
// ============================================================================
// Storage Path Validation
// ============================================================================
function fileUrlToWindowsPath(url) {
    const host = url.hostname && url.hostname !== "localhost" ? url.hostname : "";
    const pathname = decodeURIComponent(url.pathname);
    if (host) {
        return `\\\\${host}${pathname.replace(/\//g, "\\")}`;
    }
    const withoutDriveSlash = /^\/[a-zA-Z]:/.test(pathname)
        ? pathname.slice(1)
        : pathname;
    return withoutDriveSlash.replace(/\//g, "\\");
}
export function normalizeStoragePath(dbPath, platform = process.platform) {
    const trimmed = dbPath.trim();
    if (!trimmed.startsWith("file://"))
        return dbPath;
    try {
        const url = new URL(trimmed);
        if (url.protocol !== "file:")
            return dbPath;
        return platform === "win32"
            ? fileUrlToWindowsPath(url)
            : fileURLToPath(url);
    }
    catch {
        return dbPath;
    }
}
/**
 * Validate and prepare the storage directory before LanceDB connection.
 * Resolves symlinks, creates missing directories, and checks write permissions.
 * Returns the resolved absolute path on success, or throws a descriptive error.
 */
export function validateStoragePath(dbPath) {
    let resolvedPath = normalizeStoragePath(dbPath);
    // Resolve symlinks (including dangling symlinks)
    try {
        const stats = lstatSync(dbPath);
        if (stats.isSymbolicLink()) {
            try {
                resolvedPath = realpathSync(dbPath);
            }
            catch (err) {
                throw new Error(`dbPath "${dbPath}" is a symlink whose target does not exist.\n` +
                    `  Fix: Create the target directory, or update the symlink to point to a valid path.\n` +
                    `  Details: ${err.code || ""} ${err.message}`);
            }
        }
    }
    catch (err) {
        // Missing path is OK (it will be created below)
        if (err?.code === "ENOENT") {
            // no-op
        }
        else if (typeof err?.message === "string" &&
            err.message.includes("symlink whose target does not exist")) {
            throw err;
        }
        else {
            // Other lstat failures — continue with original path
        }
    }
    // Create directory if it doesn't exist
    if (!existsSync(resolvedPath)) {
        try {
            mkdirSync(resolvedPath, { recursive: true });
        }
        catch (err) {
            throw new Error(`Failed to create dbPath directory "${resolvedPath}".\n` +
                `  Fix: Ensure the parent directory "${dirname(resolvedPath)}" exists and is writable,\n` +
                `       or create it manually: mkdir -p "${resolvedPath}"\n` +
                `  Details: ${err.code || ""} ${err.message}`);
        }
    }
    // Check write permissions
    try {
        accessSync(resolvedPath, constants.W_OK);
    }
    catch (err) {
        throw new Error(`dbPath directory "${resolvedPath}" is not writable.\n` +
            `  Fix: Check permissions with: ls -la "${dirname(resolvedPath)}"\n` +
            `       Or grant write access: chmod u+w "${resolvedPath}"\n` +
            `  Details: ${err.code || ""} ${err.message}`);
    }
    return resolvedPath;
}
/**
 * Async variant of {@link validateStoragePath}. Use this on runtime paths so
 * slow filesystems do not block OpenClaw's event loop during startup.
 */
export async function validateStoragePathAsync(dbPath) {
    let resolvedPath = normalizeStoragePath(dbPath);
    // Resolve symlinks (including dangling symlinks)
    try {
        const stats = await lstatAsync(dbPath);
        if (stats.isSymbolicLink()) {
            try {
                resolvedPath = await realpathAsync(dbPath);
            }
            catch (err) {
                throw new Error(`dbPath "${dbPath}" is a symlink whose target does not exist.\n` +
                    `  Fix: Create the target directory, or update the symlink to point to a valid path.\n` +
                    `  Details: ${err.code || ""} ${err.message}`);
            }
        }
    }
    catch (err) {
        // Missing path is OK (it will be created below)
        if (err?.code === "ENOENT") {
            // no-op
        }
        else if (typeof err?.message === "string" &&
            err.message.includes("symlink whose target does not exist")) {
            throw err;
        }
        else {
            // Other lstat failures — continue with original path
        }
    }
    // Create directory if it doesn't exist
    let pathExists = false;
    try {
        await accessAsync(resolvedPath, constants.F_OK);
        pathExists = true;
    }
    catch {
        pathExists = false;
    }
    if (!pathExists) {
        try {
            await mkdirAsync(resolvedPath, { recursive: true });
        }
        catch (err) {
            throw new Error(`Failed to create dbPath directory "${resolvedPath}".\n` +
                `  Fix: Ensure the parent directory "${dirname(resolvedPath)}" exists and is writable,\n` +
                `       or create it manually: mkdir -p "${resolvedPath}"\n` +
                `  Details: ${err.code || ""} ${err.message}`);
        }
    }
    // Check write permissions
    try {
        await accessAsync(resolvedPath, constants.W_OK);
    }
    catch (err) {
        throw new Error(`dbPath directory "${resolvedPath}" is not writable.\n` +
            `  Fix: Check permissions with: ls -la "${dirname(resolvedPath)}"\n` +
            `       Or grant write access: chmod u+w "${resolvedPath}"\n` +
            `  Details: ${err.code || ""} ${err.message}`);
    }
    return resolvedPath;
}
// ============================================================================
// Memory Store
// ============================================================================
const TABLE_NAME = "memories";
export class MemoryStore {
    db = null;
    table = null;
    initPromise = null;
    ftsIndexCreated = false;
    _lastFtsError = null;
    updateQueue = Promise.resolve();
    nativeCosineFallbackLogged = false;
    dataModsSinceIndexFold = 0;
    indexFoldInFlight = false;
    // Cross-call batch accumulator（Issue #690）
    // 多個 concurrent bulkStore() 會先累積在這裡，每 100ms flush 一次，
    // 合併成一個 lock acquisition，大幅降低 lock contention。
    pendingBatch = [];
    flushTimer = null;
    flushLock = Promise.resolve(); // Promise-based lock，防止 concurrent doFlush()
    // 【MR4 fix】標記實例已摧毀，防止 destroy() 後 bulkStore() 悄悄重啟 timer
    destroyed = false;
    // 【F2 fix】儲存最近一次 background timer flush 的錯誤，
    // 讓 explicit flush() 可以 rethrow 這個錯誤，避免 timer flush 失敗被吞掉
    lastBackgroundError = null;
    static FLUSH_INTERVAL_MS = 100;
    // 單次 lock acquisition 上限。將大量 entries 拆分多個 chunk 寫入，
    // 每個 chunk 獨立 lock acquisition，失敗時只影響該 chunk（per-chunk isolation）。
    // LanceDB 本身無批次上限，此值參考 LanceDB 預設 row-group size（256）
    // 訂定，在兼顧併發吞吐與記憶體佔用下是一個合理的經驗值。
    static MAX_BATCH_SIZE = 250;
    // 【MR2 fix】pendingBatch 上限，防止高生產率時無限增長。
    // 當 pending callers 超過此值時，block 並同步 flush，確保 pendingBatch 不會無限膨胀。
    static MAX_PENDING_BATCH_SIZE = 1000;
    // LanceDB indices are point-in-time snapshots; the SDK recommends running
    // optimize() after ~20 data modification operations so indices fold in
    // newly written rows instead of leaving them in the brute-force-scanned tail.
    static INDEX_FOLD_OP_THRESHOLD = 20;
    ftsColumn = SEARCH_TEXT_COLUMN;
    searchTextColumnReady = false;
    config;
    disableNativeCosine;
    redisLock = null;
    constructor(config) {
        const envDisablesNativeCosine = parseBooleanEnvFlag(process.env.MEMORY_LANCEDB_DISABLE_NATIVE_COSINE);
        this.config = {
            ...config,
            dbPath: normalizeStoragePath(config.dbPath),
        };
        this.disableNativeCosine = config.disableNativeCosine === true || envDisablesNativeCosine;
        if (config.redisLock?.enabled === true) {
            this.redisLock = new RedisLockManager({
                ...config.redisLock,
                onWarning: config.onLockWarning,
            });
        }
    }
    async runWithFileLock(fn) {
        const lockfile = await loadLockfile();
        const lockPath = join(this.config.dbPath, ".memory-write.lock");
        const lockArtifactPath = `${lockPath}.lock`;
        const ensureLockTargetExists = async () => {
            try {
                await accessAsync(lockPath);
                return;
            }
            catch { }
            try {
                await mkdirAsync(dirname(lockPath), { recursive: true });
            }
            catch { }
            try {
                await writeFileAsync(lockPath, "", { flag: "wx" });
            }
            catch { }
        };
        await ensureLockTargetExists();
        // 【修復 #415】調整 retries：max wait 從 ~3100ms → ~151秒
        // 指數退避：1s, 2s, 4s, 8s, 16s, 30s×5，總計約 151 秒
        // ECOMPROMISED 透過 onCompromised callback 觸發（非 throw），使用 flag 機制正確處理
        let isCompromised = false;
        let compromisedErr = null;
        let fnSucceeded = false;
        let fnError = null;
        // Proactive cleanup of stale proper-lockfile artifacts（from PR #626）.
        // proper-lockfile locks the target by creating `${target}.lock`; the
        // target file itself is expected to persist and must not be treated stale.
        try {
            const stat = await statAsync(lockArtifactPath);
            const ageMs = Date.now() - stat.mtimeMs;
            const staleThresholdMs = 5 * 60 * 1000;
            if (ageMs > staleThresholdMs) {
                try {
                    if (stat.isDirectory()) {
                        await rmdirAsync(lockArtifactPath);
                    }
                    else {
                        await unlinkAsync(lockArtifactPath);
                    }
                    console.warn(`[memory-lancedb-pro] cleared stale lock artifact: ${lockArtifactPath} ageMs=${ageMs}`);
                }
                catch { }
            }
        }
        catch { }
        const acquireLock = async () => lockfile.lock(lockPath, {
            // 【修復 #670】realpath:false — 避免 proactive cleanup 刪除 stale lock artifact 後，
            // proper-lockfile v4 的 realpath() 在已刪除檔案上被呼叫，導致 ENOENT。
            // 情境：T=0 proactive cleanup 刪除 stale lock → T=3ms lock() 的 realpath() → ENOENT
            // 根本原因：v4 proper-lockfile 的 resolveCanonicalPath 預設呼叫 fs.realpath()。
            // 解決：realpath:false 完全繞過 realpath()，對 lock file 場景完全無副作用。
            realpath: false,
            retries: {
                retries: 10,
                factor: 2,
                minTimeout: 1000, // James 保守設定：避免高負載下過度密集重試
                maxTimeout: 30000, // James 保守設定：支撐更久的 event loop 阻塞
            },
            stale: 10000, // 10 秒後視為 stale，觸發 ECOMPROMISED callback
            // 注意：ECOMPROMISED 是 ambiguous degradation 訊號，mtime 無法區分
            // "holder 崩潰" vs "holder event loop 阻塞"，所以不嘗試區分
            onCompromised: (err) => {
                // 【修復 #415 關鍵】必須是同步 callback
                // setLockAsCompromised() 不等待 Promise，async throw 無法傳回 caller
                isCompromised = true;
                compromisedErr = err;
            },
        });
        let release;
        try {
            release = await acquireLock();
        }
        catch (err) {
            if (err.code === "ENOENT") {
                await ensureLockTargetExists();
                release = await acquireLock();
            }
            else {
                throw err;
            }
        }
        try {
            const result = await fn();
            fnSucceeded = true;
            return result;
        }
        catch (e) {
            fnError = e;
            throw e;
        }
        finally {
            // 【修復 #415 BUG】release() 必須在 isCompromised 判斷之前呼叫
            // 否則當 fnError !== null 且 isCompromised === true 時，release() 不會被呼叫，lock 永久洩漏
            try {
                await release();
            }
            catch (e) {
                if (e.code === 'ERELEASED') {
                    // ERELEASED 是預期行為（compromised lock release），忽略
                }
                else {
                    // release() 錯誤優先於 fn() 錯誤：若 release 本身失敗，視為更嚴重的問題
                    // 而非靜默忽略（這是有意的設計選擇，不反映 fn 的錯誤）
                    throw e;
                }
            }
            if (isCompromised) {
                // fnError 優先：fn() 失敗時，fn 的錯誤比 compromised 重要
                if (fnError !== null) {
                    throw fnError;
                }
                // fn() 尚未完成就 compromised → throw，讓 caller 知道要重試
                if (!fnSucceeded) {
                    throw compromisedErr;
                }
                // fn() 成功執行，但 lock 在執行期間被標記 compromised
                // 正確行為：回傳成功結果（資料已寫入），明確告知 caller 不要重試
                console.warn(`[memory-lancedb-pro] Returning successful result despite compromised lock at "${lockPath}". ` +
                    `Callers must not retry this operation automatically.`);
            }
        }
    }
    async runWithWriteLock(fn) {
        if (!this.redisLock) {
            return this.runWithFileLock(fn);
        }
        return this.redisLock.withLock(this.config.dbPath, fn);
    }
    async closeLockResources() {
        if (!this.redisLock)
            return;
        try {
            await this.redisLock.close();
        }
        catch (err) {
            this.config.onLockWarning?.(`memory-lancedb-pro: failed to close Redis lock client: ${String(err)}`);
        }
    }
    get dbPath() {
        return this.config.dbPath;
    }
    get readConsistencyInterval() {
        return this.config.readConsistencyInterval;
    }
    async runStorageMaintenance(retentionDays = 7) {
        if (this.destroyed) {
            throw new Error("MemoryStore instance has been destroyed");
        }
        await this.ensureInitialized();
        const safeRetentionDays = clampInt(retentionDays, 1, 3650);
        const cleanupOlderThan = new Date(Date.now() - safeRetentionDays * 24 * 60 * 60 * 1000);
        return this.runWithWriteLock(async () => {
            if (!this.table || typeof this.table.optimize !== "function") {
                throw new Error("LanceDB table.optimize() is not available in this runtime");
            }
            const stats = await this.table.optimize({ cleanupOlderThan });
            return {
                retentionDays: safeRetentionDays,
                cleanupOlderThan: cleanupOlderThan.toISOString(),
                stats,
            };
        });
    }
    /**
     * Fold newly written rows into existing indices without touching version
     * history. LanceDB indices are point-in-time snapshots: rows added after
     * index creation sit in an unindexed tail that searches must brute-force
     * scan, so without periodic optimize() the FTS index never covers rows
     * written after first init. The epoch cleanupOlderThan cutoff makes the
     * prune step a no-op; version retention stays under the opt-in
     * storageMaintenance.autoCleanup path (see runStorageMaintenance).
     */
    async foldIndices(reason) {
        if (this.indexFoldInFlight || !this.table || typeof this.table.optimize !== "function") {
            return;
        }
        this.indexFoldInFlight = true;
        const mods = this.dataModsSinceIndexFold;
        this.dataModsSinceIndexFold = 0;
        try {
            await this.runWithWriteLock(async () => {
                await this.table.optimize({ cleanupOlderThan: new Date(0) });
            });
            console.log(`[memory-lancedb-pro] index fold completed (reason=${reason}, modsSinceLast=${mods})`);
        }
        catch (err) {
            // Re-arm the counter so a transient failure retries on later writes.
            this.dataModsSinceIndexFold += mods;
            console.warn(`[memory-lancedb-pro] index fold failed (reason=${reason}): ${err instanceof Error ? err.message : String(err)}`);
        }
        finally {
            this.indexFoldInFlight = false;
        }
    }
    noteDataModification() {
        this.dataModsSinceIndexFold += 1;
        if (this.dataModsSinceIndexFold >= MemoryStore.INDEX_FOLD_OP_THRESHOLD) {
            void this.foldIndices("write-threshold");
        }
    }
    async checkoutLatestTableForWrite() {
        const table = this.table;
        if (typeof table?.checkoutLatest === "function") {
            await table.checkoutLatest();
        }
    }
    async scheduleStartupIndexCatchUp() {
        try {
            const table = this.table;
            if (!table || typeof table.indexStats !== "function")
                return;
            const indices = await table.listIndices();
            const fts = indices.find(isFtsIndex);
            if (!fts)
                return;
            const stats = await table.indexStats(ftsIndexName(fts));
            const backlog = stats?.numUnindexedRows ?? 0;
            if (backlog >= MemoryStore.INDEX_FOLD_OP_THRESHOLD) {
                console.log(`[memory-lancedb-pro] FTS index has ${backlog} unindexed rows; scheduling catch-up fold`);
                void this.foldIndices("startup-backlog");
            }
        }
        catch {
            // Index stats are best-effort; failures must never affect initialization.
        }
    }
    /** Public so callers can warm the one-time table open / FTS index build
     *  outside latency-sensitive windows (startup health probes do this). */
    async ensureInitialized() {
        if (this.table) {
            return;
        }
        if (this.initPromise) {
            return this.initPromise;
        }
        this.initPromise = this.doInitialize().catch((err) => {
            this.initPromise = null;
            throw err;
        });
        return this.initPromise;
    }
    async doInitialize() {
        try {
            this.config.dbPath = await validateStoragePathAsync(this.config.dbPath);
        }
        catch (err) {
            this.config.onStoragePathWarning?.(`memory-lancedb-pro: storage path issue — ${String(err)}\n` +
                `  The plugin will still attempt to start, but writes may fail.`);
        }
        const lancedb = await loadLanceDB();
        let db;
        try {
            db = await lancedb.connect(this.config.dbPath, {
                readConsistencyInterval: this.config.readConsistencyInterval,
            });
        }
        catch (err) {
            const code = err.code || "";
            const message = err.message || String(err);
            throw new Error(`Failed to open LanceDB at "${this.config.dbPath}": ${code} ${message}\n` +
                `  Fix: Verify the path exists and is writable. Check parent directory permissions.`);
        }
        const table = await this.openOrCreateMemoryTable(db);
        this.searchTextColumnReady = await this.tableHasSearchTextColumn(table);
        await this.backfillLegacySecondTimestamps(table);
        // Validate vector dimensions
        // Note: LanceDB returns Arrow Vector objects, not plain JS arrays.
        // Array.isArray() returns false for Arrow Vectors, so use .length instead.
        const sample = await table.query().limit(1).toArray();
        if (sample.length > 0 && sample[0]?.vector?.length) {
            const existingDim = sample[0].vector.length;
            if (existingDim !== this.config.vectorDim) {
                throw new Error(`Vector dimension mismatch: table=${existingDim}, config=${this.config.vectorDim}. Create a new table/dbPath or set matching embedding.dimensions.`);
            }
        }
        // Create FTS index for BM25 search (graceful fallback if unavailable)
        try {
            await this.createFtsIndexWithWriteLock(table);
            this.ftsIndexCreated = true;
            this._lastFtsError = null;
        }
        catch (err) {
            console.warn("Failed to create FTS index, falling back to vector-only search:", err);
            this.ftsIndexCreated = false;
            this._lastFtsError = err instanceof Error ? err.message : String(err);
        }
        this.db = db;
        this.table = table;
        // Fold any unindexed backlog accumulated while no maintenance ran
        // (best-effort, runs in the background, never blocks initialization).
        void this.scheduleStartupIndexCatchUp();
    }
    isRedisLockCoordinationError(err) {
        return err instanceof RedisLockUnavailableError ||
            err instanceof RedisLockAcquisitionError ||
            err instanceof RedisLockLeaseIntegrityError;
    }
    getMissingLegacyColumns(fieldNames) {
        const missingColumns = [];
        if (!fieldNames.has("scope")) {
            missingColumns.push({ name: "scope", valueSql: "'global'" });
        }
        if (!fieldNames.has("timestamp")) {
            missingColumns.push({ name: "timestamp", valueSql: "CAST(0 AS DOUBLE)" });
        }
        if (!fieldNames.has("metadata")) {
            missingColumns.push({ name: "metadata", valueSql: "'{}'" });
        }
        if (!fieldNames.has(SEARCH_TEXT_COLUMN)) {
            // Seeded with the abstract so BM25 keeps answering until the backfill
            // below folds the summary layers in.
            missingColumns.push({ name: SEARCH_TEXT_COLUMN, valueSql: LEGACY_FTS_COLUMN });
        }
        return missingColumns;
    }
    async readMissingLegacyColumns(table) {
        const schema = await table.schema();
        const fieldNames = new Set(schema.fields.map((f) => f.name));
        return this.getMissingLegacyColumns(fieldNames);
    }
    async migrateLegacyTableColumns(table, alreadyLocked = false) {
        try {
            const missingColumns = await this.readMissingLegacyColumns(table);
            if (missingColumns.length === 0)
                return;
            const applyMigration = async () => {
                const currentMissingColumns = await this.readMissingLegacyColumns(table);
                if (currentMissingColumns.length === 0)
                    return;
                console.warn(`memory-lancedb-pro: migrating legacy table — adding columns: ${currentMissingColumns.map((c) => c.name).join(", ")}`);
                await table.addColumns(currentMissingColumns);
                console.log(`memory-lancedb-pro: migration complete — ${currentMissingColumns.length} column(s) added`);
                if (currentMissingColumns.some((column) => column.name === SEARCH_TEXT_COLUMN)) {
                    const backfill = await this.backfillSearchTextRows(table);
                    console.log(`memory-lancedb-pro: ${SEARCH_TEXT_COLUMN} backfill — ${backfill.updated} of ${backfill.scanned} row(s) rewritten from their summary layers`);
                }
            };
            if (alreadyLocked) {
                await applyMigration();
            }
            else {
                await this.runWithWriteLock(applyMigration);
            }
        }
        catch (err) {
            const msg = String(err);
            if (msg.includes("already exists")) {
                // Concurrent initialization race — another process already added the columns
                console.log("memory-lancedb-pro: migration columns already exist (concurrent init)");
            }
            else if (this.isRedisLockCoordinationError(err)) {
                throw err;
            }
            else {
                console.warn("memory-lancedb-pro: could not check/migrate table schema:", err);
            }
        }
    }
    async openOrCreateMemoryTable(db) {
        // Idempotent table init: try openTable first, create only if missing,
        // and handle the race where tableNames() misses an existing table but
        // createTable then sees it (LanceDB eventual consistency).
        let table;
        try {
            table = await db.openTable(TABLE_NAME);
        }
        catch (_openErr) {
            return this.runWithWriteLock(async () => {
                let lockedTable;
                try {
                    lockedTable = await db.openTable(TABLE_NAME);
                }
                catch {
                    // Table doesn't exist yet — create it
                    const schemaEntry = {
                        id: "__schema__",
                        text: "",
                        vector: Array.from({ length: this.config.vectorDim }).fill(0),
                        category: "other",
                        scope: "global",
                        importance: 0,
                        timestamp: 0,
                        metadata: "{}",
                        search_text: "",
                    };
                    try {
                        lockedTable = await db.createTable(TABLE_NAME, [schemaEntry]);
                        // Single quotes: lancedb >=0.39 parses double-quoted literals as
                        // field identifiers and rejects the filter ("No field named
                        // __schema__"). Single-quoted string literals work on 0.26 and 0.39.
                        await lockedTable.delete("id = '__schema__'");
                    }
                    catch (createErr) {
                        // Race: another caller (or eventual consistency) created the table
                        // between our failed openTable and this createTable — just open it.
                        if (String(createErr).includes("already exists")) {
                            lockedTable = await db.openTable(TABLE_NAME);
                        }
                        else {
                            throw createErr;
                        }
                    }
                }
                await this.migrateLegacyTableColumns(lockedTable, true);
                return lockedTable;
            });
        }
        await this.migrateLegacyTableColumns(table);
        return table;
    }
    async backfillLegacySecondTimestamps(table) {
        try {
            let normalizedCount = 0;
            await this.runWithWriteLock(async () => {
                const candidateRows = await table.query()
                    .where(`(timestamp > 0 AND timestamp < ${LEGACY_SECONDS_TIMESTAMP_MAX}) OR ` +
                    `(metadata IS NOT NULL AND metadata != '{}' AND metadata != '')`)
                    .toArray();
                if (candidateRows.length === 0)
                    return;
                const legacyRows = candidateRows.filter((row) => isLegacySecondTimestamp(row.timestamp) ||
                    metadataHasLegacySecondTimestamp(row.metadata));
                if (legacyRows.length === 0)
                    return;
                for (const row of legacyRows) {
                    const originalRow = {
                        ...row,
                        vector: Array.from(row.vector),
                        // Deliberately NOT coercing a NULL/undefined scope to "global" here: this
                        // delete+re-add cycle exists purely to normalize legacy timestamps and must
                        // not have the side effect of silently promoting a NULL-scope row into the
                        // real "global" scope (which would defeat the deny-by-default ACL rule that
                        // list/vectorSearch/getById/etc. apply to genuinely scopeless rows).
                        metadata: row.metadata || "{}",
                    };
                    const normalizedRow = {
                        ...originalRow,
                        metadata: normalizeLegacyTimestampMetadata(row.metadata),
                        timestamp: normalizeMemoryTimestamp(row.timestamp, 0),
                    };
                    const safeId = escapeSqlLiteral(row.id);
                    const backupPath = this.writeLegacyTimestampBackfillBackup(originalRow);
                    await table.delete(`id = '${safeId}'`);
                    try {
                        await table.add([normalizedRow]);
                        this.clearLegacyTimestampBackfillBackup(backupPath);
                        normalizedCount += 1;
                    }
                    catch (addError) {
                        const currentRows = await table.query()
                            .where(`id = '${safeId}'`)
                            .limit(1)
                            .toArray()
                            .catch(() => []);
                        if (currentRows.length > 0) {
                            this.clearLegacyTimestampBackfillBackup(backupPath);
                            throw new Error(`legacy timestamp normalization failed for ${row.id}: replacement write failed after delete, but an existing record was preserved. ` +
                                `Write error: ${addError instanceof Error ? addError.message : String(addError)}`);
                        }
                        if (currentRows.length === 0) {
                            try {
                                await table.add([originalRow]);
                                this.clearLegacyTimestampBackfillBackup(backupPath);
                            }
                            catch (rollbackError) {
                                throw new Error(`legacy timestamp normalization failed for ${row.id}: replacement write failed after delete, and rollback also failed. ` +
                                    `Durable backup saved at ${backupPath}. ` +
                                    `Write error: ${addError instanceof Error ? addError.message : String(addError)}. ` +
                                    `Rollback error: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
                            }
                        }
                        throw new Error(`legacy timestamp normalization failed for ${row.id}: replacement write failed after delete, original row restored. ` +
                            `Write error: ${addError instanceof Error ? addError.message : String(addError)}`);
                    }
                }
            });
            if (normalizedCount > 0) {
                console.log(`memory-lancedb-pro: normalized ${normalizedCount} legacy second timestamp row(s)`);
            }
        }
        catch (err) {
            console.warn("memory-lancedb-pro: could not normalize legacy second timestamps:", err);
            if (String(err).includes("Durable backup saved at")) {
                throw err;
            }
        }
    }
    writeLegacyTimestampBackfillBackup(row) {
        const backupDir = join(this.config.dbPath, ".legacy-timestamp-backfill-backups");
        mkdirSync(backupDir, { recursive: true });
        const backupPath = join(backupDir, `${encodeURIComponent(String(row.id))}.json`);
        writeFileSync(backupPath, `${JSON.stringify({ version: 1, createdAt: new Date().toISOString(), row }, null, 2)}\n`, "utf8");
        return backupPath;
    }
    clearLegacyTimestampBackfillBackup(backupPath) {
        try {
            unlinkSync(backupPath);
        }
        catch (err) {
            if (err?.code !== "ENOENT") {
                console.warn(`memory-lancedb-pro: could not remove legacy timestamp backup ${backupPath}:`, err);
            }
        }
    }
    async createFtsIndex(table) {
        try {
            const indices = await table.listIndices();
            const column = (await this.tableHasSearchTextColumn(table)) ? SEARCH_TEXT_COLUMN : LEGACY_FTS_COLUMN;
            const existing = indices.filter(isFtsIndex);
            if (existing.some((idx) => ftsIndexColumn(idx) === column)) {
                this.ftsColumn = column;
                return;
            }
            // An index left on the abstract column would make a bare FTS query
            // ambiguous once the search_text index exists; the move replaces it.
            for (const idx of existing) {
                await table.dropIndex(ftsIndexName(idx));
            }
            // LanceDB @lancedb/lancedb >=0.26: use Index.fts() config
            const lancedb = await loadLanceDB();
            await table.createIndex(column, {
                config: lancedb.Index.fts({ withPosition: true }),
            });
            this.ftsColumn = column;
        }
        catch (err) {
            throw new Error(`FTS index creation failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    async createFtsIndexWithWriteLock(table) {
        await this.runWithWriteLock(() => this.createFtsIndex(table));
    }
    async store(entry) {
        // F1 fix: store() now routes through bulkStore() accumulator
        // for consistent lock contention behavior (no per-call file lock).
        // MR2 fix: when pendingBatch is empty, immediate flush avoids 100ms delay.
        // F3 fix (PR #828 follow-up): clamp importance at the write boundary so
        // direct store() callers (e.g. the CLI JSON no-id import path) cannot
        // persist out-of-range raw values like 4 or 99. clampImportance is
        // idempotent and preserves legitimate v2+ 0~1 values, so wrapping here is
        // safe for callers that already normalized upstream. importEntry() keeps
        // its explicit legacy branch — this clamp is the generic v2+ boundary.
        // Number() coerces the structurally-typed entry.importance to a real
        // number so clampImportance's NaN/Infinity fallback can do its job.
        if (!hasValidEntryScope(entry.scope)) {
            throw new Error("store() requires a non-empty scope: scope-less rows are invisible to scoped readers");
        }
        const clampedEntry = {
            ...entry,
            importance: clampImportance(Number(entry.importance)),
        };
        const results = await this.bulkStore([clampedEntry]);
        return results[0];
    }
    async upsert(entry) {
        if (!hasValidEntryScope(entry.scope)) {
            throw new Error(`upsert() requires a non-empty scope: refusing to delete row ${entry.id} for a scope-less replacement`);
        }
        // Canonicalize scope whitespace before the destructive replace (same
        // write-boundary contract as bulkStore): a validated-but-padded scope
        // would delete the canonical row and persist a replacement invisible to
        // its own scope filter.
        const canonicalScope = entry.scope.trim();
        await this.ensureInitialized();
        const result = await this.runWithWriteLock(() => this.runSerializedUpdate(async () => {
            const safeId = escapeSqlLiteral(entry.id);
            await this.table.delete(`id = '${safeId}'`).catch(() => undefined);
            // F3 fix (PR #828 follow-up): clamp importance at the write boundary so
            // upsert() callers cannot persist out-of-range raw values. clampImportance
            // is idempotent and preserves legitimate v2+ 0~1 values.
            const normalizedEntry = {
                ...entry,
                scope: canonicalScope,
                metadata: entry.metadata || "{}",
                importance: clampImportance(entry.importance),
            };
            await this.table.add([this.toRow(normalizedEntry)]);
            return normalizedEntry;
        }));
        this.noteDataModification();
        return result;
    }
    /**
     * Store multiple memory entries in a single batch operation.
     *
     * @param entries — array of entries to store (id/timestamp are auto-generated)
     * @returns resolved with persisted entries, or rejected on failure
     *
     * @remarks
     * Entries are accumulated and flushed every {@link FLUSH_INTERVAL_MS} (default 100ms),
     * or when {@link flush} is called. Multiple concurrent {@link bulkStore} calls are
     * automatically batched together for efficiency.
     *
     * **Non-atomicity for large batches**: When the total entry count exceeds
     * {@link MAX_BATCH_SIZE} (250), entries are split into multiple chunks and written
     * sequentially. If a later chunk fails, earlier chunks may already be persisted
     * in LanceDB — the Promise will be rejected but those entries will NOT be rolled back.
     * Callers should handle partial-success by catching the rejection and querying
     * by the returned entry IDs to determine which entries were actually persisted.
     *
     * @public
     */
    async bulkStore(entries, onInvalidEntry) {
        // 【MR4 fix】阻止 destroy() 後的呼叫
        if (this.destroyed) {
            throw new Error("MemoryStore instance has been destroyed");
        }
        await this.ensureInitialized();
        // Filter out invalid entries（undefined, null, missing text/vector）
        // Scope is part of the write contract: scope-less rows are invisible to
        // the hardened scoped readers, so silently persisting them is data loss.
        const validEntries = [];
        entries.forEach((entry, index) => {
            const candidate = entry;
            const reason = !candidate
                ? "entry is null or undefined"
                : typeof candidate.text !== "string" || candidate.text.length === 0
                    ? "missing or empty text"
                    : !Array.isArray(candidate.vector) || candidate.vector.length === 0
                        ? "missing or empty vector"
                        : !hasValidEntryScope(candidate.scope)
                            ? "missing or blank scope"
                            : null;
            if (reason != null) {
                onInvalidEntry?.({ index, reason });
                return;
            }
            validEntries.push(entry);
        });
        // Early return for empty array（skip accumulation）
        if (validEntries.length === 0) {
            return [];
        }
        // 附加 id/timestamp
        // F3 fix (PR #828 follow-up): clamp importance at the bulk write boundary
        // so direct bulkStore() callers cannot persist out-of-range raw values like
        // 4 or 99. clampImportance is idempotent, so callers that already
        // normalized upstream are unaffected. store() applies the same clamp
        // before calling bulkStore(); doing it again here covers direct bulkStore
        // callers (e.g. CLI JSON import retry paths).
        // Number() coerces the structurally-typed entry.importance to a real
        // number so clampImportance's NaN/Infinity fallback can do its job.
        const fullEntries = validEntries.map((entry) => ({
            ...entry,
            id: randomUUID(),
            timestamp: Date.now(),
            metadata: entry.metadata || "{}",
            // Canonicalize scope whitespace at the write boundary so " agent " and
            // "agent" cannot become distinct, partially invisible scopes.
            scope: entry.scope.trim(),
            importance: clampImportance(Number(entry.importance)),
        }));
        // 【MR2 fix】當 pendingBatch 達到上限時，等待前一個 flush 完成後再加入
        // 這確保 pendingBatch 有上限，不會无限增长
        if (this.pendingBatch.length >= MemoryStore.MAX_PENDING_BATCH_SIZE) {
            // 等 flushLock 釋放（即上一個 doFlush 完成後）
            await this.flushLock;
        }
        // 【MR2 fix】單 caller fast path：當 pendingBatch 為空（無其他 caller 等待）時，
        // 立即 flush 不等 100ms timer，讓單次 store() call 無需額外延遲
        // TOCTOU fix: 先 await flushLock 再檢查 length，確保無 concurrent 兩個 caller
        // 同時通過 length===0 check 而導致 second doFlush() 跑空 batch（entries 消失）
        if (this.pendingBatch.length === 0) {
            await this.flushLock;
            // Double-check after await: another caller may have pushed while we were waiting
            if (this.pendingBatch.length === 0) {
                return new Promise((resolve, reject) => {
                    // chunkIdx=0：此 caller 的 entries 從 chunk 0 開始
                    this.pendingBatch.push({ entries: fullEntries, resolve, reject, chunkIdx: 0 });
                    // Immediate flush, no timer needed for single caller
                    // 【F2 fix】doFlush() 回傳 { hasError, lastError } 而非 throw，所以用 .then() + .catch()
                    // .catch(): doFlush() 同步階段 throw（如 flushLock acquisition 失敗）
                    // .then(): settlement loop 內部 catch 並回傳 { hasError: true } 的情況
                    this.doFlush().then((result) => {
                        if (result.hasError && result.lastError) {
                            this.lastBackgroundError = { hasError: true, lastError: result.lastError };
                            console.error(`[memory-lancedb-pro] immediate doFlush() error: ${result.lastError instanceof Error ? result.lastError.message : String(result.lastError)}`);
                        }
                    }).catch((err) => {
                        // 【F2 fix】同步 throw 的情況（很少見）
                        this.lastBackgroundError = { hasError: true, lastError: err };
                        console.error(`[memory-lancedb-pro] immediate doFlush() error: ${err instanceof Error ? err.message : String(err)}`);
                    });
                });
            }
            // Another caller pushed while we waited — fall through to timer path
        }
        // 回錄小型 Promise，實際寫入在背景 flush 完成
        return new Promise((resolve, reject) => {
            // 【F5/MR1 fix】計算此 caller 的起始 chunk idx
            // 現有 entries 總數決定了批次從哪個 chunk 開始
            const existingEntryCount = this.pendingBatch.reduce((sum, b) => sum + b.entries.length, 0);
            const chunkIdx = Math.floor(existingEntryCount / MemoryStore.MAX_BATCH_SIZE);
            this.pendingBatch.push({ entries: fullEntries, resolve, reject, chunkIdx });
            // 啟動定時 flush timer（若尚未啟動）
            if (!this.flushTimer) {
                this.flushTimer = setTimeout(() => {
                    this.flushTimer = null;
                    // 【MR3 fix】doFlush() 可能同步拋出（例如 LanceDB 同步錯誤），
                    // fire-and-forget 若無 .catch() 會觸發 Node.js unhandled promise rejection
                    // 【F2 fix】儲存錯誤，讓 explicit flush() 可 catch 並 rethrow
                    // 避免 fire-and-forget timer error 被 Node.js unhandled rejection 吞掉
                    this.doFlush().then((result) => {
                        if (result.hasError && result.lastError) {
                            this.lastBackgroundError = { hasError: true, lastError: result.lastError };
                            console.error(`[memory-lancedb-pro] doFlush() timer callback error: ${result.lastError instanceof Error ? result.lastError.message : String(result.lastError)}`);
                        }
                    }).catch((err) => {
                        // 同步 throw 的情況
                        this.lastBackgroundError = { hasError: true, lastError: err };
                        console.error(`[memory-lancedb-pro] doFlush() timer callback error: ${err instanceof Error ? err.message : String(err)}`);
                    });
                }, MemoryStore.FLUSH_INTERVAL_MS);
            }
        });
    }
    /**
     * Flush all pending batch entries in a single lock acquisition.
     * Called by the flush timer and on shutdown.
     * @returns {hasError: boolean, lastError?: Error} — error info so callers
     *   (flush/destroy) can rethrow without relying on shared instance state.
     */
    async doFlush() {
        const prevLock = this.flushLock;
        let releaseLock;
        this.flushLock = new Promise((resolve) => { releaseLock = resolve; });
        await prevLock; // 等上一個 flush 完成後才開始
        let lastError;
        try {
            if (this.pendingBatch.length === 0)
                return { hasError: false };
            // splice out the current batch（保護新進的 pending calls）
            const batch = this.pendingBatch.splice(0, this.pendingBatch.length);
            // 合併所有 entries（攤平每個 caller 的 entries，保持 caller 邊界資訊）
            const allEntries = batch.flatMap((b) => b.entries);
            // 【F5/MR1 fix】用 Map 儲存每個 chunk 的錯誤，而非只留 lastError
            // 這樣 settlement 時每個 caller 都能拿到自己所屬 chunk 的正確錯誤
            const chunkErrors = new Map();
            // failedCallers 追蹤哪些 caller 有 chunk 寫入失敗
            const failedCallers = new Set();
            // 【修復 Issue #2: 自動分塊】
            // LanceDB 內部並無批次上限，本層主動分塊避免實際的底層限制
            for (let i = 0; i < allEntries.length; i += MemoryStore.MAX_BATCH_SIZE) {
                const chunk = allEntries.slice(i, i + MemoryStore.MAX_BATCH_SIZE);
                const chunkIdx = Math.floor(i / MemoryStore.MAX_BATCH_SIZE);
                try {
                    await this.runWithWriteLock(async () => {
                        await this.table.add(chunk.map((entry) => this.toRow(entry)));
                    });
                    this.noteDataModification();
                }
                catch (err) {
                    lastError = err;
                    // 標記此 chunk 區間內的所有 caller 為失敗
                    let callerIdx = 0;
                    let entryOffset = 0;
                    for (const caller of batch) {
                        const callerEnd = entryOffset + caller.entries.length;
                        // 正確邏輯：chunk [i, i+MAX_BATCH_SIZE) 與 caller [entryOffset, callerEnd) 是否有交集
                        // 交集條件：chunk.start < caller.end AND chunk.end > caller.start
                        // 即 i < callerEnd AND i + MAX_BATCH_SIZE > entryOffset
                        // entryOffset < callerEnd 在 for 迴圈中恆成立（callerEnd = entryOffset + caller.entries.length）
                        if (i < callerEnd && i + MemoryStore.MAX_BATCH_SIZE > entryOffset) {
                            failedCallers.add(callerIdx);
                        }
                        entryOffset = callerEnd;
                        callerIdx++;
                    }
                    const errorMsg = err instanceof Error ? err.message : String(err);
                    console.error(`[memory-lancedb-pro] doFlush chunk [${chunkIdx}] failed: ${errorMsg}`);
                    // 【F5/MR1 fix + Issue #5 fix】每個 chunk 錯誤儲存到 Map，讓 caller settlement
                    // 時能查到自己的 chunk 錯誤，而非都用 lastError（一律都是最後一個 chunk 的錯誤）
                    const chunkStart = i;
                    const chunkEnd = Math.min(i + MemoryStore.MAX_BATCH_SIZE, allEntries.length);
                    const chunkError = new Error(`batch flush failed at chunk [${chunkStart}, ${chunkEnd}): ${errorMsg}`, { cause: err });
                    chunkErrors.set(chunkIdx, chunkError);
                    lastError = chunkError;
                }
            }
            // 統一結算：根據 failedCallers 決定 resolve 或 reject
            // D7 fix: caller.reject() 可能拋出（當 caller promise 已被 resolve/reject 處理過），
            // 必須用 try/catch 包住，否則 for 迴圈會被中斷，導致後續 caller 完全未被結算
            // 【F5/MR1 fix】每個 caller 查自己的 chunkIdx 取得正確的 chunk error
            let callerIdx = 0;
            for (const caller of batch) {
                if (failedCallers.has(callerIdx)) {
                    // 從 caller.chunkIdx 查這個 caller 所屬 chunk 的實際錯誤
                    const callerError = chunkErrors.get(caller.chunkIdx) ?? lastError ?? new Error("flush failed");
                    const chunkInfo = callerError.message.includes("chunk [")
                        ? ` (${callerError.message.match(/chunk \[(\d+), (\d+)\]/)?.[0]})`
                        : "";
                    try {
                        caller.reject(new Error(`batch flush failed${chunkInfo}`, { cause: callerError }));
                    }
                    catch (rejectErr) {
                        console.error(`[memory-lancedb-pro] caller.reject() 拋出（可能被重複結算忽略）: ${rejectErr instanceof Error ? rejectErr.message : String(rejectErr)}`);
                    }
                }
                else {
                    caller.resolve(caller.entries);
                }
                callerIdx++;
            }
            return { hasError: failedCallers.size > 0, lastError };
        }
        finally {
            releaseLock(); // 釋放 lock，讓下一個 flush 可以跑
        }
    }
    /**
     * Force flush all pending entries immediately.
     *
     * @remarks
     * By default, entries are flushed automatically every {@link FLUSH_INTERVAL_MS} (100ms).
     * Call this method when you need to ensure entries are persisted before a process exits
     * or before the {@link MemoryStore} instance becomes unreachable.
     *
     * **Error behavior**: If the flush fails, this method throws the last error from
     * the underlying LanceDB write operation. Partial entries may have been written
     * before the error occurred.
     *
     * @public
     */
    async flush() {
        // D4 fix: 清除 timer 後等前一個 doFlush 完成
        // 避免 timer callback 已排程但清除動作在它執行前發生，導致重複 doFlush
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        await this.flushLock;
        // 【F2 fix】如果 background timer flush 失敗後又有新 entries 進來，
        // explicit flush() 這次 doFlush() 會成功並清除 lastBackgroundError
        // 如果 explicit flush() 呼叫時 pendingBatch 為空（代表上次 timer 失敗
        // 的 entries 已通過其他 retry 機制處理完），此時 rethrow lastBackgroundError
        // 讓 timer flush failure 不被吞掉
        if (this.pendingBatch.length === 0 && this.lastBackgroundError?.hasError) {
            const err = this.lastBackgroundError.lastError ?? new Error("background flush failed");
            this.lastBackgroundError = null;
            throw err;
        }
        const result = await this.doFlush();
        // 【F2 fix】成功後清除 background error（表示 error 已被 caller 看到）
        if (!result.hasError) {
            this.lastBackgroundError = null;
        }
        // 【F2 fix — flush() edge case: 當 explicit flush() 失敗且 lastBackgroundError 也有值時】
        // 鏡像 destroy() 的 composite error 處理（lines 783-798）
        if (result.hasError && result.lastError) {
            if (this.lastBackgroundError?.hasError) {
                // 兩個錯誤都保留，包成 composite error
                const timerError = this.lastBackgroundError.lastError ?? new Error("background flush failed");
                this.lastBackgroundError = null;
                // throw explicit flush() 的錯誤（更新、更直接），timer 歷史錯誤放在 message 讓 caller 知道
                const compositeError = new Error(`flush failed (${result.lastError.message}); background flush also failed: ${timerError.message}`, { cause: result.lastError });
                throw compositeError;
            }
            // 只有 explicit flush() 自己的錯誤
            throw result.lastError;
        }
    }
    /**
     * Destroy the store instance and release all resources.
     *
     * @remarks
     * This method flushes all pending entries, clears the flush timer, and releases
     * the underlying LanceDB connection. After calling this method, the {@link MemoryStore}
     * instance must not be used.
     *
     * **Error behavior**: If the final flush fails, this method throws the last error from
     * the underlying LanceDB write operation. Callers should treat this as a critical error —
     * some entries may have been persisted but the instance is no longer usable.
     *
     * @public
     */
    async destroy() {
        await drainManualRecallMetadata(this);
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        // 【MR4 fix】設定 destroyed flag，阻止後續 bulkStore() 呼叫
        this.destroyed = true;
        const result = await this.doFlush();
        // 【F1 fix】等待所有已排程的 timer callback 完成
        // 透過 await flushLock 確保排隊中的 doFlush 都結束
        // 防止：timer callback 已排程 → destroy() 清除 timer → destroy() 返回
        //       → timer callback 稍後執行並失敗 → 錯誤被靜音
        await this.flushLock;
        // 【方案 D fix：兩全其美 — 保留兩個錯誤，不丟失任何一個】
        //
        // 三種情境：
        // 1. destroy() 自己有錯 + lastBackgroundError 也有值 → composite error（兩個都保留）
        // 2. 只有 destroy() 自己有錯 → 只 throw destroy 的錯誤
        // 3. 只有 lastBackgroundError 有值 → throw timer 歷史錯誤
        let destroyError = null;
        if (result.hasError && result.lastError) {
            if (this.lastBackgroundError?.hasError) {
                // 情境 1：兩個錯誤都保留，包成 composite error
                const timerError = this.lastBackgroundError.lastError ?? new Error("background flush failed");
                this.lastBackgroundError = null;
                // throw destroy 自己錯誤，因為更新、更直接
                // timer 歷史錯誤放在 message 裡讓 caller 知道（cause chain 保留）
                const compositeError = new Error(`destroy flush failed (${result.lastError.message}); background flush also failed: ${timerError.message}`, { cause: result.lastError });
                destroyError = compositeError;
            }
            else {
                // 情境 2：只有 destroy 自己有錯
                destroyError = result.lastError;
            }
        }
        // 【F1 fix】檢查 lastBackgroundError（timers 錯誤的最後堡壘）
        // 情境 3：只有 lastBackgroundError 有值
        if (!destroyError && this.lastBackgroundError?.hasError) {
            const err = this.lastBackgroundError.lastError ?? new Error("background flush failed");
            this.lastBackgroundError = null;
            destroyError = err;
        }
        await this.closeLockResources();
        if (destroyError) {
            throw destroyError;
        }
    }
    /**
     * Import a pre-built entry while preserving its id/timestamp.
     * Used for re-embedding / migration / A/B testing across embedding models.
     * Intentionally separate from `store()` to keep normal writes simple.
     *
     * Default behavior treats the entry as a generic v2+ import and applies
     * idempotent `clampImportance` (preserves 0, 1, and decimal v2+ values).
     * For known-legacy data sources (e.g. `migrate.ts` / explicit backfill),
     * pass `{ legacy: true }` to apply the v1.x 1-5 integer → 0~1 mapping
     * exactly once at this explicit legacy-provenance boundary.
     */
    async importEntry(entry, options = {}) {
        await this.ensureInitialized();
        if (!entry.id || typeof entry.id !== "string") {
            throw new Error("importEntry requires a stable id");
        }
        const vector = entry.vector || [];
        if (!Array.isArray(vector) || vector.length !== this.config.vectorDim) {
            throw new Error(`Vector dimension mismatch: expected ${this.config.vectorDim}, got ${Array.isArray(vector) ? vector.length : "non-array"}`);
        }
        // Same fail-closed contract as store(): a missing or whitespace-only
        // scope must never be silently converted into globally visible data.
        // Legacy callers assign an explicit scope (migrate falls back to its
        // default scope); genuinely scope-less legacy rows are repair-scopes'
        // job, not an import-time coercion.
        if (!hasValidEntryScope(entry.scope)) {
            throw new Error("importEntry requires a non-empty scope: scope-less rows are invisible to scoped readers (assign an explicit scope, or leave legacy rows to repair-scopes)");
        }
        const full = {
            ...entry,
            scope: entry.scope.trim(),
            importance: options.legacy
                ? normalizeLegacyImportance(entry.importance)
                : clampImportance(entry.importance),
            timestamp: normalizeMemoryTimestamp(entry.timestamp),
            metadata: entry.metadata || "{}",
        };
        return this.runWithWriteLock(async () => {
            await this.table.add([this.toRow(full)]);
            return full;
        });
    }
    async hasId(id) {
        await this.ensureInitialized();
        const safeId = escapeSqlLiteral(id);
        const res = await this.table.query()
            .select(["id"])
            .where(`id = '${safeId}'`)
            .limit(1)
            .toArray();
        return res.length > 0;
    }
    /** Lightweight total row count via LanceDB countRows(). */
    async count() {
        await this.ensureInitialized();
        return await this.table.countRows();
    }
    /**
     * Finds rows whose id starts with `prefix`, restricted to accessible
     * scopes. Backs the documented "full UUID or 8+ char prefix" contract on
     * memory_forget/memory_update: injected context shows agents truncated ids,
     * so a unique-prefix lookup is the only way those handles can ever resolve.
     * The prefix must be hex/dash shaped (validated here, defense in depth on
     * top of the tool-layer classification) and at least 8 chars, so a short
     * or malformed ref can never scan-match. Capped at `limit` matches: the
     * caller only distinguishes zero / one / many.
     */
    async findByIdPrefix(prefix, scopeFilter, limit = 5) {
        await this.ensureInitialized();
        if (isExplicitDenyAllScopeFilter(scopeFilter))
            return [];
        const normalized = prefix.trim().toLowerCase();
        if (!/^[0-9a-f][0-9a-f-]{7,35}$/.test(normalized))
            return [];
        const safePrefix = escapeSqlLiteral(normalized);
        const rows = await this.table
            .query()
            .where(`id LIKE '${safePrefix}%'`)
            .limit(Math.max(1, limit))
            .toArray();
        return rows
            .filter((row) => {
            const rowScope = row.scope ?? "global";
            return !scopeFilter || scopeFilter.length === 0 || scopeFilter.includes(rowScope);
        })
            .map((row) => ({
            id: row.id,
            text: row.text,
            vector: Array.from(row.vector),
            category: row.category,
            scope: row.scope ?? "global",
            importance: clampImportance(Number(row.importance)),
            timestamp: normalizeMemoryTimestamp(row.timestamp, 0),
            metadata: row.metadata || "{}",
        }));
    }
    async getById(id, scopeFilter) {
        await this.ensureInitialized();
        if (isExplicitDenyAllScopeFilter(scopeFilter))
            return null;
        const safeId = escapeSqlLiteral(id);
        const rows = await this.table
            .query()
            .where(`id = '${safeId}'`)
            .limit(1)
            .toArray();
        if (rows.length === 0)
            return null;
        const row = rows[0];
        const realScope = row.scope;
        if (!isRowScopeAccessible(realScope, scopeFilter)) {
            return null;
        }
        return {
            id: row.id,
            text: row.text,
            vector: Array.from(row.vector),
            category: row.category,
            scope: realScope ?? "global",
            importance: clampImportance(Number(row.importance)),
            timestamp: normalizeMemoryTimestamp(row.timestamp, 0),
            metadata: row.metadata || "{}",
        };
    }
    async listCorpusEntryRefs() {
        await this.ensureInitialized();
        const rows = await this.table.query()
            .select(["id", "scope", "metadata"])
            .toArray();
        return rows
            .map((row) => ({
            id: row.id,
            scope: row.scope ?? "global",
            metadata: row.metadata || "{}",
        }))
            .filter((row) => row.id.startsWith("corpus:") || isCanonicalCorpusMetadata(row.metadata));
    }
    async deleteExactId(id, scopeFilter) {
        await this.ensureInitialized();
        if (isExplicitDenyAllScopeFilter(scopeFilter))
            return false;
        const safeId = escapeSqlLiteral(id);
        const rows = await this.table.query()
            .select(["id", "scope"])
            .where(`id = '${safeId}'`)
            .limit(1)
            .toArray();
        if (rows.length === 0)
            return false;
        const realScope = rows[0].scope;
        if (!isRowScopeAccessible(realScope, scopeFilter)) {
            throw new Error(`Memory ${id} is outside accessible scopes`);
        }
        return this.runWithWriteLock(async () => {
            await this.table.delete(`id = '${safeId}'`);
            return true;
        });
    }
    async vectorSearch(vector, limit = 5, minScore = 0.3, scopeFilter, options) {
        await this.ensureInitialized();
        if (isExplicitDenyAllScopeFilter(scopeFilter))
            return [];
        const safeLimit = clampInt(limit, 1, 20);
        // Over-fetch more aggressively when filtering inactive records,
        // because superseded historical rows can crowd out active ones.
        // excludeInactive preserves the pre-#946 API default (false): live-only
        // reads are an explicit per-caller opt-in (retriever, dedup prefilter,
        // consolidate), so existing whole-store callers keep their population.
        // invisible unless a caller opts out explicitly (item 6, PR #946).
        const inactiveFilter = options?.excludeInactive ?? false;
        const overFetchMultiplier = inactiveFilter ? 20 : 10;
        const fetchLimit = Math.min(safeLimit * overFetchMultiplier, 200);
        if (this.disableNativeCosine && !this.nativeCosineFallbackLogged) {
            console.warn("memory-lancedb-pro: LanceDB native vector cosine disabled; scanning candidates and using JS cosine rerank fallback");
            this.nativeCosineFallbackLogged = true;
        }
        let query = this.disableNativeCosine
            ? this.table.query().select([
                "id",
                "text",
                "vector",
                "category",
                "scope",
                "importance",
                "timestamp",
                "metadata",
            ])
            : this.table.vectorSearch(vector).distanceType("cosine").limit(fetchLimit);
        // Apply scope filter if provided
        if (scopeFilter && scopeFilter.length > 0) {
            const scopeConditions = scopeFilter
                .map((scope) => `scope = '${escapeSqlLiteral(scope)}'`)
                .join(" OR ");
            // NULL-scope rows are pre-scoping legacy data with no owner; including them here
            // would make every such row visible to every agent's scope filter. Do not pass them.
            query = query.where(`(${scopeConditions})`);
        }
        const results = await query.toArray();
        const mapped = [];
        for (const row of results) {
            const rowVector = toNumberVector(row.vector);
            if (rowVector.length !== vector.length)
                continue;
            const distance = this.disableNativeCosine
                ? 1 - cosineSimilarity(vector, rowVector)
                : Number(row._distance ?? 0);
            const score = 1 / (1 + distance);
            if (score < minScore)
                continue;
            const rowScope = row.scope ?? "global";
            // Double-check scope filter in application layer
            if (scopeFilter &&
                scopeFilter.length > 0 &&
                !scopeFilter.includes(rowScope)) {
                continue;
            }
            const entry = {
                id: row.id,
                text: row.text,
                vector: rowVector,
                category: row.category,
                scope: rowScope,
                importance: clampImportance(Number(row.importance)),
                timestamp: normalizeMemoryTimestamp(row.timestamp, 0),
                metadata: row.metadata || "{}",
            };
            // Skip inactive (superseded) records when requested
            if (inactiveFilter && !isMemoryActiveAt(parseSmartMetadata(entry.metadata, entry))) {
                continue;
            }
            mapped.push({ entry, score });
            if (!this.disableNativeCosine && mapped.length >= safeLimit)
                break;
        }
        if (this.disableNativeCosine) {
            mapped.sort((a, b) => b.score - a.score);
        }
        return mapped.slice(0, safeLimit);
    }
    async bm25Search(query, limit = 5, scopeFilter, options) {
        await this.ensureInitialized();
        if (isExplicitDenyAllScopeFilter(scopeFilter))
            return [];
        const safeLimit = clampInt(limit, 1, 20);
        // excludeInactive keeps the pre-#946 default (false): see vectorSearch above.
        const inactiveFilter = options?.excludeInactive ?? false;
        // Over-fetch when filtering inactive records to avoid crowding
        const fetchLimit = inactiveFilter ? Math.min(safeLimit * 20, 200) : safeLimit;
        if (!this.ftsIndexCreated && !(await this.refreshFtsSupportFromTable())) {
            return this.lexicalFallbackSearch(query, safeLimit, scopeFilter, options);
        }
        try {
            // Use FTS query type explicitly
            let searchQuery = this.table.search(query, "fts", this.ftsColumn).limit(fetchLimit);
            // Apply scope filter if provided
            if (scopeFilter && scopeFilter.length > 0) {
                const scopeConditions = scopeFilter
                    .map((scope) => `scope = '${escapeSqlLiteral(scope)}'`)
                    .join(" OR ");
                // NULL-scope rows are pre-scoping legacy data with no owner; including them here
                // would make every such row visible to every agent's scope filter. Do not pass them.
                searchQuery = searchQuery.where(`(${scopeConditions})`);
            }
            const results = await searchQuery.toArray();
            const mapped = [];
            for (const row of results) {
                const rowScope = row.scope ?? "global";
                // Double-check scope filter in application layer
                if (scopeFilter &&
                    scopeFilter.length > 0 &&
                    !scopeFilter.includes(rowScope)) {
                    continue;
                }
                // LanceDB FTS _score is raw BM25 (unbounded). Normalize with sigmoid.
                // LanceDB may return BigInt for numeric columns; coerce safely.
                const rawScore = row._score != null ? Number(row._score) : 0;
                const normalizedScore = rawScore > 0 ? 1 / (1 + Math.exp(-rawScore / 5)) : 0.5;
                const entry = {
                    id: row.id,
                    text: row.text,
                    vector: toNumberVector(row.vector),
                    category: row.category,
                    scope: rowScope,
                    importance: clampImportance(Number(row.importance)),
                    timestamp: normalizeMemoryTimestamp(row.timestamp, 0),
                    metadata: row.metadata || "{}",
                };
                // Skip inactive (superseded) records when requested
                if (inactiveFilter && !isMemoryActiveAt(parseSmartMetadata(entry.metadata, entry))) {
                    continue;
                }
                mapped.push({ entry, score: normalizedScore });
                if (mapped.length >= safeLimit)
                    break;
            }
            if (mapped.length > 0) {
                return mapped;
            }
            return this.lexicalFallbackSearch(query, safeLimit, scopeFilter, options);
        }
        catch (err) {
            console.warn("BM25 search failed, falling back to empty results:", err);
            return this.lexicalFallbackSearch(query, safeLimit, scopeFilter, options);
        }
    }
    async lexicalFallbackSearch(query, limit, scopeFilter, options) {
        if (isExplicitDenyAllScopeFilter(scopeFilter))
            return [];
        const trimmedQuery = query.trim();
        if (!trimmedQuery)
            return [];
        let searchQuery = this.table.query().select([
            "id",
            "text",
            "vector",
            "category",
            "scope",
            "importance",
            "timestamp",
            "metadata",
        ]);
        if (scopeFilter && scopeFilter.length > 0) {
            const scopeConditions = scopeFilter
                .map(scope => `scope = '${escapeSqlLiteral(scope)}'`)
                .join(" OR ");
            // NULL-scope rows are pre-scoping legacy data with no owner; including them here
            // would make every such row visible to every agent's scope filter. Do not pass them.
            searchQuery = searchQuery.where(`(${scopeConditions})`);
        }
        const rows = await searchQuery.toArray();
        const matches = [];
        for (const row of rows) {
            const rowScope = row.scope ?? "global";
            if (scopeFilter && scopeFilter.length > 0 && !scopeFilter.includes(rowScope)) {
                continue;
            }
            const entry = {
                id: row.id,
                text: row.text,
                vector: toNumberVector(row.vector),
                category: row.category,
                scope: rowScope,
                importance: clampImportance(Number(row.importance)),
                timestamp: normalizeMemoryTimestamp(row.timestamp, 0),
                metadata: row.metadata || "{}",
            };
            const metadata = parseSmartMetadata(entry.metadata, entry);
            // Skip inactive (superseded) records unless explicitly opted out
            // (excludeInactive keeps the pre-#946 default: false).
            if ((options?.excludeInactive ?? false) && !isMemoryActiveAt(metadata)) {
                continue;
            }
            const score = scoreLexicalHit(trimmedQuery, [
                { text: entry.text, weight: 1 },
                { text: metadata.l0_abstract, weight: 0.98 },
                { text: metadata.l1_overview, weight: 0.92 },
                { text: metadata.l2_content, weight: 0.96 },
            ]);
            if (score <= 0)
                continue;
            matches.push({ entry, score });
        }
        return matches
            .sort((a, b) => b.score - a.score || b.entry.timestamp - a.entry.timestamp)
            .slice(0, limit);
    }
    async delete(id, scopeFilter) {
        await this.ensureInitialized();
        if (isExplicitDenyAllScopeFilter(scopeFilter)) {
            throw new Error(`Memory ${id} is outside accessible scopes`);
        }
        // Support both full UUID and short prefix (8+ hex chars)
        // Also support legacy mem-md-N format from older memory-lancedb-pro versions
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const prefixRegex = /^[0-9a-f]{8,}$/i;
        const legacyRegex = /^mem-md-\d+$/i;
        const isFullId = uuidRegex.test(id);
        const isPrefix = !isFullId && prefixRegex.test(id);
        const isLegacy = !isFullId && !isPrefix && legacyRegex.test(id);
        if (!isFullId && !isPrefix && !isLegacy) {
            throw new Error(`Invalid memory ID format: ${id}`);
        }
        let candidates;
        if (isFullId || isLegacy) {
            // Legacy IDs use exact string match like full UUIDs
            const safeId = escapeSqlLiteral(id);
            candidates = await this.table.query()
                .where(`id = '${safeId}'`)
                .limit(1)
                .toArray();
        }
        else {
            // Prefix match: fetch candidates and filter in app layer
            const all = await this.table.query()
                .select(["id", "scope"])
                .limit(1000)
                .toArray();
            candidates = all.filter((r) => r.id.startsWith(id));
            if (candidates.length > 1) {
                throw new Error(`Ambiguous prefix "${id}" matches ${candidates.length} memories. Use a longer prefix or full ID.`);
            }
        }
        if (candidates.length === 0) {
            return false;
        }
        const resolvedId = candidates[0].id;
        const realScope = candidates[0].scope;
        // Check scope permissions
        if (!isRowScopeAccessible(realScope, scopeFilter)) {
            throw new Error(`Memory ${resolvedId} is outside accessible scopes`);
        }
        return this.runWithWriteLock(async () => {
            await this.table.delete(`id = '${resolvedId}'`);
            return true;
        });
    }
    async list(scopeFilter, category, limit = 20, offset = 0, options) {
        await this.ensureInitialized();
        if (isExplicitDenyAllScopeFilter(scopeFilter))
            return [];
        // Build where conditions
        const conditions = [];
        if (scopeFilter && scopeFilter.length > 0) {
            const scopeConditions = scopeFilter
                .map((scope) => `scope = '${escapeSqlLiteral(scope)}'`)
                .join(" OR ");
            // NULL-scope rows are pre-scoping legacy data with no owner; including them here
            // would make every such row visible to every agent's scope filter. Do not pass them.
            conditions.push(`(${scopeConditions})`);
        }
        if (category) {
            const categoryConditions = resolveCategoryFilterCandidates(category)
                .map((candidate) => `category = '${escapeSqlLiteral(candidate)}'`)
                .join(" OR ");
            conditions.push(`(${categoryConditions})`);
        }
        const applyConditions = (query) => conditions.length > 0 ? query.where(conditions.join(" AND ")) : query;
        // Fetch all matching rows (no pre-limit) so app-layer sort is correct across full dataset
        const results = await this.queryRowsWithProjectionFallback(applyConditions, [
            "id",
            "text",
            "category",
            "scope",
            "importance",
            "timestamp",
            "metadata",
        ]);
        const entries = results
            .map((row) => ({
            id: row.id,
            text: row.text,
            vector: [], // Don't include vectors in list results for performance
            category: row.category,
            scope: row.scope ?? "global",
            importance: clampImportance(Number(row.importance)),
            timestamp: normalizeMemoryTimestamp(row.timestamp, 0),
            metadata: row.metadata || "{}",
        }));
        // excludeInactive preserves the pre-#946 API default (false): live-only
        // reads are an explicit per-caller opt-in (retriever, dedup prefilter,
        // consolidate), so existing whole-store callers keep their population.
        // invisible to list() unless a caller opts out explicitly (item 6, PR #946).
        const excludeInactive = options?.excludeInactive ?? false;
        const activeEntries = excludeInactive
            ? entries.filter((entry) => isMemoryActiveAt(parseSmartMetadata(entry.metadata, entry)))
            : entries;
        return (category
            ? activeEntries.filter((entry) => matchesMemoryCategoryFilter(entry.category, category, entry.metadata))
            : activeEntries)
            .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
            .slice(offset, offset + limit);
    }
    /**
     * Bounded candidate scan for fact-key collision discovery. Unlike list(),
     * which materializes and sorts the entire matching scope on every call,
     * this pushes a hard row limit into the database query and never sorts.
     * Deliberately NO content-based narrowing: an effective fact key can come
     * from an explicit metadata field in any valid JSON layout (spaced colons,
     * unicode escapes), from a stamped memory category in the same layouts, or
     * be derived from the legacy storage category column plus row text when
     * metadata is empty — so any serialization-layout pattern (LIKE on raw
     * JSON) can exclude a valid candidate and silently break the collision
     * set's completeness. Completeness therefore comes from the scope itself:
     * every in-scope row is a candidate, the caller's bound keeps the scan
     * finite, and an over-bound scope is an explicit rejection rather than a
     * narrowed guess. Exact normalized-key comparison and active-row filtering
     * stay with the caller.
     * Returns at most bound + 1 rows so the caller can detect an over-bound
     * candidate set without this method ever fetching an unbounded one.
     */
    async listFactKeyCandidates(scopeFilter, bound) {
        await this.ensureInitialized();
        if (isExplicitDenyAllScopeFilter(scopeFilter))
            return [];
        const conditions = [];
        if (scopeFilter.length > 0) {
            const scopeConditions = scopeFilter
                .map((scope) => `scope = '${escapeSqlLiteral(scope)}'`)
                .join(" OR ");
            conditions.push(`(${scopeConditions})`);
        }
        const applyConditions = (query) => conditions.length > 0
            ? query.where(conditions.join(" AND ")).limit(bound + 1)
            : query.limit(bound + 1);
        const results = await this.queryRowsWithProjectionFallback(applyConditions, [
            "id",
            "text",
            "category",
            "scope",
            "importance",
            "timestamp",
            "metadata",
        ]);
        return results.map((row) => ({
            id: row.id,
            text: row.text,
            vector: [],
            category: row.category,
            scope: row.scope ?? "global",
            importance: clampImportance(Number(row.importance)),
            timestamp: normalizeMemoryTimestamp(row.timestamp, 0),
            metadata: row.metadata || "{}",
        }));
    }
    async queryRowsWithProjectionFallback(applyFilters, columns) {
        const projectedRows = await applyFilters(this.table.query())
            .select(columns)
            .toArray();
        if (projectedRows.length > 0) {
            return projectedRows;
        }
        // Some LanceDB upgrades have returned empty projected metadata reads while
        // the underlying table still has rows. Retry the identical query without
        // projection so list/stats stay aligned with recall/vector reads.
        return await applyFilters(this.table.query()).toArray();
    }
    /**
     * Liveness for stats() without a full metadata parse where the answer is
     * already determined: a blob carrying neither activity key parses to
     * valid_from = the row timestamp and no invalidated_at, so it is live iff
     * that timestamp is not in the future. Any blob that mentions either key
     * (a substring hit inside a text value merely takes the slow path) is
     * parsed and judged exactly as before.
     */
    isLiveRow(rawMetadata, timestamp, at) {
        if (!rawMetadata.includes('"invalidated_at"') && !rawMetadata.includes('"valid_from"')) {
            return timestamp <= at;
        }
        return isMemoryActiveAt(parseSmartMetadata(rawMetadata, { timestamp }), at);
    }
    async stats(scopeFilter) {
        await this.ensureInitialized();
        await this.refreshFtsSupportFromTable();
        if (isExplicitDenyAllScopeFilter(scopeFilter)) {
            return {
                totalCount: 0,
                liveCount: 0,
                scopeCounts: {},
                categoryCounts: {},
            };
        }
        const conditions = [];
        if (scopeFilter && scopeFilter.length > 0) {
            const scopeConditions = scopeFilter
                .map((scope) => `scope = '${escapeSqlLiteral(scope)}'`)
                .join(" OR ");
            // NULL-scope rows are pre-scoping legacy data with no owner; including them here
            // would make every such row visible to every agent's scope filter. Do not pass them.
            conditions.push(`(${scopeConditions})`);
        }
        const applyConditions = (query) => conditions.length > 0 ? query.where(conditions.join(" AND ")) : query;
        // scopeCounts/categoryCounts stay blended (total, historical record
        // included) -- only the top-level total/live split is added here, per
        // item 6 (PR #946): "report a live vs total split rather than one
        // blended count."
        const results = await this.queryRowsWithProjectionFallback(applyConditions, ["scope", "category", "metadata", "timestamp"]);
        const scopeCounts = {};
        const categoryCounts = {};
        let liveCount = 0;
        const now = Date.now();
        for (const row of results) {
            const scope = row.scope ?? "global";
            const category = row.category;
            scopeCounts[scope] = (scopeCounts[scope] || 0) + 1;
            categoryCounts[category] = (categoryCounts[category] || 0) + 1;
            if (this.isLiveRow(row.metadata || "{}", normalizeMemoryTimestamp(row.timestamp, 0), now)) {
                liveCount += 1;
            }
        }
        return {
            totalCount: results.length,
            liveCount,
            scopeCounts,
            categoryCounts,
        };
    }
    /**
     * Merge coalesced manual-recall reinforcement into exact IDs under one lock.
     *
     * The row read and metadata merge both happen after the write lock is held,
     * so concurrent recall events cannot overwrite a newer counter/timestamp
     * snapshot. `expectedScope` preserves the authorization decision made by the
     * retrieval path without widening the caller's readable scopes.
     */
    async applyManualRecallMetadataBatch(updates) {
        await this.ensureInitialized();
        if (updates.length === 0)
            return [];
        let settledResults = null;
        const applyBatch = () => this.runSerializedUpdate(async () => {
            await this.checkoutLatestTableForWrite();
            const results = new Map();
            const pending = [];
            const seenUpdates = new Set();
            updates.forEach((candidate, inputIndex) => {
                const updateKey = `${candidate.id}\u0000${candidate.expectedScope}`;
                const isValidId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate.id) ||
                    isLegacyStableMemoryId(candidate.id);
                if (!isValidId) {
                    results.set(inputIndex, {
                        id: String(candidate.id),
                        entry: null,
                        error: `Invalid exact memory ID: ${String(candidate.id)}`,
                        retryable: false,
                    });
                    return;
                }
                if (seenUpdates.has(updateKey)) {
                    results.set(inputIndex, {
                        id: candidate.id,
                        entry: null,
                        error: `Duplicate exact memory ID and scope: ${candidate.id} (${candidate.expectedScope})`,
                        retryable: false,
                    });
                    return;
                }
                if (!Number.isInteger(candidate.accessCountDelta) || candidate.accessCountDelta <= 0) {
                    results.set(inputIndex, {
                        id: candidate.id,
                        entry: null,
                        error: `Invalid accessCountDelta for ${candidate.id}`,
                        retryable: false,
                    });
                    return;
                }
                if (!Number.isFinite(candidate.accessedAt) || candidate.accessedAt <= 0) {
                    results.set(inputIndex, {
                        id: candidate.id,
                        entry: null,
                        error: `Invalid accessedAt for ${candidate.id}`,
                        retryable: false,
                    });
                    return;
                }
                seenUpdates.add(updateKey);
                pending.push({ ...candidate, inputIndex });
            });
            for (let i = 0; i < pending.length; i += MemoryStore.MAX_BATCH_SIZE) {
                const chunk = pending.slice(i, i + MemoryStore.MAX_BATCH_SIZE);
                const whereClause = chunk
                    .map(({ id }) => `id = '${escapeSqlLiteral(id)}'`)
                    .join(" OR ");
                let rows;
                try {
                    rows = whereClause.length > 0
                        ? await this.table.query().where(`(${whereClause})`).toArray()
                        : [];
                }
                catch (queryError) {
                    const queryMessage = queryError instanceof Error ? queryError.message : String(queryError);
                    for (const candidate of chunk) {
                        results.set(candidate.inputIndex, {
                            id: candidate.id,
                            entry: null,
                            error: `Failed to read recall metadata for ${candidate.id}: ${queryMessage}`,
                            retryable: true,
                        });
                    }
                    continue;
                }
                // Keep EVERY fetched row per id: duplicate-ID rows must each keep
                // their own vector, so they can never collapse into one merge source.
                const rowsById = new Map();
                for (const row of rows) {
                    const group = rowsById.get(row.id);
                    if (group)
                        group.push(row);
                    else
                        rowsById.set(row.id, [row]);
                }
                const originals = [];
                const updatedEntries = [];
                const updatedInputIndices = [];
                let updatePathWrote = false;
                const candidateCounts = new Map();
                for (const candidate of chunk) {
                    candidateCounts.set(candidate.id, (candidateCounts.get(candidate.id) ?? 0) + 1);
                }
                // Mirrors the per-row merge block below so every duplicate-group row
                // derives its own metadata snapshot from its own persisted state.
                const buildRecallMetadataUpdate = (row, candidate) => {
                    const rowScope = row.scope ?? "global";
                    const original = {
                        id: row.id,
                        text: row.text,
                        vector: Array.from(row.vector),
                        category: row.category,
                        scope: rowScope,
                        importance: clampImportance(Number(row.importance)),
                        timestamp: normalizeMemoryTimestamp(row.timestamp, 0),
                        metadata: row.metadata || "{}",
                    };
                    const current = parseSmartMetadata(original.metadata, original);
                    const accessedAt = Math.max(current.last_accessed_at, candidate.accessedAt);
                    const confirmedAt = Math.max(current.last_confirmed_use_at ?? 0, candidate.accessedAt);
                    const snapshot = candidate.governanceSnapshot;
                    const governanceUnchanged = snapshot !== undefined &&
                        current.bad_recall_count === snapshot.badRecallCount &&
                        current.suppressed_until_turn === snapshot.suppressedUntilTurn &&
                        current.suppressed_until_ms === snapshot.suppressedUntilMs;
                    const governanceReset = governanceUnchanged
                        ? {
                            bad_recall_count: 0,
                            suppressed_until_turn: 0,
                            suppressed_until_ms: 0,
                        }
                        : {};
                    const metadata = stringifySmartMetadata(buildSmartMetadata(original, {
                        access_count: current.access_count + candidate.accessCountDelta,
                        last_accessed_at: accessedAt,
                        last_confirmed_use_at: confirmedAt,
                        ...governanceReset,
                    }));
                    return { original, updatedEntry: { ...original, metadata }, current };
                };
                // Duplicate-ID groups cannot go through mergeInsert: multiple source
                // rows matching one target key raise "Ambiguous merge insert", and
                // whenMatchedUpdateAll would stamp one chosen vector onto every
                // sibling row. Scoped per-subgroup updates touch only metadata (plus
                // the derived search_text), so vectors cannot collapse by construction.
                const applyDuplicateGroupUpdate = async (candidate, matchingRows) => {
                    // parseSmartMetadata derives valid_from/last_accessed_at and
                    // memory_category/fact_key from EACH row's own timestamp/category
                    // columns, so rows sharing (text, old metadata) can still derive
                    // different new metadata — the subgroup key and its WHERE must
                    // select exactly the rows whose raw derivation inputs match.
                    // Within one subgroup the derivation is fully deterministic:
                    // normalizeMemoryTimestamp(row.timestamp, 0) keeps the finite
                    // fallback, and the candidate's validated accessedAt shadows the
                    // last_accessed_at fallback, so Date.now() is unreachable here.
                    const derivationKey = (row) => JSON.stringify([
                        row.text ?? null,
                        row.metadata ?? null,
                        // Int64 timestamps arrive as BigInt: Number() rounds past 2^53, so
                        // grouping and the WHERE literal share the raw value's exact
                        // decimal string (DataFusion parses Int64/Double decimals exactly).
                        exactTimestampString(row.timestamp),
                        row.category ?? null,
                    ]);
                    const builtRows = matchingRows.map((row) => ({
                        row,
                        ...buildRecallMetadataUpdate(row, candidate),
                    }));
                    const subgroups = new Map();
                    for (const built of builtRows) {
                        const key = derivationKey(built.row);
                        const subgroup = subgroups.get(key);
                        if (subgroup)
                            subgroup.rows.push(built.updatedEntry);
                        else {
                            subgroups.set(key, {
                                key,
                                text: built.row.text ?? null,
                                metadata: built.row.metadata ?? null,
                                timestampRaw: exactTimestampString(built.row.timestamp),
                                category: built.row.category ?? null,
                                // Rows sharing the derivation key share the same old metadata
                                // string, hence the same parsed access_count.
                                accessCount: built.current.access_count,
                                rows: [built.updatedEntry],
                            });
                        }
                    }
                    let reason = null;
                    let rowsWritten = 0;
                    // A subgroup's outcome: "succeeded" iff its statement executed
                    // without throwing AND reported rowsUpdated === subgroup.rows.length.
                    // A throw, a mismatch break, or never being reached (execution stops
                    // at the first failure) leaves the subgroup out of this set, so its
                    // output can never credit a persisted row below.
                    const succeededSubgroupKeys = new Set();
                    try {
                        // Subgroups execute in DESCENDING old access_count order. Each
                        // statement matches rows by their OLD metadata and rewrites that
                        // same metadata field, so an earlier subgroup's OUTPUT string
                        // could otherwise equal a later subgroup's OLD metadata and
                        // re-update its rows. Any full-string collision X.output == Y.old
                        // forces equal access_count values, and X.output carries
                        // old access_count + validated delta (delta >= 1, clampCount has
                        // no upper cap), so Y.old.access_count > X.old.access_count —
                        // descending order makes every later statement's old-metadata
                        // matcher unreachable by earlier statements' outputs. Subgroups
                        // with equal access_count are inherently collision-free: outputs
                        // carry old + delta, which no equal-count old metadata equals.
                        const executionOrder = Array.from(subgroups.values()).sort((a, b) => b.accessCount - a.accessCount);
                        for (const subgroup of executionOrder) {
                            // The scope guard is required: same-id siblings can hold the
                            // same text and old metadata under a different scope, and this
                            // write must never leak onto them.
                            const scopeGuard = `(scope = '${escapeSqlLiteral(candidate.expectedScope)}' OR ` +
                                `(scope IS NULL AND '${escapeSqlLiteral(candidate.expectedScope)}' = 'global'))`;
                            const where = [
                                `id = '${escapeSqlLiteral(candidate.id)}'`,
                                sqlStringMatcher("text", subgroup.text),
                                sqlStringMatcher("metadata", subgroup.metadata),
                                subgroup.timestampRaw === null
                                    ? "timestamp IS NULL"
                                    : `timestamp = ${subgroup.timestampRaw}`,
                                sqlStringMatcher("category", subgroup.category),
                                scopeGuard,
                            ].join(" AND ");
                            const values = { metadata: subgroup.rows[0].metadata };
                            if (this.searchTextColumnReady) {
                                values[SEARCH_TEXT_COLUMN] = buildSearchText(subgroup.rows[0].text, subgroup.rows[0].metadata);
                            }
                            const updateResult = await this.table.update({ where, values });
                            rowsWritten += updateResult.rowsUpdated;
                            if (updateResult.rowsUpdated !== subgroup.rows.length) {
                                reason = `updated ${updateResult.rowsUpdated} of ${subgroup.rows.length} expected rows`;
                                break;
                            }
                            succeededSubgroupKeys.add(subgroup.key);
                        }
                    }
                    catch (writeError) {
                        reason = writeError instanceof Error ? writeError.message : String(writeError);
                    }
                    if (rowsWritten > 0)
                        updatePathWrote = true;
                    if (reason === null) {
                        // Preserve the last-row-wins result shape of the merge path.
                        results.set(candidate.inputIndex, {
                            id: candidate.id,
                            entry: builtRows[builtRows.length - 1].updatedEntry,
                        });
                        return;
                    }
                    let rowsAfterFailure;
                    try {
                        await this.checkoutLatestTableForWrite();
                        rowsAfterFailure = await this.table.query()
                            .where(`(id = '${escapeSqlLiteral(candidate.id)}')`)
                            .toArray();
                    }
                    catch (recoveryError) {
                        this.noteDataModification();
                        const recoveryMessage = recoveryError instanceof Error
                            ? recoveryError.message
                            : String(recoveryError);
                        results.set(candidate.inputIndex, {
                            id: candidate.id,
                            entry: null,
                            error: `Atomic recall metadata update failed for ${candidate.id}: ` +
                                `${reason}. Commit state could not be verified: ${recoveryMessage}`,
                            retryable: false,
                        });
                        return;
                    }
                    let succeededCount = 0;
                    let pendingCount = 0;
                    let unknownCount = 0;
                    const subgroupList = Array.from(subgroups.values());
                    for (const row of rowsAfterFailure) {
                        if ((row.scope ?? "global") !== candidate.expectedScope)
                            continue;
                        const rowText = row.text ?? null;
                        const rowMetadata = typeof row.metadata === "string" ? row.metadata : "{}";
                        const rowTimestamp = exactTimestampString(row.timestamp);
                        const rowCategory = row.category ?? null;
                        // Outcome-aware credit: a row counts as succeeded only through a
                        // subgroup whose statement actually succeeded. Rows matching only
                        // failed/mismatched/never-executed subgroups' outputs fall through
                        // to the pending derivationKey check and otherwise count as
                        // unknown (conservative).
                        if (subgroupList.some((subgroup) => succeededSubgroupKeys.has(subgroup.key) &&
                            nullAwareValueEquals(rowText, subgroup.text) &&
                            nullAwareValueEquals(rowTimestamp, subgroup.timestampRaw) &&
                            nullAwareValueEquals(rowCategory, subgroup.category) &&
                            rowMetadata === subgroup.rows[0].metadata)) {
                            succeededCount++;
                            continue;
                        }
                        if (subgroups.has(derivationKey(row))) {
                            // Still holding its old metadata — the write never landed here.
                            pendingCount++;
                            continue;
                        }
                        unknownCount++;
                    }
                    const accountedRows = succeededCount + pendingCount + unknownCount;
                    if (matchingRows.length > accountedRows) {
                        unknownCount += matchingRows.length - accountedRows;
                    }
                    // Committed or unverifiable rows still count toward index folding,
                    // mirroring classifyUncertainMerge. Route through updatePathWrote so
                    // the chunk-level note fires exactly once even when some subgroup
                    // statements already committed before the failure.
                    if (succeededCount > 0 || unknownCount > 0)
                        updatePathWrote = true;
                    if (pendingCount === 0 && unknownCount === 0) {
                        results.set(candidate.inputIndex, {
                            id: candidate.id,
                            entry: builtRows[builtRows.length - 1].updatedEntry,
                        });
                        return;
                    }
                    if (unknownCount === 0) {
                        if (succeededCount === 0) {
                            // Nothing was applied: every non-updated row still holds its old
                            // metadata, so a retry starts from a clean state.
                            results.set(candidate.inputIndex, {
                                id: candidate.id,
                                entry: null,
                                error: `Atomic recall metadata update failed for ${candidate.id}: ${reason}`,
                                retryable: true,
                            });
                            return;
                        }
                        // Partially applied: the queue's retry would re-apply the full
                        // delta to the rows that already committed, so refuse to retry.
                        results.set(candidate.inputIndex, {
                            id: candidate.id,
                            entry: null,
                            error: `Atomic recall metadata update failed for ${candidate.id}: ${reason}. ` +
                                `Partially applied — ${succeededCount} of ${matchingRows.length} matching row(s) were updated; ` +
                                `not retrying to avoid double-counting the access-count delta`,
                            retryable: false,
                        });
                        return;
                    }
                    results.set(candidate.inputIndex, {
                        id: candidate.id,
                        entry: null,
                        error: `Atomic recall metadata update failed for ${candidate.id}: ${reason}. ` +
                            `Persisted state no longer matches either the original or updated row`,
                        retryable: false,
                    });
                };
                for (const candidate of chunk) {
                    const group = rowsById.get(candidate.id);
                    if (!group) {
                        results.set(candidate.inputIndex, { id: candidate.id, entry: null });
                        continue;
                    }
                    const matchingRows = group.filter((row) => (row.scope ?? "global") === candidate.expectedScope);
                    if (matchingRows.length === 0) {
                        const rowScope = group[0].scope ?? "global";
                        results.set(candidate.inputIndex, {
                            id: candidate.id,
                            entry: null,
                            error: `Memory ${candidate.id} scope changed from ` +
                                `${candidate.expectedScope} to ${rowScope}`,
                            retryable: false,
                        });
                        continue;
                    }
                    // More than one matching row, or the same id claimed by several
                    // candidates in this chunk: mergeInsert would either throw on the
                    // ambiguous key or collapse sibling vectors, so take the scoped
                    // update path instead.
                    if (matchingRows.length > 1 || (candidateCounts.get(candidate.id) ?? 0) > 1) {
                        await applyDuplicateGroupUpdate(candidate, matchingRows);
                        continue;
                    }
                    const row = matchingRows[0];
                    const rowScope = row.scope ?? "global";
                    const original = {
                        id: row.id,
                        text: row.text,
                        vector: Array.from(row.vector),
                        category: row.category,
                        scope: rowScope,
                        importance: clampImportance(Number(row.importance)),
                        timestamp: normalizeMemoryTimestamp(row.timestamp, 0),
                        metadata: row.metadata || "{}",
                    };
                    const current = parseSmartMetadata(original.metadata, original);
                    const accessedAt = Math.max(current.last_accessed_at, candidate.accessedAt);
                    const confirmedAt = Math.max(current.last_confirmed_use_at ?? 0, candidate.accessedAt);
                    const snapshot = candidate.governanceSnapshot;
                    const governanceUnchanged = snapshot !== undefined &&
                        current.bad_recall_count === snapshot.badRecallCount &&
                        current.suppressed_until_turn === snapshot.suppressedUntilTurn &&
                        current.suppressed_until_ms === snapshot.suppressedUntilMs;
                    const governanceReset = governanceUnchanged
                        ? {
                            bad_recall_count: 0,
                            suppressed_until_turn: 0,
                            suppressed_until_ms: 0,
                        }
                        : {};
                    const metadata = stringifySmartMetadata(buildSmartMetadata(original, {
                        access_count: current.access_count + candidate.accessCountDelta,
                        last_accessed_at: accessedAt,
                        last_confirmed_use_at: confirmedAt,
                        ...governanceReset,
                    }));
                    originals.push(original);
                    updatedEntries.push({ ...original, metadata });
                    updatedInputIndices.push(candidate.inputIndex);
                }
                if (updatePathWrote)
                    this.noteDataModification();
                if (updatedEntries.length === 0)
                    continue;
                const mergeWhereClause = updatedEntries
                    .map(({ id }) => `id = '${escapeSqlLiteral(id)}'`)
                    .join(" OR ");
                const classifyUncertainMerge = async (reason) => {
                    let dataMayHaveChanged = false;
                    let rowsAfterFailure;
                    try {
                        await this.checkoutLatestTableForWrite();
                        rowsAfterFailure = await this.table.query()
                            .where(`(${mergeWhereClause})`)
                            .toArray();
                    }
                    catch (recoveryError) {
                        this.noteDataModification();
                        const recoveryMessage = recoveryError instanceof Error
                            ? recoveryError.message
                            : String(recoveryError);
                        for (let index = 0; index < updatedEntries.length; index++) {
                            results.set(updatedInputIndices[index], {
                                id: updatedEntries[index].id,
                                entry: null,
                                error: `Atomic recall metadata merge failed for ${updatedEntries[index].id}: ` +
                                    `${reason}. Commit state could not be verified: ${recoveryMessage}`,
                                retryable: false,
                            });
                        }
                        return;
                    }
                    const rowsAfterFailureById = new Map();
                    for (const row of rowsAfterFailure) {
                        // Duplicate-ID rows share the id column, so the row scope
                        // disambiguates which sibling this classification must read; an
                        // id-only last-row-wins map would classify an untouched targeted
                        // row against the wrong sibling.
                        rowsAfterFailureById.set(`${row.id}\u0000${row.scope ?? "global"}`, row);
                    }
                    for (let index = 0; index < updatedEntries.length; index++) {
                        const original = originals[index];
                        const updatedEntry = updatedEntries[index];
                        const row = rowsAfterFailureById.get(`${updatedEntry.id}\u0000${updatedEntry.scope}`);
                        const originalRow = rowsAfterFailureById.get(`${original.id}\u0000${original.scope}`);
                        const rowScope = row?.scope ?? "global";
                        const persistedMetadata = typeof row?.metadata === "string" ? row.metadata : "{}";
                        if (row && rowScope === updatedEntry.scope && persistedMetadata === updatedEntry.metadata) {
                            dataMayHaveChanged = true;
                            results.set(updatedInputIndices[index], {
                                id: updatedEntry.id,
                                entry: updatedEntry,
                            });
                            continue;
                        }
                        const originalRowScope = originalRow?.scope ?? "global";
                        const originalRowMetadata = typeof originalRow?.metadata === "string" ? originalRow.metadata : "{}";
                        if (originalRow &&
                            originalRowScope === original.scope &&
                            originalRowMetadata === original.metadata) {
                            results.set(updatedInputIndices[index], {
                                id: original.id,
                                entry: null,
                                error: `Atomic recall metadata merge failed for ${original.id}: ${reason}`,
                                retryable: true,
                            });
                            continue;
                        }
                        results.set(updatedInputIndices[index], {
                            id: updatedEntry.id,
                            entry: null,
                            error: `Atomic recall metadata merge failed for ${updatedEntry.id}: ${reason}. ` +
                                `Persisted state no longer matches either the original or updated row`,
                            retryable: false,
                        });
                        dataMayHaveChanged = true;
                    }
                    if (dataMayHaveChanged)
                        this.noteDataModification();
                };
                try {
                    const mergeResult = await this.table
                        .mergeInsert("id")
                        .whenMatchedUpdateAll({
                        where: "target.scope = source.scope OR " +
                            "(target.scope IS NULL AND source.scope = 'global')",
                    })
                        .execute(updatedEntries.map((entry) => this.toRow(entry)));
                    if (mergeResult.numUpdatedRows !== updatedEntries.length) {
                        await classifyUncertainMerge(`updated ${mergeResult.numUpdatedRows} of ${updatedEntries.length} expected rows`);
                        continue;
                    }
                    this.noteDataModification();
                    for (let index = 0; index < updatedEntries.length; index++) {
                        results.set(updatedInputIndices[index], {
                            id: updatedEntries[index].id,
                            entry: updatedEntries[index],
                        });
                    }
                }
                catch (writeError) {
                    const writeMessage = writeError instanceof Error ? writeError.message : String(writeError);
                    await classifyUncertainMerge(writeMessage);
                }
            }
            settledResults = updates.map((candidate, inputIndex) => results.get(inputIndex) ?? {
                id: candidate.id,
                entry: null,
                error: `Memory ${candidate.id} was not processed`,
                retryable: false,
            });
            return settledResults;
        });
        try {
            return await this.runWithWriteLock(applyBatch);
        }
        catch (error) {
            if (settledResults !== null) {
                const message = error instanceof Error ? error.message : String(error);
                throw new ManualRecallMetadataBatchSettledError(`Manual recall metadata batch settled before the write lock failed: ${message}`, settledResults, { cause: error });
            }
            throw error;
        }
    }
    /**
     * Update multiple already-resolved memory IDs under one write lock.
     *
     * This intentionally accepts exact IDs only. Interactive callers that rely on
     * short-prefix resolution should keep using update(), while bulk maintenance
     * jobs can avoid repeated file-lock churn once they already have full row IDs.
     */
    async bulkUpdateExact(updates, scopeFilter) {
        await this.ensureInitialized();
        if (updates.length === 0)
            return [];
        if (isExplicitDenyAllScopeFilter(scopeFilter)) {
            return updates.map(({ id }) => ({
                id,
                entry: null,
                error: `Memory ${id} is outside accessible scopes`,
            }));
        }
        return this.runWithWriteLock(() => this.runSerializedUpdate(async () => {
            const results = new Map();
            const pending = [];
            const seenIds = new Set();
            updates.forEach((candidate, inputIndex) => {
                const id = candidate.id;
                if (typeof id !== "string" || id.length === 0) {
                    results.set(inputIndex, {
                        id: String(id),
                        entry: null,
                        error: `Invalid memory ID format: ${String(id)}`,
                    });
                    return;
                }
                if (seenIds.has(id)) {
                    results.set(inputIndex, {
                        id,
                        entry: null,
                        error: `Duplicate memory ID in bulk update: ${id}`,
                    });
                    return;
                }
                seenIds.add(id);
                pending.push({ inputIndex, id, updates: candidate.updates });
            });
            for (let i = 0; i < pending.length; i += MemoryStore.MAX_BATCH_SIZE) {
                const chunk = pending.slice(i, i + MemoryStore.MAX_BATCH_SIZE);
                const whereClause = chunk
                    .map(({ id }) => `id = '${escapeSqlLiteral(id)}'`)
                    .join(" OR ");
                const rows = whereClause.length > 0
                    ? await this.table.query().where(`(${whereClause})`).toArray()
                    : [];
                const rowsById = new Map();
                for (const row of rows) {
                    rowsById.set(row.id, row);
                }
                const originals = [];
                const updatedEntries = [];
                const persistedUpdates = [];
                const updatedInputIndices = [];
                for (const candidate of chunk) {
                    const row = rowsById.get(candidate.id);
                    if (!row) {
                        results.set(candidate.inputIndex, { id: candidate.id, entry: null });
                        continue;
                    }
                    const realScope = row.scope;
                    if (!isRowScopeAccessible(realScope, scopeFilter)) {
                        results.set(candidate.inputIndex, {
                            id: candidate.id,
                            entry: null,
                            error: `Memory ${candidate.id} is outside accessible scopes`,
                        });
                        continue;
                    }
                    const rowScope = realScope ?? "global";
                    // Display mask only — see update(): mutations persist the RAW scope.
                    const persistedScope = (hasValidEntryScope(realScope) ? realScope.trim() : null);
                    const original = {
                        id: row.id,
                        text: row.text,
                        vector: Array.from(row.vector),
                        category: row.category,
                        scope: rowScope,
                        importance: Number(row.importance),
                        timestamp: normalizeMemoryTimestamp(row.timestamp, 0),
                        metadata: row.metadata || "{}",
                    };
                    const updated = {
                        ...original,
                        text: candidate.updates.text ?? original.text,
                        vector: candidate.updates.vector ?? original.vector,
                        category: candidate.updates.category ?? original.category,
                        scope: rowScope,
                        // F3 fix (PR #828 follow-up): clamp importance on update path so
                        // bulkUpdateExact callers cannot persist out-of-range values.
                        importance: clampImportance(candidate.updates.importance ?? original.importance),
                        timestamp: original.timestamp,
                        metadata: candidate.updates.metadata ?? original.metadata,
                    };
                    originals.push({ ...original, scope: persistedScope });
                    persistedUpdates.push({ ...updated, scope: persistedScope });
                    updatedEntries.push(updated);
                    updatedInputIndices.push(candidate.inputIndex);
                }
                if (updatedEntries.length === 0) {
                    continue;
                }
                const deleteWhereClause = updatedEntries
                    .map(({ id }) => `id = '${escapeSqlLiteral(id)}'`)
                    .join(" OR ");
                let deleted = false;
                try {
                    await this.table.delete(`(${deleteWhereClause})`);
                    deleted = true;
                    await this.table.add(persistedUpdates.map((entry) => this.toRow(entry)));
                    this.noteDataModification();
                    for (let index = 0; index < updatedEntries.length; index++) {
                        results.set(updatedInputIndices[index], {
                            id: updatedEntries[index].id,
                            entry: updatedEntries[index],
                        });
                    }
                }
                catch (writeError) {
                    const writeMessage = writeError instanceof Error ? writeError.message : String(writeError);
                    if (!deleted) {
                        for (let index = 0; index < updatedEntries.length; index++) {
                            results.set(updatedInputIndices[index], {
                                id: updatedEntries[index].id,
                                entry: null,
                                error: `Failed to bulk update memory ${updatedEntries[index].id}: delete failed before replacement write. ` +
                                    `Write error: ${writeMessage}`,
                            });
                        }
                        continue;
                    }
                    const existingAfterFailure = await this.table.query()
                        .where(`(${deleteWhereClause})`)
                        .toArray()
                        .catch(() => []);
                    const preservedIds = new Set(existingAfterFailure.map((row) => row.id));
                    const originalsToRestore = originals.filter((entry) => !preservedIds.has(entry.id));
                    try {
                        if (originalsToRestore.length > 0) {
                            await this.table.add(originalsToRestore.map((entry) => this.toRow(entry)));
                        }
                    }
                    catch (rollbackError) {
                        const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
                        for (let index = 0; index < updatedEntries.length; index++) {
                            results.set(updatedInputIndices[index], {
                                id: updatedEntries[index].id,
                                entry: null,
                                error: `Failed to bulk update memory ${updatedEntries[index].id}: write failed and rollback also failed. ` +
                                    `Write error: ${writeMessage}. Rollback error: ${rollbackMessage}`,
                            });
                        }
                        continue;
                    }
                    for (let index = 0; index < updatedEntries.length; index++) {
                        const preserved = preservedIds.has(updatedEntries[index].id);
                        results.set(updatedInputIndices[index], {
                            id: updatedEntries[index].id,
                            entry: null,
                            error: `Failed to bulk update memory ${updatedEntries[index].id}: ` +
                                (preserved
                                    ? "write failed after delete, but an existing row was preserved. "
                                    : "write failed, original row restored. ") +
                                `Write error: ${writeMessage}`,
                        });
                    }
                }
            }
            return updates.map((candidate, inputIndex) => results.get(inputIndex) ?? {
                id: candidate.id,
                entry: null,
                error: `Memory ${candidate.id} was not processed`,
            });
        }));
    }
    async update(id, updates, scopeFilter) {
        await this.ensureInitialized();
        if (isExplicitDenyAllScopeFilter(scopeFilter)) {
            throw new Error(`Memory ${id} is outside accessible scopes`);
        }
        return this.runWithWriteLock(() => this.runSerializedUpdate(() => this.performUpdateLocked(id, updates, scopeFilter)));
    }
    /**
     * The locked body of update(). Callers must already hold the write lock
     * and the serialized-update slot: update() wraps it, transformMetadata
     * composes it with a fresh read-decide step under the same lock, and the
     * supersede commit path calls it from inside its own atomic section.
     */
    async performUpdateLocked(id, updates, scopeFilter) {
        // Support full UUID, short hex prefixes, and constrained exact legacy IDs imported
        // from older stores (for example "mem-md-..." or "data-pointer-...").
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const prefixRegex = /^[0-9a-f]{8,}$/i;
        const isFullId = uuidRegex.test(id);
        const isPrefix = !isFullId && prefixRegex.test(id);
        const isLegacyStableId = !isFullId && !isPrefix && isLegacyStableMemoryId(id);
        if (!isFullId && !isPrefix && !isLegacyStableId) {
            throw new Error(`Invalid memory ID format: ${id}`);
        }
        let rows;
        if (isFullId || isLegacyStableId) {
            // Legacy IDs use exact string match like full UUIDs.
            const safeId = escapeSqlLiteral(id);
            rows = await this.table.query()
                .where(`id = '${safeId}'`)
                .limit(1)
                .toArray();
        }
        else {
            // Prefix match
            const all = await this.table.query()
                .select([
                "id",
                "text",
                "vector",
                "category",
                "scope",
                "importance",
                "timestamp",
                "metadata",
            ])
                .limit(1000)
                .toArray();
            rows = all.filter((r) => r.id.startsWith(id));
            if (rows.length > 1) {
                throw new Error(`Ambiguous prefix "${id}" matches ${rows.length} memories. Use a longer prefix or full ID.`);
            }
        }
        if (rows.length === 0)
            return null;
        const row = rows[0];
        const realScope = row.scope;
        // Check scope permissions
        if (!isRowScopeAccessible(realScope, scopeFilter)) {
            throw new Error(`Memory ${id} is outside accessible scopes`);
        }
        const rowScope = realScope ?? "global";
        // Display mask only. Mutations must persist the RAW stored scope: writing
        // the "global" mask back would turn an invisible legacy NULL-scope row
        // into a globally visible one (cross-agent disclosure). Valid scopes are
        // canonicalized by trim; legacy NULL/blank stays NULL.
        const persistedScope = (hasValidEntryScope(realScope) ? realScope.trim() : null);
        const original = {
            id: row.id,
            text: row.text,
            vector: Array.from(row.vector),
            category: row.category,
            scope: rowScope,
            importance: clampImportance(Number(row.importance)),
            timestamp: normalizeMemoryTimestamp(row.timestamp, 0),
            metadata: row.metadata || "{}",
        };
        // Build updated entry, preserving original timestamp
        const updated = {
            ...original,
            text: updates.text ?? original.text,
            vector: updates.vector ?? original.vector,
            category: updates.category ?? original.category,
            scope: rowScope,
            // F3 fix (PR #828 follow-up): clamp importance on update path so
            // update() callers cannot persist out-of-range values.
            importance: clampImportance(updates.importance ?? original.importance),
            timestamp: original.timestamp, // preserve original
            metadata: updates.metadata ?? original.metadata,
        };
        // LanceDB doesn't support in-place update; delete + re-add.
        // Serialize updates per store instance to avoid stale rollback races.
        // If the add fails after delete, attempt best-effort recovery without
        // overwriting a newer concurrent successful update.
        const rollbackSource = (await this.getById(original.id).catch(() => null)) ?? original;
        // getById masks a NULL scope as "global" for display; restore the raw
        // stored scope before any write (scope is immutable through update patches).
        const rollbackCandidate = { ...rollbackSource, scope: persistedScope };
        const resolvedId = escapeSqlLiteral(row.id);
        await this.table.delete(`id = '${resolvedId}'`);
        try {
            await this.table.add([this.toRow({ ...updated, scope: persistedScope })]);
        }
        catch (addError) {
            const current = await this.getById(original.id).catch(() => null);
            if (current) {
                throw new Error(`Failed to update memory ${id}: write failed after delete, but an existing record was preserved. ` +
                    `Write error: ${addError instanceof Error ? addError.message : String(addError)}`);
            }
            try {
                await this.table.add([this.toRow(rollbackCandidate)]);
            }
            catch (rollbackError) {
                throw new Error(`Failed to update memory ${id}: write failed after delete, and rollback also failed. ` +
                    `Write error: ${addError instanceof Error ? addError.message : String(addError)}. ` +
                    `Rollback error: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
            }
            throw new Error(`Failed to update memory ${id}: write failed after delete, latest available record restored. ` +
                `Write error: ${addError instanceof Error ? addError.message : String(addError)}`);
        }
        this.noteDataModification();
        return updated;
    }
    async runSerializedUpdate(action) {
        const previous = this.updateQueue;
        let release;
        const lock = new Promise((resolve) => {
            release = resolve;
        });
        this.updateQueue = previous.then(() => lock);
        await previous;
        try {
            return await action();
        }
        finally {
            release?.();
        }
    }
    async patchMetadata(id, patch, scopeFilter) {
        const existing = await this.getById(id, scopeFilter);
        if (!existing)
            return null;
        const metadata = buildSmartMetadata(existing, patch);
        return this.update(id, { metadata: stringifySmartMetadata(metadata) }, scopeFilter);
    }
    /**
     * Legacy NULL/blank-scope rows predate scope hardening and are invisible to
     * every scoped reader. These two methods are the migration path: find them,
     * then reassign them to an explicit scope.
     */
    materializeLegacyScopeRow(row) {
        const rawVector = row.vector;
        const vector = Array.isArray(rawVector)
            ? rawVector
            : rawVector && typeof rawVector.toArray === "function"
                ? Array.from(rawVector.toArray())
                : Array.from(rawVector ?? []);
        return {
            id: String(row.id),
            text: String(row.text ?? ""),
            vector,
            category: String(row.category ?? "fact"),
            scope: row.scope ?? null,
            importance: clampImportance(Number(row.importance)),
            timestamp: normalizeMemoryTimestamp(row.timestamp, 0),
            metadata: row.metadata || "{}",
        };
    }
    async findLegacyScopeRows(limit = 1000) {
        await this.ensureInitialized();
        const rows = await this.table
            .query()
            .where("scope IS NULL OR scope = ''")
            .limit(limit)
            .toArray();
        const legacy = rows.map((row) => this.materializeLegacyScopeRow(row));
        // Whitespace-only scopes are invalid under the public write validator, so
        // they are exactly as invisible to scoped readers as NULL and '' — repair
        // must discover them too. Lance's SQL pushdown rejects trim(), so project
        // only id+scope over the remaining rows and filter client-side, then
        // materialize the (rare) hits individually with their full content.
        if (legacy.length < limit) {
            const scopedRows = await this.table
                .query()
                .select(["id", "scope"])
                .where("scope IS NOT NULL AND scope != ''")
                .toArray();
            const whitespaceIds = scopedRows
                .filter((row) => typeof row.scope === "string" && row.scope.trim() === "")
                .map((row) => String(row.id))
                .slice(0, limit - legacy.length);
            for (const id of whitespaceIds) {
                const full = await this.table
                    .query()
                    .where(`id = '${escapeSqlLiteral(id)}'`)
                    .limit(1)
                    .toArray();
                if (full.length > 0) {
                    legacy.push(this.materializeLegacyScopeRow(full[0]));
                }
            }
        }
        return legacy;
    }
    async repairLegacyScopes(targetScope) {
        if (!hasValidEntryScope(targetScope)) {
            throw new Error("repairLegacyScopes requires a non-empty target scope");
        }
        const legacyRows = await this.findLegacyScopeRows(100000);
        let repaired = 0;
        let failed = 0;
        let skipped = 0;
        const unrecovered = [];
        // A systemic failure (version refresh unavailable, lock unacquirable,
        // storage errors) must be distinguishable from per-row races: log the
        // per-row reason (bounded), and stop hammering the cross-process lock
        // once failures are clearly not row-specific. Unattempted rows stay
        // legacy, so a later run rediscovers them.
        const MAX_LOGGED_FAILURES = 20;
        const MAX_CONSECUTIVE_FAILURES = 10;
        let consecutiveFailures = 0;
        for (const candidate of legacyRows) {
            try {
                const outcome = await this.runWithWriteLock(() => this.runSerializedUpdate(async () => {
                    // The discovery snapshot can go stale before this row's turn under
                    // the lock: re-read and repair only a row whose stored scope is
                    // still legacy, from its current content. A concurrent write must
                    // be neither overwritten with the snapshot nor reassigned to the
                    // target scope, and a concurrently deleted row must not be
                    // resurrected.
                    //
                    // The lock serializes writers; it does NOT advance this handle's
                    // cached table version, so a re-read through a stale handle can
                    // still validate against a snapshot that predates another
                    // connection's update. Check out the latest version under the lock
                    // before validating. If the refresh fails, this throw fails the row
                    // (reported in `failed`) instead of writing from a stale snapshot.
                    await this.table.checkoutLatest();
                    const safeId = escapeSqlLiteral(candidate.id);
                    const currentRows = await this.table.query().where(`id = '${safeId}'`).limit(1).toArray();
                    if (currentRows.length === 0)
                        return "skipped";
                    const currentRaw = currentRows[0];
                    const currentScope = currentRaw.scope;
                    // Whitespace-only counts as still-legacy, matching the discovery
                    // query and the public write validator.
                    if (currentScope != null && currentScope.trim() !== "")
                        return "skipped";
                    const row = this.materializeLegacyScopeRow(currentRaw);
                    const replacement = { ...row, scope: targetScope.trim() };
                    await this.table.delete(`id = '${safeId}'`);
                    try {
                        await this.table.add([this.toRow(replacement)]);
                    }
                    catch (addError) {
                        // Commit-then-reject: the add can persist and STILL surface an
                        // error (post-commit step failure, retried conflict where the
                        // retry landed). Re-read before rolling back — blindly re-adding
                        // the original would leave two rows under the same id.
                        let landed = null;
                        try {
                            const postRows = await this.table.query().where(`id = '${safeId}'`).limit(1).toArray();
                            landed = postRows.length > 0 ? postRows[0] : null;
                        }
                        catch {
                            landed = null;
                        }
                        const landedScope = typeof landed?.scope === "string" ? landed.scope.trim() : "";
                        if (landedScope === targetScope.trim()) {
                            return "repaired";
                        }
                        if (landed === null) {
                            try {
                                await this.table.add([this.toRow({ ...row })]);
                            }
                            catch {
                                // The rollback write shares the replacement add's
                                // commit-then-reject hazard: it can persist and still error.
                                // Confirm absence before declaring the row lost; a failed
                                // confirmation read stays fail-closed and still reports it.
                                let rolledBack = false;
                                try {
                                    const rollbackRows = await this.table.query().where(`id = '${safeId}'`).limit(1).toArray();
                                    rolledBack = rollbackRows.length > 0;
                                }
                                catch {
                                    rolledBack = false;
                                }
                                if (!rolledBack) {
                                    // Both writes genuinely failed after the delete, so the row
                                    // is no longer in the table. Surface its full content to the
                                    // caller instead of silently losing the data.
                                    unrecovered.push({ ...row });
                                }
                            }
                        }
                        throw addError;
                    }
                    return "repaired";
                }));
                if (outcome === "repaired")
                    repaired += 1;
                else
                    skipped += 1;
                consecutiveFailures = 0;
            }
            catch (rowError) {
                failed += 1;
                consecutiveFailures += 1;
                if (failed <= MAX_LOGGED_FAILURES) {
                    console.warn(`repairLegacyScopes: row ${String(candidate.id).slice(0, 8)} failed: ${rowError instanceof Error ? rowError.message : String(rowError)}`);
                }
                else if (failed === MAX_LOGGED_FAILURES + 1) {
                    console.warn("repairLegacyScopes: further per-row failure logs suppressed");
                }
                if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
                    const unattempted = legacyRows.length - repaired - failed - skipped;
                    console.error(`repairLegacyScopes: aborting after ${consecutiveFailures} consecutive failures — the cause looks systemic, not row-specific. ` +
                        `${unattempted} row(s) unattempted; they remain legacy and discoverable by the next run. ` +
                        `Last failure: ${rowError instanceof Error ? rowError.message : String(rowError)}`);
                    break;
                }
            }
        }
        if (repaired > 0)
            this.noteDataModification();
        return { repaired, failed, skipped, unrecovered };
    }
    /**
     * Force the open table handle onto the latest committed version. A nonzero
     * readConsistencyInterval lets reads serve a snapshot up to that many
     * seconds stale; a locked read-modify-write section must observe every
     * commit that preceded its lock acquisition, so it re-syncs first. A sync
     * failure propagates: proceeding on a possibly-stale snapshot would
     * silently reintroduce the staleness this guard exists to close.
     */
    async syncTableToLatest() {
        const table = this.table;
        if (table && typeof table.checkoutLatest === "function") {
            await table.checkoutLatest();
        }
    }
    /**
     * Atomic supersede-and-store: re-discovers the target rows, inserts the new
     * row, and invalidates every confirmed target inside ONE write-lock +
     * serialized-update section. The caller's advisory discovery only decides
     * whether to enter this path; the target set that actually commits is the
     * one discovered here, so two concurrent same-key writers converge on a
     * single active row (the second writer's recheck sees the first writer's
     * replacement and supersedes it) instead of leaving both replacements
     * standing.
     *
     * Only CONFIRMED invalidations are reported in supersededIds; a null or
     * throwing patch lands in invalidationFailures instead of being silently
     * counted as success.
     */
    async storeSuperseding(options) {
        await this.ensureInitialized();
        const result = await this.runWithWriteLock(() => this.runSerializedUpdate(async () => {
            // The cross-process lock serializes writers but does not refresh this
            // handle's read snapshot: with a second store instance and a nonzero
            // readConsistencyInterval, the locked re-discovery could miss the
            // preceding writer's commit and leave both replacements active.
            await this.syncTableToLatest();
            const targets = await options.discoverTargets();
            const fullEntry = {
                ...options.entry,
                id: randomUUID(),
                timestamp: Date.now(),
                metadata: options.finalizeEntryMetadata
                    ? options.finalizeEntryMetadata(targets)
                    : options.entry.metadata || "{}",
                importance: clampImportance(Number(options.entry.importance)),
            };
            await this.table.add([this.toRow(fullEntry)]);
            const supersededIds = [];
            const invalidationFailures = [];
            for (const target of targets) {
                try {
                    const existing = await this.getById(target.id, options.scopeFilter);
                    if (!existing) {
                        invalidationFailures.push({
                            id: target.id,
                            reason: "row not found or outside accessible scopes at commit time",
                        });
                        continue;
                    }
                    const metadata = buildSmartMetadata(existing, options.buildTargetPatch(existing, fullEntry.id));
                    const updated = await this.performUpdateLocked(target.id, { metadata: stringifySmartMetadata(metadata) }, options.scopeFilter);
                    if (updated == null) {
                        invalidationFailures.push({ id: target.id, reason: "update persisted no row" });
                    }
                    else {
                        supersededIds.push(target.id);
                    }
                }
                catch (err) {
                    invalidationFailures.push({
                        id: target.id,
                        reason: err instanceof Error ? err.message : String(err),
                    });
                }
            }
            return { entry: fullEntry, supersededIds, invalidationFailures };
        }));
        this.noteDataModification();
        return result;
    }
    async bulkDelete(scopeFilter, beforeTimestamp) {
        await this.ensureInitialized();
        const conditions = [];
        if (scopeFilter.length > 0) {
            const scopeConditions = scopeFilter
                .map((scope) => `scope = '${escapeSqlLiteral(scope)}'`)
                .join(" OR ");
            conditions.push(`(${scopeConditions})`);
        }
        if (beforeTimestamp != null) {
            conditions.push(timestampBeforePredicate("timestamp", beforeTimestamp));
        }
        if (conditions.length === 0) {
            throw new Error("Bulk delete requires at least scope or timestamp filter for safety");
        }
        const whereClause = conditions.join(" AND ");
        return this.runWithWriteLock(async () => {
            // Count first
            const countResults = await this.table.query().where(whereClause).toArray();
            const deleteCount = countResults.length;
            // Then delete
            if (deleteCount > 0) {
                await this.table.delete(whereClause);
            }
            return deleteCount;
        });
    }
    get hasFtsSupport() {
        return this.ftsIndexCreated;
    }
    get lastFtsError() {
        return this._lastFtsError;
    }
    async refreshFtsSupportFromTable() {
        if (!this.table)
            return this.ftsIndexCreated;
        try {
            const indices = await this.table.listIndices();
            const available = hasFtsIndex(indices);
            this.ftsIndexCreated = available;
            this.ftsColumn = preferredFtsColumn(indices) ?? this.ftsColumn;
            if (available)
                this._lastFtsError = null;
            return available;
        }
        catch (err) {
            this.ftsIndexCreated = false;
            this._lastFtsError = err instanceof Error ? err.message : String(err);
            return false;
        }
    }
    async refreshFtsSupport() {
        await this.ensureInitialized();
        return this.refreshFtsSupportFromTable();
    }
    /** Get FTS index health status */
    async tableHasSearchTextColumn(table) {
        try {
            const schema = await table.schema();
            return schema.fields.some((field) => field.name === SEARCH_TEXT_COLUMN);
        }
        catch {
            return false;
        }
    }
    // Every row reaching the table gets its BM25 source recomputed from the
    // abstract and the summary layers, so no rewrite path can let it drift.
    toRow(entry) {
        if (!this.searchTextColumnReady) {
            if (!(SEARCH_TEXT_COLUMN in entry))
                return entry;
            const stripped = { ...entry };
            delete stripped[SEARCH_TEXT_COLUMN];
            return stripped;
        }
        return { ...entry, [SEARCH_TEXT_COLUMN]: buildSearchText(entry.text, entry.metadata) };
    }
    async backfillSearchTextRows(table, options = {}) {
        const dryRun = options.dryRun ?? false;
        const batchSize = clampInt(options.batchSize ?? 200, 1, 1000);
        const summaries = await table.query().select(["id", "text", "metadata", SEARCH_TEXT_COLUMN]).toArray();
        const staleIds = [];
        for (const row of summaries) {
            const expected = buildSearchText(String(row.text ?? ""), row.metadata);
            if (row[SEARCH_TEXT_COLUMN] !== expected)
                staleIds.push(String(row.id));
        }
        let updated = 0;
        if (!dryRun) {
            // Batches are cut from the DISTINCT stale ids: a duplicate id must land
            // in exactly one batch, otherwise a second pass would re-process an
            // already-repaired group and break the updated-vs-stale accounting.
            const distinctStaleIds = Array.from(new Set(staleIds));
            for (let start = 0; start < distinctStaleIds.length; start += batchSize) {
                const ids = distinctStaleIds.slice(start, start + batchSize);
                const where = ids.map((id) => `id = '${escapeSqlLiteral(id)}'`).join(" OR ");
                const rows = await table.query().where(`(${where})`).toArray();
                // Regroup the FETCHED rows by id: mergeInsert cannot take two source
                // rows with the same key ("Ambiguous merge insert"), and
                // whenMatchedUpdateAll would stamp one chosen vector onto every
                // sibling row. This regrouping also rechecks for duplicates that
                // appeared after the initial scan.
                const rowsById = new Map();
                for (const row of rows) {
                    const id = String(row.id);
                    const group = rowsById.get(id);
                    if (group)
                        group.push(row);
                    else
                        rowsById.set(id, [row]);
                }
                const rewritten = [];
                for (const [id, group] of rowsById) {
                    if (group.length === 1) {
                        const row = group[0];
                        rewritten.push({
                            ...row,
                            vector: Array.from(row.vector),
                            [SEARCH_TEXT_COLUMN]: buildSearchText(String(row.text ?? ""), row.metadata),
                        });
                        continue;
                    }
                    // Duplicate group: only search_text may change, so each
                    // (text, metadata) subgroup gets one scoped update with its own
                    // expected value — buildSearchText is a pure function of those two.
                    const subgroups = new Map();
                    for (const row of group) {
                        const expected = buildSearchText(String(row.text ?? ""), row.metadata);
                        if (row[SEARCH_TEXT_COLUMN] === expected)
                            continue;
                        const key = JSON.stringify([row.text ?? null, row.metadata ?? null]);
                        const subgroup = subgroups.get(key);
                        if (subgroup)
                            subgroup.staleRows++;
                        else {
                            subgroups.set(key, {
                                text: row.text ?? null,
                                metadata: row.metadata ?? null,
                                expected,
                                staleRows: 1,
                            });
                        }
                    }
                    for (const subgroup of subgroups.values()) {
                        const staleWhere = [
                            `id = '${escapeSqlLiteral(id)}'`,
                            sqlStringMatcher("text", subgroup.text),
                            sqlStringMatcher("metadata", subgroup.metadata),
                            `(${SEARCH_TEXT_COLUMN} IS NULL OR ${SEARCH_TEXT_COLUMN} != '${escapeSqlLiteral(subgroup.expected)}')`,
                        ].join(" AND ");
                        const result = await table.update({
                            where: staleWhere,
                            values: { [SEARCH_TEXT_COLUMN]: subgroup.expected },
                        });
                        updated += result.rowsUpdated;
                        if (result.rowsUpdated < subgroup.staleRows) {
                            console.warn(`memory-lancedb-pro: duplicate-ID group ${id} — updated ${result.rowsUpdated} of ${subgroup.staleRows} stale row(s)`);
                        }
                    }
                }
                if (rewritten.length > 0) {
                    await table.mergeInsert("id").whenMatchedUpdateAll().execute(rewritten);
                    updated += rewritten.length;
                }
            }
        }
        return { scanned: summaries.length, stale: staleIds.length, updated };
    }
    /** Report (or with dryRun=false rewrite) rows whose BM25 source column is missing or stale. */
    async backfillSearchText(options = {}) {
        await this.ensureInitialized();
        if (!this.searchTextColumnReady) {
            throw new Error(`${SEARCH_TEXT_COLUMN} column is missing: the table schema migration did not run`);
        }
        const result = await this.runWithWriteLock(async () => {
            await this.checkoutLatestTableForWrite();
            return this.backfillSearchTextRows(this.table, options);
        });
        if (result.updated > 0)
            this.noteDataModification();
        return result;
    }
    getFtsStatus() {
        return {
            available: this.ftsIndexCreated,
            lastError: this._lastFtsError,
        };
    }
    /** Rebuild FTS index (drops and recreates). Useful for recovery after corruption. */
    async rebuildFtsIndex() {
        await this.ensureInitialized();
        try {
            await this.runWithWriteLock(async () => {
                // Drop existing FTS index if any. A failed drop is a failed rebuild:
                // the surviving index makes the creation below a no-op, so reporting
                // success would claim a rebuild that never happened. Dropping stops
                // at the FIRST failure instead of continuing to widen the damage,
                // and any index already dropped is compensated by recreating the FTS
                // index before the error propagates, so a partial drop can never
                // leave the store without full-text search.
                const indices = await this.table.listIndices();
                const matching = indices.filter(isFtsIndex);
                let dropped = 0;
                for (const idx of matching) {
                    const indexName = ftsIndexName(idx);
                    try {
                        await this.table.dropIndex(indexName);
                        dropped += 1;
                    }
                    catch (err) {
                        const dropError = `dropIndex(${indexName}): ${err instanceof Error ? err.message : String(err)}`;
                        let compensation = "";
                        if (dropped > 0) {
                            try {
                                await this.createFtsIndex(this.table);
                                compensation = `; recreated the FTS index to compensate ${dropped} already-dropped index(es)`;
                            }
                            catch (compensationErr) {
                                compensation = `; compensation failed, the FTS index may be missing: ${compensationErr instanceof Error ? compensationErr.message : String(compensationErr)}`;
                            }
                        }
                        throw new Error(dropError + compensation);
                    }
                }
                // Recreate
                await this.createFtsIndex(this.table);
            });
            this.ftsIndexCreated = true;
            this._lastFtsError = null;
            return { success: true };
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this._lastFtsError = msg;
            this.ftsIndexCreated = false;
            return { success: false, error: msg };
        }
    }
    /**
     * Fetch memories older than `maxTimestamp` including their raw vectors.
     * Used exclusively by the memory compactor; vectors are intentionally
     * omitted from `list()` for performance, but compaction needs them for
     * cosine-similarity clustering.
     */
    async fetchForCompaction(maxTimestamp, scopeFilter, limit = 200, options) {
        await this.ensureInitialized();
        // An explicitly empty scope filter is a deny-all contract, matching the
        // other scoped readers: compaction must never widen into every scope.
        if (isExplicitDenyAllScopeFilter(scopeFilter))
            return [];
        const conditions = [timestampBeforePredicate("timestamp", maxTimestamp)];
        if (scopeFilter && scopeFilter.length > 0) {
            const scopeConditions = scopeFilter
                .map((scope) => `scope = '${escapeSqlLiteral(scope)}'`)
                .join(" OR ");
            // NULL-scope rows are pre-scoping legacy data with no owner; including them here
            // would make every such row visible to every agent's scope filter. Do not pass them.
            conditions.push(`(${scopeConditions})`);
        }
        const whereClause = conditions.join(" AND ");
        // Two-phase read so the scan limit actually bounds materialization: the
        // full-table pass fetches ONLY the light columns needed to rank and
        // filter (no vector column crosses the wire), and the heavy rows --
        // vectors included -- are fetched afterwards for just the `limit` newest
        // survivors. A full .toArray() with vectors converted for every matching
        // row spikes the heap on exactly the large stores the limit exists for.
        // Routed through the same projection fallback as list()/stats(): on the
        // LanceDB versions that return an empty projected metadata read for a
        // populated table, a bare .select() here makes consolidate report
        // "Scanned 0 rows" and silently do nothing.
        const lightRows = await this.queryRowsWithProjectionFallback((query) => query.where(whereClause), ["id", "timestamp", "metadata"]);
        // excludeInactive keeps the pre-#946 default (false); the consolidate
        // CLI opts in to live-only explicitly.
        const excludeInactive = options?.excludeInactive ?? false;
        const ranked = lightRows
            .map((row) => ({
            id: row.id,
            timestamp: normalizeMemoryTimestamp(row.timestamp, 0),
            metadata: row.metadata || "{}",
        }))
            .filter((row) => excludeInactive ? isMemoryActiveAt(parseSmartMetadata(row.metadata, { id: row.id })) : true)
            .sort((a, b) => b.timestamp - a.timestamp)
            .slice(0, limit);
        if (ranked.length === 0)
            return [];
        const entriesById = new Map();
        const ID_CHUNK = 500;
        for (let i = 0; i < ranked.length; i += ID_CHUNK) {
            const chunk = ranked.slice(i, i + ID_CHUNK);
            const idList = chunk.map((row) => `'${escapeSqlLiteral(row.id)}'`).join(", ");
            const fullRows = await this.table
                .query()
                .where(`${whereClause} AND id IN (${idList})`)
                .toArray();
            for (const row of fullRows) {
                const id = row.id;
                const timestamp = normalizeMemoryTimestamp(row.timestamp, 0);
                const metadata = row.metadata || "{}";
                // Re-judged on the FRESH metadata: a row invalidated between the two
                // passes cleared the light filter but must not enter consolidation live.
                if (excludeInactive && !isMemoryActiveAt(parseSmartMetadata(metadata, { id, timestamp })))
                    continue;
                entriesById.set(id, {
                    id,
                    text: row.text,
                    vector: toNumberVector(row.vector),
                    category: row.category,
                    scope: row.scope ?? "global",
                    importance: clampImportance(Number(row.importance)),
                    timestamp,
                    metadata,
                });
            }
        }
        // Order and membership come from the ranked light pass; a row deleted (or,
        // under excludeInactive, invalidated) between the two passes simply drops out.
        return ranked
            .map((row) => entriesById.get(row.id))
            .filter((entry) => entry !== undefined);
    }
    /**
     * Atomic read-decide-patch on one row's metadata. The row is re-read UNDER
     * the write lock and the caller's transform decides from that fresh state:
     * returning null commits nothing (the row no longer needs the change), and
     * a returned patch is merged onto the CURRENT metadata rather than
     * replacing it wholesale, so unrelated fields written by concurrent
     * writers survive. This is the safe path for maintenance passes whose scan
     * ran before the lock: deciding from the scan snapshot and writing a
     * document built from it silently reverts every update that landed between
     * scan and apply.
     */
    async transformMetadata(id, transform, scopeFilter) {
        await this.ensureInitialized();
        if (isExplicitDenyAllScopeFilter(scopeFilter)) {
            throw new Error(`Memory ${id} is outside accessible scopes`);
        }
        return this.runWithWriteLock(() => this.runSerializedUpdate(async () => {
            // The lock serializes writers but does not advance this handle's cached
            // table version: read the current row through the latest version, or a
            // concurrent connection's write between scan and apply gets overwritten
            // from a stale snapshot.
            await this.checkoutLatestTableForWrite();
            const current = await this.getById(id, scopeFilter);
            if (!current) {
                return { outcome: "missing", entry: null };
            }
            const patch = transform(current);
            if (!patch) {
                return { outcome: "unchanged", entry: current };
            }
            // Surgical raw-metadata merge: only the callback's explicit keys change,
            // every unrelated field AND absence survives verbatim. Routing through
            // buildSmartMetadata here would materialize unrelated classification,
            // lifecycle, counter, and timestamp defaults; a legacy row would gain
            // memory_category and silently stop being upgrader-eligible.
            let raw;
            try {
                const parsed = current.metadata ? JSON.parse(current.metadata) : {};
                if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
                    throw new Error("non-object metadata");
                }
                raw = parsed;
            }
            catch {
                throw new Error(`Memory ${id} carries unparseable metadata; refusing a raw metadata transform`);
            }
            for (const [key, value] of Object.entries(patch)) {
                if (value === undefined)
                    continue;
                raw[key] = value;
            }
            const entry = await this.performUpdateLocked(current.id, { metadata: JSON.stringify(raw) }, scopeFilter);
            return entry
                ? { outcome: "updated", entry }
                : { outcome: "missing", entry: null };
        }));
    }
}
