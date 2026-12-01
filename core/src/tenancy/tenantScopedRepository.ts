/**
 * Base Tenant-Scoped PostgreSQL Repository (`core/src/tenancy/tenantScopedRepository.ts`).
 *
 * Enforces ADR 0028 §§2–4 & Platform Architecture Standard §8 (`R401`, `R402`, `R403`):
 * 1. NO non-transactional `withTenantConnection` and NO session-level `SET ROLE` / `RESET ROLE` (`R401`).
 * 2. Every read (`withTenantReadTransaction` -> `BEGIN READ ONLY`) and write (`withTenantTransaction` -> `BEGIN`)
 *    executes inside an explicit PostgreSQL transaction whose very first statements are:
 *      - `SET LOCAL ROLE "<role_tenant_slug_env>"`
 *      - `SET LOCAL statement_timeout = '15000ms'`
 *    Because `SET LOCAL ROLE` automatically reverts on `COMMIT` / `ROLLBACK`, PgBouncer `transaction`
 *    pooling is deterministic and never leaks roles across pooled server connections.
 * 3. Verifies on first use that the tenant database's `tenant_schema_migrations` has reached
 *    `CORE_REQUIRED_SCHEMA_VERSION`, refusing immediately with `TENANT_SCHEMA_NOT_READY` otherwise (`R403`).
 * 4. Enforces a row-level second check (`assertRowTenant`) and strips SQL text/parameters from errors.
 */

import type { TenantContext } from '../api/index';
import {
  captureDiagnosticStack,
  getDiagnosticTestContext,
  inferRepositoryMethodFromStack,
  isNestedTxDiagnosticsEnabled,
  recordNestedConnectionAcquisition,
  type NestedConnectionReason,
} from './diagnostics';
import {
  assertValidPostgresTenantContext,
  getGlobalTenantPostgresPoolManager,
  quotePgIdentifier,
  sanitizePostgresError,
  type TenantPostgresPoolManager,
} from './postgresPoolManager';

export const CORE_REQUIRED_SCHEMA_VERSION = '0031';

export interface TenantQueryResult<TRow = Record<string, unknown>> {
  readonly rows: TRow[];
  readonly rowCount: number;
}

export interface TenantSqlClient {
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<TenantQueryResult<TRow>>;
  withSavepoint?<R>(name: string, fn: () => Promise<R>): Promise<R>;
}

interface ActiveTenantTransactionScope {
  readonly poolManager: TenantPostgresPoolManager;
  readonly tenantId: string;
  readonly databaseName: string;
  readonly readOnly: boolean;
  readonly tx: TenantSqlClient;
  closed?: boolean;
}

interface AsyncLocalStorageLike<T> {
  getStore(): T | undefined;
  run<R>(store: T, callback: () => R): R;
}

const ACTIVE_TENANT_TX_STORAGE_SYMBOL = Symbol.for(
  'platform.core.activeTenantTxStorage',
);

function getActiveTenantTxStorage(): AsyncLocalStorageLike<ActiveTenantTransactionScope> | null {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[ACTIVE_TENANT_TX_STORAGE_SYMBOL] as
    | AsyncLocalStorageLike<ActiveTenantTransactionScope>
    | null
    | undefined;
  if (existing !== undefined) {
    return existing;
  }
  if (
    typeof window !== 'undefined' ||
    typeof process.getBuiltinModule !== 'function'
  ) {
    g[ACTIVE_TENANT_TX_STORAGE_SYMBOL] = null;
    return null;
  }
  try {
    const asyncHooks = process.getBuiltinModule('node:async_hooks') as
      | typeof import('node:async_hooks')
      | undefined;
    const created = asyncHooks?.AsyncLocalStorage
      ? new asyncHooks.AsyncLocalStorage<ActiveTenantTransactionScope>()
      : null;
    g[ACTIVE_TENANT_TX_STORAGE_SYMBOL] = created;
    return created;
  } catch {
    g[ACTIVE_TENANT_TX_STORAGE_SYMBOL] = null;
    return null;
  }
}

