import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { getReadDb, getWriteDb, hasTable } from '../lib/dbConnection.js';
import { isPostgresBackend } from '../lib/databaseMode.js';
import { pgReadQuery, pgReadQueryOne, pgTableExists, pgWriteQuery, withPgWriteClient } from '../lib/pgPool.js';
import { sqliteDialectToPg, sqliteParamsToPg } from '../lib/sqlPlaceholders.js';

export function registerVacationsIssuesRoutes(
  app: FastifyInstance,
  opts: { dbPath: string; datasetsRoot: string; projectRoot: string }
) {
  const { dbPath, datasetsRoot, projectRoot } = opts;

  app.get('/api/vacations', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const start = Array.isArray(q.start) ? q.start[0] : q.start;
      const end = Array.isArray(q.end) ? q.end[0] : q.end;
      let rows: unknown[];

      if (isPostgresBackend()) {
        if (start && end) {
          rows = await pgReadQuery(
            `
            SELECT * FROM vacations
            WHERE "startDate" <= ? AND "endDate" >= ?
            ORDER BY "startDate" ASC, "userId" ASC
          `,
            [end, start]
          );
        } else {
          rows = await pgReadQuery(`SELECT * FROM vacations ORDER BY "startDate" ASC, "userId" ASC`, []);
        }
        return reply.send(rows);
      }

      const db = getReadDb(dbPath);
      if (start && end) {
        rows = db
          .prepare(
            `
            SELECT * FROM vacations
            WHERE startDate <= ? AND endDate >= ?
            ORDER BY startDate ASC, userId ASC
          `
          )
          .all(end, start);
      } else {
        rows = db.prepare(`SELECT * FROM vacations ORDER BY startDate ASC, userId ASC`).all();
      }
      return reply.send(rows);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/vacations', async (req, reply) => {
    try {
      const body = req.body as {
        userId?: string;
        startDate?: string;
        endDate?: string;
        days?: number;
        note?: string;
      };
      if (!body.userId || !body.startDate || !body.endDate) {
        return reply.status(400).send({ error: 'userId, startDate, endDate are required' });
      }
      const parsedDays = Number(body.days || 1);
      if (!Number.isFinite(parsedDays) || parsedDays <= 0) {
        return reply.status(400).send({ error: 'days must be a positive number' });
      }
      const id = crypto.randomUUID();

      if (isPostgresBackend()) {
        await pgWriteQuery(
          `
        INSERT INTO vacations (id, "userId", "startDate", "endDate", days, note, "createdAt")
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
          [id, String(body.userId).trim(), String(body.startDate), String(body.endDate), parsedDays, body.note ? String(body.note) : '', Date.now()]
        );
        return reply.send({ success: true, id });
      }

      const db = getWriteDb(dbPath);
      db.prepare(
        `
        INSERT INTO vacations (id, userId, startDate, endDate, days, note, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `
      ).run(
        id,
        String(body.userId).trim(),
        String(body.startDate),
        String(body.endDate),
        parsedDays,
        body.note ? String(body.note) : '',
        Date.now()
      );
      return reply.send({ success: true, id });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.delete('/api/vacations', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const idRaw = q.id;
      const id = Array.isArray(idRaw) ? idRaw[0] : idRaw;
      if (!id) {
        return reply.status(400).send({ error: 'id is required' });
      }
      if (isPostgresBackend()) {
        await pgWriteQuery('DELETE FROM vacations WHERE id = ?', [id]);
        return reply.send({ success: true });
      }
      const db = getWriteDb(dbPath);
      db.prepare('DELETE FROM vacations WHERE id = ?').run(id);
      return reply.send({ success: true });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/issues/resolve', async (req, reply) => {
    try {
      const body = req.body as {
        id?: string;
        status?: string;
        resolvedBy?: string;
        resolutionNote?: string;
      };
      if (!body.id || !body.status || !body.resolvedBy) {
        return reply.status(400).send({ error: 'id, status, resolvedBy are required' });
      }

      if (isPostgresBackend()) {
        const issue = await pgReadQueryOne<Record<string, unknown>>(`SELECT * FROM task_issues WHERE id = ?`, [
          body.id
        ]);
        if (!issue) {
          return reply.status(404).send({ error: 'Issue not found' });
        }
        const taskId = String(issue.taskId ?? issue.taskid ?? '');
        const imageUrl = String(issue.imageUrl ?? issue.imageurl ?? '');

        const datasetsDir = path.resolve(datasetsRoot);

        const hasVlmTasksWrite = await pgTableExists('vlm_tasks', false);

        await withPgWriteClient(async (client) => {
          await client.query('BEGIN');
          try {
            if (body.status === 'DELETE') {
              const dateBucket = new Date().toISOString().slice(0, 10);
              const trashRoot = path.join(datasetsDir, '_trash', dateBucket);

              const moveToTrash = (absoluteSourcePath: string) => {
                if (!fs.existsSync(absoluteSourcePath)) return;
                const relative = path.relative(datasetsDir, absoluteSourcePath);
                if (relative.startsWith('..')) return;
                const targetPath = path.join(trashRoot, relative);
                fs.mkdirSync(path.dirname(targetPath), { recursive: true });
                fs.renameSync(absoluteSourcePath, targetPath);
              };

              const imageRelative = String(imageUrl || '').replace(/^\//, '');
              const imageAbsolute = path.resolve(projectRoot, imageRelative);
              moveToTrash(imageAbsolute);

              const ext = path.extname(imageAbsolute);
              const labelAbsolute = imageAbsolute.substring(0, imageAbsolute.length - ext.length) + '.txt';
              moveToTrash(labelAbsolute);

              const now = Date.now();
              const insNative = sqliteParamsToPg(
                sqliteDialectToPg(`
                INSERT INTO deleted_tasks (id, "sourceType", timestamp)
                SELECT id, COALESCE("sourceType", 'native-yolo'), ? FROM tasks WHERE id = ? OR "imageUrl" = ?
                ON CONFLICT (id) DO NOTHING
              `),
                [now, taskId, imageUrl]
              );
              await client.query(insNative.text, insNative.values);

              if (hasVlmTasksWrite) {
                const insVlm = sqliteParamsToPg(
                  sqliteDialectToPg(`
                INSERT INTO deleted_tasks (id, "sourceType", timestamp)
                SELECT id, COALESCE("sourceType", 'vlm-review'), ? FROM vlm_tasks WHERE id = ? OR "imageUrl" = ?
                ON CONFLICT (id) DO NOTHING
              `),
                  [now, taskId, imageUrl]
                );
                await client.query(insVlm.text, insVlm.values);
              }

              const delTasks = sqliteParamsToPg(
                sqliteDialectToPg(`DELETE FROM tasks WHERE id = ? OR "imageUrl" = ?`),
                [taskId, imageUrl]
              );
              await client.query(delTasks.text, delTasks.values);
              if (hasVlmTasksWrite) {
                const delVlm = sqliteParamsToPg(
                  sqliteDialectToPg(`DELETE FROM vlm_tasks WHERE id = ? OR "imageUrl" = ?`),
                  [taskId, imageUrl]
                );
                await client.query(delVlm.text, delVlm.values);
              }
            } else if (body.status === 'RESOLVED') {
              const updTasks = sqliteParamsToPg(
                sqliteDialectToPg(
                  `UPDATE tasks SET status = 'TODO' WHERE (id = ? OR "imageUrl" = ?) AND status = 'ISSUE_PENDING'`
                ),
                [taskId, imageUrl]
              );
              await client.query(updTasks.text, updTasks.values);
              if (hasVlmTasksWrite) {
                const updVlm = sqliteParamsToPg(
                  sqliteDialectToPg(
                    `UPDATE vlm_tasks SET status = 'TODO' WHERE (id = ? OR "imageUrl" = ?) AND status = 'ISSUE_PENDING'`
                  ),
                  [taskId, imageUrl]
                );
                await client.query(updVlm.text, updVlm.values);
              }
            }

            const upd = sqliteParamsToPg(
              sqliteDialectToPg(`
        UPDATE task_issues
        SET status = ?, "resolvedBy" = ?, "resolvedAt" = ?, "resolutionNote" = ?
        WHERE id = ?
      `),
              [body.status, body.resolvedBy, Date.now(), body.resolutionNote || '', body.id]
            );
            await client.query(upd.text, upd.values);

            await client.query('COMMIT');
          } catch (e) {
            await client.query('ROLLBACK');
            throw e;
          }
        });

        return reply.send({ success: true });
      }

      const db = getWriteDb(dbPath);
      const issue = db.prepare(`SELECT * FROM task_issues WHERE id = ?`).get(body.id) as
        | { taskId: string; imageUrl: string }
        | undefined;
      if (!issue) {
        return reply.status(404).send({ error: 'Issue not found' });
      }

      const datasetsDir = path.resolve(datasetsRoot);

      if (body.status === 'DELETE') {
        const dateBucket = new Date().toISOString().slice(0, 10);
        const trashRoot = path.join(datasetsDir, '_trash', dateBucket);

        const moveToTrash = (absoluteSourcePath: string) => {
          if (!fs.existsSync(absoluteSourcePath)) return;
          const relative = path.relative(datasetsDir, absoluteSourcePath);
          if (relative.startsWith('..')) return;
          const targetPath = path.join(trashRoot, relative);
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.renameSync(absoluteSourcePath, targetPath);
        };

        const imageRelative = String(issue.imageUrl || '').replace(/^\//, '');
        const imageAbsolute = path.resolve(projectRoot, imageRelative);
        moveToTrash(imageAbsolute);

        const ext = path.extname(imageAbsolute);
        const labelAbsolute = imageAbsolute.substring(0, imageAbsolute.length - ext.length) + '.txt';
        moveToTrash(labelAbsolute);

        const now = Date.now();
        db.prepare(
          `INSERT OR IGNORE INTO deleted_tasks (id, sourceType, timestamp) SELECT id, COALESCE(sourceType, 'native-yolo'), ? FROM tasks WHERE id = ? OR imageUrl = ?`
        ).run(now, issue.taskId, issue.imageUrl);
        if (hasTable(db, 'vlm_tasks')) {
          db.prepare(
            `INSERT OR IGNORE INTO deleted_tasks (id, sourceType, timestamp) SELECT id, COALESCE(sourceType, 'vlm-review'), ? FROM vlm_tasks WHERE id = ? OR imageUrl = ?`
          ).run(now, issue.taskId, issue.imageUrl);
        }
        db.prepare(`DELETE FROM tasks WHERE id = ? OR imageUrl = ?`).run(issue.taskId, issue.imageUrl);
        if (hasTable(db, 'vlm_tasks')) {
          db.prepare(`DELETE FROM vlm_tasks WHERE id = ? OR imageUrl = ?`).run(issue.taskId, issue.imageUrl);
        }
      } else if (body.status === 'RESOLVED') {
        db.prepare(
          `UPDATE tasks SET status = 'TODO' WHERE (id = ? OR imageUrl = ?) AND status = 'ISSUE_PENDING'`
        ).run(issue.taskId, issue.imageUrl);
        if (hasTable(db, 'vlm_tasks')) {
          db.prepare(
            `UPDATE vlm_tasks SET status = 'TODO' WHERE (id = ? OR imageUrl = ?) AND status = 'ISSUE_PENDING'`
          ).run(issue.taskId, issue.imageUrl);
        }
      }

      db.prepare(
        `
        UPDATE task_issues
        SET status = ?, resolvedBy = ?, resolvedAt = ?, resolutionNote = ?
        WHERE id = ?
      `
      ).run(body.status, body.resolvedBy, Date.now(), body.resolutionNote || '', body.id);

      return reply.send({ success: true });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/issues/count', async (_req, reply) => {
    try {
      if (isPostgresBackend()) {
        const row = await pgReadQueryOne<{ openCount: string }>(
          `
        SELECT COUNT(*)::bigint as "openCount"
        FROM task_issues
        WHERE status IN ('OPEN', 'IN_REVIEW')
      `,
          []
        );
        return reply.send({ openCount: Number(row?.openCount || 0) });
      }
      const db = getReadDb(dbPath);
      const row = db
        .prepare(
          `
        SELECT COUNT(*) as openCount
        FROM task_issues
        WHERE status IN ('OPEN', 'IN_REVIEW')
      `
        )
        .get() as { openCount?: number };
      return reply.send({ openCount: row?.openCount || 0 });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/issues', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const statusRaw = q.status;
      const status = Array.isArray(statusRaw) ? statusRaw[0] : statusRaw;
      let rows: unknown[];

      if (isPostgresBackend()) {
        if (status) {
          rows = await pgReadQuery(
            `
          SELECT * FROM task_issues
          WHERE status = ?
          ORDER BY "createdAt" DESC
        `,
            [status]
          );
        } else {
          rows = await pgReadQuery(`SELECT * FROM task_issues ORDER BY "createdAt" DESC`, []);
        }
        return reply.send(rows);
      }

      const db = getReadDb(dbPath);
      if (status) {
        rows = db
          .prepare(
            `
          SELECT * FROM task_issues
          WHERE status = ?
          ORDER BY createdAt DESC
        `
          )
          .all(status);
      } else {
        rows = db.prepare(`SELECT * FROM task_issues ORDER BY createdAt DESC`).all();
      }
      return reply.send(rows);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/issues', async (req, reply) => {
    try {
      const body = req.body as {
        taskId?: string;
        folder?: string;
        imageUrl?: string;
        type?: string;
        reasonCode?: string;
        createdBy?: string;
      };
      if (
        !body.taskId ||
        !body.folder ||
        !body.imageUrl ||
        !body.type ||
        !body.reasonCode ||
        !body.createdBy
      ) {
        return reply
          .status(400)
          .send({ error: 'taskId, folder, imageUrl, type, reasonCode, createdBy are required' });
      }

      if (isPostgresBackend()) {
        const existingOpen = await pgReadQueryOne(
          `
        SELECT id FROM task_issues
        WHERE "taskId" = ? AND type = ? AND status IN ('OPEN', 'IN_REVIEW')
        LIMIT 1
      `,
          [body.taskId, body.type]
        );
        if (existingOpen) {
          return reply.status(409).send({
            error: 'An open request already exists for this task and type.'
          });
        }

        const id = crypto.randomUUID();
        await pgWriteQuery(
          `
        INSERT INTO task_issues (
          id, "taskId", folder, "imageUrl", type, "reasonCode", comment, status, "createdBy", "createdAt"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)
      `,
          [
            id,
            body.taskId,
            body.folder,
            body.imageUrl,
            body.type,
            body.reasonCode,
            '',
            body.createdBy,
            Date.now()
          ]
        );

        await pgWriteQuery(`UPDATE tasks SET status = 'ISSUE_PENDING' WHERE id = ?`, [body.taskId]);
        if (await pgTableExists('vlm_tasks')) {
          await pgWriteQuery(`UPDATE vlm_tasks SET status = 'ISSUE_PENDING' WHERE id = ?`, [body.taskId]);
        }

        return reply.send({ success: true, id });
      }

      const db = getWriteDb(dbPath);

      const existingOpen = db
        .prepare(
          `
        SELECT id FROM task_issues
        WHERE taskId = ? AND type = ? AND status IN ('OPEN', 'IN_REVIEW')
        LIMIT 1
      `
        )
        .get(body.taskId, body.type);
      if (existingOpen) {
        return reply.status(409).send({
          error: 'An open request already exists for this task and type.'
        });
      }

      const id = crypto.randomUUID();
      db.prepare(
        `
        INSERT INTO task_issues (
          id, taskId, folder, imageUrl, type, reasonCode, comment, status, createdBy, createdAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)
      `
      ).run(
        id,
        body.taskId,
        body.folder,
        body.imageUrl,
        body.type,
        body.reasonCode,
        '',
        body.createdBy,
        Date.now()
      );

      db.prepare(`UPDATE tasks SET status = 'ISSUE_PENDING' WHERE id = ?`).run(body.taskId);
      if (hasTable(db, 'vlm_tasks')) {
        db.prepare(`UPDATE vlm_tasks SET status = 'ISSUE_PENDING' WHERE id = ?`).run(body.taskId);
      }

      return reply.send({ success: true, id });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });
}
