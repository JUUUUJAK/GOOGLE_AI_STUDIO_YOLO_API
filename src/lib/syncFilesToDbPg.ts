import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { PoolClient } from 'pg';
import {
  folderFromAbsoluteImagePath,
  getValidWorkerUsernames,
  resolveWorkerFolderMapEntryForFolder
} from './legacyMaps.js';
import { effectiveSourceTypeForTaskFolder } from './mappingRulesApply.js';
import { loadFolderProjectPrefixes, resolveProjectIdForFolderName } from './datasetProjectsPg.js';
import { readdirSortedForSync } from './readdirSortedForSync.js';

export type SyncFilesProgress = {
  phase: 'scan' | 'cleanup';
  filesScanned: number;
  filesTotal?: number;
  percent?: number;
  message?: string;
};

/**
 * syncFilesToDb 의 PostgreSQL 버전 (동일 트랜잭션·temp_ids 패턴).
 * 스키마에 tasks(imageUrl UNIQUE), deleted_tasks, temp 스토리지가 있어야 합니다.
 */
export async function syncFilesToDbPg(
  client: PoolClient,
  datasetsDir: string,
  projectRoot: string,
  options?: {
    includePaths?: string[];
    onProgress?: (p: SyncFilesProgress) => void;
    /** 선행 카운트 값이 있으면 filesScanned 기준으로 percent·메시지 보강 */
    filesTotalHint?: number;
  }
): Promise<void> {
  const onProgress = options?.onProgress;
  const totalHint = options?.filesTotalHint;
  const validWorkers = getValidWorkerUsernames(projectRoot);
  const includePaths = options?.includePaths?.filter((p) => String(p || '').trim()) ?? [];
  const isPartialSync = includePaths.length > 0;
  let filesScanned = 0;
  const PROGRESS_EVERY = 150;

  const report = (phase: 'scan' | 'cleanup', scanned: number, message?: string): void => {
    if (!onProgress) return;
    const pct =
      totalHint != null && totalHint > 0 ? Math.min(100, Math.round((scanned / totalHint) * 100)) : undefined;
    onProgress({
      phase,
      filesScanned: scanned,
      filesTotal: totalHint,
      percent: pct,
      message:
        message ??
        (totalHint != null && totalHint > 0
          ? `이미지 ${scanned.toLocaleString()} / ${totalHint.toLocaleString()}${pct != null ? ` (${pct}%)` : ''}`
          : `이미지 ${scanned.toLocaleString()}개 처리 중…`)
    });
  };

  let projectMap: Record<string, { projectId: string; updatedAt: number }> = {};
  let projects: Record<string, Record<string, unknown>> = {};
  try {
    const projectMapPath = path.resolve(datasetsDir, '_project_map.json');
    const projectsPath = path.resolve(datasetsDir, '_projects.json');
    if (fs.existsSync(projectMapPath))
      projectMap = JSON.parse(fs.readFileSync(projectMapPath, 'utf-8'));
    if (fs.existsSync(projectsPath))
      projects = JSON.parse(fs.readFileSync(projectsPath, 'utf-8'));
  } catch {
    /* ignore */
  }
  let workerFolderMap: Record<string, { workerName: string; updatedAt: number }> = {};
  try {
    const workerMapPath = path.join(datasetsDir, '_worker_folder_map.json');
    if (fs.existsSync(workerMapPath)) {
      const raw = JSON.parse(fs.readFileSync(workerMapPath, 'utf-8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) workerFolderMap = raw;
    }
  } catch {
    /* ignore */
  }
  const projectsForRules = projects as Record<string, { workflowSourceType?: string }>;
  const assignedWorkerFromMap = (folderName: string): string | null => {
    const e = resolveWorkerFolderMapEntryForFolder(folderName, workerFolderMap);
    return e?.workerName || null;
  };

  const metadataPath = path.join(datasetsDir, '_metadata.json');
  let legacyMetadata: Record<string, Record<string, unknown>> = {};
  if (fs.existsSync(metadataPath)) {
    try {
      legacyMetadata = JSON.parse(fs.readFileSync(metadataPath, 'utf-8'));
    } catch {
      /* ignore */
    }
  }

  let tasksHasProjectId = false;
  let pgProjectPrefixes: Array<{ folder: string; project_id: string }> = [];
  try {
    const col = await client.query<{ e: boolean }>(
      `SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'tasks' AND column_name = 'project_id'
      ) AS e`
    );
    tasksHasProjectId = Boolean(col.rows[0]?.e);
    if (tasksHasProjectId) {
      const tbl = await client.query<{ e: boolean }>(
        `SELECT EXISTS (
          SELECT 1 FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name = 'folder_project_map'
        ) AS e`
      );
      if (tbl.rows[0]?.e) {
        pgProjectPrefixes = await loadFolderProjectPrefixes(client);
      }
    }
  } catch {
    /* ignore */
  }

  const insertTaskSql = tasksHasProjectId
    ? `
    INSERT INTO tasks (id, name, folder, "imageUrl", "txtPath", "assignedWorker", status, "reviewerNotes", "isModified", "lastUpdated", "sourceType", project_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
    ON CONFLICT ("imageUrl") DO UPDATE SET
      "txtPath" = EXCLUDED."txtPath",
      folder = EXCLUDED.folder,
      "sourceType" = EXCLUDED."sourceType",
      project_id = EXCLUDED.project_id
  `
    : `
    INSERT INTO tasks (id, name, folder, "imageUrl", "txtPath", "assignedWorker", status, "reviewerNotes", "isModified", "lastUpdated", "sourceType")
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    ON CONFLICT ("imageUrl") DO UPDATE SET
      "txtPath" = EXCLUDED."txtPath",
      folder = EXCLUDED.folder,
      "sourceType" = EXCLUDED."sourceType"
  `;

  await client.query('CREATE TEMP TABLE IF NOT EXISTS temp_ids (id TEXT)');
  await client.query('DELETE FROM temp_ids');

  const firstMsg =
    totalHint != null && totalHint > 0
      ? undefined
      : isPartialSync
        ? '선택 폴더 스캔 중…'
        : '디스크 이미지 스캔 중…';
  report('scan', 0, firstMsg);

  const scan = async (dir: string) => {
    const list = readdirSortedForSync(dir);
    for (const file of list) {
      if (file === '.cache') continue;
      const filePath = path.join(dir, file);
      const stat = fs.statSync(filePath);

      if (stat.isDirectory()) {
        await scan(filePath);
      } else if (/\.(jpg|jpeg|png|webp|bmp)$/i.test(file)) {
        filesScanned += 1;
        if (onProgress && filesScanned % PROGRESS_EVERY === 0) {
          report('scan', filesScanned);
        }
        const ext = path.extname(file);
        const baseName = path.basename(file, ext);
        const txtPath = path.join(dir, baseName + '.txt');
        const relFromDatasets = path.relative(datasetsDir, filePath).replace(/\\/g, '/');
        const relativePath = 'datasets/' + relFromDatasets;
        const metaKey = relFromDatasets;
        const id = crypto.createHash('md5').update(relativePath).digest('hex');

        const ex = await client.query(
          'SELECT status, "assignedWorker", "sourceType" FROM tasks WHERE id = $1',
          [id]
        );
        const existing = ex.rows[0] as
          | { status?: string; assignedWorker?: string | null; sourceType?: string | null }
          | undefined;
        const fileMeta = legacyMetadata[metaKey] || {};

        const folderName = folderFromAbsoluteImagePath(datasetsDir, filePath, validWorkers);

        await client.query('INSERT INTO temp_ids (id) VALUES ($1)', [id]);

        const baseParams = [
          id,
          file,
          folderName,
          '/' + relativePath,
          fs.existsSync(txtPath)
            ? path.relative(projectRoot, txtPath).replace(/\\/g, '/')
            : null,
          assignedWorkerFromMap(folderName) ||
            existing?.assignedWorker ||
            (fileMeta.assignedWorker as string | null) ||
            null,
          existing?.status || (fileMeta.status as string) || 'TODO',
          (fileMeta.reviewerNotes as string) || '',
          fileMeta.isModified ? 1 : 0,
          (fileMeta.lastUpdated as number) || Date.now(),
          effectiveSourceTypeForTaskFolder(
            folderName,
            existing?.sourceType,
            projectMap,
            projectsForRules
          )
        ];
        const diskDirRaw = path.posix.dirname(relFromDatasets);
        const diskDirNorm =
          !diskDirRaw || diskDirRaw === '.' ? '' : diskDirRaw.replace(/\\/g, '/');
        let pid: string | null = resolveProjectIdForFolderName(pgProjectPrefixes, folderName);
        if (pid == null && diskDirNorm) {
          pid = resolveProjectIdForFolderName(pgProjectPrefixes, diskDirNorm);
        }
        await client.query(
          insertTaskSql,
          tasksHasProjectId ? [...baseParams, pid] : baseParams
        );
      }
    }
  };

  // 스캔·행별 UPSERT는 트랜잭션 밖(문장 단위 커밋)으로 두어 장시간 락을 피함.
  // 풀 동기화의 삭제 정리만 짧은 트랜잭션으로 묶음.
  if (isPartialSync) {
    for (const relPath of includePaths) {
      const fullPath = path.join(datasetsDir, relPath);
      if (fs.existsSync(fullPath)) await scan(fullPath);
    }
  } else {
    await scan(datasetsDir);
  }
  const now = Date.now();
  if (!isPartialSync) {
    report(
      'cleanup',
      filesScanned,
      `스캔 완료 (${filesScanned.toLocaleString()}개). 디스크에 없는 작업 정리 중…`
    );
    await client.query('BEGIN');
    try {
      await client.query(
        `
        INSERT INTO deleted_tasks (id, "sourceType", timestamp)
        SELECT t.id, COALESCE(t."sourceType", 'native-yolo'), $1
        FROM tasks t
        WHERE t.id NOT IN (SELECT id FROM temp_ids)
          AND COALESCE(t."sourceType", 'native-yolo') = 'native-yolo'
          AND NOT EXISTS (SELECT 1 FROM deleted_tasks d WHERE d.id = t.id)
      `,
        [now]
      );
      await client.query(`
        DELETE FROM tasks
        WHERE id NOT IN (SELECT id FROM temp_ids)
          AND COALESCE("sourceType", 'native-yolo') = 'native-yolo'
      `);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    }
  }

  await client.query('DROP TABLE IF EXISTS temp_ids');
}
