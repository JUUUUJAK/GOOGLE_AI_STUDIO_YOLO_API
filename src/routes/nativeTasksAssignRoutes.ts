import type { FastifyInstance } from 'fastify';
import { getWriteDb, hasTable } from '../lib/dbConnection.js';
import { isPostgresBackend } from '../lib/databaseMode.js';
import { pgReadQuery, pgTableExists, withPgWriteClient } from '../lib/pgPool.js';
import { sqliteDialectToPg, sqliteParamsToPg } from '../lib/sqlPlaceholders.js';
import type { DatasetsStore } from '../lib/datasetsStore.js';
import { normalizeWorkflowSourceType } from '../lib/datasetsStore.js';
import { resolveProjectMapEntryForFolder } from '../lib/legacyMaps.js';

type Workflow = ReturnType<typeof normalizeWorkflowSourceType>;

function folderKeysMappedToProject(
  projectMap: Record<string, { projectId?: string | number }>,
  projectId: string
): string[] {
  const pid = String(projectId || '').trim();
  return Object.entries(projectMap)
    .filter(([, v]) => String(v?.projectId ?? '').trim() === pid)
    .map(([folder]) => folder);
}

function resolveProjectRecord(
  projects: Record<string, Record<string, unknown>>,
  projectId: string
): Record<string, unknown> | null {
  const pid = String(projectId || '').trim();
  if (projects[pid]) return projects[pid];
  const found = Object.values(projects).find(
    (p) => p && typeof p === 'object' && String((p as { id?: string }).id ?? '') === pid
  );
  return (found as Record<string, unknown>) ?? null;
}

function foldersForProject(
  store: DatasetsStore,
  projectId: string
): { project: Record<string, unknown> | null; folderList: string[]; workflow: Workflow } {
  const projects = store.readProjects() as Record<string, Record<string, unknown>>;
  const pid = String(projectId || '').trim();
  const project = resolveProjectRecord(projects, pid);
  if (!project) {
    return { project: null, folderList: [], workflow: 'native-yolo' };
  }
  const workflow = normalizeWorkflowSourceType(project.workflowSourceType);
  const projectMap = store.readProjectMap() as Record<string, { projectId?: string | number }>;
  const folderList = folderKeysMappedToProject(projectMap, pid);
  return { project, folderList, workflow };
}

/** SQLite / PG 공통 의미: 미배정 풀 (상세 화면 집계와 동일) */
const poolUnassignedSqlPg = `(
  "assignedWorker" IS NULL
  OR TRIM(LOWER(COALESCE("assignedWorker", ''))) IN ('', 'unassigned', 'admin')
)`;
const poolUnassignedSqlLite = `(
  assignedWorker IS NULL
  OR TRIM(LOWER(COALESCE(assignedWorker, ''))) IN ('', 'unassigned', 'admin')
)`;

function typeClauseAssign(workflow: Workflow, dialect: 'pg' | 'sqlite'): string {
  if (workflow === 'image-classification') return '1=1';
  return dialect === 'pg'
    ? `COALESCE("sourceType", 'native-yolo') = 'native-yolo'`
    : `COALESCE(sourceType, 'native-yolo') = 'native-yolo'`;
}

function typeClauseUnassign(workflow: Workflow, dialect: 'pg' | 'sqlite'): string {
  return typeClauseAssign(workflow, dialect);
}

const UNASSIGNABLE_STATUSES = `('SUBMITTED', 'APPROVED')`;

