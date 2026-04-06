/**
 * SQLite datasets.db → PostgreSQL 데이터 복사 (스키마는 schema.postgres.sql 선적용 권장).
 *
 * 사용:
 *   SQLITE_PATH=./data/datasets.db DATABASE_URL=postgresql://... npx tsx scripts/sqlite-to-pg-migrate.ts
 *
 * 옵션(환경변수):
 *   APPLY_SCHEMA=1       — schema.postgres.sql 을 클라이언트로 실행(세미콜론 분할). psql 없이 가능.
 *   TRUNCATE_FIRST=1       — 복사 전 public 테이블 비우기(주의: 해당 DB 데이터 삭제)
 *   BATCH_SIZE=200        — INSERT 배치 행 수
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SCHEMA_PATH = path.join(ROOT, 'migrations', 'schema.postgres.sql');

const BATCH_SIZE = Math.max(10, Math.min(2000, Number(process.env.BATCH_SIZE || 200)));

function arg(name: string): string | undefined {
  const p = process.argv.find((a) => a.startsWith(`--${name}=`));
  return p ? p.slice(name.length + 3) : undefined;
}

function getSqlitePath(): string {
  return (
    arg('sqlite') ||
    process.env.SQLITE_PATH?.trim() ||
    path.join(ROOT, 'data', 'datasets.db')
  );
}

function getDatabaseUrl(): string {
  const u = process.env.DATABASE_URL?.trim();
  if (!u) throw new Error('DATABASE_URL 이 필요합니다.');
  return u;
}

/** SQLite 행에서 camelCase / 소문자 키 모두 허용 */
function col(row: Record<string, unknown>, ...names: string[]): unknown {
  for (const n of names) {
    if (n in row) return row[n];
    const low = n.toLowerCase();
    for (const k of Object.keys(row)) {
      if (k.toLowerCase() === low) return row[k];
    }
  }
  return null;
}

function isSqliteCorrupt(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === 'SQLITE_CORRUPT';
}

function isSqliteNoSuchTable(e: unknown): boolean {
  return e instanceof Error && /no such table/i.test(e.message);
}

/** SQLite 손상이면 로그만 남기고 진행. 그 외(예: PG INSERT 실패)는 그대로 throw */
function handleSqliteTableCopyError(table: string, e: unknown): void {
  if (isSqliteCorrupt(e)) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(
      `[SQLITE_CORRUPT] "${table}" 복사 건너뜀 — SQLite 파일 손상(다른 테이블·스키마 참조)일 수 있습니다. (${msg})`
    );
    return;
  }
  throw e;
}

function stripSqlComments(sql: string): string {
  return sql
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (t.startsWith('--')) return '';
      return line;
    })
    .join('\n');
}

function splitSqlStatements(sql: string): string[] {
  const cleaned = stripSqlComments(sql);
  const parts = cleaned.split(/;\s*\n/);
  return parts.map((s) => s.trim()).filter((s) => s.length > 0 && !/^BEGIN\s*$/i.test(s) && !/^COMMIT\s*$/i.test(s));
}

async function applySchema(pool: pg.Pool): Promise<void> {
  const raw = fs.readFileSync(SCHEMA_PATH, 'utf-8');
  const stmts = splitSqlStatements(raw);
  const client = await pool.connect();
  try {
    for (const st of stmts) {
      await client.query(st + (st.endsWith(';') ? '' : ';'));
    }
  } finally {
    client.release();
  }
}

const TRUNCATE_ORDER = [
  'deleted_tasks',
  'task_issues',
  'vacations',
  'vlm_logs',
  'logs',
  'vlm_tasks',
  'tasks',
  'folder_metadata'
];

async function truncateTables(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    const list = TRUNCATE_ORDER.map((t) => `"${t}"`).join(', ');
    await client.query(`TRUNCATE TABLE ${list}`);
  } finally {
    client.release();
  }
}

async function insertBatches(
  pool: pg.Pool,
  table: string,
  pgColumnsQuoted: string[],
  rows: unknown[][]
): Promise<number> {
  if (rows.length === 0) return 0;
  const colList = pgColumnsQuoted.join(', ');
  const client = await pool.connect();
  let inserted = 0;
  try {
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
      const chunk = rows.slice(i, i + BATCH_SIZE);
      const placeholders: string[] = [];
      const values: unknown[] = [];
      let p = 1;
      for (const row of chunk) {
        placeholders.push(`(${row.map(() => `$${p++}`).join(', ')})`);
        values.push(...row);
      }
      const sql = `INSERT INTO ${table} (${colList}) VALUES ${placeholders.join(', ')}`;
      await client.query(sql, values);
      inserted += chunk.length;
    }
  } finally {
    client.release();
  }
  return inserted;
}

