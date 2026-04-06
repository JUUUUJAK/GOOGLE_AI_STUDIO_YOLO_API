import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { getReadDb, getWriteDb, hasTable } from '../lib/dbConnection.js';
import { isPostgresBackend } from '../lib/databaseMode.js';
import {
  getPgWritePool,
  pgReadQuery,
  pgReadQueryOne,
  pgTableExists,
  pgWriteQuery,
  withPgWriteClient
} from '../lib/pgPool.js';
import { getValidWorkerUsernames } from '../lib/legacyMaps.js';
import { countImagesInDatasetScope } from '../lib/countDatasetImageFiles.js';
import { syncFilesToDb } from '../lib/syncFilesToDb.js';
import { syncFilesToDbPg } from '../lib/syncFilesToDbPg.js';
import { createSyncJob, getSyncJob, updateSyncJob } from '../lib/syncJobStore.js';
import type { DatasetsStore } from '../lib/datasetsStore.js';
import { buildDiskIncludePaths } from '../lib/syncIncludePathsBuild.js';
import {
  datasetProjectsTablesReady,
  propagateAssignedWorkerToNativeSubtree,
  propagateAssignedWorkerToVlmSubtree,
  propagateProjectIdToTasksUnderFolder,
  resolveActiveSyncFolderKeys,
  upsertDatasetProjectFromStore,
  upsertFolderProjectMapRow
} from '../lib/datasetProjectsPg.js';
import {
  deleteTasksUnderFolderPrefixesPg,
  deleteTasksUnderFolderPrefixesSqlite,
  pruneMissingFolderRootsPg,
  pruneMissingFolderRootsSqlite,
  pruneStaleFilesUnderFoldersPg,
  pruneStaleFilesUnderFoldersSqlite
} from '../lib/datasetsPruneScope.js';
import { applyMappingRulesToTaskRow, buildListWhereWithWorkerRules } from '../lib/mappingRulesApply.js';
import { datasetsRelPathToImageUrlLikePrefix, folderSubtreeMatchSql } from '../lib/sqlLike.js';

const LIST_COLS =
  'id, name, folder, imageUrl, txtPath, assignedWorker, status, reviewerNotes, isModified, lastUpdated, sourceType, sourceRefId, sourceFile';

const LIST_COLS_PG = `id, name, folder, "imageUrl", "txtPath", "assignedWorker", status, "reviewerNotes", "isModified", "lastUpdated", "sourceType", "sourceRefId", "sourceFile"`;

function buildListWhereFolderOnly(
  folderFilter: string,
  forPostgres: boolean
): { clause: string; params: unknown[] } {
  const sub = folderSubtreeMatchSql(folderFilter, forPostgres);
  if (!sub) return { clause: '', params: [] };
  return { clause: `WHERE ${sub.sql}`, params: sub.params };
}

function listWhereForSyncDelta(
  workerFilter: string,
  folderFilter: string,
  workerFolderMap: Record<string, { workerName: string; updatedAt: number }>,
  forPostgres: boolean
): { clause: string; params: unknown[] } {
  return workerFilter.trim()
    ? buildListWhereWithWorkerRules(workerFilter, folderFilter, workerFolderMap, forPostgres)
    : buildListWhereFolderOnly(folderFilter, forPostgres);
}

function mergeDeltaWhere(
  since: number,
  workerFilter: string,
  folderFilter: string,
  workerFolderMap: Record<string, { workerName: string; updatedAt: number }>,
  forPostgres: boolean
): { clause: string; params: unknown[] } {
  const tw = listWhereForSyncDelta(workerFilter, folderFilter, workerFolderMap, forPostgres);
  const inner = tw.clause.replace(/^WHERE\s+/i, '').trim();
  const lastCol = forPostgres ? '"lastUpdated"' : 'lastUpdated';
  if (inner) {
    return {
      clause: `WHERE (${lastCol} > ?) AND (${inner})`,
      params: [since, ...tw.params]
    };
  }
  return { clause: `WHERE ${lastCol} > ?`, params: [since] };
}