export function getActiveTenantTransactionState(): {
  readonly tenantId: string;
  readonly databaseName: string;
  readonly readOnly: boolean;
} | null {
  const store = getActiveTenantTxStorage()?.getStore();
  if (!store) return null;
  return {
    tenantId: store.tenantId,
    databaseName: store.databaseName,
    readOnly: store.readOnly,
  };
}

export function hasActiveTenantTransaction(ctx: TenantContext): boolean {
  const existingScope = getActiveTenantTxStorage()?.getStore();
  return Boolean(
    existingScope &&
      !existingScope.closed &&
      !existingScope.readOnly &&
      existingScope.tenantId === ctx.tenantId &&
      existingScope.databaseName === ctx.postgresDatabaseName,
  );
}

function createSchemaNotReadyError(params: {
  tenantId: string;
  databaseName: string;
  currentVersion: string | null;
  requiredVersion: string;
  missingVersion?: string;
}): Error & { code: string } {
  const err = new Error(
    params.missingVersion && params.currentVersion
      ? `TENANT_SCHEMA_NOT_READY: Tenant "${params.tenantId}" database "${params.databaseName}" is missing migration "${params.missingVersion}" required by "${params.requiredVersion}".`
      : `TENANT_SCHEMA_NOT_READY: Tenant "${params.tenantId}" database "${params.databaseName}" schema version is "${params.currentVersion ?? 'unmigrated'}", below required "${params.requiredVersion}".`,
  ) as Error & { code: string };
  err.code = 'TENANT_SCHEMA_NOT_READY';
  return err;
}

export function listRequiredSchemaVersions(requiredVersion: string): string[] {
  const required = Number(requiredVersion);
  if (!/^\d{4}$/.test(requiredVersion) || required < 1) {
    throw new Error(
      `TENANCY_SCHEMA_VERSION_INVALID: Required schema version "${requiredVersion}" is not a four-digit catalogue version.`,
    );
  }
  return Array.from({ length: required }, (_, i) =>
    String(i + 1).padStart(4, '0'),
  );
}

export function toIsoString(val: unknown): string {
  if (val instanceof Date) {
    return val.toISOString();
  }
  if (typeof val === 'string') {
    const parsed = new Date(val);
    if (!Number.isNaN(parsed.getTime()) && val.includes(' ')) {
      return parsed.toISOString();
    }
    return val;
  }
  return new Date().toISOString();
}

export function toNullableIsoString(val: unknown): string | null {
  if (val === null || val === undefined) {
    return null;
  }
  return toIsoString(val);
}

export abstract class TenantScopedRepository {
  private readonly explicitPoolManager?: TenantPostgresPoolManager;
  protected readonly requiredSchemaVersion: string;
  protected readonly statementTimeoutMs: number;

  protected get poolManager(): TenantPostgresPoolManager {
    return this.explicitPoolManager ?? getGlobalTenantPostgresPoolManager();
  }

  public constructor(options?: {
    poolManager?: TenantPostgresPoolManager;
    requiredSchemaVersion?: string;
    statementTimeoutMs?: number;
  }) {
    this.explicitPoolManager = options?.poolManager;
    this.requiredSchemaVersion =
      options?.requiredSchemaVersion ?? CORE_REQUIRED_SCHEMA_VERSION;
    this.statementTimeoutMs = options?.statementTimeoutMs ?? 15_000;
  }

  protected assertRowTenant(
    ctx: TenantContext,
    rowTenantId: string | undefined | null,
    entityLabel: string,
  ): void {
    if (!rowTenantId || rowTenantId !== ctx.tenantId) {
      const err = new Error(
        `TENANCY_ISOLATION_ERROR: Cannot write or access ${entityLabel} belonging to tenant "${rowTenantId ?? 'unknown'}" under tenant "${ctx.tenantId}".`,
      ) as Error & { code: string };
      err.code = 'TENANCY_ISOLATION_ERROR';
      throw err;
    }
  }

  public async withTenantReadTransaction<T>(
    ctx: TenantContext,
    fn: (tx: TenantSqlClient) => Promise<T>,
  ): Promise<T> {
    return this.executeTransaction(ctx, true, fn, true);
  }

