/**
 * Opt-in B37 diagnostics for nested PostgreSQL transaction acquisitions and test stalls
 * (`core/src/tenancy/diagnostics.ts`).
 *
 * Off by default (`PLATFORM_DIAG_NESTED_TX=1`, `PLATFORM_DIAG_STALLS=1`).
 * Never logs row data, personal/client names, or unredacted SQL parameter values:
 * SQL text is reduced to <= 80-character fingerprints with literals stripped.
 */

import type * as PgTypes from 'pg';
import { loadPgModule } from './pgDriver';

export type NestedConnectionReason =
  | 'autonomous'
  | 'different_pool_manager'
  | 'different_database'
  | 'write_in_read_only_scope'
  | 'other';

export interface DiagnosticTestContext {
  readonly file?: string;
  readonly testName?: string;
}

export interface NestedConnectionAcquisitionEvent {
  readonly timestamp: string;
  readonly tenantId: string;
  readonly repositoryClass: string;
  readonly repositoryMethod: string;
  readonly reason: NestedConnectionReason;
  readonly outerReadOnly: boolean;
  readonly innerReadOnly: boolean;
  readonly testFile: string;
  readonly testName: string;
  readonly stack: readonly string[];
}

export interface NestedConnectionSiteSummary {
  readonly repositoryClass: string;
  readonly repositoryMethod: string;
  readonly reason: NestedConnectionReason;
  readonly topFrame: string;
  readonly count: number;
  readonly tenantIds: readonly string[];
  readonly testNames: readonly string[];
  readonly sampleStack: readonly string[];
}

export interface PoolMetricsSnapshot {
  readonly poolKey: string;
  readonly databaseName: string;
  readonly host: string;
  readonly port: number;
  readonly totalCount: number;
  readonly idleCount: number;
  readonly waitingCount: number;
  readonly maxConnections: number;
}

export interface PgActivityDiagnosticRow {
  readonly pid: number;
  readonly databaseName: string;
  readonly username: string;
  readonly state: string;
  readonly waitEventType: string | null;
  readonly waitEvent: string | null;
  readonly xactAgeSec: number | null;
  readonly queryAgeSec: number | null;
  readonly queryFingerprint: string;
}

export interface PgLockPairDiagnosticRow {
  readonly blockedPid: number;
  readonly blockingPid: number;
  readonly databaseName: string;
  readonly blockedState: string;
  readonly blockedWaitEventType: string | null;
  readonly blockedWaitEvent: string | null;
  readonly blockedXactAgeSec: number | null;
  readonly blockedQueryFingerprint: string;
  readonly blockingState: string;
  readonly blockingWaitEventType: string | null;
  readonly blockingWaitEvent: string | null;
  readonly blockingXactAgeSec: number | null;
  readonly blockingQueryFingerprint: string;
  readonly lockType: string;
  readonly lockMode: string;
  readonly lockTarget: string;
}

export interface PgBouncerPoolDiagnosticRow {
  readonly database: string;
  readonly user: string;
  readonly clActive: number;
  readonly clWaiting: number;
  readonly svActive: number;
  readonly svIdle: number;
  readonly svUsed: number;
  readonly maxWaitSec: number;
  readonly poolMode: string;
}

export interface StallDiagnosticSnapshot {
  readonly timestamp: string;
  readonly file: string;
  readonly testName: string;
  readonly elapsedMs: number;
  readonly postgresSnapshot?: string;
  readonly pools: readonly PoolMetricsSnapshot[];
  readonly pgActivity: readonly PgActivityDiagnosticRow[];
  readonly pgLockPairs: readonly PgLockPairDiagnosticRow[];
  readonly pgError?: string;
  readonly pgBouncerPools: readonly PgBouncerPoolDiagnosticRow[];
  readonly pgBouncerError?: string;
}

export interface PoolMetricsProvider {
  getPoolDiagnosticsSnapshot(): readonly PoolMetricsSnapshot[];
}

export const MAX_NESTED_CONNECTION_EVENTS = 10_000;

interface DiagnosticsGlobalState {
  currentContext: DiagnosticTestContext | null;
  events: NestedConnectionAcquisitionEvent[];
  overflowCount: number;
}

