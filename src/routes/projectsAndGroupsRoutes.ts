import fs from 'fs';
import type { FastifyInstance } from 'fastify';
import { getReadDb, getWriteDb, hasTable } from '../lib/dbConnection.js';
import { isPostgresBackend } from '../lib/databaseMode.js';
import { getPgWritePool, pgTableExists, pgWriteQuery } from '../lib/pgPool.js';
import {
  datasetProjectsTablesReady,
  deleteFolderProjectMapKeys,
  propagateAssignedWorkerToNativeSubtree,
  propagateAssignedWorkerToVlmSubtree,
  propagateProjectIdToTasksUnderFolder,
  upsertDatasetProjectFromStore,
  upsertFolderProjectMapRow
} from '../lib/datasetProjectsPg.js';
import { datasetsRelPathToImageUrlLikePrefix } from '../lib/sqlLike.js';
import type { DatasetsStore } from '../lib/datasetsStore.js';
import {
  createDatasetsStore,
  mergeUniqueTrimmedStrings,
  normalizeWorkflowSourceType,
  projectVlmSourceFilesListFromRow
} from '../lib/datasetsStore.js';
import { buildProjectOverview } from '../lib/buildProjectOverview.js';
import { buildProjectOverviewPg } from '../lib/buildProjectOverviewPg.js';
import { buildProjectDetailPayload } from '../lib/projectDetailBuilder.js';
import { buildProjectDetailPayloadPg } from '../lib/projectDetailBuilderPg.js';

/** 락 대기·쿼리 타임아웃 등 클라이언트/운영에 알리기 위한 HTTP 매핑 */
function httpFromPgClientError(e: unknown): { status: number; body: { error: string } } | null {
  const err = e as { code?: string; message?: string };
  const msg = typeof err?.message === 'string' ? err.message : '';
  if (err.code === '55P03' || /lock timeout/i.test(msg)) {
    return {
      status: 503,
      body: {
        error:
          'DB 락 대기 시간이 초과했습니다. 다른 동기화·긴 작업이 끝난 뒤 다시 시도하세요.'
      }
    };
  }
  if (err.code === '57014' || /statement timeout/i.test(msg)) {
    return {
      status: 504,
      body: { error: '쿼리 실행 시간이 초과했습니다. 데이터량이 많거나 서버가 바쁠 수 있습니다.' }
    };
  }
  if (
    /timeout exceeded when trying to connect/i.test(msg) ||
    /Connection terminated due to connection timeout/i.test(msg)
  ) {
    return {
      status: 503,
      body: {
        error:
          'DB 쓰기 연결을 풀에서 받지 못했습니다(PG_POOL_CONNECTION_TIMEOUT_MS). 다른 API가 연결을 모두 쓰고 있거나 PG_POOL_MAX가 부족할 수 있습니다.'
      }
    };
  }
  return null;
}

