import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { getWriteDb } from '../lib/dbConnection.js';
import { isPostgresBackend } from '../lib/databaseMode.js';
import { getPgWritePool } from '../lib/pgPool.js';
import { createApplyTaskMetadataUpdate, type MetadataUpdateItem } from '../lib/taskMetadataUpdate.js';
import { createApplyTaskMetadataUpdatePg } from '../lib/taskMetadataUpdatePg.js';
import { resolveUnderProjectRoot } from '../lib/projectPaths.js';

/** POST /api/metadata, /api/task-commit, /api/save — 레거시 vite.config.ts 동작 정렬 */
export function registerTaskWriteRoutes(
  app: FastifyInstance,
  dbPath: string,
  projectRoot: string
) {
  let applyTaskMetadataUpdate: ReturnType<typeof createApplyTaskMetadataUpdate> | null = null;

  const getApplySqlite = () => {
    if (!applyTaskMetadataUpdate) {
      applyTaskMetadataUpdate = createApplyTaskMetadataUpdate(getWriteDb(dbPath));
    }
    return applyTaskMetadataUpdate;
  };

  app.post('/api/metadata', async (req, reply) => {
    try {
      const data = req.body as { batch?: MetadataUpdateItem[] } & MetadataUpdateItem;

      if (isPostgresBackend()) {
        const pool = getPgWritePool();
        const client = await pool.connect();
        try {
          const apply = createApplyTaskMetadataUpdatePg(client);
          await client.query('BEGIN');
          if (data.batch && Array.isArray(data.batch)) {
            for (const item of data.batch!) {
              await apply(item);
            }
          } else {
            await apply(data);
          }
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        } finally {
          client.release();
        }
        return reply.send({ success: true });
      }

      const apply = getApplySqlite();
      const db = getWriteDb(dbPath);

      if (data.batch && Array.isArray(data.batch)) {
        db.transaction(() => {
          for (const item of data.batch!) {
            apply(item);
          }
        })();
      } else {
        apply(data);
      }

      return reply.send({ success: true });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('not found')) {
        return reply.status(404).send({ error: msg });
      }
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/task-commit', async (req, reply) => {
    try {
      const data = req.body as {
        metadata?: MetadataUpdateItem;
        label?: { path: string; content?: string };
      };
      const meta = data?.metadata;
      if (!meta) {
        return reply.status(400).send({ error: 'Metadata payload required' });
      }

      if (isPostgresBackend()) {
        const pool = getPgWritePool();
        const client = await pool.connect();
        try {
          const apply = createApplyTaskMetadataUpdatePg(client);
          await client.query('BEGIN');
          if (data.label?.path) {
            const fullPath = resolveUnderProjectRoot(projectRoot, data.label.path);
            const dir = path.dirname(fullPath);
            if (!fs.existsSync(dir)) {
              fs.mkdirSync(dir, { recursive: true });
            }
            fs.writeFileSync(fullPath, data.label.content || '', 'utf-8');
          }
          await apply(meta);
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        } finally {
          client.release();
        }
        return reply.send({ success: true });
      }

      const apply = getApplySqlite();
      const db = getWriteDb(dbPath);

      db.transaction(() => {
        if (data.label?.path) {
          const fullPath = resolveUnderProjectRoot(projectRoot, data.label.path);
          const dir = path.dirname(fullPath);
          if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
          }
          fs.writeFileSync(fullPath, data.label.content || '', 'utf-8');
        }
        apply(meta);
      })();

      return reply.send({ success: true });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('not found')) {
        return reply.status(404).send({ error: msg });
      }
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/save', async (req, reply) => {
    try {
      const data = req.body as { path?: string; content?: string };
      if (!data?.path) {
        return reply.status(400).send({ error: 'path is required' });
      }
      const fullPath = resolveUnderProjectRoot(projectRoot, data.path);
      fs.writeFileSync(fullPath, data.content ?? '', 'utf-8');
      return reply.send({ success: true });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });
}
