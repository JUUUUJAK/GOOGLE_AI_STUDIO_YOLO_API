import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import BetterSqlite3 from 'better-sqlite3';

type SqliteDatabase = InstanceType<typeof BetterSqlite3>;
import { getReadDb, getWriteDb, hasTable } from '../lib/dbConnection.js';
import { isPostgresBackend } from '../lib/databaseMode.js';
import { pgReadQuery, pgTableExists, pgWriteQuery, withPgWriteClient } from '../lib/pgPool.js';
import { sqliteDialectToPg, sqliteParamsToPg } from '../lib/sqlPlaceholders.js';
import {
  listVlmExportFilesFromDbPg,
  VLM_LOG_UPSERT_MIGRATE_PG,
  VLM_TASK_UPSERT_IMPORT_PG,
  VLM_TASK_UPSERT_MIGRATE_PG,
  vlmMigrateLogToPgParams,
  vlmTaskRecordToPgParams
} from '../lib/pluginsVlmPg.js';
import type { DatasetsStore } from '../lib/datasetsStore.js';
import { normalizeWorkflowSourceType, projectVlmSourceFilesListFromRow } from '../lib/datasetsStore.js';
import { buildClassificationExportTasksWhere } from '../lib/sqlLike.js';
import {
  buildVlmFolderName,
  getVlmDbPath,
  listVlmExportFilesFromDb,
  listVlmImportJsonFiles,
  mergeVlmConversationAnswer,
  normalizeJsonItemToTask,
  normalizeVlmToTaskStatus,
  parseVlmTimestamp,
  readVlmRows,
  toExportResultLabel,
  toNumericLike
} from '../lib/vlmPluginHelpers.js';

function handleClassificationExport(
  reply: FastifyReply,
  projectId: string,
  format: string,
  store: DatasetsStore,
  db: SqliteDatabase,
  datasetsRoot: string
) {
  const fmt = format.toLowerCase() === 'csv' ? 'csv' : 'json';
  if (!projectId) {
    return reply.status(400).send({ error: 'projectId is required' });
  }
  const projects = store.readProjects();
  const project = projects[projectId];
  if (!project || normalizeWorkflowSourceType(project.workflowSourceType) !== 'image-classification') {
    return reply.status(400).send({ error: 'Project not found or not an image-classification project' });
  }
  const projectMap = store.readProjectMap();
  const pidNorm = String(projectId).trim();
  const folders = Object.entries(projectMap)
    .filter(([, data]) => String(data?.projectId ?? '').trim() === pidNorm)
    .map(([folder]) => folder);
  const classificationClasses = Array.isArray(project.classificationClasses) ? project.classificationClasses : [];
  const classMap = new Map(classificationClasses.map((c: { id: number; name: string }) => [Number(c.id), String(c.name || '')]));

  const exportDir = path.resolve(datasetsRoot, 'classification_export');
  fs.mkdirSync(exportDir, { recursive: true });
  const fileName = `classification_${projectId}.${fmt}`;
  const filePath = path.join(exportDir, fileName);
  const relativePath = `datasets/classification_export/${fileName}`;

  const { sql: whereSql, params: whereParams } = buildClassificationExportTasksWhere(folders, null, false);

  let content: string;
  if (whereSql === '0') {
    content = fmt === 'csv' ? 'id,imageUrl,folder,classId,className,status\n' : JSON.stringify([], null, 2);
  } else {
    /** 맵 루트 + 하위 folder·imageUrl (SQLite). sourceType 필터 없음 — 분류 행이 native-yolo로 남는 경우 대비 */
    const rows = db
      .prepare(`SELECT id, name, folder, imageUrl, status, sourceData FROM tasks WHERE ${whereSql}`)
      .all(...whereParams) as Record<string, unknown>[];

    const rowsWithClass = rows.map((row) => {
      let classId: number | null = null;
      try {
        if (row.sourceData) {
          const parsed = JSON.parse(String(row.sourceData)) as { classId?: unknown };
          if (parsed && typeof parsed.classId !== 'undefined') classId = Number(parsed.classId);
        }
      } catch {
        /* ignore */
      }
      const className = classId != null ? (classMap.get(classId) ?? '') : '';
      return {
        id: row.id,
        imageUrl: row.imageUrl || '',
        folder: row.folder || '',
        classId,
        className,
        status: row.status || ''
      };
    });

    if (fmt === 'csv') {
      const header = 'id,imageUrl,folder,classId,className,status';
      const escape = (v: unknown) => {
        const s = String(v ?? '');
        if (s.includes(',') || s.includes('"') || s.includes('\n')) return `"${s.replace(/"/g, '""')}"`;
        return s;
      };
      const lines = [
        header,
        ...rowsWithClass.map((r) =>
          [r.id, r.imageUrl, r.folder, r.classId, r.className, r.status].map(escape).join(',')
        )
      ];
      content = lines.join('\n');
    } else {
      content = JSON.stringify(rowsWithClass, null, 2);
    }
  }

  fs.writeFileSync(filePath, content, 'utf-8');
  return reply.send({ success: true, path: relativePath });
}