export function registerProjectsAndGroupsRoutes(
  app: FastifyInstance,
  opts: { dbPath: string; datasetsRoot: string; store?: DatasetsStore }
) {
  const { dbPath, datasetsRoot } = opts;
  const store = opts.store ?? createDatasetsStore(datasetsRoot);

  app.get('/api/projects/overview', async (req, reply) => {
    try {
      if (isPostgresBackend()) {
        const hasVlm = await pgTableExists('vlm_tasks');
        const payload = await buildProjectOverviewPg(store, hasVlm);
        return reply.send(payload);
      }
      const db = getReadDb(dbPath);
      const payload = buildProjectOverview(db, store, hasTable(db, 'vlm_tasks'));
      return reply.send(payload);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/projects/detail', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const projectId = String((Array.isArray(q.projectId) ? q.projectId[0] : q.projectId) || '').trim();
      const days = Math.max(1, Math.min(365, Number((Array.isArray(q.days) ? q.days[0] : q.days) || 30)));
      if (!projectId) {
        return reply.status(400).send({ error: 'projectId is required' });
      }
      if (isPostgresBackend()) {
        const payload = await buildProjectDetailPayloadPg(
          store,
          {
            hasVlmTasks: await pgTableExists('vlm_tasks'),
            hasVlmLogs: await pgTableExists('vlm_logs')
          },
          projectId,
          days
        );
        return reply.send(payload);
      }
      const db = getReadDb(dbPath);
      const payload = buildProjectDetailPayload(
        db,
        store,
        {
          hasVlmTasks: hasTable(db, 'vlm_tasks'),
          hasVlmLogs: hasTable(db, 'vlm_logs')
        },
        projectId,
        days
      );
      return reply.send(payload);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg === 'Project not found') {
        return reply.status(404).send({ error: msg });
      }
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/metrics', async (_req, reply) => {
    try {
      let overview: ReturnType<typeof buildProjectOverview>;
      if (isPostgresBackend()) {
        overview = (await buildProjectOverviewPg(store, await pgTableExists('vlm_tasks'))) as ReturnType<
          typeof buildProjectOverview
        >;
      } else {
        const db = getReadDb(dbPath);
        overview = buildProjectOverview(db, store, hasTable(db, 'vlm_tasks'));
      }
      let m =
        '# HELP yolo_project_target_total Target total tasks for a project\n# TYPE yolo_project_target_total gauge\n';
      for (const p of overview.projects as Record<string, unknown>[]) {
        m += `yolo_project_target_total{project_id="${p.id}",project_name="${p.name}",workflow="${p.workflowSourceType}",status="${p.status || 'ACTIVE'}"} ${p.targetTotal}\n`;
      }
      m +=
        '\n# HELP yolo_project_allocated_total Allocated tasks for a project\n# TYPE yolo_project_allocated_total gauge\n';
      for (const p of overview.projects as Record<string, unknown>[]) {
        m += `yolo_project_allocated_total{project_id="${p.id}",project_name="${p.name}",workflow="${p.workflowSourceType}",status="${p.status || 'ACTIVE'}"} ${p.allocated}\n`;
      }
      m +=
        '\n# HELP yolo_project_completed_total Completed tasks for a project\n# TYPE yolo_project_completed_total gauge\n';
      for (const p of overview.projects as Record<string, unknown>[]) {
        m += `yolo_project_completed_total{project_id="${p.id}",project_name="${p.name}",workflow="${p.workflowSourceType}",status="${p.status || 'ACTIVE'}"} ${p.completed}\n`;
      }
      m +=
        '\n# HELP yolo_project_progress_ratio Progress ratio (0-100) for a project\n# TYPE yolo_project_progress_ratio gauge\n';
      for (const p of overview.projects as Record<string, unknown>[]) {
        m += `yolo_project_progress_ratio{project_id="${p.id}",project_name="${p.name}",workflow="${p.workflowSourceType}",status="${p.status || 'ACTIVE'}"} ${p.progress}\n`;
      }
      m += `\n# HELP yolo_unassigned_folders_total Count of unassigned folders\n# TYPE yolo_unassigned_folders_total gauge\nyolo_unassigned_folders_total ${overview.unassigned.folderCount}\n`;
      m += `\n# HELP yolo_unassigned_tasks_total Count of unassigned tasks\n# TYPE yolo_unassigned_tasks_total gauge\nyolo_unassigned_tasks_total ${overview.unassigned.allocated}\n`;
      return reply.type('text/plain; version=0.0.4; charset=utf-8').send(m);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return reply.status(500).send(msg);
    }
  });

  app.post('/api/projects/archive', async (req, reply) => {
    try {
      const payload = (req.body as Record<string, unknown>) || {};
      const projectId = String(payload.projectId || '').trim();
      if (!projectId) {
        return reply.status(400).send({ error: 'projectId is required' });
      }
      const projects = store.readProjects();
      const project = projects[projectId];
      if (!project) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      const now = Date.now();
      const snapshot =
        payload.snapshot && typeof payload.snapshot === 'object'
          ? (payload.snapshot as Record<string, unknown>)
          : {
              project: {
                id: project.id,
                name: project.name,
                targetTotal: Number(project.targetTotal || 0),
                workflowSourceType: normalizeWorkflowSourceType(project.workflowSourceType),
                allocated: 0,
                completed: 0,
                progress: 0,
                folderCount: 0
              },
              workers: [],
              folders: [],
              trends: []
            };
      if (!snapshot.project || typeof snapshot.project !== 'object') snapshot.project = {};
      snapshot.project = {
        ...(snapshot.project as object),
        id: project.id,
        name: project.name,
        targetTotal: Number(project.targetTotal || 0),
        workflowSourceType: normalizeWorkflowSourceType(project.workflowSourceType),
        status: 'ARCHIVED'
      };
      projects[projectId] = {
        ...project,
        status: 'ARCHIVED',
        archivedAt: now,
        archiveSnapshot: snapshot,
        updatedAt: now
      };
      store.writeProjects(projects);
      return reply.send({ success: true, project: projects[projectId] });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/projects/restore', async (req, reply) => {
    try {
      const payload = (req.body as Record<string, unknown>) || {};
      const projectId = String(payload.projectId || '').trim();
      if (!projectId) {
        return reply.status(400).send({ error: 'projectId is required' });
      }
      const projects = store.readProjects();
      const project = projects[projectId];
      if (!project) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      projects[projectId] = {
        ...project,
        status: 'ACTIVE',
        updatedAt: Date.now()
      };
      store.writeProjects(projects);
      return reply.send({ success: true, project: projects[projectId] });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/projects/map', async (req, reply) => {
    try {
      return reply.send(store.readProjectMap());
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/projects/map', async (req, reply) => {
    try {
      const body = req.body as { folder?: string; projectId?: string | null };
      if (!body.folder) {
        return reply.status(400).send({ error: 'folder is required' });
      }
      const map = store.readProjectMap();
      const now = Date.now();
      const folderNorm = String(body.folder || '').replace(/\\/g, '/').replace(/\/+$/, '') || body.folder;
      req.log.info({ folder: folderNorm, projectId: body.projectId ?? null }, 'POST /api/projects/map start');
      /** _project_map.json 만 갱신. 워크플로·배정은 API 응답 시 규칙 우선 해석(mappingRulesApply). */
      if (!body.projectId) {
        delete map[folderNorm];
        if (String(body.folder) !== folderNorm) delete map[String(body.folder)];
      } else {
        map[folderNorm] = {
          projectId: String(body.projectId),
          updatedAt: now
        };
      }
      store.writeProjectMap(map);
      if (isPostgresBackend()) {
        const pool = getPgWritePool();
        const client = await pool.connect();
        try {
          if (await datasetProjectsTablesReady(client)) {
            if (!body.projectId) {
              await deleteFolderProjectMapKeys(client, [folderNorm, String(body.folder || '')]);
              const n = await propagateProjectIdToTasksUnderFolder(client, folderNorm, null);
              req.log.info({ folder: folderNorm, tasksClearedProjectId: n }, 'PG map removed + project_id cleared under folder');
            } else {
              await upsertDatasetProjectFromStore(client, store, String(body.projectId));
              await upsertFolderProjectMapRow(client, folderNorm, String(body.projectId), now);
              const n = await propagateProjectIdToTasksUnderFolder(
                client,
                folderNorm,
                String(body.projectId)
              );
              req.log.info({ folder: folderNorm, tasksUpdatedProjectId: n }, 'PG map set + project_id propagated');
            }
          }
        } finally {
          client.release();
        }
      }
      req.log.info({ folder: folderNorm }, 'POST /api/projects/map success');
      return reply.send({ success: true });
    } catch (e: unknown) {
      const mapped = httpFromPgClientError(e);
      if (mapped) {
        req.log.warn(e);
        return reply.status(mapped.status).send(mapped.body);
      }
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/worker-folder-map', async (req, reply) => {
    try {
      return reply.send(store.readWorkerFolderMap());
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/worker-folder-map', async (req, reply) => {
    try {
      const body = req.body as { folder?: string; workerName?: string | null };
      if (!body.folder) {
        return reply.status(400).send({ error: 'folder is required' });
      }
      const folderNorm = String(body.folder || '').replace(/\\/g, '/').replace(/\/+$/, '') || String(body.folder);
      const map = store.readWorkerFolderMap();
      const now = Date.now();
      const assignee =
        body.workerName == null ||
        String(body.workerName).trim() === '' ||
        String(body.workerName).trim().toLowerCase() === 'unassigned'
          ? null
          : String(body.workerName).trim();
      if (!assignee) {
        delete map[folderNorm];
      } else {
        map[folderNorm] = { workerName: assignee, updatedAt: now };
      }
      store.writeWorkerFolderMap(map);

      let tasksUpdated = 0;
      let vlmUpdated = 0;
      /** 배정 해제 시 맵뿐 아니라 해당 트리 tasks / vlm_tasks 의 assignedWorker 도 비움 */
      if (!assignee) {
        if (isPostgresBackend()) {
          const pool = getPgWritePool();
          const client = await pool.connect();
          try {
            tasksUpdated = await propagateAssignedWorkerToNativeSubtree(client, folderNorm, null, now);
            if (await pgTableExists('vlm_tasks')) {
              vlmUpdated = await propagateAssignedWorkerToVlmSubtree(client, folderNorm, null, now);
            }
            await client.query(
              `
              INSERT INTO folder_metadata (folder, "assignedWorker", tags, memo, "lastUpdated")
              VALUES ($1, NULL, NULL, NULL, $2)
              ON CONFLICT (folder) DO UPDATE SET
                "assignedWorker" = NULL,
                "lastUpdated" = EXCLUDED."lastUpdated"
            `,
              [folderNorm, now]
            );
          } finally {
            client.release();
          }
        } else {
          const db = getWriteDb(dbPath);
          const p = folderNorm;
          const likeFolder = `${p}/%`;
          const imgLike = datasetsRelPathToImageUrlLikePrefix(p);
          if (hasTable(db, 'vlm_tasks')) {
            if (imgLike) {
              vlmUpdated =
                db
                  .prepare(
                    `UPDATE vlm_tasks SET assignedWorker = ?, lastUpdated = ?
                     WHERE folder = ? OR folder LIKE ? OR imageUrl LIKE ? ESCAPE '\\'`
                  )
                  .run(null, now, p, likeFolder, imgLike).changes ?? 0;
            } else {
              vlmUpdated =
                db
                  .prepare(
                    'UPDATE vlm_tasks SET assignedWorker = ?, lastUpdated = ? WHERE folder = ? OR folder LIKE ?'
                  )
                  .run(null, now, p, likeFolder).changes ?? 0;
            }
          }
          if (imgLike) {
            tasksUpdated =
              db
                .prepare(
                  `UPDATE tasks SET assignedWorker = ?, lastUpdated = ?
                   WHERE COALESCE(sourceType, 'native-yolo') = 'native-yolo'
                     AND (folder = ? OR folder LIKE ? OR imageUrl LIKE ? ESCAPE '\\')`
                )
                .run(null, now, p, likeFolder, imgLike).changes ?? 0;
          } else {
            tasksUpdated =
              db
                .prepare(
                  `UPDATE tasks SET assignedWorker = ?, lastUpdated = ?
                   WHERE (folder = ? OR folder LIKE ?)
                     AND COALESCE(sourceType, 'native-yolo') = 'native-yolo'`
                )
                .run(null, now, p, likeFolder).changes ?? 0;
          }
          db.prepare(
            `
            INSERT INTO folder_metadata (folder, assignedWorker, tags, memo, lastUpdated)
            VALUES (?, NULL, NULL, NULL, ?)
            ON CONFLICT(folder) DO UPDATE SET assignedWorker = excluded.assignedWorker, lastUpdated = excluded.lastUpdated
          `
          ).run(p, now);
        }
        req.log.info(
          { folder: folderNorm, tasksUpdated, vlmUpdated },
          'POST /api/worker-folder-map cleared map + propagated assignedWorker NULL'
        );
      } else {
        req.log.info({ folder: folderNorm }, 'POST /api/worker-folder-map success (map only, no task row bulk update)');
      }
      return reply.send({ success: true, tasksUpdated, vlmUpdated });
    } catch (e: unknown) {
      const mapped = httpFromPgClientError(e);
      if (mapped) {
        req.log.warn(e);
        return reply.status(mapped.status).send(mapped.body);
      }
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/projects', async (req, reply) => {
    try {
      const projects = store.readProjects();
      const list = Object.values(projects)
        .map((row) => {
          const { archiveSnapshot: _a, ...rest } = row as Record<string, unknown>;
          return rest;
        })
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
      return reply.send(list);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/projects', async (req, reply) => {
    try {
      const body = req.body as {
        id?: string;
        name?: string;
        targetTotal?: number;
        workflowSourceType?: string;
        vlmSourceFile?: string;
        vlmSourceFiles?: unknown;
        classificationClasses?: unknown;
        visibleToWorkers?: boolean;
      };
      if (!body.name || !String(body.name).trim()) {
        return reply.status(400).send({ error: 'name is required' });
      }
      const now = Date.now();
      const projects = store.readProjects();
      let projectId = body.id ? String(body.id) : store.toProjectId(String(body.name));
      while (!body.id && projects[projectId]) {
        projectId = `${projectId}-${Math.floor(Math.random() * 1000)}`;
      }
      const existing = projects[projectId];
      const wfType = normalizeWorkflowSourceType(body.workflowSourceType || existing?.workflowSourceType);
      const classes =
        wfType === 'image-classification' && body.classificationClasses != null
          ? Array.isArray(body.classificationClasses)
            ? body.classificationClasses
            : []
          : existing?.classificationClasses || (wfType === 'image-classification' ? [] : undefined);
      const resolveNextVlmFiles = (): string[] => {
        if (Array.isArray(body.vlmSourceFiles)) {
          const u = mergeUniqueTrimmedStrings(
            (body.vlmSourceFiles as unknown[]).map((v) => String(v || ''))
          );
          if (u.length > 0) return u;
        }
        if (body.vlmSourceFile != null && String(body.vlmSourceFile).trim()) {
          return [String(body.vlmSourceFile).trim()];
        }
        return projectVlmSourceFilesListFromRow(existing as Record<string, unknown> | undefined);
      };
      const nextVlmFiles = wfType === 'vlm-review' ? resolveNextVlmFiles() : [];
      projects[projectId] = {
        id: projectId,
        name: String(body.name).trim(),
        targetTotal: Math.max(0, Number(body.targetTotal || 0)),
        workflowSourceType: wfType,
        vlmSourceFiles: wfType === 'vlm-review' && nextVlmFiles.length > 0 ? nextVlmFiles : undefined,
        vlmSourceFile: wfType === 'vlm-review' && nextVlmFiles.length > 0 ? nextVlmFiles[0] : undefined,
        classificationClasses: wfType === 'image-classification' ? classes : undefined,
        visibleToWorkers:
          body.visibleToWorkers === undefined
            ? existing?.visibleToWorkers === undefined
              ? true
              : Boolean(existing?.visibleToWorkers)
            : Boolean(body.visibleToWorkers),
        status: String(existing?.status || '').toUpperCase() === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE',
        archivedAt: Number(existing?.archivedAt || 0) || undefined,
        archiveSnapshot: existing?.archiveSnapshot,
        createdAt: Number(existing?.createdAt || now),
        updatedAt: now
      };
      store.writeProjects(projects);
      return reply.send({ success: true, project: projects[projectId] });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.delete('/api/projects', async (req, reply) => {
    try {
      const body = (req.body as { projectId?: string }) || {};
      if (!body.projectId) {
        return reply.status(400).send({ error: 'projectId is required' });
      }
      const projectId = String(body.projectId);
      const projects = store.readProjects();
      const project = projects[projectId];
      if (project) {
        const now = Date.now();
        const vlmSfList = projectVlmSourceFilesListFromRow(project as Record<string, unknown>);
        if (vlmSfList.length > 0) {
          if (isPostgresBackend()) {
            if (await pgTableExists('vlm_tasks')) {
              for (const sf of vlmSfList) {
                await pgWriteQuery(
                  'UPDATE vlm_tasks SET "assignedWorker" = NULL, "lastUpdated" = ? WHERE "sourceFile" = ?',
                  [now, sf]
                );
              }
            }
          } else {
            const db = getWriteDb(dbPath);
            if (hasTable(db, 'vlm_tasks')) {
              const stmt = db.prepare(
                'UPDATE vlm_tasks SET assignedWorker = NULL, lastUpdated = ? WHERE sourceFile = ?'
              );
              for (const sf of vlmSfList) {
                stmt.run(now, sf);
              }
            }
          }
        }
        delete projects[projectId];
        store.writeProjects(projects);
      }
      const map = store.readProjectMap();
      let mapChanged = false;
      for (const [folder, data] of Object.entries(map)) {
        if (data.projectId === projectId) {
          delete map[folder];
          mapChanged = true;
        }
      }
      if (mapChanged) {
        store.writeProjectMap(map);
      }
      return reply.send({ success: true });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/groups', async (req, reply) => {
    try {
      if (fs.existsSync(store.groupsPath)) {
        const content = fs.readFileSync(store.groupsPath, 'utf-8');
        return reply.type('application/json').send(JSON.parse(content));
      }
      return reply.send({});
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/groups', async (req, reply) => {
    try {
      const body = req.body as { folder?: string; groupName?: string };
      let groups: Record<string, unknown> = {};
      if (fs.existsSync(store.groupsPath)) {
        groups = JSON.parse(fs.readFileSync(store.groupsPath, 'utf-8'));
      }
      if (body.folder) {
        groups[body.folder] = { group: body.groupName };
        store.ensureDatasetsDir();
        fs.writeFileSync(store.groupsPath, JSON.stringify(groups, null, 2), 'utf-8');
      }
      return reply.send({ success: true });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });
}