const B37_DIAGNOSTICS_SYMBOL = Symbol.for('platform.core.b37DiagnosticsState');
const B37_POOL_MANAGERS_SYMBOL = Symbol.for('platform.core.b37PoolManagers');
const B37_STACK_PATH_RE = /(?:core\/src|src)\/[^\s():]+:\d+(?::\d+)?/;

function getDiagnosticsState(): DiagnosticsGlobalState {
  const g = globalThis as Record<symbol, unknown>;
  let state = g[B37_DIAGNOSTICS_SYMBOL] as DiagnosticsGlobalState | undefined;
  if (!state) {
    state = { currentContext: null, events: [], overflowCount: 0 };
    g[B37_DIAGNOSTICS_SYMBOL] = state;
  } else if (typeof state.overflowCount !== 'number') {
    state.overflowCount = 0;
  }
  return state;
}

function getPoolManagersRegistry(): Set<WeakRef<PoolMetricsProvider>> {
  const g = globalThis as Record<symbol, unknown>;
  let registry = g[B37_POOL_MANAGERS_SYMBOL] as
    | Set<WeakRef<PoolMetricsProvider>>
    | undefined;
  if (!registry) {
    registry = new Set<WeakRef<PoolMetricsProvider>>();
    g[B37_POOL_MANAGERS_SYMBOL] = registry;
  }
  return registry;
}

function isTestEnvironment(): boolean {
  return (
    typeof process !== 'undefined' &&
    (process.env?.NODE_ENV === 'test' || Boolean(process.env?.VITEST))
  );
}

export function isNestedTxDiagnosticsEnabled(): boolean {
  return (
    isTestEnvironment() &&
    process.env?.PLATFORM_DIAG_NESTED_TX === '1'
  );
}

export function isStallDiagnosticsEnabled(): boolean {
  return (
    isTestEnvironment() &&
    process.env?.PLATFORM_DIAG_STALLS === '1'
  );
}

export function registerTenantPoolManager(manager: PoolMetricsProvider): void {
  if (typeof WeakRef === 'undefined') {
    return;
  }
  const registry = getPoolManagersRegistry();
  for (const ref of Array.from(registry)) {
    const deref = ref.deref();
    if (!deref) {
      registry.delete(ref);
    } else if (deref === manager) {
      return;
    }
  }
  registry.add(new WeakRef(manager));
}

export function collectAllPoolDiagnosticsSnapshots(): readonly PoolMetricsSnapshot[] {
  const registry = getPoolManagersRegistry();
  const snapshots: PoolMetricsSnapshot[] = [];
  for (const ref of Array.from(registry)) {
    const manager = ref.deref();
    if (!manager) {
      registry.delete(ref);
      continue;
    }
    try {
      snapshots.push(...manager.getPoolDiagnosticsSnapshot());
    } catch {
      // Best-effort diagnostics must never interfere with runtime flows.
    }
  }
  return snapshots;
}

export function setDiagnosticTestContext(
  context: DiagnosticTestContext | null,
): void {
  getDiagnosticsState().currentContext = context ? { ...context } : null;
}

export function getDiagnosticTestContext(): DiagnosticTestContext | null {
  return getDiagnosticsState().currentContext;
}

export function clearNestedConnectionAcquisitions(): void {
  const state = getDiagnosticsState();
  state.events = [];
  state.overflowCount = 0;
}

export function getNestedConnectionAcquisitions(): readonly NestedConnectionAcquisitionEvent[] {
  return [...getDiagnosticsState().events];
}

export function getNestedConnectionOverflowCount(): number {
  return getDiagnosticsState().overflowCount;
}

export function recordNestedConnectionAcquisition(
  event: NestedConnectionAcquisitionEvent,
): void {
  const state = getDiagnosticsState();
  if (state.events.length >= MAX_NESTED_CONNECTION_EVENTS) {
    state.overflowCount += 1;
    return;
  }
  state.events.push(event);
}