async function handleClassificationExportPg(
  reply: FastifyReply,
  projectId: string,
  format: string,
  store: DatasetsStore,
  datasetsRoot: string
) {
  const fmt = format.toLowerCase() === 'csv' ? 'csv' : 'json';
  if (!projectId) {
    return reply.status(400).send({ error: 'projectId is required' });
  }
  const projects = store.readProjects();
  const project = projects[projectId];
  if (!project || normalizeWorkflowSourceType(project.workflowSourceType) !== 'image-classification') {
    return reply.status(400).send({ error: 'Project not found or not an image-classification project' });
  }
  const projectMap = store.readProjectMap();
  const pidNorm = String(projectId).trim();
  const foldersFromJson = Object.entries(projectMap)
    .filter(([, data]) => String(data?.projectId ?? '').trim() === pidNorm)
    .map(([folder]) => folder);

  const folderRoots = new Set<string>(
    foldersFromJson.map((f) => String(f || '').trim()).filter(Boolean)
  );
  if (await pgTableExists('folder_project_map')) {
    try {
      const mapRows = await pgReadQuery<{ folder: string }>(
        'SELECT folder FROM folder_project_map WHERE project_id = ?',
        [pidNorm]
      );
      for (const r of mapRows) {
        const f = String(r.folder || '').trim();
        if (f) folderRoots.add(f);
      }
    } catch {
      /* ignore */
    }
  }

  const classificationClasses = Array.isArray(project.classificationClasses) ? project.classificationClasses : [];
  const classMap = new Map(classificationClasses.map((c: { id: number; name: string }) => [Number(c.id), String(c.name || '')]));

  const exportDir = path.resolve(datasetsRoot, 'classification_export');
  fs.mkdirSync(exportDir, { recursive: true });
  const fileName = `classification_${projectId}.${fmt}`;
  const filePath = path.join(exportDir, fileName);
  const relativePath = `datasets/classification_export/${fileName}`;

  const { sql: whereSql, params: whereParams } = buildClassificationExportTasksWhere(
    [...folderRoots],
    pidNorm,
    true
  );

  let content: string;
  if (whereSql === '0') {
    content = fmt === 'csv' ? 'id,imageUrl,folder,classId,className,status\n' : JSON.stringify([], null, 2);
  } else {
    const rows = await pgReadQuery<Record<string, unknown>>(
      `SELECT id, name, folder, "imageUrl", status, "sourceData" FROM tasks WHERE ${whereSql}`,
      whereParams
    );

    const rowsWithClass = rows.map((row) => {
      let classId: number | null = null;
      try {
        if (row.sourceData) {
          const parsed = JSON.parse(String(row.sourceData)) as { classId?: unknown };
          if (parsed && typeof parsed.classId !== 'undefined') classId = Number(parsed.classId);
        }
      } catch {
        /* ignore */
      }
      const className = classId != null ? (classMap.get(classId) ?? '') : '';
      return {
        id: row.id,
        imageUrl: row.imageUrl || '',
        folder: row.folder || '',
        classId,
        className,
        status: row.status || ''
      };
    });

    if (fmt === 'csv') {
      const header = 'id,imageUrl,folder,classId,className,status';
      const escape = (v: unknown) => {
        const s = String(v ?? '');
        if (s.includes(',') || s.includes('"') || s.includes('\n')) return `"${s.replace(/"/g, '""')}"`;
        return s;
      };
      const lines = [
        header,
        ...rowsWithClass.map((r) =>
          [r.id, r.imageUrl, r.folder, r.classId, r.className, r.status].map(escape).join(',')
        )
      ];
      content = lines.join('\n');
    } else {
      content = JSON.stringify(rowsWithClass, null, 2);
    }
  }

  fs.writeFileSync(filePath, content, 'utf-8');
  return reply.send({ success: true, path: relativePath });
}

