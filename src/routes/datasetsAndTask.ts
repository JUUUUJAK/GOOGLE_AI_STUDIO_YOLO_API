import type { FastifyInstance } from 'fastify';
import { getReadDb, hasTable } from '../lib/dbConnection.js';
import { isPostgresBackend } from '../lib/databaseMode.js';
import { pgReadQuery, pgReadQueryOne, pgTableExists } from '../lib/pgPool.js';
import type { DatasetsStore } from '../lib/datasetsStore.js';
import {
  applyMappingRulesToTaskRow,
  buildListWhereWithWorkerRules
} from '../lib/mappingRulesApply.js';
import { folderSubtreeMatchSql } from '../lib/sqlLike.js';

const LIST_COLS =
  'id, name, folder, imageUrl, txtPath, assignedWorker, status, reviewerNotes, isModified, lastUpdated, sourceType, sourceRefId, sourceFile';

/** PostgreSQL에서 camelCase 컬럼명을 유지하기 위한 SELECT 목록 */
const LIST_COLS_PG = `id, name, folder, "imageUrl", "txtPath", "assignedWorker", status, "reviewerNotes", "isModified", "lastUpdated", "sourceType", "sourceRefId", "sourceFile"`;

const MAX_LIMIT = 50_000;

/** SQLite: assignedWorker / PG: 스키마는 "assignedWorker" 쌍따옴표 컬럼 */
function buildListWhere(
  workerFilter: string,
  folderFilter: string,
  forPostgres = false
): { clause: string; params: unknown[] } {
  const workerCol = forPostgres ? '"assignedWorker"' : 'assignedWorker';
  const whereArr: string[] = [];
  const whereParams: unknown[] = [];
  if (workerFilter) {
    whereArr.push(`${workerCol} = ?`);
    whereParams.push(workerFilter);
  }
  const sub = folderSubtreeMatchSql(folderFilter, forPostgres);
  if (sub) {
    whereArr.push(sub.sql);
    whereParams.push(...sub.params);
  }
  const clause = whereArr.length > 0 ? `WHERE ${whereArr.join(' AND ')}` : '';
  return { clause, params: whereParams };
}

function pickQuery(q: Record<string, string | string[] | undefined>, k: string): string {
  const v = q[k];
  if (Array.isArray(v)) return v[0] ?? '';
  return v ?? '';
}

/** SELECT * 결과가 소문자 컬럼일 때 UI 호환용 */
function mapPgTaskStarRow(row: Record<string, unknown>): Record<string, unknown> {
  const keyMap: Record<string, string> = {
    imageurl: 'imageUrl',
    txtpath: 'txtPath',
    assignedworker: 'assignedWorker',
    reviewernotes: 'reviewerNotes',
    ismodified: 'isModified',
    lastupdated: 'lastUpdated',
    sourcetype: 'sourceType',
    sourcerefid: 'sourceRefId',
    sourcefile: 'sourceFile',
    sourcedata: 'sourceData'
  };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const nk = keyMap[k.toLowerCase()] ?? k;
    out[nk] = v;
  }
  return out;
}

function listWhereForQuery(
  workerFilter: string,
  folderFilter: string,
  workerFolderMap: Record<string, { workerName: string; updatedAt: number }>,
  forPostgres: boolean
): { clause: string; params: unknown[] } {
  return workerFilter.trim()
    ? buildListWhereWithWorkerRules(workerFilter, folderFilter, workerFolderMap, forPostgres)
    : buildListWhere('', folderFilter, forPostgres);
}

/** 한 번에 조회 허용 ID 상한 (GET 쿼리스트링·POST 본문 공통) */
const MAX_IDS_PER_LOOKUP = 50_000;