export function summariseNestedConnectionAcquisitions(
  events: readonly NestedConnectionAcquisitionEvent[] = getNestedConnectionAcquisitions(),
): readonly NestedConnectionSiteSummary[] {
  interface Bucket {
    readonly repositoryClass: string;
    readonly repositoryMethod: string;
    readonly reason: NestedConnectionReason;
    readonly topFrame: string;
    count: number;
    readonly tenantIds: Set<string>;
    readonly testNames: Set<string>;
    readonly sampleStack: readonly string[];
  }
  const buckets = new Map<string, Bucket>();
  for (const ev of events) {
    const topFrame = ev.stack[0] ?? 'unknown';
    const key = `${ev.repositoryClass}::${ev.repositoryMethod}::${ev.reason}::${topFrame}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        repositoryClass: ev.repositoryClass,
        repositoryMethod: ev.repositoryMethod,
        reason: ev.reason,
        topFrame,
        count: 0,
        tenantIds: new Set<string>(),
        testNames: new Set<string>(),
        sampleStack: ev.stack,
      };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    bucket.tenantIds.add(ev.tenantId);
    if (ev.testName) {
      bucket.testNames.add(ev.testName);
    }
  }
  return Array.from(buckets.values())
    .map((b) => ({
      repositoryClass: b.repositoryClass,
      repositoryMethod: b.repositoryMethod,
      reason: b.reason,
      topFrame: b.topFrame,
      count: b.count,
      tenantIds: Array.from(b.tenantIds).sort(),
      testNames: Array.from(b.testNames).sort().slice(0, 20),
      sampleStack: b.sampleStack,
    }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        a.repositoryClass.localeCompare(b.repositoryClass) ||
        a.repositoryMethod.localeCompare(b.repositoryMethod),
    );
}

/**
 * Strips SQL string/dollar/hex/UUID/numeric literals and caps at 80 characters
 * so diagnostic logs never expose row data or literal parameter values.
 */
const SQL_STRING_LITERAL_RE =
  /\$([a-zA-Z_][a-zA-Z0-9_]*|)\$[\s\S]*?(?:\$\1\$|$)|(?<![a-zA-Z0-9_$])[eE]'(?:\\[\s\S]|''|[^'\\])*(?:'|\\?$)|'(?:''|[^'])*(?:'|$)/g;

export function fingerprintSql(rawQuery: string | null | undefined): string {
  if (!rawQuery) {
    return '';
  }
  const scrubbed = rawQuery
    .replace(SQL_STRING_LITERAL_RE, '?')
    .replace(
      /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g,
      '?',
    )
    .replace(/\b0x[0-9a-fA-F]+\b/g, '?')
    .replace(
      /(?<![a-zA-Z0-9_$])(?:\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)\b/g,
      '?',
    )
    .replace(/\s+/g, ' ')
    .trim();
  return scrubbed.slice(0, 80);
}

/**
 * Extracts at most 10 relative `src/` / `core/src/` stack frames without arguments.
 */
export function captureDiagnosticStack(): readonly string[] {
  const stackText = new Error().stack ?? '';
  const frames: string[] = [];
  for (const rawLine of stackText.split(/\r?\n/).slice(1)) {
    const normalized = rawLine.replace(/\\/g, '/').trim();
    const pathMatch = B37_STACK_PATH_RE.exec(normalized);
    if (!pathMatch) {
      continue;
    }
    const relLoc = pathMatch[0];
    if (
      relLoc.startsWith('core/src/tenancy/diagnostics.ts:') ||
      relLoc.startsWith('core/src/tenancy/tenantScopedRepository.ts:')
    ) {
      continue;
    }
    const fnMatch = /^at\s+(?:async\s+)?([^\s(]+)\s+\(/.exec(normalized);
    const label = fnMatch?.[1] ? `${fnMatch[1]} (${relLoc})` : relLoc;
    frames.push(label);
    if (frames.length >= 10) {
      break;
    }
  }
  return frames;
}

export function inferRepositoryMethodFromStack(
  frames: readonly string[],
  fallbackMethod: string,
): string {
  for (const frame of frames) {
    if (
      frame.includes('core/src/tenancy/') &&
      !frame.includes('tenantScopedRepository.ts') &&
      !frame.includes('diagnostics.ts')
    ) {
      const fnMatch = /^([^\s(]+)\s+\(/.exec(frame);
      if (fnMatch?.[1]) {
        const parts = fnMatch[1].split('.');
        return parts[parts.length - 1] || fallbackMethod;
      }
    }
  }
  return fallbackMethod;
}

function toFiniteNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function toFiniteNumberOrZero(value: unknown): number {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

export async function captureStallDiagnosticSnapshot(context: {
  readonly file: string;
  readonly testName: string;
  readonly elapsedMs: number;
}): Promise<StallDiagnosticSnapshot> {
  const pools = collectAllPoolDiagnosticsSnapshots();
  const pgActivity: PgActivityDiagnosticRow[] = [];
  const pgLockPairs: PgLockPairDiagnosticRow[] = [];
  const pgBouncerPools: PgBouncerPoolDiagnosticRow[] = [];
  let postgresSnapshot: string | undefined;
  let pgError: string | undefined;
  let pgBouncerError: string | undefined;

  if (typeof window === 'undefined' && typeof process !== 'undefined') {
    const adminUser = process.env.PLATFORM_POSTGRES_ADMIN_USER?.trim() ?? '';
    const adminPassword = process.env.PLATFORM_POSTGRES_ADMIN_PASSWORD ?? '';
    if (!adminUser || !adminPassword) {
      postgresSnapshot = 'skipped (no admin credentials)';
    } else {
      const pg = await loadPgModule().catch((err: unknown) => {
        pgError = err instanceof Error ? err.message : 'Failed to load pg module';
        return null;
      });

      if (pg) {
        const migrateHost =
          process.env.PLATFORM_POSTGRES_MIGRATE_HOST?.trim() ||
          process.env.PLATFORM_POSTGRES_HOST?.trim() ||
          '127.0.0.1';
        const migratePort = Number(
          process.env.PLATFORM_POSTGRES_MIGRATE_PORT || 5432,
        );
        const runtimeHost =
          process.env.PLATFORM_POSTGRES_HOST?.trim() || migrateHost;
        const runtimePort = Number(
          process.env.PLATFORM_POSTGRES_PORT || migratePort,
        );

        let pgClient: PgTypes.Client | null = null;
      try {
        pgClient = new pg.Client({
          host: migrateHost,
          port: migratePort,
          database: 'postgres',
          user: adminUser,
          password: adminPassword,
          ssl: false,
          connectionTimeoutMillis: 3_000,
          query_timeout: 3_000,
          statement_timeout: 3_000,
        });
        await pgClient.connect();

        const activityRes = await pgClient.query<{
          pid: number;
          datname: string | null;
          usename: string | null;
          state: string | null;
          wait_event_type: string | null;
          wait_event: string | null;
          xact_age_sec: unknown;
          query_age_sec: unknown;
          query: string | null;
        }>(`
          SELECT
            pid,
            datname,
            usename,
            state,
            wait_event_type,
            wait_event,
            ROUND(EXTRACT(EPOCH FROM (clock_timestamp() - xact_start))::numeric, 3) AS xact_age_sec,
            ROUND(EXTRACT(EPOCH FROM (clock_timestamp() - query_start))::numeric, 3) AS query_age_sec,
            query
          FROM pg_stat_activity
          WHERE pid <> pg_backend_pid()
            AND datname IS NOT NULL
            AND (datname LIKE 'pg_tenant_%' OR state IS DISTINCT FROM 'idle')
          ORDER BY xact_start ASC NULLS LAST, pid ASC
          LIMIT 50
        `);
        for (const r of activityRes.rows) {
          pgActivity.push({
            pid: Number(r.pid),
            databaseName: r.datname ?? '',
            username: r.usename ?? '',
            state: r.state ?? 'unknown',
            waitEventType: r.wait_event_type ?? null,
            waitEvent: r.wait_event ?? null,
            xactAgeSec: toFiniteNumberOrNull(r.xact_age_sec),
            queryAgeSec: toFiniteNumberOrNull(r.query_age_sec),
            queryFingerprint: fingerprintSql(r.query),
          });
        }

        const lockRes = await pgClient.query<{
          blocked_pid: number;
          blocking_pid: number;
          database_name: string | null;
          blocked_state: string | null;
          blocked_wait_event_type: string | null;
          blocked_wait_event: string | null;
          blocked_xact_age_sec: unknown;
          blocked_query: string | null;
          blocking_state: string | null;
          blocking_wait_event_type: string | null;
          blocking_wait_event: string | null;
          blocking_xact_age_sec: unknown;
          blocking_query: string | null;
          lock_type: string | null;
          lock_mode: string | null;
          lock_target: string | null;
        }>(`
          SELECT
            blocked.pid AS blocked_pid,
            blocker.pid AS blocking_pid,
            blocked.datname AS database_name,
            blocked.state AS blocked_state,
            blocked.wait_event_type AS blocked_wait_event_type,
            blocked.wait_event AS blocked_wait_event,
            ROUND(EXTRACT(EPOCH FROM (clock_timestamp() - blocked.xact_start))::numeric, 3) AS blocked_xact_age_sec,
            blocked.query AS blocked_query,
            blocker.state AS blocking_state,
            blocker.wait_event_type AS blocking_wait_event_type,
            blocker.wait_event AS blocking_wait_event,
            ROUND(EXTRACT(EPOCH FROM (clock_timestamp() - blocker.xact_start))::numeric, 3) AS blocking_xact_age_sec,
            blocker.query AS blocking_query,
            l.locktype AS lock_type,
            l.mode AS lock_mode,
            COALESCE(l.relation::text, l.virtualxid, l.transactionid::text, '') AS lock_target
          FROM pg_stat_activity blocked
          CROSS JOIN LATERAL unnest(pg_blocking_pids(blocked.pid)) AS blocker_pid
          JOIN pg_stat_activity blocker ON blocker.pid = blocker_pid
          LEFT JOIN pg_locks l ON l.pid = blocked.pid AND NOT l.granted
          WHERE blocked.pid <> pg_backend_pid()
          LIMIT 50
        `);
        for (const r of lockRes.rows) {
          pgLockPairs.push({
            blockedPid: Number(r.blocked_pid),
            blockingPid: Number(r.blocking_pid),
            databaseName: r.database_name ?? '',
            blockedState: r.blocked_state ?? 'unknown',
            blockedWaitEventType: r.blocked_wait_event_type ?? null,
            blockedWaitEvent: r.blocked_wait_event ?? null,
            blockedXactAgeSec: toFiniteNumberOrNull(r.blocked_xact_age_sec),
            blockedQueryFingerprint: fingerprintSql(r.blocked_query),
            blockingState: r.blocking_state ?? 'unknown',
            blockingWaitEventType: r.blocking_wait_event_type ?? null,
            blockingWaitEvent: r.blocking_wait_event ?? null,
            blockingXactAgeSec: toFiniteNumberOrNull(r.blocking_xact_age_sec),
            blockingQueryFingerprint: fingerprintSql(r.blocking_query),
            lockType: r.lock_type ?? 'unknown',
            lockMode: r.lock_mode ?? 'unknown',
            lockTarget: r.lock_target ?? '',
          });
        }
      } catch (err) {
        pgError = err instanceof Error ? err.message : 'Postgres snapshot failed';
      } finally {
        await pgClient?.end().catch(() => {});
      }

      if (runtimePort !== migratePort) {
        let pgbClient: PgTypes.Client | null = null;
        try {
          pgbClient = new pg.Client({
            host: runtimeHost,
            port: runtimePort,
            database: 'pgbouncer',
            user: adminUser,
            password: adminPassword,
            ssl: false,
            connectionTimeoutMillis: 2_000,
            query_timeout: 2_000,
          });
          await pgbClient.connect();
          const poolsRes = await pgbClient.query<Record<string, unknown>>('SHOW POOLS');
          for (const row of poolsRes.rows) {
            pgBouncerPools.push({
              database: String(row.database ?? ''),
              user: String(row.user ?? ''),
              clActive: toFiniteNumberOrZero(row.cl_active),
              clWaiting: toFiniteNumberOrZero(row.cl_waiting),
              svActive: toFiniteNumberOrZero(row.sv_active),
              svIdle: toFiniteNumberOrZero(row.sv_idle),
              svUsed: toFiniteNumberOrZero(row.sv_used),
              maxWaitSec: toFiniteNumberOrZero(row.maxwait),
              poolMode: String(row.pool_mode ?? ''),
            });
          }
          } catch (err) {
            pgBouncerError =
              err instanceof Error ? err.message : 'PgBouncer snapshot failed';
          } finally {
            await pgbClient?.end().catch(() => {});
          }
        }
      }
    }
  }

  return {
    timestamp: new Date().toISOString(),
    file: context.file,
    testName: context.testName,
    elapsedMs: context.elapsedMs,
    ...(postgresSnapshot ? { postgresSnapshot } : {}),
    pools,
    pgActivity,
    pgLockPairs,
    ...(pgError ? { pgError } : {}),
    pgBouncerPools,
    ...(pgBouncerError ? { pgBouncerError } : {}),
  };
}
