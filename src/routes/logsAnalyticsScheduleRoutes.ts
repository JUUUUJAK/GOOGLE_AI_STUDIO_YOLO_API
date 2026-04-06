import type { FastifyInstance } from 'fastify';
import path from 'path';
import { getReadDb, getWriteDb, hasTable } from '../lib/dbConnection.js';
import { isPostgresBackend } from '../lib/databaseMode.js';
import { pgReadQuery, pgTableExists, withPgWriteClient } from '../lib/pgPool.js';
import { sqliteDialectToPg, sqliteParamsToPg } from '../lib/sqlPlaceholders.js';
import { createAnalyticsRangeBuilder } from '../lib/analyticsRange.js';
import { createPgAnalyticsRangeBuilder } from '../lib/analyticsRangePg.js';
import { createDatasetsStore, type DatasetsStore } from '../lib/datasetsStore.js';
import { buildProjectAnalyticsRangeSqlite } from '../lib/analyticsByProjectRange.js';
import { buildProjectAnalyticsRangePg } from '../lib/analyticsByProjectRangePg.js';

function allLogsUnionSql(hasVlmLogs: boolean): string {
  if (hasVlmLogs) {
    return '(SELECT * FROM logs UNION ALL SELECT * FROM vlm_logs)';
  }
  return 'logs';
}

const insertLogPgNative = `
INSERT INTO logs (id, "taskId", "userId", role, folder, action, timestamp, "durationSeconds", "isModified", stats, "sourceType")
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (id) DO UPDATE SET
  "taskId" = EXCLUDED."taskId",
  "userId" = EXCLUDED."userId",
  role = EXCLUDED.role,
  folder = EXCLUDED.folder,
  action = EXCLUDED.action,
  timestamp = EXCLUDED.timestamp,
  "durationSeconds" = CASE
    WHEN UPPER(EXCLUDED.action) = 'SUBMIT'
      THEN LEAST(300, COALESCE(logs."durationSeconds", 0) + COALESCE(EXCLUDED."durationSeconds", 0))
    ELSE LEAST(300, COALESCE(EXCLUDED."durationSeconds", 0))
  END,
  "isModified" = EXCLUDED."isModified",
  stats = EXCLUDED.stats,
  "sourceType" = EXCLUDED."sourceType"
`;

const insertLogPgVlm = `
INSERT INTO vlm_logs (id, "taskId", "userId", role, folder, action, timestamp, "durationSeconds", "isModified", stats, "sourceType")
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (id) DO UPDATE SET
  "taskId" = EXCLUDED."taskId",
  "userId" = EXCLUDED."userId",
  role = EXCLUDED.role,
  folder = EXCLUDED.folder,
  action = EXCLUDED.action,
  timestamp = EXCLUDED.timestamp,
  "durationSeconds" = CASE
    WHEN UPPER(EXCLUDED.action) = 'SUBMIT'
      THEN LEAST(300, COALESCE(vlm_logs."durationSeconds", 0) + COALESCE(EXCLUDED."durationSeconds", 0))
    ELSE LEAST(300, COALESCE(EXCLUDED."durationSeconds", 0))
  END,
  "isModified" = EXCLUDED."isModified",
  stats = EXCLUDED.stats,
  "sourceType" = EXCLUDED."sourceType"
`;