function readJsonSafe<T>(targetPath: string, fallback: T): T {
  try {
    if (!fs.existsSync(targetPath)) return fallback;
    const raw = fs.readFileSync(targetPath, 'utf-8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function registerSyncFolderAssignRoutes(
  app: FastifyInstance,
  opts: { dbPath: string; datasetsRoot: string; projectRoot: string; store: DatasetsStore }
) {
  const { dbPath, datasetsRoot, projectRoot, store } = opts;

  app.get('/api/folder-metadata', async (req, reply) => {
    try {
      if (isPostgresBackend()) {
        const data = await pgReadQuery<{
          folder: string;
          assignedWorker: string | null;
          tags: string | null;
          memo: string | null;
          lastUpdated: number | null;
        }>('SELECT * FROM folder_metadata', []);
        const result: Record<
          string,
          { assignedWorker: string | null; tags: unknown[]; memo: string | null; lastUpdated: number | null }
        > = {};
        for (const row of data) {
          result[row.folder] = {
            assignedWorker: row.assignedWorker,
            tags: row.tags ? JSON.parse(row.tags) : [],
            memo: row.memo,
            lastUpdated: row.lastUpdated
          };
        }
        return reply.type('application/json').send(result);
      }

      const db = getReadDb(dbPath);
      const data = db.prepare('SELECT * FROM folder_metadata').all() as Array<{
        folder: string;
        assignedWorker: string | null;
        tags: string | null;
        memo: string | null;
        lastUpdated: number | null;
      }>;
      const result: Record<
        string,
        { assignedWorker: string | null; tags: unknown[]; memo: string | null; lastUpdated: number | null }
      > = {};
      for (const row of data) {
        result[row.folder] = {
          assignedWorker: row.assignedWorker,
          tags: row.tags ? JSON.parse(row.tags) : [],
          memo: row.memo,
          lastUpdated: row.lastUpdated
        };
      }
      return reply.type('application/json').send(result);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/folder-metadata', async (req, reply) => {
    try {
      const body = req.body as { folder?: string; updates?: Record<string, unknown> };
      const folder = body.folder;
      const updates = body.updates;
      if (!folder) {
        return reply.status(400).send({ error: 'folder is required' });
      }

      if (isPostgresBackend()) {
        const existing = await pgReadQueryOne<Record<string, unknown>>(
          'SELECT * FROM folder_metadata WHERE folder = ?',
          [folder]
        );
        const merged = { ...(existing || {}), ...updates };
        await pgWriteQuery(
          `
        INSERT INTO folder_metadata (folder, "assignedWorker", tags, memo, "lastUpdated")
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (folder) DO UPDATE SET
          "assignedWorker" = EXCLUDED."assignedWorker",
          tags = EXCLUDED.tags,
          memo = EXCLUDED.memo,
          "lastUpdated" = EXCLUDED."lastUpdated"
      `,
          [
            folder,
            merged.assignedWorker ?? null,
            merged.tags != null ? JSON.stringify(merged.tags) : null,
            merged.memo ?? null,
            (merged.lastUpdated as number) || Date.now()
          ]
        );
        return reply.send({ success: true });
      }

      const db = getWriteDb(dbPath);
      const existing = db.prepare('SELECT * FROM folder_metadata WHERE folder = ?').get(folder) as
        | Record<string, unknown>
        | undefined;
      const merged = { ...(existing || {}), ...updates };

      db.prepare(
        `
        INSERT INTO folder_metadata (folder, assignedWorker, tags, memo, lastUpdated)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(folder) DO UPDATE SET
          assignedWorker = excluded.assignedWorker,
          tags = excluded.tags,
          memo = excluded.memo,
          lastUpdated = excluded.lastUpdated
      `
      ).run(
        folder,
        merged.assignedWorker ?? null,
        merged.tags != null ? JSON.stringify(merged.tags) : null,
        merged.memo ?? null,
        (merged.lastUpdated as number) || Date.now()
      );

      return reply.send({ success: true });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/assign-worker', async (req, reply) => {
    try {
      const { folderName, workerName } = req.body as {
        folderName?: string;
        workerName?: string;
      };
      if (!folderName) {
        return reply.status(400).send({ error: 'folderName is required' });
      }

      const datasetsDir = path.resolve(datasetsRoot);
      const assignee =
        !workerName || workerName === 'Unassigned' ? null : String(workerName).trim();

      const folderNorm =
        String(folderName || '').replace(/\\/g, '/').replace(/\/+$/, '') || String(folderName);

      if (isPostgresBackend()) {
        const now = Date.now();
        await withPgWriteClient(async (client) => {
          await propagateAssignedWorkerToNativeSubtree(client, folderNorm, assignee, now);
          if (await pgTableExists('vlm_tasks')) {
            await propagateAssignedWorkerToVlmSubtree(client, folderNorm, assignee, now);
          }
          await client.query(
            `
            INSERT INTO folder_metadata (folder, "assignedWorker", tags, memo, "lastUpdated")
            VALUES ($1, $2, NULL, NULL, $3)
            ON CONFLICT (folder) DO UPDATE SET
              "assignedWorker" = EXCLUDED."assignedWorker",
              "lastUpdated" = EXCLUDED."lastUpdated"
          `,
            [folderNorm, assignee, now]
          );
        });
      } else {
        const db = getWriteDb(dbPath);
        const now = Date.now();
        const likePrefix = `${folderNorm}/%`;

        if (hasTable(db, 'vlm_tasks')) {
          db.prepare(
            'UPDATE vlm_tasks SET assignedWorker = ?, lastUpdated = ? WHERE folder = ? OR folder LIKE ?'
          ).run(assignee, now, folderNorm, likePrefix);
        }
        db.prepare(
          `UPDATE tasks SET assignedWorker = ?, lastUpdated = ?
           WHERE (folder = ? OR folder LIKE ?) AND COALESCE(sourceType, 'native-yolo') = 'native-yolo'`
        ).run(assignee, now, folderNorm, likePrefix);

        db.prepare(
          `
        INSERT INTO folder_metadata (folder, assignedWorker, tags, memo, lastUpdated)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(folder) DO UPDATE SET assignedWorker = excluded.assignedWorker, lastUpdated = excluded.lastUpdated
      `
        ).run(folderNorm, assignee, null, null, now);
      }

      let sourcePath = path.join(datasetsDir, folderName);
      if (!fs.existsSync(sourcePath)) {
        const workers = fs
          .readdirSync(datasetsDir)
          .filter((f) => fs.statSync(path.join(datasetsDir, f)).isDirectory());
        for (const w of workers) {
          const p = path.join(datasetsDir, w, folderName);
          if (fs.existsSync(p)) {
            sourcePath = p;
            break;
          }
        }
      }

      if (!fs.existsSync(sourcePath)) {
        return reply.status(404).send({ error: 'Folder not found' });
      }

      let targetPath: string;
      if (!workerName || workerName === 'Unassigned') {
        targetPath = path.join(datasetsDir, folderName);
      } else {
        targetPath = path.join(datasetsDir, workerName, folderName);
        if (!fs.existsSync(path.join(datasetsDir, workerName))) {
          fs.mkdirSync(path.join(datasetsDir, workerName), { recursive: true });
        }
      }

      if (sourcePath !== targetPath) {
        if (fs.existsSync(targetPath)) {
          return reply.status(409).send({ error: 'Target folder already exists' });
        }
        fs.renameSync(sourcePath, targetPath);
      }

      return reply.send({ success: true });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/sync/job/:jobId', async (req, reply) => {
    const jobId = String((req.params as { jobId?: string }).jobId || '').trim();
    if (!jobId) return reply.status(400).send({ error: 'jobId required' });
    const job = getSyncJob(jobId);
    if (!job) return reply.status(404).send({ error: 'job not found' });
    return reply.send(job);
  });

  app.post('/api/sync', async (req, reply) => {
    try {
      const datasetsDir = path.resolve(datasetsRoot);
      if (!fs.existsSync(datasetsDir)) {
        return reply.type('application/json').send({ success: true });
      }

      const q = req.query as Record<string, string | string[] | undefined>;
      const pick = (k: string) => {
        const v = q[k];
        return Array.isArray(v) ? v[0] ?? '' : v ?? '';
      };
      const allowFull = pick('full') === '1';
      const excludeArchived = pick('excludeArchived') === '1';
      const projectId = pick('projectId').trim() || undefined;
      const foldersRaw = q.folders;
      const foldersFromQuery = (
        Array.isArray(foldersRaw) ? foldersRaw : foldersRaw ? [foldersRaw] : []
      )
        .map((s) => String(s).trim())
        .filter(Boolean);

      const projectMapPath = path.join(datasetsDir, '_project_map.json');
      const projectMap = readJsonSafe<Record<string, { projectId: string; updatedAt: number }>>(
        projectMapPath,
        {}
      );

      const folderNames: string[] = [];
      if (projectId) {
        Object.entries(projectMap).forEach(([folder, data]) => {
          if (data?.projectId === projectId) folderNames.push(folder);
        });
      }
      foldersFromQuery.forEach((f) => folderNames.push(f));
      const uniqueFolderNames = [...new Set(folderNames)];

      let includePaths: string[] = [];
      if (uniqueFolderNames.length > 0) {
        const validWorkers = getValidWorkerUsernames(projectRoot);
        const seen = new Set<string>();
        for (const folderName of uniqueFolderNames) {
          const candidates = [folderName, ...validWorkers.map((w) => `${w}/${folderName}`)];
          for (const relPath of candidates) {
            if (seen.has(relPath)) continue;
            const fullPath = path.join(datasetsDir, relPath);
            if (fs.existsSync(fullPath)) {
              seen.add(relPath);
              includePaths.push(relPath);
            }
          }
        }
      }

      if (isPostgresBackend()) {
        if (allowFull) {
          const jobId = createSyncJob();
          updateSyncJob(jobId, {
            status: 'running',
            phase: 'scan',
            message: excludeArchived
              ? '활성(비아카이브) 프로젝트 폴더만 스캔합니다…'
              : '동기화 시작…'
          });
          const rootDir = datasetsDir;
          void (async () => {
            const pool = getPgWritePool();
            const client = await pool.connect();
            try {
              if (excludeArchived) {
                const folderKeys = await resolveActiveSyncFolderKeys(client, store);
                const includePaths = buildDiskIncludePaths(rootDir, projectRoot, folderKeys);
                if (includePaths.length === 0) {
                  updateSyncJob(jobId, {
                    status: 'error',
                    error:
                      '활성 프로젝트에 매핑된 폴더가 없거나, datasets 아래에 해당 디스크 경로가 없습니다. 002 마이그레이션·시드(pg-seed-dataset-projects)를 확인하세요.',
                    message: '스캔할 활성 폴더가 없습니다.'
                  });
                  return;
                }
                updateSyncJob(jobId, {
                  phase: 'count',
                  message: '이미지 파일 수를 세는 중… (활성 폴더 범위)',
                  filesScanned: 0
                });
                const totalImages = countImagesInDatasetScope(rootDir, includePaths);
                updateSyncJob(jobId, {
                  phase: 'scan',
                  filesTotal: totalImages,
                  percent: totalImages > 0 ? 0 : undefined,
                  message: `이미지 ${totalImages.toLocaleString()}장 확인됨. DB 반영 중…`,
                  filesScanned: 0
                });
                await syncFilesToDbPg(client, rootDir, projectRoot, {
                  includePaths,
                  filesTotalHint: totalImages,
                  onProgress: (p) => {
                    updateSyncJob(jobId, {
                      status: 'running',
                      phase: p.phase,
                      filesScanned: p.filesScanned,
                      filesTotal: p.filesTotal,
                      percent: p.percent,
                      message: p.message || ''
                    });
                  }
                });
                updateSyncJob(jobId, {
                  status: 'done',
                  phase: 'done',
                  filesTotal: totalImages,
                  percent: 100,
                  message: `활성 프로젝트 폴더 ${includePaths.length}개 경로 동기화 완료 · 이미지 약 ${totalImages.toLocaleString()}장`
                });
              } else {
                updateSyncJob(jobId, {
                  phase: 'count',
                  message: '이미지 파일 수를 세는 중… (datasets 전체 트리)',
                  filesScanned: 0
                });
                const totalImages = countImagesInDatasetScope(rootDir, []);
                updateSyncJob(jobId, {
                  phase: 'scan',
                  filesTotal: totalImages,
                  percent: totalImages > 0 ? 0 : undefined,
                  message: `이미지 ${totalImages.toLocaleString()}장 확인됨. DB 반영 중…`,
                  filesScanned: 0
                });
                await syncFilesToDbPg(client, rootDir, projectRoot, {
                  filesTotalHint: totalImages,
                  onProgress: (p) => {
                    updateSyncJob(jobId, {
                      status: 'running',
                      phase: p.phase,
                      filesScanned: p.filesScanned,
                      filesTotal: p.filesTotal,
                      percent: p.percent,
                      message: p.message || ''
                    });
                  }
                });
                updateSyncJob(jobId, {
                  status: 'done',
                  phase: 'done',
                  filesTotal: totalImages,
                  percent: 100,
                  message: `전체 디스크 동기화 완료 · 이미지 약 ${totalImages.toLocaleString()}장`
                });
              }
            } catch (e: unknown) {
              const msg = e instanceof Error ? e.message : String(e);
              updateSyncJob(jobId, { status: 'error', error: msg, message: msg });
            } finally {
              client.release();
            }
          })();
          return reply.send({
            success: true,
            partial: false,
            pathsCount: 0,
            full: true,
            excludeArchived,
            async: true,
            jobId
          });
        }

        if (uniqueFolderNames.length > 0) {
          if (includePaths.length === 0) {
            return reply.status(400).send({
              error: '지정한 프로젝트/폴더에 해당하는 경로가 datasets 아래에 없습니다.',
              hint: '실제 디스크 경로를 확인하거나 full=1 로 전체 스캔(느림)을 사용하세요.'
            });
          }
          const partialJobId = createSyncJob();
          updateSyncJob(partialJobId, {
            status: 'running',
            phase: 'count',
            message: '이미지 파일 수를 세는 중… (선택 폴더)',
            filesScanned: 0
          });
          const pathsForJob = includePaths;
          void (async () => {
            const pool = getPgWritePool();
            const client = await pool.connect();
            try {
              const totalImages = countImagesInDatasetScope(datasetsDir, pathsForJob);
              updateSyncJob(partialJobId, {
                phase: 'scan',
                filesTotal: totalImages,
                percent: totalImages > 0 ? 0 : undefined,
                message: `이미지 ${totalImages.toLocaleString()}장 확인됨. DB 반영 중…`,
                filesScanned: 0
              });
              await syncFilesToDbPg(client, datasetsDir, projectRoot, {
                includePaths: pathsForJob,
                filesTotalHint: totalImages,
                onProgress: (p) => {
                  updateSyncJob(partialJobId, {
                    status: 'running',
                    phase: p.phase,
                    filesScanned: p.filesScanned,
                    filesTotal: p.filesTotal,
                    percent: p.percent,
                    message: p.message || ''
                  });
                }
              });
              updateSyncJob(partialJobId, {
                status: 'done',
                phase: 'done',
                filesTotal: totalImages,
                percent: 100,
                message: `선택 폴더 ${pathsForJob.length}개 경로 동기화 완료 · 이미지 약 ${totalImages.toLocaleString()}장`
              });
            } catch (e: unknown) {
              const msg = e instanceof Error ? e.message : String(e);
              updateSyncJob(partialJobId, { status: 'error', error: msg, message: msg });
            } finally {
              client.release();
            }
          })();
          return reply.send({
            success: true,
            partial: true,
            pathsCount: includePaths.length,
            async: true,
            jobId: partialJobId
          });
        }
        return reply.status(400).send({
          error:
            '디스크 스캔 범위가 없습니다. projectId 또는 folders 쿼리로 프로젝트(또는 폴더) 단위로 동기화하세요.',
          hint: '정말 datasets 전체를 스캔하려면 POST /api/sync?full=1 (시간이 오래 걸릴 수 있음)'
        });
      }

      const db = getWriteDb(dbPath);

      if (allowFull) {
        const jobId = createSyncJob();
        updateSyncJob(jobId, {
          status: 'running',
          phase: 'scan',
          message: 'SQLite 전체 스캔 중… (진행률은 완료 시점만 갱신됩니다)'
        });
        const rootDir = datasetsDir;
        void (async () => {
          try {
            updateSyncJob(jobId, {
              phase: 'count',
              message: '이미지 파일 수를 세는 중… (datasets 전체)',
              filesScanned: 0
            });
            const totalImages = countImagesInDatasetScope(rootDir, []);
            updateSyncJob(jobId, {
              phase: 'scan',
              filesTotal: totalImages,
              percent: totalImages > 0 ? 0 : undefined,
              message: `이미지 ${totalImages.toLocaleString()}장 확인됨. SQLite 전체 스캔 중… (중간 진행률 없음)`,
              filesScanned: 0
            });
            const wdb = getWriteDb(dbPath);
            syncFilesToDb(wdb, rootDir, projectRoot);
            updateSyncJob(jobId, {
              status: 'done',
              phase: 'done',
              filesScanned: totalImages,
              filesTotal: totalImages,
              percent: 100,
              message: `전체 디스크 동기화 완료 · 이미지 약 ${totalImages.toLocaleString()}장`
            });
          } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : String(e);
            updateSyncJob(jobId, { status: 'error', error: msg, message: msg });
          }
        })();
        return reply.send({
          success: true,
          partial: false,
          pathsCount: 0,
          full: true,
          async: true,
          jobId
        });
      }
      if (uniqueFolderNames.length > 0) {
        if (includePaths.length === 0) {
          return reply.status(400).send({
            error: '지정한 프로젝트/폴더에 해당하는 경로가 datasets 아래에 없습니다.',
            hint: '실제 디스크 경로를 확인하거나 full=1 로 전체 스캔(느림)을 사용하세요.'
          });
        }
        syncFilesToDb(db, datasetsDir, projectRoot, { includePaths });
        return reply.send({ success: true, partial: true, pathsCount: includePaths.length });
      }
      return reply.status(400).send({
        error:
          '디스크 스캔 범위가 없습니다. projectId 또는 folders 쿼리로 프로젝트(또는 폴더) 단위로 동기화하세요.',
        hint: '정말 datasets 전체를 스캔하려면 POST /api/sync?full=1 (시간이 오래 걸릴 수 있음)'
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/sync/delta', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const pick = (k: string) => {
        const v = q[k];
        return Array.isArray(v) ? v[0] ?? '' : v ?? '';
      };
      const since = parseInt(pick('since') || '0', 10);
      const workerFilter = pick('worker');
      const folderFilter = pick('folder');
      const wmap = store.readWorkerFolderMap();

      const { clause: whereClausePg, params: whereParams } = mergeDeltaWhere(
        since,
        workerFilter,
        folderFilter,
        wmap,
        true
      );
      const { clause: whereClauseSqlite, params: whereParamsSqlite } = mergeDeltaWhere(
        since,
        workerFilter,
        folderFilter,
        wmap,
        false
      );

      const pmap = store.readProjectMap();
      const projects = store.readProjects();
      const applyDeltaRow = (r: Record<string, unknown>) =>
        applyMappingRulesToTaskRow(r, pmap, projects, wmap);

      if (isPostgresBackend()) {
        const useVlm = await pgTableExists('vlm_tasks');
        let updatedTasks: unknown[];
        if (useVlm) {
          updatedTasks = await pgReadQuery(
            `
            SELECT merged_tasks.*, NULL::text AS "sourceData"
            FROM (
              SELECT ${LIST_COLS_PG} FROM tasks ${whereClausePg}
              UNION ALL
              SELECT ${LIST_COLS_PG} FROM vlm_tasks ${whereClausePg}
            ) merged_tasks
            ORDER BY merged_tasks."lastUpdated" ASC
          `,
            [...whereParams, ...whereParams]
          );
        } else {
          updatedTasks = await pgReadQuery(
            `
            SELECT ${LIST_COLS_PG}, NULL::text AS "sourceData" FROM tasks ${whereClausePg}
            ORDER BY "lastUpdated" ASC
          `,
            whereParams
          );
        }

        let updatedNorm = (updatedTasks as Record<string, unknown>[]).map(applyDeltaRow);
        if (workerFilter.trim()) {
          const wf = workerFilter.trim();
          updatedNorm = updatedNorm.filter((r) => String(r.assignedWorker ?? '').trim() === wf);
        }

        const deletedRows = await pgReadQuery<{ id: string }>(
          'SELECT id FROM deleted_tasks WHERE timestamp > ?',
          [since]
        );
        const deletedTasks = deletedRows.map((d) => d.id);

        return reply.send({
          updated: updatedNorm,
          deleted: deletedTasks,
          timestamp: Date.now()
        });
      }

      const db = getReadDb(dbPath);
      const useVlm = hasTable(db, 'vlm_tasks');
      let updatedTasks: unknown[];
      if (useVlm) {
        updatedTasks = db
          .prepare(
            `
            SELECT merged_tasks.*, NULL as sourceData
            FROM (
              SELECT ${LIST_COLS} FROM tasks ${whereClauseSqlite}
              UNION ALL
              SELECT ${LIST_COLS} FROM vlm_tasks ${whereClauseSqlite}
            ) merged_tasks
            ORDER BY lastUpdated ASC
          `
          )
          .all(...whereParamsSqlite, ...whereParamsSqlite);
      } else {
        updatedTasks = db
          .prepare(
            `
            SELECT ${LIST_COLS}, NULL as sourceData FROM tasks ${whereClauseSqlite}
            ORDER BY lastUpdated ASC
          `
          )
          .all(...whereParamsSqlite);
      }

      let updatedSqlite = (updatedTasks as Record<string, unknown>[]).map(applyDeltaRow);
      if (workerFilter.trim()) {
        const wf = workerFilter.trim();
        updatedSqlite = updatedSqlite.filter((r) => String(r.assignedWorker ?? '').trim() === wf);
      }

      const deletedRows = db
        .prepare('SELECT id FROM deleted_tasks WHERE timestamp > ?')
        .all(since) as { id: string }[];
      const deletedTasks = deletedRows.map((d) => d.id);

      return reply.send({
        updated: updatedSqlite,
        deleted: deletedTasks,
        timestamp: Date.now()
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  /**
   * 디스크 상 datasets 상대 경로를 프로젝트(및 선택 시 작업자)에 묶고 해당 트리만 동기화.
   * VLM식 “등록 후 DB에서 작업” 흐름에 맞춘 진입점.
   */
  app.post('/api/datasets/adopt', async (req, reply) => {
    try {
      const body = (req.body as {
        paths?: unknown;
        projectId?: string;
        assignedWorker?: string | null;
      }) || {};
      const projectId = String(body.projectId || '').trim();
      if (!projectId) {
        return reply.status(400).send({ error: 'projectId is required' });
      }
      const rawPaths = Array.isArray(body.paths) ? body.paths : [];
      const relPaths = rawPaths
        .map((p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, ''))
        .filter(Boolean);
      if (!relPaths.length) {
        return reply.status(400).send({ error: 'paths (non-empty string array) is required' });
      }

      const datasetsDir = path.resolve(datasetsRoot);
      if (!fs.existsSync(datasetsDir)) {
        return reply.status(400).send({ error: 'datasets root does not exist' });
      }

      const existing: string[] = [];
      const missing: string[] = [];
      for (const p of relPaths) {
        if (fs.existsSync(path.join(datasetsDir, p))) existing.push(p);
        else missing.push(p);
      }
      if (!existing.length) {
        return reply.status(400).send({
          error: '지정한 경로가 datasets 아래에 없습니다.',
          missingPaths: missing
        });
      }

      const map = store.readProjectMap();
      const now = Date.now();
      for (const p of existing) {
        map[p] = { projectId, updatedAt: now };
      }
      store.writeProjectMap(map);

      const assignee =
        body.assignedWorker == null ||
        String(body.assignedWorker).trim() === '' ||
        String(body.assignedWorker).trim().toLowerCase() === 'unassigned'
          ? null
          : String(body.assignedWorker).trim();

      const jobId = createSyncJob();
      updateSyncJob(jobId, {
        status: 'running',
        phase: 'map',
        filesScanned: 0,
        message: '_project_map.json 저장 완료. DB 동기화를 백그라운드에서 진행합니다…'
      });

      const runAdoptInBackground = async (): Promise<void> => {
        if (isPostgresBackend()) {
          const pool = getPgWritePool();
          const client = await pool.connect();
          try {
            const hasVlmTasks = await pgTableExists('vlm_tasks');
            if (await datasetProjectsTablesReady(client)) {
              updateSyncJob(jobId, { message: 'PostgreSQL: 프로젝트·폴더 매핑 반영 중…' });
              await upsertDatasetProjectFromStore(client, store, projectId);
              for (const p of existing) {
                await upsertFolderProjectMapRow(client, p, projectId, now);
                await propagateProjectIdToTasksUnderFolder(client, p, projectId);
              }
            }
            updateSyncJob(jobId, {
              phase: 'count',
              message: '이미지 파일 수를 세는 중… (등록 경로)',
              filesScanned: 0
            });
            const imageTotalForJob = countImagesInDatasetScope(datasetsDir, existing);
            updateSyncJob(jobId, {
              phase: 'scan',
              filesTotal: imageTotalForJob,
              percent: imageTotalForJob > 0 ? 0 : undefined,
              message: `이미지 ${imageTotalForJob.toLocaleString()}장 확인됨. DB 반영 중…`,
              filesScanned: 0
            });
            await syncFilesToDbPg(client, datasetsDir, projectRoot, {
              includePaths: existing,
              filesTotalHint: imageTotalForJob,
              onProgress: (p) => {
                updateSyncJob(jobId, {
                  status: 'running',
                  phase: p.phase,
                  filesScanned: p.filesScanned,
                  filesTotal: p.filesTotal,
                  percent: p.percent,
                  message: p.message || `이미지 ${p.filesScanned.toLocaleString()}개 처리 중…`
                });
              }
            });
            if (assignee != null) {
              updateSyncJob(jobId, {
                message: '작업자 배정을 DB에 반영하는 중…',
                filesScanned: getSyncJob(jobId)?.filesScanned ?? 0
              });
              for (const p of existing) {
                await propagateAssignedWorkerToNativeSubtree(client, p, assignee, now);
                if (hasVlmTasks) {
                  await propagateAssignedWorkerToVlmSubtree(client, p, assignee, now);
                }
                await client.query(
                  `
                  INSERT INTO folder_metadata (folder, "assignedWorker", tags, memo, "lastUpdated")
                  VALUES ($1, $2, NULL, NULL, $3)
                  ON CONFLICT (folder) DO UPDATE SET
                    "assignedWorker" = EXCLUDED."assignedWorker",
                    "lastUpdated" = EXCLUDED."lastUpdated"
                `,
                  [p, assignee, now]
                );
              }
            }
            const lastScan = getSyncJob(jobId)?.filesScanned ?? 0;
            updateSyncJob(jobId, {
              status: 'done',
              phase: 'done',
              filesScanned: lastScan,
              filesTotal: imageTotalForJob,
              percent: 100,
              message: `등록 완료 · 처리 ${lastScan.toLocaleString()}건 / 예상 ${imageTotalForJob.toLocaleString()}장 (${existing.length}개 경로)`
            });
          } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : String(e);
            updateSyncJob(jobId, { status: 'error', error: msg, message: msg });
          } finally {
            client.release();
          }
        } else {
          try {
            updateSyncJob(jobId, {
              phase: 'count',
              message: '이미지 파일 수를 세는 중… (등록 경로)',
              filesScanned: 0
            });
            const totalImagesSqlite = countImagesInDatasetScope(datasetsDir, existing);
            updateSyncJob(jobId, {
              phase: 'scan',
              filesTotal: totalImagesSqlite,
              percent: totalImagesSqlite > 0 ? 0 : undefined,
              filesScanned: 0,
              message: `이미지 ${totalImagesSqlite.toLocaleString()}장 확인됨. SQLite DB 반영 중…`
            });
            const db = getWriteDb(dbPath);
            syncFilesToDb(db, datasetsDir, projectRoot, { includePaths: existing });
            if (assignee != null) {
              for (const p of existing) {
                const imgLike = datasetsRelPathToImageUrlLikePrefix(p);
                const likeFolder = `${p}/%`;
                if (hasTable(db, 'vlm_tasks')) {
                  if (imgLike) {
                    db.prepare(
                      `UPDATE vlm_tasks SET assignedWorker = ?, lastUpdated = ?
                   WHERE folder = ? OR folder LIKE ? OR imageUrl LIKE ? ESCAPE '\\'`
                    ).run(assignee, now, p, likeFolder, imgLike);
                  } else {
                    db.prepare(
                      'UPDATE vlm_tasks SET assignedWorker = ?, lastUpdated = ? WHERE folder = ? OR folder LIKE ?'
                    ).run(assignee, now, p, likeFolder);
                  }
                }
                if (imgLike) {
                  db.prepare(
                    `UPDATE tasks SET assignedWorker = ?, lastUpdated = ?
                 WHERE COALESCE(sourceType, 'native-yolo') = 'native-yolo'
                   AND (folder = ? OR folder LIKE ? OR imageUrl LIKE ? ESCAPE '\\')`
                  ).run(assignee, now, p, likeFolder, imgLike);
                } else {
                  db.prepare(
                    `
                UPDATE tasks SET assignedWorker = ?, lastUpdated = ?
                WHERE (folder = ? OR folder LIKE ?)
                  AND COALESCE(sourceType, 'native-yolo') = 'native-yolo'
              `
                  ).run(assignee, now, p, likeFolder);
                }
                db.prepare(
                  `
              INSERT INTO folder_metadata (folder, assignedWorker, tags, memo, lastUpdated)
              VALUES (?, ?, NULL, NULL, ?)
              ON CONFLICT(folder) DO UPDATE SET assignedWorker = excluded.assignedWorker, lastUpdated = excluded.lastUpdated
            `
                ).run(p, assignee, now);
              }
            }
            updateSyncJob(jobId, {
              status: 'done',
              phase: 'done',
              filesScanned: totalImagesSqlite,
              filesTotal: totalImagesSqlite,
              percent: 100,
              message: `등록 완료 · 이미지 약 ${totalImagesSqlite.toLocaleString()}장 (${existing.length}개 경로 · SQLite는 스캔 중 중간 진행률 없음)`
            });
          } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : String(e);
            updateSyncJob(jobId, { status: 'error', error: msg, message: msg });
          }
        }
      };

      void runAdoptInBackground().catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        updateSyncJob(jobId, { status: 'error', error: msg, message: msg });
      });

      return reply.send({
        success: true,
        async: true,
        jobId,
        projectId,
        syncedPaths: existing,
        missingPaths: missing,
        assignedWorker: assignee
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  /**
   * 부분 동기화 등으로 DB에만 남은 작업 정리. 클라이언트는 dryRun 후 사용자 확인을 받고 실행하는 것을 권장.
   * - missing_folder_roots: paths 각각이 datasets 아래에 없을 때만, 해당 접두 imageUrl 작업 삭제
   * - stale_files_under_folders: 폴더는 디스크에 있어야 함; 그 아래에서 이미지 파일이 없는 행만 삭제
   * - delete_tasks_under_folders: folders 접두에 맞는 imageUrl 의 작업 전부 삭제(디스크 유무 무관, 동기화 시 재생성 가능)
   */
  app.post('/api/datasets/prune', async (req, reply) => {
    try {
      const body = (req.body as {
        kind?: string;
        paths?: unknown;
        folders?: unknown;
        dryRun?: boolean;
      }) || {};
      const kind = String(body.kind || '').trim();
      const dryRun = body.dryRun === true;
      const datasetsDir = path.resolve(datasetsRoot);

      if (kind === 'missing_folder_roots') {
        const rawPaths = Array.isArray(body.paths) ? body.paths : [];
        const paths = rawPaths.map((p) => String(p || '').trim()).filter(Boolean);
        if (!paths.length) {
          return reply.status(400).send({ error: 'paths (non-empty array) is required' });
        }
        if (isPostgresBackend()) {
          const pool = getPgWritePool();
          const client = await pool.connect();
          try {
            const result = await pruneMissingFolderRootsPg(client, datasetsDir, paths, dryRun);
            return reply.send({ success: true, ...result });
          } finally {
            client.release();
          }
        }
        const db = getWriteDb(dbPath);
        const result = pruneMissingFolderRootsSqlite(db, datasetsDir, paths, dryRun);
        return reply.send({ success: true, ...result });
      }

      if (kind === 'stale_files_under_folders') {
        const rawFolders = Array.isArray(body.folders) ? body.folders : [];
        const folders = rawFolders.map((p) => String(p || '').trim()).filter(Boolean);
        if (!folders.length) {
          return reply.status(400).send({ error: 'folders (non-empty array) is required' });
        }
        if (isPostgresBackend()) {
          const pool = getPgWritePool();
          const client = await pool.connect();
          try {
            const result = await pruneStaleFilesUnderFoldersPg(client, datasetsDir, folders, dryRun);
            return reply.send({ success: true, ...result });
          } finally {
            client.release();
          }
        }
        const db = getWriteDb(dbPath);
        const result = pruneStaleFilesUnderFoldersSqlite(db, datasetsDir, folders, dryRun);
        return reply.send({ success: true, ...result });
      }

      if (kind === 'delete_tasks_under_folders') {
        const rawFolders = Array.isArray(body.folders) ? body.folders : [];
        const folders = rawFolders.map((p) => String(p || '').trim()).filter(Boolean);
        if (!folders.length) {
          return reply.status(400).send({ error: 'folders (non-empty array) is required' });
        }
        if (isPostgresBackend()) {
          const pool = getPgWritePool();
          const client = await pool.connect();
          try {
            const result = await deleteTasksUnderFolderPrefixesPg(client, folders, dryRun);
            return reply.send({ success: true, ...result });
          } finally {
            client.release();
          }
        }
        const db = getWriteDb(dbPath);
        const result = deleteTasksUnderFolderPrefixesSqlite(db, folders, dryRun);
        return reply.send({ success: true, ...result });
      }

      return reply.status(400).send({
        error:
          'kind must be missing_folder_roots, stale_files_under_folders, or delete_tasks_under_folders'
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });
}