  public async withTenantTransaction<T>(
    ctx: TenantContext,
    fn: (tx: TenantSqlClient) => Promise<T>,
    options?: { statementTimeoutMs?: number },
  ): Promise<T> {
    return this.executeTransaction(ctx, false, fn, true, options?.statementTimeoutMs);
  }

  public async withAutonomousTenantTransaction<T>(
    ctx: TenantContext,
    fn: (tx: TenantSqlClient) => Promise<T>,
    options?: { statementTimeoutMs?: number },
  ): Promise<T> {
    return this.executeTransaction(ctx, false, fn, false, options?.statementTimeoutMs);
  }

  private async executeTransaction<T>(
    ctx: TenantContext,
    readOnly: boolean,
    fn: (tx: TenantSqlClient) => Promise<T>,
    joinExistingScope = true,
    overrideStatementTimeoutMs?: number,
  ): Promise<T> {
    assertValidPostgresTenantContext(ctx);

    const txStorage = getActiveTenantTxStorage();
    const ambientScope = txStorage?.getStore();
    const existingScope = joinExistingScope ? ambientScope : undefined;
    if (
      existingScope &&
      !existingScope.closed &&
      existingScope.poolManager === this.poolManager &&
      existingScope.tenantId === ctx.tenantId &&
      existingScope.databaseName === ctx.postgresDatabaseName &&
      (readOnly || !existingScope.readOnly)
    ) {
      return fn(existingScope.tx);
    }

    if (
      isNestedTxDiagnosticsEnabled() &&
      ambientScope &&
      !ambientScope.closed &&
      ambientScope.tenantId === ctx.tenantId
    ) {
      const reason: NestedConnectionReason = !joinExistingScope
        ? 'autonomous'
        : ambientScope.poolManager !== this.poolManager
          ? 'different_pool_manager'
          : ambientScope.databaseName !== ctx.postgresDatabaseName
            ? 'different_database'
            : !readOnly && ambientScope.readOnly
              ? 'write_in_read_only_scope'
              : 'other';
      const stack = captureDiagnosticStack();
      const entryMethod = !joinExistingScope
        ? 'withAutonomousTenantTransaction'
        : readOnly
          ? 'withTenantReadTransaction'
          : 'withTenantTransaction';
      const diagCtx = getDiagnosticTestContext();
      recordNestedConnectionAcquisition({
        timestamp: new Date().toISOString(),
        tenantId: ctx.tenantId,
        repositoryClass: this.constructor?.name || 'TenantScopedRepository',
        repositoryMethod: inferRepositoryMethodFromStack(stack, entryMethod),
        reason,
        outerReadOnly: ambientScope.readOnly,
        innerReadOnly: readOnly,
        testFile: diagCtx?.file ?? '',
        testName: diagCtx?.testName ?? '',
        stack,
      });
    }

    const { pool, target } = await this.poolManager.getPoolForTenant(ctx);
    let rawClient;
    try {
      rawClient = await pool.connect();
    } catch (connectErr) {
      throw sanitizePostgresError(connectErr, 'pool.connect');
    }

    let inTransaction = false;
    let fnThrew = false;
    let queryQueue: Promise<unknown> = Promise.resolve();
    let queuedQueryError: Error | null = null;
    try {
      await rawClient.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      inTransaction = true;

      const quotedRole = quotePgIdentifier(target.tenantRoleName);
      await rawClient.query(`SET LOCAL ROLE ${quotedRole}`);
      const effectiveTimeoutMs = Math.max(
        50,
        Math.floor(overrideStatementTimeoutMs ?? this.statementTimeoutMs),
      );
      await rawClient.query(
        `SET LOCAL statement_timeout = '${effectiveTimeoutMs}ms'`,
      );

      if (
        !this.poolManager.isTenantSchemaReady(
          target.databaseName,
          this.requiredSchemaVersion,
        )
      ) {
        let versionRows: Array<{ version: string }> = [];
        try {
          const res = await rawClient.query<{ version: string }>(
            'SELECT version FROM public.tenant_schema_migrations WHERE tenant_id = $1',
            [ctx.tenantId],
          );
          versionRows = res.rows;
        } catch (migCheckErr) {
          const pgCode = (migCheckErr as { code?: string })?.code;
          if (pgCode === '42P01') {
            await rawClient.query('ROLLBACK');
            inTransaction = false;
            throw createSchemaNotReadyError({
              tenantId: ctx.tenantId,
              databaseName: target.databaseName,
              currentVersion: null,
              requiredVersion: this.requiredSchemaVersion,
            });
          }
          throw migCheckErr;
        }

        const appliedVersions = new Set(versionRows.map((r) => r.version));
        const maxVersion =
          [...appliedVersions].sort().at(-1) ?? null;
        // R437: every catalogue version up to the required one must be applied, not only the
        // highest. Catalogue versions are contiguous four-digit numbers (validated in tests).
        const missingVersion = listRequiredSchemaVersions(
          this.requiredSchemaVersion,
        ).find((v) => !appliedVersions.has(v));
        if (!maxVersion || missingVersion) {
          await rawClient.query('ROLLBACK');
          inTransaction = false;
          throw createSchemaNotReadyError({
            tenantId: ctx.tenantId,
            databaseName: target.databaseName,
            currentVersion: maxVersion,
            requiredVersion: this.requiredSchemaVersion,
            ...(missingVersion && maxVersion !== null && maxVersion >= this.requiredSchemaVersion
              ? { missingVersion }
              : {}),
          });
        }
        this.poolManager.markTenantSchemaReady(
          target.databaseName,
          this.requiredSchemaVersion,
        );
      }

      const buildAbortedTransactionError = (causeError: Error): Error & { code: string } => {
        // PostgreSQL marks the transaction aborted as soon as any statement fails; this latched
        // `queuedQueryError` flag cannot be cleared by caller `try/catch` or `ROLLBACK TO SAVEPOINT`.
        // Wrap as `TENANCY_TRANSACTION_ABORTED` with the original sanitised error (and SQLSTATE) in
        // `cause` so callers such as `TenantJobRunRepository` do not mistake a swallowed `23505`
        // error inside job work for `already_succeeded_today` (including when later queries run).
        const abortErr = new Error(
          `TENANCY_TRANSACTION_ABORTED: Transaction aborted because an earlier query failed (${causeError.message}).`,
          { cause: causeError },
        ) as Error & { code: string };
        abortErr.code = 'TENANCY_TRANSACTION_ABORTED';
        return abortErr;
      };

      const wrappedTx: TenantSqlClient = {
        query: <TRow = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ): Promise<TenantQueryResult<TRow>> => {
          const runQuery = async (): Promise<TenantQueryResult<TRow>> => {
            const priorError = queuedQueryError as Error | null;
            if (priorError) {
              throw buildAbortedTransactionError(priorError);
            }
            try {
              const res = await rawClient.query(
                sql,
                params ? [...params] : undefined,
              );
              return {
                rows: res.rows as TRow[],
                rowCount: res.rowCount ?? res.rows.length,
              };
            } catch (queryErr) {
              if ((queryErr as { code?: string })?.code === '42P01') {
                // A missing relation means the schema changed under us (R437): re-check next time.
                this.poolManager.invalidateSchemaReadiness(target.databaseName);
              }
              const sanitizedErr = sanitizePostgresError(queryErr, 'query');
              if (!queuedQueryError) {
                queuedQueryError = sanitizedErr;
              }
              throw sanitizedErr;
            }
          };
          const next = queryQueue.then(runQuery, runQuery);
          queryQueue = next.then(
            () => undefined,
            () => undefined,
          );
          return next;
        },
        withSavepoint: async <R>(
          name: string,
          fn: () => Promise<R>,
        ): Promise<R> => {
          if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,60}$/.test(name)) {
            throw new Error(
              `TENANCY_INVALID_SAVEPOINT_NAME: Invalid savepoint identifier "${name}".`,
            );
          }
          await wrappedTx.query(`SAVEPOINT ${name}`);
          try {
            const result = await fn();
            if (queuedQueryError) {
              throw buildAbortedTransactionError(queuedQueryError);
            }
            await wrappedTx.query(`RELEASE SAVEPOINT ${name}`);
            return result;
          } catch (spErr) {
            const recover = async (): Promise<void> => {
              await rawClient.query(`ROLLBACK TO SAVEPOINT ${name}`);
              await rawClient.query(`RELEASE SAVEPOINT ${name}`);
              queuedQueryError = null;
            };
            const recovery = queryQueue.then(recover, recover);
            queryQueue = recovery.then(
              () => undefined,
              () => undefined,
            );
            try {
              await recovery;
            } catch (rollbackErr) {
              const sanitizedRollbackErr = sanitizePostgresError(
                rollbackErr,
                'savepoint_rollback',
              );
              if (!queuedQueryError) {
                queuedQueryError = sanitizedRollbackErr;
              }
              throw sanitizedRollbackErr;
            }
            throw spErr;
          }
        },
      };

      const scope: ActiveTenantTransactionScope = {
        poolManager: this.poolManager,
        tenantId: ctx.tenantId,
        databaseName: ctx.postgresDatabaseName,
        readOnly,
        tx: wrappedTx,
      };
      let result: T;
      try {
        result = txStorage
          ? await txStorage.run(scope, () => fn(wrappedTx))
          : await fn(wrappedTx);
      } catch (fnErr) {
        fnThrew = true;
        throw fnErr;
      } finally {
        scope.closed = true;
      }

      await queryQueue.catch(() => undefined);
      const latchedQueryError = queuedQueryError as Error | null;
      if (latchedQueryError) {
        throw buildAbortedTransactionError(latchedQueryError);
      }
      const commitRes = await rawClient.query('COMMIT');
      inTransaction = false;
      if (commitRes.command !== 'COMMIT') {
        await rawClient.query('ROLLBACK').catch(() => {});
        const abortErr = new Error(
          `TENANCY_TRANSACTION_ABORTED: PostgreSQL answered COMMIT with "${commitRes.command ?? 'UNKNOWN'}" instead of COMMIT.`,
        ) as Error & { code: string };
        abortErr.code = 'TENANCY_TRANSACTION_ABORTED';
        throw abortErr;
      }
      return result;
    } catch (err) {
      if (inTransaction) {
        await queryQueue.catch(() => undefined);
        await rawClient.query('ROLLBACK').catch(() => {});
      }
      const errCode = (err as { code?: unknown })?.code;
      if (
        fnThrew &&
        !(typeof errCode === 'string' && /^[0-9A-Z]{5}$/.test(errCode))
      ) {
        throw err;
      }
      throw sanitizePostgresError(err, 'transaction');
    } finally {
      rawClient.release();
    }
  }
}

/**
 * Verifies live PostgreSQL connectivity and that all required per-tenant schema
 * migrations are applied (`public.tenant_schema_migrations`, R580).
 * Reads no client/matter business rows.
 */
export async function probeTenantDatabaseReadiness(
  ctx: TenantContext,
  options?: { requiredSchemaVersion?: string },
): Promise<void> {
  const requiredVersion =
    options?.requiredSchemaVersion ?? CORE_REQUIRED_SCHEMA_VERSION;
  const repo = new (class extends TenantScopedRepository {})({
    requiredSchemaVersion: requiredVersion,
    statementTimeoutMs: 5_000,
  });
  await repo.withTenantReadTransaction(ctx, async (tx) => {
    const res = await tx.query<{ version: string }>(
      'SELECT version FROM public.tenant_schema_migrations ORDER BY version ASC',
    );
    const applied = new Set(res.rows.map((r) => r.version));
    const missing = listRequiredSchemaVersions(requiredVersion).find(
      (v) => !applied.has(v),
    );
    if (missing) {
      throw new Error(
        `TENANT_SCHEMA_NOT_READY: Missing required schema migration ${missing}.`,
      );
    }
  });
}
