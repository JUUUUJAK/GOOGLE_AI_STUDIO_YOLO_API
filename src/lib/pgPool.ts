import pg, { type PoolClient } from 'pg';
import { assertPostgresConfigured } from './databaseMode.js';
import { sqliteDialectToPg, sqliteParamsToPg } from './sqlPlaceholders.js';

let writePool: pg.Pool | null = null;
let readPool: pg.Pool | null = null;

function poolMax(): number {
  const n = Number(process.env.PG_POOL_MAX || 20);
  return Number.isFinite(n) && n > 0 ? n : 20;
}

/** 풀에서 클라이언트 대기·TCP 연결 상한(ms). 0이면 node-pg 기본(무한 대기 가능) */
function poolConnectionTimeoutMillis(): number {
  return parseEnvMs('PG_POOL_CONNECTION_TIMEOUT_MS', 120000);
}

function parseEnvMs(envKey: string, defaultMs: number): number {
  const raw = process.env[envKey];
  if (raw == null || String(raw).trim() === '') return defaultMs;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return defaultMs;
  return Math.floor(n);
}

/**
 * libpq startup `options`: 각 `-c name=value`. 값은 ms(정수).
 * - lock_timeout: 락 대기 상한(0이면 설정 안 함 → 무한 대기 가능)
 * - statement_timeout: 실행 상한
 * - idle_in_transaction_session_timeout: 트랜잭션 내 idle 상한(0이면 미설정)
 */
function buildPgStartupOptions(): string | undefined {
  const lockMs = parseEnvMs('PG_LOCK_TIMEOUT_MS', 120000);
  const stmtMs = parseEnvMs('PG_STATEMENT_TIMEOUT_MS', 600000);
  const idleTxMs = parseEnvMs('PG_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS', 0);
  const parts: string[] = [];
  if (lockMs > 0) parts.push(`-c lock_timeout=${lockMs}`);
  if (stmtMs > 0) parts.push(`-c statement_timeout=${stmtMs}`);
  if (idleTxMs > 0) parts.push(`-c idle_in_transaction_session_timeout=${idleTxMs}`);
  return parts.length ? parts.join(' ') : undefined;
}

export function getPgWritePool(): pg.Pool {
  assertPostgresConfigured();
  if (writePool) return writePool;
  const opts = buildPgStartupOptions();
  const connTimeout = poolConnectionTimeoutMillis();
  writePool = new pg.Pool({
    connectionString: process.env.DATABASE_URL!.trim(),
    max: poolMax(),
    ...(connTimeout > 0 ? { connectionTimeoutMillis: connTimeout } : {}),
    ...(opts ? { options: opts } : {})
  });
  return writePool;
}

export function getPgReadPool(): pg.Pool {
  assertPostgresConfigured();
  if (readPool) return readPool;
  const readUrl = process.env.DATABASE_READ_URL?.trim() || process.env.DATABASE_URL!.trim();
  const opts = buildPgStartupOptions();
  const connTimeout = poolConnectionTimeoutMillis();
  readPool = new pg.Pool({
    connectionString: readUrl,
    max: poolMax(),
    ...(connTimeout > 0 ? { connectionTimeoutMillis: connTimeout } : {}),
    ...(opts ? { options: opts } : {})
  });
  return readPool;
}

export async function pgReadQuery<T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[]
): Promise<T[]> {
  const dialect = sqliteDialectToPg(sql);
  const { text, values } = sqliteParamsToPg(dialect, params);
  const res = await getPgReadPool().query<T>(text, values);
  return res.rows;
}

export async function pgReadQueryOne<T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[]
): Promise<T | undefined> {
  const rows = await pgReadQuery<T>(sql, params);
  return rows[0];
}

export async function pgWriteQuery<T extends pg.QueryResultRow = pg.QueryResultRow>(
  sql: string,
  params: unknown[]
): Promise<T[]> {
  const dialect = sqliteDialectToPg(sql);
  const { text, values } = sqliteParamsToPg(dialect, params);
  const res = await getPgWritePool().query<T>(text, values);
  return res.rows;
}

export async function pgTableExists(tableName: string, useReadPool = true): Promise<boolean> {
  const pool = useReadPool ? getPgReadPool() : getPgWritePool();
  const r = await pool.query(
    `SELECT 1 AS x FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
    [tableName]
  );
  return (r.rowCount ?? 0) > 0;
}

export async function verifyPgConnection(): Promise<void> {
  await getPgReadPool().query('SELECT 1');
}

export async function withPgWriteClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const pool = getPgWritePool();
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

/** `sqliteDialectToPg` + `?` → `$n` 변환 후 단일 클라이언트에서 실행 */
export type PgMapPriorityExec = (sql: string, params: unknown[]) => Promise<void>;

/** Fastify req.log 등 — 매핑 트랜잭션 단계 추적용 */
export type PgMapTxnLogger = {
  info: (obj: Record<string, unknown>, msg: string) => void;
};

/**
 * 프로젝트/작업자 폴더 매핑 등 — 풀 기본 `lock_timeout`(짧음)과 무관하게 락을 더 오래 기다림.
 * - PG_MAP_LOCK_TIMEOUT_MS: 행 락 대기 상한(ms). **기본 300000(5분)**. 0이면 무제한(응답이 영원히 안 올 수 있음).
 * - PG_MAP_STATEMENT_TIMEOUT_MS: 매핑 트랜잭션 내 실행 상한(ms). 기본 900000(15분). 0이면 비활성.
 *
 * `withPgWriteClient`와 분리: `pool.connect()` 전후 로그로 풀 고갈 vs 락 대기 구분.
 */
export async function withPgWriteMapPriorityTransaction<T>(
  fn: (exec: PgMapPriorityExec) => Promise<T>,
  log?: PgMapTxnLogger
): Promise<T> {
  const pool = getPgWritePool();
  const lockMs = parseEnvMs('PG_MAP_LOCK_TIMEOUT_MS', 300000);
  const stmtMs = parseEnvMs('PG_MAP_STATEMENT_TIMEOUT_MS', 900000);

  log?.info({ phase: 'pool_connect_wait', lockMs, stmtMs }, 'map-priority-txn');
  const client = await pool.connect();
  log?.info({ phase: 'pool_connect_ok' }, 'map-priority-txn');
  try {
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL lock_timeout = ${lockMs}`);
      await client.query(`SET LOCAL statement_timeout = ${stmtMs}`);
      log?.info({ phase: 'after_set_local' }, 'map-priority-txn');

      const exec: PgMapPriorityExec = async (sql, params) => {
        const dialect = sqliteDialectToPg(sql);
        const { text, values } = sqliteParamsToPg(dialect, params);
        await client.query(text, values);
      };

      log?.info({ phase: 'before_user_updates' }, 'map-priority-txn');
      const result = await fn(exec);
      log?.info({ phase: 'before_commit' }, 'map-priority-txn');
      await client.query('COMMIT');
      return result;
    } catch (e) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw e;
    }
  } finally {
    client.release();
    log?.info({ phase: 'client_released' }, 'map-priority-txn');
  }
}