export function registerLogsAnalyticsScheduleRoutes(
  app: FastifyInstance,
  dbPath: string,
  store?: DatasetsStore
) {
  /** 예전 dist(인자 2개) 호환 및 실수 방지 — 없으면 DATASETS_ROOT 로 스토어 생성 */
  const datasetsRootForStore = path.resolve(
    process.env.DATASETS_ROOT || path.resolve(process.cwd(), 'data/datasets')
  );
  const effectiveStore = store ?? createDatasetsStore(datasetsRootForStore);

  app.get('/api/logs', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const sinceRaw = Array.isArray(q.since) ? q.since[0] : q.since;
      const since = parseInt(sinceRaw || '0', 10);

      let logs: Record<string, unknown>[];
      if (isPostgresBackend()) {
        const hasVlm = await pgTableExists('vlm_logs');
        if (hasVlm) {
          logs = await pgReadQuery(
            `
            SELECT * FROM logs WHERE timestamp > ?
            UNION ALL
            SELECT * FROM vlm_logs WHERE timestamp > ?
            ORDER BY timestamp ASC
          `,
            [since, since]
          );
        } else {
          logs = await pgReadQuery(`SELECT * FROM logs WHERE timestamp > ? ORDER BY timestamp ASC`, [since]);
        }
      } else {
        const db = getReadDb(dbPath);
        if (hasTable(db, 'vlm_logs')) {
          logs = db
            .prepare(
              `
            SELECT * FROM logs WHERE timestamp > ?
            UNION ALL
            SELECT * FROM vlm_logs WHERE timestamp > ?
            ORDER BY timestamp ASC
          `
            )
            .all(since, since) as Record<string, unknown>[];
        } else {
          logs = db
            .prepare(`SELECT * FROM logs WHERE timestamp > ? ORDER BY timestamp ASC`)
            .all(since) as Record<string, unknown>[];
        }
      }

      const formattedLogs = logs.map((l) => ({
        ...l,
        isModified: l.isModified === 1 || l.isModified === true,
        stats: l.stats ? JSON.parse(String(l.stats)) : undefined
      }));
      return reply.type('application/json').send(formattedLogs);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/logs', async (req, reply) => {
    try {
      const incomingLogs = req.body as unknown;
      const logsToInsert = Array.isArray(incomingLogs) ? incomingLogs : [incomingLogs];

      if (isPostgresBackend()) {
        const hasVlm = await pgTableExists('vlm_logs');
        await withPgWriteClient(async (client) => {
          await client.query('BEGIN');
          try {
            for (const log of logsToInsert as Record<string, unknown>[]) {
              const normalizedSourceType = String(log.sourceType || 'native-yolo');
              const payload = [
                log.id,
                log.taskId || '',
                log.userId || 'Unknown',
                log.role || 'WORKER',
                log.folder || 'Unsorted',
                log.action || 'SAVE',
                log.timestamp || Date.now(),
                Math.min(300, Math.max(0, Number(log.durationSeconds || 0))),
                log.isModified ? 1 : 0,
                log.stats ? JSON.stringify(log.stats) : null,
                normalizedSourceType
              ];
              const rawSql = normalizedSourceType === 'vlm-review' && hasVlm ? insertLogPgVlm : insertLogPgNative;
              const { text, values } = sqliteParamsToPg(sqliteDialectToPg(rawSql), payload as unknown[]);
              await client.query(text, values);
            }
            await client.query('COMMIT');
          } catch (e) {
            await client.query('ROLLBACK');
            throw e;
          }
        });
        return reply.send({ success: true, count: logsToInsert.length });
      }

      const db = getWriteDb(dbPath);
      const hasVlm = hasTable(db, 'vlm_logs');

      const insertNative = db.prepare(`
        INSERT INTO logs (id, taskId, userId, role, folder, action, timestamp, durationSeconds, isModified, stats, sourceType)
        VALUES (@id, @taskId, @userId, @role, @folder, @action, @timestamp, @durationSeconds, @isModified, @stats, @sourceType)
        ON CONFLICT(id) DO UPDATE SET
          taskId = excluded.taskId,
          userId = excluded.userId,
          role = excluded.role,
          folder = excluded.folder,
          action = excluded.action,
          timestamp = excluded.timestamp,
          durationSeconds = CASE
            WHEN UPPER(excluded.action) = 'SUBMIT'
              THEN MIN(300, COALESCE(logs.durationSeconds, 0) + COALESCE(excluded.durationSeconds, 0))
            ELSE MIN(300, COALESCE(excluded.durationSeconds, 0))
          END,
          isModified = excluded.isModified,
          stats = excluded.stats,
          sourceType = excluded.sourceType
      `);

      const insertVlm = hasVlm
        ? db.prepare(`
        INSERT INTO vlm_logs (id, taskId, userId, role, folder, action, timestamp, durationSeconds, isModified, stats, sourceType)
        VALUES (@id, @taskId, @userId, @role, @folder, @action, @timestamp, @durationSeconds, @isModified, @stats, @sourceType)
        ON CONFLICT(id) DO UPDATE SET
          taskId = excluded.taskId,
          userId = excluded.userId,
          role = excluded.role,
          folder = excluded.folder,
          action = excluded.action,
          timestamp = excluded.timestamp,
          durationSeconds = CASE
            WHEN UPPER(excluded.action) = 'SUBMIT'
              THEN MIN(300, COALESCE(vlm_logs.durationSeconds, 0) + COALESCE(excluded.durationSeconds, 0))
            ELSE MIN(300, COALESCE(excluded.durationSeconds, 0))
          END,
          isModified = excluded.isModified,
          stats = excluded.stats,
          sourceType = excluded.sourceType
      `)
        : null;

      const insertMany = db.transaction((logs: Record<string, unknown>[]) => {
        for (const log of logs) {
          const normalizedSourceType = String(log.sourceType || 'native-yolo');
          const payload = {
            id: log.id,
            taskId: log.taskId || '',
            userId: log.userId || 'Unknown',
            role: log.role || 'WORKER',
            folder: log.folder || 'Unsorted',
            action: log.action || 'SAVE',
            timestamp: log.timestamp || Date.now(),
            durationSeconds: Math.min(300, Math.max(0, Number(log.durationSeconds || 0))),
            isModified: log.isModified ? 1 : 0,
            stats: log.stats ? JSON.stringify(log.stats) : null,
            sourceType: normalizedSourceType
          };
          if (normalizedSourceType === 'vlm-review' && insertVlm) {
            insertVlm.run(payload);
          } else {
            insertNative.run(payload);
          }
        }
      });
      insertMany(logsToInsert as Record<string, unknown>[]);

      return reply.send({ success: true, count: logsToInsert.length });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/analytics/daily', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const dateStr = Array.isArray(q.date) ? q.date[0] : q.date;
      if (!dateStr) {
        return reply.status(400).send({ error: 'Date required' });
      }
      const startOfDay = new Date(dateStr).setHours(0, 0, 0, 0);
      const endOfDay = new Date(dateStr).setHours(23, 59, 59, 999);

      if (isPostgresBackend()) {
        const hasVlm = await pgTableExists('vlm_logs');
        const { buildAnalyticsByRange } = createPgAnalyticsRangeBuilder(allLogsUnionSql(hasVlm));
        const result = await buildAnalyticsByRange(startOfDay, endOfDay);
        return reply.send(result);
      }

      const db = getReadDb(dbPath);
      const hasVlm = hasTable(db, 'vlm_logs');
      const { buildAnalyticsByRange } = createAnalyticsRangeBuilder(db, allLogsUnionSql(hasVlm));
      const result = buildAnalyticsByRange(startOfDay, endOfDay);
      return reply.send(result);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/analytics/range', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const start = Array.isArray(q.start) ? q.start[0] : q.start;
      const end = Array.isArray(q.end) ? q.end[0] : q.end;
      if (!start || !end) {
        return reply.status(400).send({ error: 'Start and end are required' });
      }
      const startTs = new Date(start).setHours(0, 0, 0, 0);
      const endTs = new Date(end).setHours(23, 59, 59, 999);
      if (Number.isNaN(startTs) || Number.isNaN(endTs)) {
        return reply.status(400).send({ error: 'Invalid date range' });
      }

      if (isPostgresBackend()) {
        const hasVlm = await pgTableExists('vlm_logs');
        const { buildAnalyticsByRange } = createPgAnalyticsRangeBuilder(allLogsUnionSql(hasVlm));
        const result = await buildAnalyticsByRange(startTs, endTs);
        return reply.send(result);
      }

      const db = getReadDb(dbPath);
      const hasVlm = hasTable(db, 'vlm_logs');
      const { buildAnalyticsByRange } = createAnalyticsRangeBuilder(db, allLogsUnionSql(hasVlm));
      const result = buildAnalyticsByRange(startTs, endTs);
      return reply.send(result);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/analytics/range-by-project', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const start = Array.isArray(q.start) ? q.start[0] : q.start;
      const end = Array.isArray(q.end) ? q.end[0] : q.end;
      if (!start || !end) {
        return reply.status(400).send({ error: 'Start and end are required' });
      }
      const startTs = new Date(start).setHours(0, 0, 0, 0);
      const endTs = new Date(end).setHours(23, 59, 59, 999);
      if (Number.isNaN(startTs) || Number.isNaN(endTs)) {
        return reply.status(400).send({ error: 'Invalid date range' });
      }

      if (isPostgresBackend()) {
        const hasVlm = await pgTableExists('vlm_logs');
        const result = await buildProjectAnalyticsRangePg(effectiveStore, allLogsUnionSql(hasVlm), startTs, endTs);
        return reply.send(result);
      }

      const db = getReadDb(dbPath);
      const hasVlm = hasTable(db, 'vlm_logs');
      const result = buildProjectAnalyticsRangeSqlite(db, effectiveStore, allLogsUnionSql(hasVlm), startTs, endTs);
      return reply.send(result);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/analytics/summary', async (_req, reply) => {
    try {
      if (isPostgresBackend()) {
        const useVlmTasks = await pgTableExists('vlm_tasks');
        const useVlmLogs = await pgTableExists('vlm_logs');

        const taskStats = useVlmTasks
          ? (
              await pgReadQuery<Record<string, unknown>>(
                `
              SELECT 
                COUNT(*)::bigint AS "totalTasks",
                COUNT(*) FILTER (WHERE status = 'APPROVED')::bigint AS "completedTasks",
                COUNT(*) FILTER (WHERE status = 'REJECTED')::bigint AS "rejectedTasks"
              FROM (
                SELECT status FROM tasks
                UNION ALL
                SELECT status FROM vlm_tasks
              ) t
            `,
                []
              )
            )[0] || {}
          : (
              await pgReadQuery<Record<string, unknown>>(
                `
              SELECT 
                COUNT(*)::bigint AS "totalTasks",
                COUNT(*) FILTER (WHERE status = 'APPROVED')::bigint AS "completedTasks",
                COUNT(*) FILTER (WHERE status = 'REJECTED')::bigint AS "rejectedTasks"
              FROM tasks
            `,
                []
              )
            )[0] || {};

        const timeRow = useVlmLogs
          ? await pgReadQuery<{ totalWorkTime?: string }>(
              `
              SELECT SUM(CASE WHEN UPPER(action) = 'SUBMIT' THEN COALESCE("durationSeconds", 0) ELSE 0 END)::bigint AS "totalWorkTime"
              FROM (
                SELECT action, "durationSeconds" FROM logs
                UNION ALL
                SELECT action, "durationSeconds" FROM vlm_logs
              ) l
            `,
              []
            )
          : await pgReadQuery<{ totalWorkTime?: string }>(
              `
              SELECT SUM(CASE WHEN UPPER(action) = 'SUBMIT' THEN COALESCE("durationSeconds", 0) ELSE 0 END)::bigint AS "totalWorkTime"
              FROM logs
            `,
              []
            );
        const totalWorkTime = Number(timeRow[0]?.totalWorkTime ?? 0);

        return reply.send({
          ...taskStats,
          totalWorkTime
        });
      }

      const db = getReadDb(dbPath);
      const useVlmTasks = hasTable(db, 'vlm_tasks');
      const useVlmLogs = hasTable(db, 'vlm_logs');

      const taskStats = useVlmTasks
        ? (db
            .prepare(
              `
              SELECT 
                COUNT(*) as totalTasks,
                COUNT(CASE WHEN status = 'APPROVED' THEN 1 END) as completedTasks,
                COUNT(CASE WHEN status = 'REJECTED' THEN 1 END) as rejectedTasks
              FROM (
                SELECT status FROM tasks
                UNION ALL
                SELECT status FROM vlm_tasks
              ) t
            `
            )
            .get() as Record<string, unknown>)
        : (db
            .prepare(
              `
              SELECT 
                COUNT(*) as totalTasks,
                COUNT(CASE WHEN status = 'APPROVED' THEN 1 END) as completedTasks,
                COUNT(CASE WHEN status = 'REJECTED' THEN 1 END) as rejectedTasks
              FROM tasks
            `
            )
            .get() as Record<string, unknown>);

      const timeStats = useVlmLogs
        ? (db
            .prepare(
              `
              SELECT SUM(CASE WHEN UPPER(action) = 'SUBMIT' THEN COALESCE(durationSeconds, 0) ELSE 0 END) as totalWorkTime
              FROM (
                SELECT action, durationSeconds FROM logs
                UNION ALL
                SELECT action, durationSeconds FROM vlm_logs
              ) l
            `
            )
            .get() as { totalWorkTime?: number })
        : (db
            .prepare(
              `
              SELECT SUM(CASE WHEN UPPER(action) = 'SUBMIT' THEN COALESCE(durationSeconds, 0) ELSE 0 END) as totalWorkTime
              FROM logs
            `
            )
            .get() as { totalWorkTime?: number });

      return reply.send({
        ...taskStats,
        totalWorkTime: timeStats.totalWorkTime || 0
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/schedule/board', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const start = Array.isArray(q.start) ? q.start[0] : q.start;
      const end = Array.isArray(q.end) ? q.end[0] : q.end;
      if (!start || !end) {
        return reply.status(400).send({ error: 'start and end are required' });
      }
      const startTs = new Date(start).setHours(0, 0, 0, 0);
      const endTs = new Date(end).setHours(23, 59, 59, 999);
      if (Number.isNaN(startTs) || Number.isNaN(endTs)) {
        return reply.status(400).send({ error: 'Invalid date range' });
      }

      let rows: { userId: string; folder: string; timestamp: number }[];
      if (isPostgresBackend()) {
        const hasVlm = await pgTableExists('vlm_logs');
        if (hasVlm) {
          rows = (await pgReadQuery(
            `
            SELECT "userId" as "userId", folder, timestamp
            FROM (
              SELECT "userId", folder, timestamp FROM logs
              UNION ALL
              SELECT "userId", folder, timestamp FROM vlm_logs
            ) l
            WHERE timestamp >= ? AND timestamp <= ?
              AND folder IS NOT NULL
              AND TRIM(folder) <> ''
            ORDER BY timestamp ASC
          `,
            [startTs, endTs]
          )) as { userId: string; folder: string; timestamp: number }[];
        } else {
          rows = (await pgReadQuery(
            `
            SELECT "userId" as "userId", folder, timestamp FROM logs
            WHERE timestamp >= ? AND timestamp <= ?
              AND folder IS NOT NULL
              AND TRIM(folder) <> ''
            ORDER BY timestamp ASC
          `,
            [startTs, endTs]
          )) as { userId: string; folder: string; timestamp: number }[];
        }
      } else {
        const db = getReadDb(dbPath);
        if (hasTable(db, 'vlm_logs')) {
          rows = db
            .prepare(
              `
            SELECT userId, folder, timestamp
            FROM (
              SELECT userId, folder, timestamp FROM logs
              UNION ALL
              SELECT userId, folder, timestamp FROM vlm_logs
            ) l
            WHERE timestamp >= ? AND timestamp <= ?
              AND folder IS NOT NULL
              AND TRIM(folder) <> ''
            ORDER BY timestamp ASC
          `
            )
            .all(startTs, endTs) as { userId: string; folder: string; timestamp: number }[];
        } else {
          rows = db
            .prepare(
              `
            SELECT userId, folder, timestamp FROM logs
            WHERE timestamp >= ? AND timestamp <= ?
              AND folder IS NOT NULL
              AND TRIM(folder) <> ''
            ORDER BY timestamp ASC
          `
            )
            .all(startTs, endTs) as { userId: string; folder: string; timestamp: number }[];
        }
      }

      const toLocalYmd = (ts: number) => {
        const d = new Date(Number(ts));
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
      };

      const board: Record<string, Record<string, string[]>> = {};
      for (const row of rows) {
        const userId = String(row.userId || '').trim();
        const folder = String(row.folder || '').trim();
        if (!userId || !folder) continue;
        const ymd = toLocalYmd(Number(row.timestamp));
        if (!board[userId]) board[userId] = {};
        if (!board[userId][ymd]) board[userId][ymd] = [];
        if (!board[userId][ymd].includes(folder)) board[userId][ymd].push(folder);
      }

      return reply.send(board);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });
}