async function main(): Promise<void> {
  const sqlitePath = path.resolve(getSqlitePath());
  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`SQLite 파일 없음: ${sqlitePath}`);
  }
  const databaseUrl = getDatabaseUrl();
  const applySchemaFlag =
    process.env.APPLY_SCHEMA === '1' || arg('apply-schema') === '1' || process.argv.includes('--apply-schema');
  const truncateFirst =
    process.env.TRUNCATE_FIRST === '1' || arg('truncate') === '1' || process.argv.includes('--truncate');
  const schemaOnly =
    process.env.SCHEMA_ONLY === '1' || arg('schema-only') === '1' || process.argv.includes('--schema-only');

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });

  try {
    if (applySchemaFlag || schemaOnly) {
      console.log('Applying schema from', SCHEMA_PATH);
      await applySchema(pool);
      console.log('Schema applied.');
    }
    if (schemaOnly) {
      // pool.end()는 아래 try/finally에서 한 번만 호출 (여기서 end 하면 finally에서 중복 호출됨)
      return;
    }

    const sqlite = new Database(sqlitePath, { readonly: true, fileMustExist: true });
    try {
      if (truncateFirst) {
        console.log('TRUNCATE_FIRST: emptying tables...');
        await truncateTables(pool);
      }

      let fmCount = 0;
      try {
        const fmRows = sqlite.prepare('SELECT * FROM folder_metadata').all() as Record<string, unknown>[];
        const fmData = fmRows.map((r) => [
          col(r, 'folder'),
          col(r, 'assignedWorker'),
          col(r, 'tags'),
          col(r, 'memo'),
          col(r, 'lastUpdated')
        ]);
        fmCount = await insertBatches(
          pool,
          'folder_metadata',
          ['folder', '"assignedWorker"', 'tags', 'memo', '"lastUpdated"'],
          fmData
        );
      } catch (e) {
        if (isSqliteCorrupt(e)) handleSqliteTableCopyError('folder_metadata', e);
        else if (!isSqliteNoSuchTable(e)) throw e;
      }
      console.log(`folder_metadata: ${fmCount} rows`);

      let tasksInserted = 0;
      try {
        const tasksRows = sqlite.prepare('SELECT * FROM tasks').all() as Record<string, unknown>[];
        const tasksData = tasksRows.map((r) => [
          col(r, 'id'),
          col(r, 'name'),
          col(r, 'folder'),
          col(r, 'imageUrl'),
          col(r, 'txtPath'),
          col(r, 'assignedWorker'),
          col(r, 'status'),
          col(r, 'reviewerNotes'),
          col(r, 'isModified'),
          col(r, 'lastUpdated'),
          col(r, 'sourceType'),
          col(r, 'sourceRefId'),
          col(r, 'sourceFile'),
          col(r, 'sourceData')
        ]);
        tasksInserted = await insertBatches(
          pool,
          'tasks',
          [
            'id',
            'name',
            'folder',
            '"imageUrl"',
            '"txtPath"',
            '"assignedWorker"',
            'status',
            '"reviewerNotes"',
            '"isModified"',
            '"lastUpdated"',
            '"sourceType"',
            '"sourceRefId"',
            '"sourceFile"',
            '"sourceData"'
          ],
          tasksData
        );
      } catch (e) {
        handleSqliteTableCopyError('tasks', e);
      }
      console.log(`tasks: ${tasksInserted} rows`);

      let vlmCount = 0;
      try {
        const vlmRows = sqlite.prepare('SELECT * FROM vlm_tasks').all() as Record<string, unknown>[];
        const vlmData = vlmRows.map((r) => [
          col(r, 'id'),
          col(r, 'name'),
          col(r, 'folder'),
          col(r, 'imageUrl'),
          col(r, 'txtPath'),
          col(r, 'assignedWorker'),
          col(r, 'status'),
          col(r, 'reviewerNotes'),
          col(r, 'isModified'),
          col(r, 'lastUpdated'),
          col(r, 'sourceType'),
          col(r, 'sourceRefId'),
          col(r, 'sourceFile'),
          col(r, 'sourceData')
        ]);
        vlmCount = await insertBatches(
          pool,
          'vlm_tasks',
          [
            'id',
            'name',
            'folder',
            '"imageUrl"',
            '"txtPath"',
            '"assignedWorker"',
            'status',
            '"reviewerNotes"',
            '"isModified"',
            '"lastUpdated"',
            '"sourceType"',
            '"sourceRefId"',
            '"sourceFile"',
            '"sourceData"'
          ],
          vlmData
        );
      } catch (e) {
        if (isSqliteCorrupt(e)) handleSqliteTableCopyError('vlm_tasks', e);
        else if (!isSqliteNoSuchTable(e)) throw e;
      }
      console.log(`vlm_tasks: ${vlmCount} rows`);

      let logsInserted = 0;
      try {
        const logsRows = sqlite.prepare('SELECT * FROM logs').all() as Record<string, unknown>[];
        const logsData = logsRows.map((r) => [
          col(r, 'id'),
          col(r, 'taskId'),
          col(r, 'userId'),
          col(r, 'role'),
          col(r, 'folder'),
          col(r, 'action'),
          col(r, 'timestamp'),
          col(r, 'durationSeconds'),
          col(r, 'isModified'),
          col(r, 'stats'),
          col(r, 'sourceType')
        ]);
        logsInserted = await insertBatches(
          pool,
          'logs',
          [
            'id',
            '"taskId"',
            '"userId"',
            'role',
            'folder',
            'action',
            '"timestamp"',
            '"durationSeconds"',
            '"isModified"',
            'stats',
            '"sourceType"'
          ],
          logsData
        );
      } catch (e) {
        handleSqliteTableCopyError('logs', e);
      }
      console.log(`logs: ${logsInserted} rows`);

      let vlmLogsCount = 0;
      try {
        const vl = sqlite.prepare('SELECT * FROM vlm_logs').all() as Record<string, unknown>[];
        const vlData = vl.map((r) => [
          col(r, 'id'),
          col(r, 'taskId'),
          col(r, 'userId'),
          col(r, 'role'),
          col(r, 'folder'),
          col(r, 'action'),
          col(r, 'timestamp'),
          col(r, 'durationSeconds'),
          col(r, 'isModified'),
          col(r, 'stats'),
          col(r, 'sourceType')
        ]);
        vlmLogsCount = await insertBatches(
          pool,
          'vlm_logs',
          [
            'id',
            '"taskId"',
            '"userId"',
            'role',
            'folder',
            'action',
            '"timestamp"',
            '"durationSeconds"',
            '"isModified"',
            'stats',
            '"sourceType"'
          ],
          vlData
        );
      } catch (e) {
        if (isSqliteCorrupt(e)) handleSqliteTableCopyError('vlm_logs', e);
        else if (!isSqliteNoSuchTable(e)) throw e;
      }
      console.log(`vlm_logs: ${vlmLogsCount} rows`);

      let issuesCount = 0;
      try {
        const ir = sqlite.prepare('SELECT * FROM task_issues').all() as Record<string, unknown>[];
        const idata = ir.map((r) => [
          col(r, 'id'),
          col(r, 'taskId'),
          col(r, 'folder'),
          col(r, 'imageUrl'),
          col(r, 'type'),
          col(r, 'reasonCode'),
          col(r, 'comment'),
          col(r, 'status'),
          col(r, 'createdBy'),
          col(r, 'createdAt'),
          col(r, 'resolvedBy'),
          col(r, 'resolvedAt'),
          col(r, 'resolutionNote')
        ]);
        issuesCount = await insertBatches(
          pool,
          'task_issues',
          [
            'id',
            '"taskId"',
            'folder',
            '"imageUrl"',
            'type',
            '"reasonCode"',
            'comment',
            'status',
            '"createdBy"',
            '"createdAt"',
            '"resolvedBy"',
            '"resolvedAt"',
            '"resolutionNote"'
          ],
          idata
        );
      } catch (e) {
        if (isSqliteCorrupt(e)) handleSqliteTableCopyError('task_issues', e);
        else if (!isSqliteNoSuchTable(e)) throw e;
      }
      console.log(`task_issues: ${issuesCount} rows`);

      let vacCount = 0;
      try {
        const vacRows = sqlite.prepare('SELECT * FROM vacations').all() as Record<string, unknown>[];
        const vacData = vacRows.map((r) => [
          col(r, 'id'),
          col(r, 'userId'),
          col(r, 'startDate'),
          col(r, 'endDate'),
          col(r, 'days'),
          col(r, 'note'),
          col(r, 'createdAt')
        ]);
        vacCount = await insertBatches(
          pool,
          'vacations',
          ['id', '"userId"', '"startDate"', '"endDate"', 'days', 'note', '"createdAt"'],
          vacData
        );
      } catch (e) {
        if (isSqliteCorrupt(e)) handleSqliteTableCopyError('vacations', e);
        else if (!isSqliteNoSuchTable(e)) throw e;
      }
      console.log(`vacations: ${vacCount} rows`);

      let delCount = 0;
      try {
        const delRows = sqlite.prepare('SELECT * FROM deleted_tasks').all() as Record<string, unknown>[];
        const delData = delRows.map((r) => [col(r, 'id'), col(r, 'sourceType'), col(r, 'timestamp')]);
        delCount = await insertBatches(pool, 'deleted_tasks', ['id', '"sourceType"', '"timestamp"'], delData);
      } catch (e) {
        if (isSqliteCorrupt(e)) handleSqliteTableCopyError('deleted_tasks', e);
        else if (!isSqliteNoSuchTable(e)) throw e;
      }
      console.log(`deleted_tasks: ${delCount} rows`);
    } finally {
      sqlite.close();
    }

    console.log('Done. Verify with: GET /api/v1/db/stats (DB_BACKEND=postgres)');
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