async function loadTasksByIdsOrdered(
  store: DatasetsStore,
  dbPath: string,
  idsInput: string[]
): Promise<Record<string, unknown>[]> {
  const ids = [...new Set(idsInput.map((s) => String(s || '').trim()).filter(Boolean))];
  if (ids.length === 0) return [];
  if (ids.length > MAX_IDS_PER_LOOKUP) {
    throw new Error(`Too many ids (max ${MAX_IDS_PER_LOOKUP} per request)`);
  }

  if (isPostgresBackend()) {
    const pmap = store.readProjectMap();
    const projects = store.readProjects();
    const wmap = store.readWorkerFolderMap();
    const applyListRow = (r: Record<string, unknown>) =>
      applyMappingRulesToTaskRow(r, pmap, projects, wmap);
    const useVlm = await pgTableExists('vlm_tasks');
    const ph = ids.map(() => '?').join(',');
    const byId = new Map<string, Record<string, unknown>>();
    const fromTasks = await pgReadQuery<Record<string, unknown>>(
      `SELECT ${LIST_COLS_PG}, NULL::text AS "sourceData" FROM tasks WHERE id IN (${ph})`,
      ids
    );
    for (const r of fromTasks) {
      if (r.id != null) byId.set(String(r.id), r);
    }
    if (useVlm) {
      const fromVlm = await pgReadQuery<Record<string, unknown>>(
        `SELECT ${LIST_COLS_PG}, NULL::text AS "sourceData" FROM vlm_tasks WHERE id IN (${ph})`,
        ids
      );
      for (const r of fromVlm) {
        if (r.id != null) byId.set(String(r.id), r);
      }
    }
    return ids
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((r) => applyListRow(r as Record<string, unknown>));
  }

  const db = getReadDb(dbPath);
  const useVlm = hasTable(db, 'vlm_tasks');
  const pmapSql = store.readProjectMap();
  const projectsSql = store.readProjects();
  const wmapSql = store.readWorkerFolderMap();
  const applyListRowSqlite = (r: Record<string, unknown>) =>
    applyMappingRulesToTaskRow(r, pmapSql, projectsSql, wmapSql);
  const placeholders = ids.map(() => '?').join(',');
  const byId = new Map<string, Record<string, unknown>>();
  const fromTasks = db
    .prepare(`SELECT ${LIST_COLS}, NULL as sourceData FROM tasks WHERE id IN (${placeholders})`)
    .all(...ids) as Record<string, unknown>[];
  for (const r of fromTasks) {
    if (r.id != null) byId.set(String(r.id), r);
  }
  if (useVlm) {
    const fromVlm = db
      .prepare(`SELECT ${LIST_COLS}, NULL as sourceData FROM vlm_tasks WHERE id IN (${placeholders})`)
      .all(...ids) as Record<string, unknown>[];
    for (const r of fromVlm) {
      if (r.id != null) byId.set(String(r.id), r);
    }
  }
  return ids
    .map((id) => byId.get(id))
    .filter(Boolean)
    .map((r) => applyListRowSqlite(r as Record<string, unknown>));
}