export function registerNativeTasksAssignRoutes(
  app: FastifyInstance,
  opts: { dbPath: string; store: DatasetsStore }
): void {
  const { dbPath, store } = opts;

  app.post('/api/plugins/native/assign', async (req, reply) => {
    try {
      const payload = (req.body as Record<string, unknown>) || {};
      const workerName = String(payload.workerName || '').trim();
      const count = Math.max(0, Math.floor(Number(payload.count) || 0));
      if (!workerName) {
        return reply.status(400).send({ error: 'workerName is required' });
      }
      if (count < 1) {
        return reply.status(400).send({ error: 'count must be at least 1' });
      }
      const projectId = String(payload.projectId || '').trim();
      if (!projectId) {
        return reply.status(400).send({ error: 'projectId is required' });
      }

      const { project, folderList, workflow } = foldersForProject(store, projectId);
      if (!project) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      if (workflow === 'vlm-review') {
        return reply.status(400).send({ error: 'vlm-review projects use /api/plugins/vlm/assign' });
      }

      const projectMap = store.readProjectMap() as Record<string, { projectId?: string | number }>;
      const typePg = typeClauseAssign(workflow, 'pg');
      const typeLite = typeClauseAssign(workflow, 'sqlite');
      const now = Date.now();

      let candidatesForAssign: Array<{ id: string; folder: string }> = [];
      const ids: string[] = [];

      if (folderList.length > 0) {
        if (isPostgresBackend()) {
          if (!(await pgTableExists('tasks'))) {
            return reply.status(503).send({ error: 'tasks table missing' });
          }
          candidatesForAssign = await pgReadQuery<{ id: string; folder: string }>(
            `SELECT id, folder FROM tasks
             WHERE ${poolUnassignedSqlPg}
             AND (${typePg})
             ORDER BY LOWER("name") ASC, id ASC`,
            []
          );
        } else {
          const db = getWriteDb(dbPath);
          if (!hasTable(db, 'tasks')) {
            return reply.status(503).send({ error: 'tasks table missing' });
          }
          candidatesForAssign = db
            .prepare(
              `SELECT id, folder FROM tasks
               WHERE ${poolUnassignedSqlLite}
               AND (${typeLite})
               ORDER BY name COLLATE NOCASE ASC, id ASC`
            )
            .all() as Array<{ id: string; folder: string }>;
        }

        for (const row of candidatesForAssign) {
          const resolved = resolveProjectMapEntryForFolder(String(row.folder || '').trim(), projectMap as any);
          if (String(resolved?.projectId ?? '').trim() !== projectId) continue;
          ids.push(row.id);
          if (ids.length >= count) break;
        }
      }

      if (isPostgresBackend()) {
        if (!(await pgTableExists('tasks'))) {
          return reply.status(503).send({ error: 'tasks table missing' });
        }
        const updateSqlBase =
          workflow === 'image-classification'
            ? `UPDATE tasks SET "assignedWorker" = ?, "sourceType" = 'image-classification', "lastUpdated" = ? WHERE id = ?`
            : `UPDATE tasks SET "assignedWorker" = ?, "lastUpdated" = ? WHERE id = ?`;
        await withPgWriteClient(async (client) => {
          await client.query('BEGIN');
          try {
            for (const id of ids) {
              const u = sqliteParamsToPg(sqliteDialectToPg(updateSqlBase), [workerName, now, id]);
              await client.query(u.text, u.values);
            }
            await client.query('COMMIT');
          } catch (e) {
            await client.query('ROLLBACK');
            throw e;
          }
        });
      } else {
        const db = getWriteDb(dbPath);
        if (!hasTable(db, 'tasks')) {
          return reply.status(503).send({ error: 'tasks table missing' });
        }
        const updateStmt =
          workflow === 'image-classification'
            ? db.prepare(
                'UPDATE tasks SET assignedWorker = ?, sourceType = ?, lastUpdated = ? WHERE id = ?'
              )
            : db.prepare('UPDATE tasks SET assignedWorker = ?, lastUpdated = ? WHERE id = ?');
        db.transaction(() => {
          for (const id of ids) {
            if (workflow === 'image-classification') {
              updateStmt.run(workerName, 'image-classification', now, id);
            } else {
              updateStmt.run(workerName, now, id);
            }
          }
        })();
      }

      const body: Record<string, unknown> = { assigned: ids.length, taskIds: ids };
      if (ids.length === 0) {
        body.hint =
          folderList.length === 0
            ? 'No folder keys in project map for this projectId (_project_map / store).'
            : 'No tasks matched pool + folder resolution; see assignDebug.';
        const tasksTotal = isPostgresBackend()
          ? Number(
              (
                await pgReadQuery<{ c: string }>(`SELECT COUNT(*)::text AS c FROM tasks`, [])
              )[0]?.c ?? 0
            )
          : (getWriteDb(dbPath).prepare('SELECT COUNT(*) as c FROM tasks').get() as { c: number }).c;
        body.assignDebug = {
          projectId,
          workflow,
          mapKeysForThisProject: folderList.length,
          mapKeysSample: folderList.slice(0, 5),
          poolAndTypeCandidateRows: candidatesForAssign.length,
          tasksTableRows: tasksTotal,
          folderSamples: candidatesForAssign.slice(0, 8).map((r) => ({
            folder: r.folder,
            resolvedToProjectId:
              resolveProjectMapEntryForFolder(String(r.folder || '').trim(), projectMap as any)?.projectId ?? null
          }))
        };
      }
      return reply.send(body);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/plugins/native/unassign', async (req, reply) => {
    try {
      const payload = (req.body as Record<string, unknown>) || {};
      const workerName = String(payload.workerName || '').trim();
      const count = Math.max(0, Math.floor(Number(payload.count) || 0));
      if (!workerName) {
        return reply.status(400).send({ error: 'workerName is required' });
      }
      if (count < 1) {
        return reply.status(400).send({ error: 'count must be at least 1' });
      }
      const projectId = String(payload.projectId || '').trim();
      if (!projectId) {
        return reply.status(400).send({ error: 'projectId is required' });
      }

      const { project, folderList, workflow } = foldersForProject(store, projectId);
      if (!project) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      if (workflow === 'vlm-review') {
        return reply.status(400).send({ error: 'vlm-review projects use /api/plugins/vlm/unassign' });
      }

      const projectMap = store.readProjectMap() as Record<string, { projectId?: string | number }>;
      const typePg = typeClauseUnassign(workflow, 'pg');
      const typeLite = typeClauseUnassign(workflow, 'sqlite');
      const now = Date.now();

      let unassignCandidates: Array<{ id: string; folder: string }> = [];
      const ids: string[] = [];

      if (folderList.length > 0) {
        if (isPostgresBackend()) {
          if (!(await pgTableExists('tasks'))) {
            return reply.status(503).send({ error: 'tasks table missing' });
          }
          unassignCandidates = await pgReadQuery<{ id: string; folder: string }>(
            `SELECT id, folder FROM tasks
             WHERE "assignedWorker" = ?
             AND (${typePg})
             AND status NOT IN ${UNASSIGNABLE_STATUSES}
             ORDER BY "lastUpdated" ASC`,
            [workerName]
          );
        } else {
          const db = getWriteDb(dbPath);
          if (!hasTable(db, 'tasks')) {
            return reply.status(503).send({ error: 'tasks table missing' });
          }
          unassignCandidates = db
            .prepare(
              `SELECT id, folder FROM tasks
               WHERE assignedWorker = ?
               AND (${typeLite})
               AND status NOT IN ${UNASSIGNABLE_STATUSES}
               ORDER BY lastUpdated ASC`
            )
            .all(workerName) as Array<{ id: string; folder: string }>;
        }

        for (const row of unassignCandidates) {
          const resolved = resolveProjectMapEntryForFolder(String(row.folder || '').trim(), projectMap as any);
          if (String(resolved?.projectId ?? '').trim() !== projectId) continue;
          ids.push(row.id);
          if (ids.length >= count) break;
        }
      }

      if (isPostgresBackend()) {
        if (!(await pgTableExists('tasks'))) {
          return reply.status(503).send({ error: 'tasks table missing' });
        }
        await withPgWriteClient(async (client) => {
          await client.query('BEGIN');
          try {
            for (const id of ids) {
              const u = sqliteParamsToPg(
                sqliteDialectToPg(
                  `UPDATE tasks SET "assignedWorker" = NULL, status = 'TODO', "lastUpdated" = ? WHERE id = ?`
                ),
                [now, id]
              );
              await client.query(u.text, u.values);
            }
            await client.query('COMMIT');
          } catch (e) {
            await client.query('ROLLBACK');
            throw e;
          }
        });
      } else {
        const db = getWriteDb(dbPath);
        if (!hasTable(db, 'tasks')) {
          return reply.status(503).send({ error: 'tasks table missing' });
        }
        const updateStmt = db.prepare(
          `UPDATE tasks SET assignedWorker = NULL, status = 'TODO', lastUpdated = ? WHERE id = ?`
        );
        db.transaction(() => {
          for (const id of ids) {
            updateStmt.run(now, id);
          }
        })();
      }

      return reply.send({ unassigned: ids.length, taskIds: ids });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });
}