export function registerPluginsVlmRoutes(
  app: FastifyInstance,
  opts: { dbPath: string; datasetsRoot: string; projectRoot: string; store: DatasetsStore }
) {
  const { dbPath, datasetsRoot, projectRoot, store } = opts;
  const datasetsDir = path.resolve(datasetsRoot);
  const vlmDbPath = getVlmDbPath(projectRoot);

  const classExportPaths = ['/api/plugins/classification/export', '/api/export/classification'];
  for (const p of classExportPaths) {
    app.get(p, async (req, reply) => {
      try {
        const q = req.query as Record<string, string | string[] | undefined>;
        const pid = (Array.isArray(q.projectId) ? q.projectId[0] : q.projectId) || '';
        const fmt = (Array.isArray(q.format) ? q.format[0] : q.format) || 'json';
        if (isPostgresBackend()) {
          return handleClassificationExportPg(reply, String(pid).trim(), String(fmt), store, datasetsDir);
        }
        const db = getReadDb(dbPath);
        return handleClassificationExport(reply, String(pid).trim(), String(fmt), store, db, datasetsDir);
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        req.log.error(e);
        return reply.status(500).send({ error: msg });
      }
    });
  }

  app.get('/api/plugins', async (_req, reply) => {
    return reply.send({
      plugins: [
        { sourceType: 'native-yolo', label: 'Native YOLO', supportsWorkflow: true, supportsMigration: false },
        { sourceType: 'vlm-review', label: 'VLM Review', supportsWorkflow: true, supportsMigration: true }
      ]
    });
  });

  app.get('/api/plugins/vlm/dry-run', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const limit = Math.max(1, Math.min(1000, Number((Array.isArray(q.limit) ? q.limit[0] : q.limit) || 100)));
      const offset = Math.max(0, Number((Array.isArray(q.offset) ? q.offset[0] : q.offset) || 0));
      const { total, rows } = readVlmRows(vlmDbPath, limit, offset);
      const sample = (rows as Record<string, unknown>[]).slice(0, 10).map((row) => {
        let parsedData: Record<string, unknown> | null = null;
        try {
          parsedData = row?.data ? (JSON.parse(String(row.data)) as Record<string, unknown>) : null;
        } catch {
          /* ignore */
        }
        const sourceFile = String(row?.source_file || 'vlm_unknown.json');
        const sourceRefId = String(row?.original_id || row?.id || '');
        const taskId = `vlm:${sourceFile}:${sourceRefId}`;
        const imageValue = String(parsedData?.image || '').trim();
        const status = normalizeVlmToTaskStatus(row?.status, row?.rating_code);
        return {
          taskId,
          sourceFile,
          sourceRefId,
          image: imageValue || null,
          mappedFolder: buildVlmFolderName(sourceFile),
          mappedStatus: status,
          assignedWorker: String(row?.assigned_to || row?.user || '').trim() || null,
          completedAt: parseVlmTimestamp(row?.completed_at),
          validatedAt: parseVlmTimestamp(row?.valid_at)
        };
      });
      return reply.send({ total, limit, offset, sampleCount: sample.length, sample });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/plugins/vlm/import-json/files', async (req, reply) => {
    try {
      const countBySource = new Map<string, number>();
      if (isPostgresBackend()) {
        if (await pgTableExists('vlm_tasks')) {
          try {
            const rows = await pgReadQuery<{ sourceFile: string; cnt: string }>(
              `
            SELECT "sourceFile", COUNT(*)::bigint as cnt FROM vlm_tasks
            WHERE "assignedWorker" IS NOT NULL AND TRIM("assignedWorker") <> ''
            GROUP BY "sourceFile"
          `,
              []
            );
            for (const r of rows) {
              countBySource.set(String(r.sourceFile || ''), Number(r.cnt || 0));
            }
          } catch {
            /* ignore */
          }
        }
      } else {
        const db = getReadDb(dbPath);
        if (hasTable(db, 'vlm_tasks')) {
          try {
            const rows = db
              .prepare(
                `
            SELECT sourceFile, COUNT(*) as cnt FROM vlm_tasks
            WHERE assignedWorker IS NOT NULL AND TRIM(assignedWorker) <> ''
            GROUP BY sourceFile
          `
              )
              .all() as Array<{ sourceFile: string; cnt: number }>;
            for (const r of rows) {
              countBySource.set(String(r.sourceFile || ''), Number(r.cnt || 0));
            }
          } catch {
            /* ignore */
          }
        }
      }
      const files = listVlmImportJsonFiles(datasetsDir).map((f) => {
        const stat = fs.statSync(f.absolutePath);
        let totalRows = 0;
        let parseError = '';
        try {
          const raw = fs.readFileSync(f.absolutePath, 'utf-8');
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            totalRows = parsed.length;
          } else {
            parseError = 'JSON root must be an array';
          }
        } catch (e: unknown) {
          parseError = e instanceof Error ? e.message : 'Invalid JSON';
        }
        const alreadyImportedCount = countBySource.get(f.fileName) ?? 0;
        return {
          fileName: f.fileName,
          relativePath: f.relativePath,
          size: Number(stat.size || 0),
          modifiedAt: Number(stat.mtimeMs || 0),
          totalRows,
          parseError,
          alreadyImportedCount
        };
      });
      return reply.send({ files });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/plugins/vlm/export-json/files', async (req, reply) => {
    try {
      if (isPostgresBackend()) {
        if (!(await pgTableExists('vlm_tasks'))) {
          return reply.send({ files: [] });
        }
        const files = await listVlmExportFilesFromDbPg();
        return reply.send({ files });
      }
      const db = getReadDb(dbPath);
      if (!hasTable(db, 'vlm_tasks')) {
        return reply.send({ files: [] });
      }
      const files = listVlmExportFilesFromDb(db);
      return reply.send({ files });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/plugins/vlm/assign/source-files', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const projectId = String((Array.isArray(q.projectId) ? q.projectId[0] : q.projectId) || '').trim();
      const projectMap = store.readProjectMap();
      const folderList = projectId
        ? Object.entries(projectMap)
            .filter(([, v]) => v?.projectId === projectId)
            .map(([folder]) => folder)
        : [];
      const folderPlaceholders = folderList.length > 0 ? folderList.map(() => '?').join(',') : '';
      const folderFilter = folderList.length > 0 ? `AND folder IN (${folderPlaceholders})` : '';

      let rows: Array<{ sourceFile: string; total: number; unassigned: number }>;

      if (isPostgresBackend()) {
        if (!(await pgTableExists('vlm_tasks'))) {
          return reply.send({ sourceFiles: [] });
        }
        const baseSql = `
                  SELECT "sourceFile",
                    COUNT(*)::bigint as total,
                    COUNT(*) FILTER (WHERE "assignedWorker" IS NULL OR TRIM(COALESCE("assignedWorker", '')) = '')::bigint as unassigned
                  FROM vlm_tasks
                  WHERE 1=1 ${folderFilter}
                  GROUP BY "sourceFile"
                  ORDER BY "sourceFile" ASC
                `;
        const raw =
          folderList.length > 0
            ? await pgReadQuery<Record<string, unknown>>(baseSql, [...folderList])
            : await pgReadQuery<Record<string, unknown>>(
                `
                  SELECT "sourceFile",
                    COUNT(*)::bigint as total,
                    COUNT(*) FILTER (WHERE "assignedWorker" IS NULL OR TRIM(COALESCE("assignedWorker", '')) = '')::bigint as unassigned
                  FROM vlm_tasks
                  GROUP BY "sourceFile"
                  ORDER BY "sourceFile" ASC
                `,
                []
              );
        rows = raw.map((r) => ({
          sourceFile: String(r.sourceFile || ''),
          total: Number(r.total || 0),
          unassigned: Number(r.unassigned || 0)
        }));
      } else {
        const db = getReadDb(dbPath);
        if (!hasTable(db, 'vlm_tasks')) {
          return reply.send({ sourceFiles: [] });
        }
        rows = (
          folderList.length > 0
            ? db
                .prepare(
                  `
                  SELECT sourceFile,
                    COUNT(*) as total,
                    COUNT(CASE WHEN assignedWorker IS NULL OR TRIM(COALESCE(assignedWorker, '')) = '' THEN 1 END) as unassigned
                  FROM vlm_tasks
                  WHERE 1=1 ${folderFilter}
                  GROUP BY sourceFile
                  ORDER BY sourceFile ASC
                `
                )
                .all(...folderList)
            : db
                .prepare(
                  `
                  SELECT sourceFile,
                    COUNT(*) as total,
                    COUNT(CASE WHEN assignedWorker IS NULL OR TRIM(COALESCE(assignedWorker, '')) = '' THEN 1 END) as unassigned
                  FROM vlm_tasks
                  GROUP BY sourceFile
                  ORDER BY sourceFile ASC
                `
                )
                .all()
        ) as Array<{ sourceFile: string; total: number; unassigned: number }>;
      }
      const list = rows.map((r) => ({
        sourceFile: String(r.sourceFile || ''),
        total: Number(r.total || 0),
        unassigned: Number(r.unassigned || 0)
      }));
      return reply.send({ sourceFiles: list });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/plugins/vlm/import-json', async (req, reply) => {
    try {
      const payload = (req.body as Record<string, unknown>) || {};
      const commit = Boolean(payload.commit === true);
      const sourceFiles = Array.isArray(payload.sourceFiles)
        ? (payload.sourceFiles as unknown[]).map((v) => String(v || '').trim()).filter(Boolean)
        : [];
      if (sourceFiles.length === 0) {
        return reply.status(400).send({ error: 'sourceFiles is required' });
      }
      const imagePathMappings = Array.isArray(payload.imagePathMappings)
        ? (payload.imagePathMappings as { from?: string; to?: string }[]).map((rule) => ({
            from: String(rule?.from || ''),
            to: String(rule?.to || '')
          }))
        : [];
      const fileMap = new Map(listVlmImportJsonFiles(datasetsDir).map((f) => [f.fileName, f.absolutePath]));
      const rows: { sourceFile: string; item: Record<string, unknown> }[] = [];
      const invalidFiles: string[] = [];
      for (const fileName of sourceFiles) {
        const absolutePath = fileMap.get(fileName);
        if (!absolutePath) {
          invalidFiles.push(fileName);
          continue;
        }
        const raw = fs.readFileSync(absolutePath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) {
          invalidFiles.push(fileName);
          continue;
        }
        for (const item of parsed as Record<string, unknown>[]) {
          rows.push({ sourceFile: fileName, item });
        }
      }
      if (invalidFiles.length > 0) {
        return reply.status(400).send({ error: `invalid files: ${invalidFiles.join(', ')}` });
      }

      const assignees = Array.isArray(payload.assignees)
        ? (payload.assignees as unknown[]).map((v) => String(v || '').trim()).filter(Boolean)
        : [];
      const assignCount = Math.max(0, Math.floor(Number(payload.assignCount) || 0));
      const keepUnassigned = Boolean(payload.keepUnassigned === true);

      const transformed = rows
        .map((row) => normalizeJsonItemToTask(datasetsDir, row.item, row.sourceFile, imagePathMappings))
        .sort((a, b) => {
          const sourceCmp = String(a.sourceFile || '').localeCompare(String(b.sourceFile || ''));
          if (sourceCmp !== 0) return sourceCmp;
          return toNumericLike(a.sourceRefId) - toNumericLike(b.sourceRefId);
        });
      const total = transformed.length;
      const missingImages = transformed.filter((row) => !row.imageExists).length;

      let alreadyAssignedIds: Set<string>;
      if (isPostgresBackend()) {
        if (!(await pgTableExists('vlm_tasks'))) {
          return reply.status(503).send({ error: 'vlm_tasks table missing' });
        }
        const ar = await pgReadQuery<{ id: string }>(
          `SELECT id FROM vlm_tasks WHERE "assignedWorker" IS NOT NULL AND TRIM("assignedWorker") <> ''`,
          []
        );
        alreadyAssignedIds = new Set(ar.map((r) => r.id));
      } else {
        const db = getWriteDb(dbPath);
        if (!hasTable(db, 'vlm_tasks')) {
          return reply.status(503).send({ error: 'vlm_tasks table missing' });
        }
        alreadyAssignedIds = new Set(
          (
            db
              .prepare("SELECT id FROM vlm_tasks WHERE assignedWorker IS NOT NULL AND TRIM(assignedWorker) <> ''")
              .all() as { id: string }[]
          ).map((r) => r.id)
        );
      }

      const unassignedInImport = transformed.filter((t) => !alreadyAssignedIds.has(t.taskId));
      const skippedAlreadyAssigned = total - unassignedInImport.length;
      const toAssignLimit = assignCount > 0 ? assignCount : unassignedInImport.length;
      const toAssign = unassignedInImport.slice(0, toAssignLimit);
      const remainUnassigned = unassignedInImport.slice(toAssignLimit);

      if (assignees.length > 0) {
        toAssign.forEach((item, idx) => {
          (item.taskRecord as { assignedWorker: string | null }).assignedWorker = assignees[idx % assignees.length];
        });
      }
      if (keepUnassigned) {
        remainUnassigned.forEach((item) => {
          (item.taskRecord as { assignedWorker: string | null }).assignedWorker = null;
        });
      } else if (assignees.length > 0) {
        remainUnassigned.forEach((item, idx) => {
          (item.taskRecord as { assignedWorker: string | null }).assignedWorker = assignees[idx % assignees.length];
        });
      }

      if (commit) {
        if (isPostgresBackend()) {
          await withPgWriteClient(async (client) => {
            await client.query('BEGIN');
            try {
              for (const row of transformed) {
                const q = sqliteParamsToPg(
                  sqliteDialectToPg(VLM_TASK_UPSERT_IMPORT_PG),
                  vlmTaskRecordToPgParams(row.taskRecord as Record<string, unknown>)
                );
                await client.query(q.text, q.values);
              }
              await client.query('COMMIT');
            } catch (e) {
              await client.query('ROLLBACK');
              throw e;
            }
          });
        } else {
          const db = getWriteDb(dbPath);
          const insertTask = db.prepare(`
                INSERT INTO vlm_tasks (
                  id, name, folder, imageUrl, txtPath, assignedWorker, status, reviewerNotes, isModified, lastUpdated,
                  sourceType, sourceRefId, sourceFile, sourceData
                ) VALUES (
                  @id, @name, @folder, @imageUrl, @txtPath, @assignedWorker, @status, @reviewerNotes, @isModified, @lastUpdated,
                  @sourceType, @sourceRefId, @sourceFile, @sourceData
                )
                ON CONFLICT(id) DO UPDATE SET
                  name = excluded.name,
                  folder = excluded.folder,
                  imageUrl = excluded.imageUrl,
                  txtPath = excluded.txtPath,
                  assignedWorker = COALESCE(vlm_tasks.assignedWorker, excluded.assignedWorker),
                  status = excluded.status,
                  reviewerNotes = excluded.reviewerNotes,
                  isModified = excluded.isModified,
                  lastUpdated = excluded.lastUpdated,
                  sourceType = excluded.sourceType,
                  sourceRefId = excluded.sourceRefId,
                  sourceFile = excluded.sourceFile,
                  sourceData = excluded.sourceData
              `);
          db.transaction(() => {
            for (const row of transformed) {
              insertTask.run(row.taskRecord);
            }
          })();
        }
      }

      return reply.send({
        success: true,
        commit,
        total,
        assignedCount: toAssign.length + (keepUnassigned ? 0 : remainUnassigned.length),
        unassignedCount: keepUnassigned ? remainUnassigned.length : 0,
        skippedAlreadyAssigned,
        missingImages,
        sourceFiles,
        assignedPreview: toAssign.slice(0, 50).map((t) => ({
          taskId: t.taskId,
          sourceRefId: t.sourceRefId,
          assignedWorker: (t.taskRecord as { assignedWorker?: string | null }).assignedWorker,
          imageExists: t.imageExists
        }))
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.delete('/api/plugins/vlm/import-json', async (req, reply) => {
    try {
      const payload = (req.body as { sourceFiles?: string[] }) || {};
      const sourceFiles = Array.isArray(payload.sourceFiles)
        ? payload.sourceFiles.map((v) => String(v || '').trim()).filter(Boolean)
        : [];
      if (sourceFiles.length === 0) {
        return reply.status(400).send({ error: 'sourceFiles is required' });
      }
      const placeholders = sourceFiles.map(() => '?').join(',');
      if (isPostgresBackend()) {
        if (!(await pgTableExists('vlm_tasks'))) {
          return reply.status(503).send({ error: 'vlm_tasks table missing' });
        }
        const r = await pgWriteQuery<{ id: string }>(
          `DELETE FROM vlm_tasks WHERE "sourceFile" IN (${placeholders}) RETURNING id`,
          sourceFiles
        );
        return reply.send({ success: true, deletedCount: r.length });
      }
      const db = getWriteDb(dbPath);
      if (!hasTable(db, 'vlm_tasks')) {
        return reply.status(503).send({ error: 'vlm_tasks table missing' });
      }
      const result = db.prepare(`DELETE FROM vlm_tasks WHERE sourceFile IN (${placeholders})`).run(...sourceFiles);
      return reply.send({ success: true, deletedCount: result.changes });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/plugins/vlm/assign', async (req, reply) => {
    try {
      const payload = (req.body as Record<string, unknown>) || {};
      const workerName = String(payload.workerName || '').trim();
      const count = Math.max(0, Math.floor(Number(payload.count) || 0));
      if (!workerName) {
        return reply.status(400).send({ error: 'workerName is required' });
      }
      const projectId = payload.projectId ? String(payload.projectId).trim() : '';
      let sourceFilesFilter = Array.isArray(payload.sourceFiles)
        ? (payload.sourceFiles as unknown[]).map((v) => String(v || '').trim()).filter(Boolean)
        : [];
      if (projectId && sourceFilesFilter.length === 0) {
        const projects = store.readProjects();
        const project = projects[projectId];
        const vlmList = project ? projectVlmSourceFilesListFromRow(project as Record<string, unknown>) : [];
        if (vlmList.length > 0) {
          sourceFilesFilter = vlmList;
        }
      }
      let folderList: string[] = [];
      if (projectId && sourceFilesFilter.length === 0) {
        const projectMap = store.readProjectMap();
        folderList = Object.entries(projectMap)
          .filter(([, v]) => v?.projectId === projectId)
          .map(([folder]) => folder);
      }
      const folderPlaceholders = folderList.length > 0 ? folderList.map(() => '?').join(',') : '';
      const folderClause = folderList.length > 0 ? `AND folder IN (${folderPlaceholders})` : '';
      const sourceFilePlaceholders = sourceFilesFilter.length > 0 ? sourceFilesFilter.map(() => '?').join(',') : '';
      const sourceFileClauseSqlite =
        sourceFilesFilter.length > 0 ? `AND sourceFile IN (${sourceFilePlaceholders})` : '';
      const sourceFileClausePg =
        sourceFilesFilter.length > 0 ? `AND "sourceFile" IN (${sourceFilePlaceholders})` : '';
      const assignParams = [
        ...(folderList.length > 0 ? folderList : []),
        ...(sourceFilesFilter.length > 0 ? sourceFilesFilter : []),
        count
      ];
      const now = Date.now();

      if (isPostgresBackend()) {
        if (!(await pgTableExists('vlm_tasks'))) {
          return reply.status(503).send({ error: 'vlm_tasks table missing' });
        }
        const sql = `
              SELECT id FROM vlm_tasks
              WHERE ("assignedWorker" IS NULL OR TRIM(COALESCE("assignedWorker", '')) = '')
              ${folderClause}
              ${sourceFileClausePg}
              ORDER BY id ASC
              LIMIT ?
            `;
        const rows = await pgReadQuery<{ id: string }>(sql, assignParams);
        const ids = rows.map((r) => r.id);
        await withPgWriteClient(async (client) => {
          await client.query('BEGIN');
          try {
            for (const id of ids) {
              const u = sqliteParamsToPg(
                sqliteDialectToPg(`UPDATE vlm_tasks SET "assignedWorker" = ?, "lastUpdated" = ? WHERE id = ?`),
                [workerName, now, id]
              );
              await client.query(u.text, u.values);
            }
            await client.query('COMMIT');
          } catch (e) {
            await client.query('ROLLBACK');
            throw e;
          }
        });
        return reply.send({ assigned: ids.length, taskIds: ids });
      }

      const db = getWriteDb(dbPath);
      if (!hasTable(db, 'vlm_tasks')) {
        return reply.status(503).send({ error: 'vlm_tasks table missing' });
      }
      const toAssign = db.prepare(`
              SELECT id FROM vlm_tasks
              WHERE (assignedWorker IS NULL OR TRIM(COALESCE(assignedWorker, '')) = '')
              ${folderClause}
              ${sourceFileClauseSqlite}
              ORDER BY id ASC
              LIMIT ?
            `);
      const rows = toAssign.all(...assignParams) as { id: string }[];
      const ids = rows.map((r) => r.id);
      const updateStmt = db.prepare('UPDATE vlm_tasks SET assignedWorker = ?, lastUpdated = ? WHERE id = ?');
      db.transaction(() => {
        for (const id of ids) {
          updateStmt.run(workerName, now, id);
        }
      })();
      return reply.send({ assigned: ids.length, taskIds: ids });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/plugins/vlm/unassign', async (req, reply) => {
    try {
      const payload = (req.body as Record<string, unknown>) || {};
      const workerName = String(payload.workerName || '').trim();
      const count = Math.max(0, Math.floor(Number(payload.count) || 0));
      if (!workerName) {
        return reply.status(400).send({ error: 'workerName is required' });
      }
      const projectId = payload.projectId ? String(payload.projectId).trim() : '';
      let sourceFilesFilter = Array.isArray(payload.sourceFiles)
        ? (payload.sourceFiles as unknown[]).map((v) => String(v || '').trim()).filter(Boolean)
        : [];
      if (projectId && sourceFilesFilter.length === 0) {
        const projects = store.readProjects();
        const project = projects[projectId];
        const vlmList = project ? projectVlmSourceFilesListFromRow(project as Record<string, unknown>) : [];
        if (vlmList.length > 0) {
          sourceFilesFilter = vlmList;
        }
      }
      let folderList: string[] = [];
      if (projectId && sourceFilesFilter.length === 0) {
        const projectMap = store.readProjectMap();
        folderList = Object.entries(projectMap)
          .filter(([, v]) => v?.projectId === projectId)
          .map(([folder]) => folder);
      }
      const folderPlaceholders = folderList.length > 0 ? folderList.map(() => '?').join(',') : '';
      const folderClause = folderList.length > 0 ? `AND folder IN (${folderPlaceholders})` : '';
      const sourceFilePlaceholders = sourceFilesFilter.length > 0 ? sourceFilesFilter.map(() => '?').join(',') : '';
      const sourceFileClauseSqlite =
        sourceFilesFilter.length > 0 ? `AND sourceFile IN (${sourceFilePlaceholders})` : '';
      const sourceFileClausePg =
        sourceFilesFilter.length > 0 ? `AND "sourceFile" IN (${sourceFilePlaceholders})` : '';
      const unassignParams = [
        workerName,
        ...(folderList.length > 0 ? folderList : []),
        ...(sourceFilesFilter.length > 0 ? sourceFilesFilter : []),
        count
      ];
      const now = Date.now();

      if (isPostgresBackend()) {
        if (!(await pgTableExists('vlm_tasks'))) {
          return reply.status(503).send({ error: 'vlm_tasks table missing' });
        }
        const sql = `
              SELECT id FROM vlm_tasks
              WHERE "assignedWorker" = ?
              ${folderClause}
              ${sourceFileClausePg}
              ORDER BY "lastUpdated" ASC
              LIMIT ?
            `;
        const rows = await pgReadQuery<{ id: string }>(sql, unassignParams);
        const ids = rows.map((r) => r.id);
        await withPgWriteClient(async (client) => {
          await client.query('BEGIN');
          try {
            for (const id of ids) {
              const u = sqliteParamsToPg(
                sqliteDialectToPg(
                  `UPDATE vlm_tasks SET "assignedWorker" = NULL, status = 'TODO', "lastUpdated" = ? WHERE id = ?`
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
        return reply.send({ unassigned: ids.length });
      }

      const db = getWriteDb(dbPath);
      if (!hasTable(db, 'vlm_tasks')) {
        return reply.status(503).send({ error: 'vlm_tasks table missing' });
      }
      const toUnassign = db.prepare(`
              SELECT id FROM vlm_tasks
              WHERE assignedWorker = ?
              ${folderClause}
              ${sourceFileClauseSqlite}
              ORDER BY lastUpdated ASC
              LIMIT ?
            `);
      const rows = toUnassign.all(...unassignParams) as { id: string }[];
      const ids = rows.map((r) => r.id);
      const updateStmt = db.prepare(
        `UPDATE vlm_tasks SET assignedWorker = NULL, status = 'TODO', lastUpdated = ? WHERE id = ?`
      );
      db.transaction(() => {
        for (const id of ids) {
          updateStmt.run(now, id);
        }
      })();
      return reply.send({ unassigned: ids.length });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/plugins/vlm/export-json', async (req, reply) => {
    try {
      const usePg = isPostgresBackend();
      if (usePg) {
        if (!(await pgTableExists('vlm_tasks'))) {
          return reply.status(503).send({ error: 'vlm_tasks table missing' });
        }
      } else {
        const db = getReadDb(dbPath);
        if (!hasTable(db, 'vlm_tasks')) {
          return reply.status(503).send({ error: 'vlm_tasks table missing' });
        }
      }
      const payload = (req.body as Record<string, unknown>) || {};
      const sourceFiles = Array.isArray(payload.sourceFiles)
        ? (payload.sourceFiles as unknown[]).map((v) => String(v || '').trim()).filter(Boolean)
        : [];
      const onlySubmitted = payload.onlySubmitted !== false;
      const includeResult = payload.includeResult !== false;
      if (sourceFiles.length === 0) {
        return reply.status(400).send({ error: 'sourceFiles is required' });
      }

      const exportDir = path.resolve(datasetsDir, 'vlm_export');
      fs.mkdirSync(exportDir, { recursive: true });
      const savedFiles: Array<{ sourceFile: string; outputPath: string; count: number }> = [];

      const sqliteDb = usePg ? null : getReadDb(dbPath);

      for (const sourceFile of sourceFiles) {
        let rows: Record<string, unknown>[];
        if (usePg) {
          rows = await pgReadQuery<Record<string, unknown>>(
            `
                SELECT "sourceRefId", "sourceData", status
                FROM vlm_tasks
                WHERE "sourceFile" = ?
                  ${onlySubmitted ? "AND status IN ('SUBMITTED', 'APPROVED')" : ''}
                ORDER BY
                  CASE WHEN "sourceRefId" ~ '^(-[0-9]+|[0-9]+)$' THEN 0 ELSE 1 END ASC,
                  CASE WHEN "sourceRefId" ~ '^(-[0-9]+|[0-9]+)$' THEN CAST("sourceRefId" AS INTEGER) END ASC NULLS LAST,
                  "sourceRefId" ASC
              `,
            [sourceFile]
          );
        } else {
          rows = sqliteDb!
            .prepare(
              `
                SELECT sourceRefId, sourceData, status
                FROM vlm_tasks
                WHERE sourceFile = ?
                  ${onlySubmitted ? "AND status IN ('SUBMITTED', 'APPROVED')" : ''}
                ORDER BY
                  CASE WHEN CAST(sourceRefId AS INTEGER) IS NULL THEN 1 ELSE 0 END ASC,
                  CAST(sourceRefId AS INTEGER) ASC,
                  sourceRefId ASC
              `
            )
            .all(sourceFile) as Record<string, unknown>[];
        }

        const exported = rows.map((row) => {
          let parsed: Record<string, unknown> = {};
          try {
            parsed = row?.sourceData ? (JSON.parse(String(row.sourceData)) as Record<string, unknown>) : {};
          } catch {
            parsed = {};
          }
          const rawData =
            parsed?.rawData && typeof parsed.rawData === 'object'
              ? (parsed.rawData as Record<string, unknown>)
              : {};
          const rawResultData =
            parsed?.rawResultData && typeof parsed.rawResultData === 'object'
              ? (parsed.rawResultData as Record<string, unknown>)
              : {};
          const fallbackAnswer = Array.isArray(rawData?.conversations)
            ? (
                rawData.conversations as { from?: string; value?: string }[]
              ).find((c) => ['gpt', 'assistant', 'model'].includes(String(c?.from || '').toLowerCase()))?.value || ''
            : '';
          const editedAnswer = String(
            (parsed?.ui as { editedGptResponse?: string })?.editedGptResponse ||
              rawResultData?.editedAnswer ||
              ''
          );
          const answer = editedAnswer || String(rawResultData.answer || fallbackAnswer || '');
          const originalAnswer = String(rawResultData.originalAnswer || fallbackAnswer || '');
          const merged = mergeVlmConversationAnswer(rawData, answer);
          const resultLabel = toExportResultLabel(
            (parsed?.ui as { reviewResult?: string })?.reviewResult || rawResultData?.reviewResult,
            row?.status
          );
          const indexValue = String((merged as { index?: string }).index || row?.sourceRefId || '');
          const imageValue = String((merged as { image?: string }).image || rawData?.image || '');
          if (!includeResult) {
            return { ...merged, index: indexValue, image: imageValue };
          }
          return {
            ...merged,
            index: indexValue,
            result: resultLabel,
            original_response: originalAnswer,
            image: imageValue
          };
        });

        const base = path.basename(sourceFile, path.extname(sourceFile));
        const suffix = onlySubmitted ? '__submitted' : '__all';
        const today = new Date();
        const dateStr = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
        const outputName = `${base}${suffix}_${dateStr}.json`;
        const outputAbs = path.resolve(exportDir, outputName);
        fs.writeFileSync(outputAbs, JSON.stringify(exported, null, 2), 'utf-8');
        savedFiles.push({
          sourceFile,
          outputPath: path.relative(datasetsDir, outputAbs).replace(/\\/g, '/'),
          count: exported.length
        });
      }

      return reply.send({ success: true, onlySubmitted, includeResult, savedFiles });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/plugins/vlm/migrate', async (req, reply) => {
    try {
      if (isPostgresBackend()) {
        if (!(await pgTableExists('vlm_tasks')) || !(await pgTableExists('vlm_logs'))) {
          return reply.status(503).send({ error: 'vlm_tasks and vlm_logs tables required' });
        }
      } else {
        const db0 = getWriteDb(dbPath);
        if (!hasTable(db0, 'vlm_tasks') || !hasTable(db0, 'vlm_logs')) {
          return reply.status(503).send({ error: 'vlm_tasks and vlm_logs tables required' });
        }
      }
      const payload = (req.body as Record<string, unknown>) || {};
      const commit = Boolean(payload.commit === true);
      const limit = Math.max(1, Math.min(50000, Number(payload.limit || 10000)));
      const offset = Math.max(0, Number(payload.offset || 0));
      const { total, rows } = readVlmRows(vlmDbPath, limit, offset);
      const transformed = (rows as Record<string, unknown>[]).map((row) => {
        let parsedData: Record<string, unknown> | null = null;
        let parsedResult: Record<string, unknown> | null = null;
        try {
          parsedData = row?.data ? (JSON.parse(String(row.data)) as Record<string, unknown>) : null;
        } catch {
          /* ignore */
        }
        try {
          parsedResult = row?.result_data ? (JSON.parse(String(row.result_data)) as Record<string, unknown>) : null;
        } catch {
          /* ignore */
        }
        const sourceFile = String(row?.source_file || 'vlm_unknown.json');
        const sourceRefId = String(row?.original_id || row?.id || '');
        const taskId = `vlm:${sourceFile}:${sourceRefId}`;
        const imageValue = String(parsedData?.image || '').trim();
        const syntheticImageKey = crypto.createHash('md5').update(taskId).digest('hex');
        const imageUrl = `/vlm/${syntheticImageKey}.json`;
        const mappedStatus = normalizeVlmToTaskStatus(row?.status, row?.rating_code);
        const assignedWorker = String(row?.assigned_to || row?.user || '').trim() || null;
        const reviewerNotes = [String(row?.valid_comment || '').trim(), String(row?.admin_comment || '').trim()]
          .filter(Boolean)
          .join('\n');
        const lastUpdated = Math.max(
          parseVlmTimestamp(row?.valid_at),
          parseVlmTimestamp(row?.completed_at),
          Date.now()
        );
        const sourceData = JSON.stringify({
          sourceType: 'vlm-review',
          rawData: parsedData,
          rawResultData: parsedResult,
          legacyStatus: row?.status || null,
          legacyRatingCode: row?.rating_code ?? null,
          legacyImage: imageValue || null
        });
        const taskRecord = {
          id: taskId,
          name: imageValue ? path.basename(imageValue) : `vlm_${sourceRefId || row?.id}.json`,
          folder: buildVlmFolderName(sourceFile),
          imageUrl,
          txtPath: null,
          assignedWorker,
          status: mappedStatus,
          reviewerNotes,
          isModified: 0,
          lastUpdated,
          sourceType: 'vlm-review',
          sourceRefId,
          sourceFile,
          sourceData
        };
        const submitTs = parseVlmTimestamp(row?.completed_at);
        const approveTs = parseVlmTimestamp(row?.valid_at);
        const submitLog =
          submitTs > 0 && String(row?.user || '').trim()
            ? {
                id: `vlm-submit:${taskId}:${String(row.user).trim()}`,
                taskId,
                userId: String(row.user).trim(),
                role: 'WORKER',
                folder: taskRecord.folder,
                action: 'SUBMIT',
                timestamp: submitTs,
                durationSeconds: 0,
                isModified: 0,
                stats: null,
                sourceType: 'vlm-review'
              }
            : null;
        const approveLog =
          approveTs > 0 && String(row?.validator || '').trim()
            ? {
                id: `vlm-approve:${taskId}:${String(row.validator).trim()}`,
                taskId,
                userId: String(row.validator).trim(),
                role: 'REVIEWER',
                folder: taskRecord.folder,
                action: 'APPROVE',
                timestamp: approveTs,
                durationSeconds: 0,
                isModified: 0,
                stats: null,
                sourceType: 'vlm-review'
              }
            : null;
        return { taskRecord, submitLog, approveLog };
      });

      if (commit) {
        if (isPostgresBackend()) {
          await withPgWriteClient(async (client) => {
            await client.query('BEGIN');
            try {
              for (const item of transformed) {
                const tq = sqliteParamsToPg(
                  sqliteDialectToPg(VLM_TASK_UPSERT_MIGRATE_PG),
                  vlmTaskRecordToPgParams(item.taskRecord as Record<string, unknown>)
                );
                await client.query(tq.text, tq.values);
                if (item.submitLog) {
                  const lq = sqliteParamsToPg(
                    sqliteDialectToPg(VLM_LOG_UPSERT_MIGRATE_PG),
                    vlmMigrateLogToPgParams(item.submitLog as Record<string, unknown>)
                  );
                  await client.query(lq.text, lq.values);
                }
                if (item.approveLog) {
                  const lq = sqliteParamsToPg(
                    sqliteDialectToPg(VLM_LOG_UPSERT_MIGRATE_PG),
                    vlmMigrateLogToPgParams(item.approveLog as Record<string, unknown>)
                  );
                  await client.query(lq.text, lq.values);
                }
              }
              await client.query('COMMIT');
            } catch (e) {
              await client.query('ROLLBACK');
              throw e;
            }
          });
        } else {
          const db = getWriteDb(dbPath);
          const insertTask = db.prepare(`
                INSERT INTO vlm_tasks (
                  id, name, folder, imageUrl, txtPath, assignedWorker, status, reviewerNotes, isModified, lastUpdated,
                  sourceType, sourceRefId, sourceFile, sourceData
                ) VALUES (
                  @id, @name, @folder, @imageUrl, @txtPath, @assignedWorker, @status, @reviewerNotes, @isModified, @lastUpdated,
                  @sourceType, @sourceRefId, @sourceFile, @sourceData
                )
                ON CONFLICT(id) DO UPDATE SET
                  name = excluded.name,
                  folder = excluded.folder,
                  assignedWorker = excluded.assignedWorker,
                  status = excluded.status,
                  reviewerNotes = excluded.reviewerNotes,
                  isModified = excluded.isModified,
                  lastUpdated = excluded.lastUpdated,
                  sourceType = excluded.sourceType,
                  sourceRefId = excluded.sourceRefId,
                  sourceFile = excluded.sourceFile,
                  sourceData = excluded.sourceData
              `);
          const insertLog = db.prepare(`
                INSERT INTO vlm_logs (id, taskId, userId, role, folder, action, timestamp, durationSeconds, isModified, stats, sourceType)
                VALUES (@id, @taskId, @userId, @role, @folder, @action, @timestamp, @durationSeconds, @isModified, @stats, @sourceType)
                ON CONFLICT(id) DO UPDATE SET
                  taskId = excluded.taskId,
                  userId = excluded.userId,
                  role = excluded.role,
                  folder = excluded.folder,
                  action = excluded.action,
                  timestamp = excluded.timestamp,
                  durationSeconds = excluded.durationSeconds,
                  isModified = excluded.isModified,
                  stats = excluded.stats,
                  sourceType = excluded.sourceType
              `);
          db.transaction(() => {
            for (const item of transformed) {
              insertTask.run(item.taskRecord);
              if (item.submitLog) insertLog.run(item.submitLog);
              if (item.approveLog) insertLog.run(item.approveLog);
            }
          })();
        }
      }

      return reply.send({
        success: true,
        commit,
        total,
        processed: transformed.length,
        insertedTasks: commit ? transformed.length : 0,
        estimatedLogs: transformed.reduce(
          (acc, item) => acc + (item.submitLog ? 1 : 0) + (item.approveLog ? 1 : 0),
          0
        )
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });
}