/** 레거시 vite.config.ts GET /api/datasets · GET /api/task 와 동일한 동작 */
export function registerDatasetsAndTaskRoutes(app: FastifyInstance, dbPath: string, store: DatasetsStore) {
  app.get('/api/datasets/count', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const workerFilter = pickQuery(q, 'worker');
      const folderFilter = pickQuery(q, 'folder');
      const wmap = store.readWorkerFolderMap();

      if (isPostgresBackend()) {
        const { clause, params } = listWhereForQuery(workerFilter, folderFilter, wmap, true);
        const useVlm = await pgTableExists('vlm_tasks');
        let count: number;
        if (useVlm) {
          const sql = `
          SELECT COUNT(*)::bigint AS c FROM (
            SELECT id FROM tasks ${clause}
            UNION ALL
            SELECT id FROM vlm_tasks ${clause}
          ) sub`;
          const row = await pgReadQueryOne<{ c: string | number }>(sql, [...params, ...params]);
          count = Number(row?.c ?? 0);
        } else {
          const row = await pgReadQueryOne<{ c: string | number }>(
            `SELECT COUNT(*)::bigint AS c FROM tasks ${clause}`,
            params
          );
          count = Number(row?.c ?? 0);
        }
        return reply.type('application/json').send({ count });
      }

      const { clause, params } = listWhereForQuery(workerFilter, folderFilter, wmap, false);
      const db = getReadDb(dbPath);
      const useVlm = hasTable(db, 'vlm_tasks');
      let count: number;
      if (useVlm) {
        const sql = `
          SELECT COUNT(*) AS c FROM (
            SELECT id FROM tasks ${clause}
            UNION ALL
            SELECT id FROM vlm_tasks ${clause}
          )`;
        const row = db.prepare(sql).get(...params, ...params) as { c: number } | undefined;
        count = Number(row?.c ?? 0);
      } else {
        const row = db.prepare(`SELECT COUNT(*) AS c FROM tasks ${clause}`).get(...params) as
          | { c: number }
          | undefined;
        count = Number(row?.c ?? 0);
      }
      return reply.type('application/json').send({ count });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/datasets/folder-metrics', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const folderFilter = pickQuery(q, 'folder');
      if (!folderFilter) {
        return reply.status(400).send({ error: 'folder is required' });
      }
      const workerFilter = pickQuery(q, 'worker');
      const wmap = store.readWorkerFolderMap();

      if (isPostgresBackend()) {
        const { clause, params } = listWhereForQuery(workerFilter, folderFilter, wmap, true);
        const useVlm = await pgTableExists('vlm_tasks');
        const inner = useVlm
          ? `SELECT status, COALESCE("isModified", 0)::int AS im FROM tasks ${clause} UNION ALL SELECT status, COALESCE("isModified", 0)::int AS im FROM vlm_tasks ${clause}`
          : `SELECT status, COALESCE("isModified", 0)::int AS im FROM tasks ${clause}`;
        const sql = `
        SELECT
          COUNT(*)::bigint AS total,
          SUM(CASE WHEN status IN ('SUBMITTED', 'APPROVED') THEN 1 ELSE 0 END)::bigint AS completed,
          SUM(CASE WHEN status = 'APPROVED' THEN 1 ELSE 0 END)::bigint AS approved,
          SUM(CASE WHEN status = 'REJECTED' THEN 1 ELSE 0 END)::bigint AS rejected,
          SUM(CASE WHEN status = 'SUBMITTED' THEN 1 ELSE 0 END)::bigint AS submitted,
          SUM(CASE WHEN status = 'TODO' THEN 1 ELSE 0 END)::bigint AS todo,
          SUM(CASE WHEN status = 'IN_PROGRESS' THEN 1 ELSE 0 END)::bigint AS inProgress,
          SUM(CASE WHEN x.im = 1 THEN 1 ELSE 0 END)::bigint AS modifiedCount
        FROM (${inner}) x`;
        const bind = useVlm ? [...params, ...params] : params;
        const row = await pgReadQueryOne<Record<string, string | number | null>>(sql, bind);
        return reply.type('application/json').send({
          total: Number(row?.total ?? 0),
          completed: Number(row?.completed ?? 0),
          approved: Number(row?.approved ?? 0),
          rejected: Number(row?.rejected ?? 0),
          submitted: Number(row?.submitted ?? 0),
          todo: Number(row?.todo ?? 0),
          inProgress: Number(row?.inProgress ?? 0),
          modifiedCount: Number(row?.modifiedCount ?? 0)
        });
      }

      const { clause, params } = listWhereForQuery(workerFilter, folderFilter, wmap, false);
      const db = getReadDb(dbPath);
      const useVlm = hasTable(db, 'vlm_tasks');
      const inner = useVlm
        ? `SELECT status, isModified FROM tasks ${clause} UNION ALL SELECT status, isModified FROM vlm_tasks ${clause}`
        : `SELECT status, isModified FROM tasks ${clause}`;

      const sql = `
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status IN ('SUBMITTED', 'APPROVED') THEN 1 ELSE 0 END) AS completed,
          SUM(CASE WHEN status = 'APPROVED' THEN 1 ELSE 0 END) AS approved,
          SUM(CASE WHEN status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected,
          SUM(CASE WHEN status = 'SUBMITTED' THEN 1 ELSE 0 END) AS submitted,
          SUM(CASE WHEN status = 'TODO' THEN 1 ELSE 0 END) AS todo,
          SUM(CASE WHEN status = 'IN_PROGRESS' THEN 1 ELSE 0 END) AS inProgress,
          SUM(CASE WHEN COALESCE(isModified, 0) = 1 THEN 1 ELSE 0 END) AS modifiedCount
        FROM (${inner}) x
      `;
      const bind = useVlm ? [...params, ...params] : params;
      const row = db.prepare(sql).get(...bind) as Record<string, unknown> | undefined;
      return reply.type('application/json').send({
        total: Number(row?.total ?? 0),
        completed: Number(row?.completed ?? 0),
        approved: Number(row?.approved ?? 0),
        rejected: Number(row?.rejected ?? 0),
        submitted: Number(row?.submitted ?? 0),
        todo: Number(row?.todo ?? 0),
        inProgress: Number(row?.inProgress ?? 0),
        modifiedCount: Number(row?.modifiedCount ?? 0)
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/datasets/by-ids', async (req, reply) => {
    try {
      const body = req.body as { ids?: unknown };
      const raw = Array.isArray(body?.ids) ? body.ids : [];
      const ids = raw.map((x) => String(x ?? '').trim()).filter(Boolean);
      const tasks = await loadTasksByIdsOrdered(store, dbPath, ids);
      return reply.type('application/json').send(tasks);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('Too many ids')) {
        return reply.status(400).send({ error: msg });
      }
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/datasets', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const idsParam = pickQuery(q, 'ids');

      if (idsParam) {
        const ids = idsParam.split(',').map((s) => s.trim()).filter(Boolean);
        if (ids.length > 0) {
          try {
            const tasks = await loadTasksByIdsOrdered(store, dbPath, ids);
            return reply.type('application/json').send(tasks);
          } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : String(e);
            if (msg.includes('Too many ids')) {
              return reply.status(400).send({ error: msg });
            }
            throw e;
          }
        }
      }

      if (isPostgresBackend()) {
        const pmap = store.readProjectMap();
        const projects = store.readProjects();
        const wmap = store.readWorkerFolderMap();
        const applyListRow = (r: Record<string, unknown>) =>
          applyMappingRulesToTaskRow(r, pmap, projects, wmap);

        const useVlm = await pgTableExists('vlm_tasks');

        let limit = parseInt(pickQuery(q, 'limit') || '5000', 10);
        if (Number.isNaN(limit) || limit < 1) limit = 5000;
        if (limit > MAX_LIMIT) limit = MAX_LIMIT;

        const offset = parseInt(pickQuery(q, 'offset') || '0', 10) || 0;
        const lastUpdated = parseInt(pickQuery(q, 'lastUpdated') || '-1', 10);
        const lastId = pickQuery(q, 'lastId');
        const workerFilter = pickQuery(q, 'worker');
        const folderFilter = pickQuery(q, 'folder');
        const sortRaw = pickQuery(q, 'sort').toLowerCase();
        const sortOrder = sortRaw === 'name' || sortRaw === 'id' ? sortRaw : 'updated';

        const { clause: whereClause, params: whereParams } = listWhereForQuery(
          workerFilter,
          folderFilter,
          wmap,
          true
        );
        const useCursor = sortOrder === 'updated' && lastUpdated !== -1 && lastId !== '';

        let baseQuery: string;
        let params: unknown[];

        if (useVlm) {
          if (useCursor) {
            baseQuery = `
              SELECT merged_tasks.*, NULL::text AS "sourceData"
              FROM (
                SELECT ${LIST_COLS_PG} FROM tasks ${whereClause}
                UNION ALL
                SELECT ${LIST_COLS_PG} FROM vlm_tasks ${whereClause}
              ) merged_tasks
              WHERE (merged_tasks."lastUpdated" < ? OR (merged_tasks."lastUpdated" = ? AND merged_tasks.id > ?))
              ORDER BY COALESCE(merged_tasks."lastUpdated", 0) DESC, merged_tasks.id ASC
              LIMIT ?`;
            params = [...whereParams, ...whereParams, lastUpdated, lastUpdated, lastId, limit];
          } else {
            const orderSql =
              sortOrder === 'name'
                ? 'ORDER BY LOWER(merged_tasks.name) ASC, merged_tasks.id ASC'
                : sortOrder === 'id'
                  ? 'ORDER BY merged_tasks.id ASC'
                  : 'ORDER BY COALESCE(merged_tasks."lastUpdated", 0) DESC, merged_tasks.id ASC';
            baseQuery = `
              SELECT merged_tasks.*, NULL::text AS "sourceData"
              FROM (
                SELECT ${LIST_COLS_PG} FROM tasks ${whereClause}
                UNION ALL
                SELECT ${LIST_COLS_PG} FROM vlm_tasks ${whereClause}
              ) merged_tasks
              ${orderSql}
              LIMIT ? OFFSET ?`;
            params = [...whereParams, ...whereParams, limit, offset];
          }
        } else if (useCursor) {
          baseQuery = `
              SELECT t.*, NULL::text AS "sourceData"
              FROM (
                SELECT ${LIST_COLS_PG} FROM tasks ${whereClause}
              ) t
              WHERE (t."lastUpdated" < ? OR (t."lastUpdated" = ? AND t.id > ?))
              ORDER BY COALESCE(t."lastUpdated", 0) DESC, t.id ASC
              LIMIT ?`;
          params = [...whereParams, lastUpdated, lastUpdated, lastId, limit];
        } else {
          const orderSql =
            sortOrder === 'name'
              ? 'ORDER BY LOWER(name) ASC, id ASC'
              : sortOrder === 'id'
                ? 'ORDER BY id ASC'
                : 'ORDER BY COALESCE("lastUpdated", 0) DESC, id ASC';
          baseQuery = `
              SELECT ${LIST_COLS_PG}, NULL::text AS "sourceData" FROM tasks ${whereClause}
              ${orderSql}
              LIMIT ? OFFSET ?`;
          params = [...whereParams, limit, offset];
        }

        let tasks = await pgReadQuery<Record<string, unknown>>(baseQuery, params);
        tasks = tasks.map(applyListRow);
        if (workerFilter.trim()) {
          const wf = workerFilter.trim();
          tasks = tasks.filter((r) => String(r.assignedWorker ?? '').trim() === wf);
        }
        return reply.type('application/json').send(tasks);
      }

      const db = getReadDb(dbPath);
      const useVlm = hasTable(db, 'vlm_tasks');
      const pmapSql = store.readProjectMap();
      const projectsSql = store.readProjects();
      const wmapSql = store.readWorkerFolderMap();
      const applyListRowSqlite = (r: Record<string, unknown>) =>
        applyMappingRulesToTaskRow(r, pmapSql, projectsSql, wmapSql);

      let limit = parseInt(pickQuery(q, 'limit') || '5000', 10);
      if (Number.isNaN(limit) || limit < 1) limit = 5000;
      if (limit > MAX_LIMIT) limit = MAX_LIMIT;

      const offset = parseInt(pickQuery(q, 'offset') || '0', 10) || 0;
      const lastUpdated = parseInt(pickQuery(q, 'lastUpdated') || '-1', 10);
      const lastId = pickQuery(q, 'lastId');
      const workerFilter = pickQuery(q, 'worker');
      const folderFilter = pickQuery(q, 'folder');
      const sortRaw = pickQuery(q, 'sort').toLowerCase();
      const sortOrder = sortRaw === 'name' || sortRaw === 'id' ? sortRaw : 'updated';

      const { clause: whereClause, params: whereParams } = listWhereForQuery(
        workerFilter,
        folderFilter,
        wmapSql,
        false
      );

      let baseQuery: string;
      let params: unknown[];

      const useCursor = sortOrder === 'updated' && lastUpdated !== -1 && lastId !== '';

      if (useVlm) {
        if (useCursor) {
          baseQuery = `
              SELECT merged_tasks.*, NULL as sourceData
              FROM (
                SELECT ${LIST_COLS} FROM tasks ${whereClause}
                UNION ALL
                SELECT ${LIST_COLS} FROM vlm_tasks ${whereClause}
              ) merged_tasks
              WHERE (merged_tasks.lastUpdated < ? OR (merged_tasks.lastUpdated = ? AND merged_tasks.id > ?))
              ORDER BY COALESCE(merged_tasks.lastUpdated, 0) DESC, merged_tasks.id ASC
              LIMIT ?
            `;
          params = [...whereParams, ...whereParams, lastUpdated, lastUpdated, lastId, limit];
        } else {
          const orderSql =
            sortOrder === 'name'
              ? 'ORDER BY merged_tasks.name COLLATE NOCASE ASC, merged_tasks.id ASC'
              : sortOrder === 'id'
                ? 'ORDER BY merged_tasks.id ASC'
                : 'ORDER BY COALESCE(merged_tasks.lastUpdated, 0) DESC, merged_tasks.id ASC';
          baseQuery = `
              SELECT merged_tasks.*, NULL as sourceData
              FROM (
                SELECT ${LIST_COLS} FROM tasks ${whereClause}
                UNION ALL
                SELECT ${LIST_COLS} FROM vlm_tasks ${whereClause}
              ) merged_tasks
              ${orderSql}
              LIMIT ? OFFSET ?
            `;
          params = [...whereParams, ...whereParams, limit, offset];
        }
      } else if (useCursor) {
        baseQuery = `
              SELECT t.*, NULL as sourceData
              FROM (
                SELECT ${LIST_COLS} FROM tasks ${whereClause}
              ) t
              WHERE (t.lastUpdated < ? OR (t.lastUpdated = ? AND t.id > ?))
              ORDER BY COALESCE(t.lastUpdated, 0) DESC, t.id ASC
              LIMIT ?
            `;
        params = [...whereParams, lastUpdated, lastUpdated, lastId, limit];
      } else {
        const orderSql =
          sortOrder === 'name'
            ? 'ORDER BY name COLLATE NOCASE ASC, id ASC'
            : sortOrder === 'id'
              ? 'ORDER BY id ASC'
              : 'ORDER BY COALESCE(lastUpdated, 0) DESC, id ASC';
        baseQuery = `
              SELECT ${LIST_COLS}, NULL as sourceData FROM tasks ${whereClause}
              ${orderSql}
              LIMIT ? OFFSET ?
            `;
        params = [...whereParams, limit, offset];
      }

      let tasks = db.prepare(baseQuery).all(...params) as Record<string, unknown>[];
      tasks = tasks.map(applyListRowSqlite);
      if (workerFilter.trim()) {
        const wf = workerFilter.trim();
        tasks = tasks.filter((r) => String(r.assignedWorker ?? '').trim() === wf);
      }
      return reply.type('application/json').send(tasks);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('not found')) {
        return reply.status(404).send({ error: msg });
      }
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/task', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const idRaw = q.id;
      const id = (Array.isArray(idRaw) ? idRaw[0] : idRaw) || '';
      if (!id) {
        return reply.status(400).send({ error: 'id is required' });
      }

      const pmapT = store.readProjectMap();
      const projectsT = store.readProjects();
      const wmapT = store.readWorkerFolderMap();

      if (isPostgresBackend()) {
        let row = await pgReadQueryOne<Record<string, unknown>>('SELECT * FROM tasks WHERE id = ?', [id]);
        if (!row && (await pgTableExists('vlm_tasks'))) {
          row = await pgReadQueryOne<Record<string, unknown>>('SELECT * FROM vlm_tasks WHERE id = ?', [id]);
        }
        if (!row) {
          return reply.status(404).send({ error: 'Task not found' });
        }
        const mapped = applyMappingRulesToTaskRow(mapPgTaskStarRow(row), pmapT, projectsT, wmapT);
        return reply.type('application/json').send(mapped);
      }

      const db = getReadDb(dbPath);
      let row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      if (!row && hasTable(db, 'vlm_tasks')) {
        row = db.prepare('SELECT * FROM vlm_tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      }
      if (!row) {
        return reply.status(404).send({ error: 'Task not found' });
      }
      return reply
        .type('application/json')
        .send(applyMappingRulesToTaskRow(row, pmapT, projectsT, wmapT));
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('not found')) {
        return reply.status(404).send({ error: msg });
      }
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });
}
