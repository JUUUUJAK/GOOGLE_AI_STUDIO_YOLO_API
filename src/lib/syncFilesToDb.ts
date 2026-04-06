import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type Database from 'better-sqlite3';
import {
  folderFromAbsoluteImagePath,
  getValidWorkerUsernames,
  resolveWorkerFolderMapEntryForFolder
} from './legacyMaps.js';
import { effectiveSourceTypeForTaskFolder } from './mappingRulesApply.js';
import { readdirSortedForSync } from './readdirSortedForSync.js';

/** 레거시 vite.config.ts syncFilesToDb 와 동일 (db·경로만 인자로) */
export function syncFilesToDb(
  db: Database.Database,
  datasetsDir: string,
  projectRoot: string,
  options?: { includePaths?: string[] }
): void {
  const validWorkers = getValidWorkerUsernames(projectRoot);
  const includePaths = options?.includePaths?.filter((p) => String(p || '').trim()) ?? [];
  const isPartialSync = includePaths.length > 0;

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

  const insertTask = db.prepare(`
    INSERT INTO tasks (id, name, folder, imageUrl, txtPath, assignedWorker, status, reviewerNotes, isModified, lastUpdated, sourceType)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(imageUrl) DO UPDATE SET
      txtPath = excluded.txtPath,
      folder = excluded.folder,
      sourceType = excluded.sourceType
  `);

  db.exec('CREATE TEMPORARY TABLE IF NOT EXISTS temp_ids (id TEXT)');
  db.exec('DELETE FROM temp_ids');
  const recordDeletions = db.prepare(`
    INSERT INTO deleted_tasks (id, sourceType, timestamp)
    SELECT id, COALESCE(sourceType, 'native-yolo'), ?
    FROM tasks
    WHERE id NOT IN (SELECT id FROM temp_ids)
      AND COALESCE(sourceType, 'native-yolo') = 'native-yolo'
  `);

  const deleteMissing = db.prepare(`
    DELETE FROM tasks
    WHERE id NOT IN (SELECT id FROM temp_ids)
      AND COALESCE(sourceType, 'native-yolo') = 'native-yolo'
  `);

  const getExistingStatus = db.prepare(
    'SELECT status, assignedWorker, sourceType FROM tasks WHERE id = ?'
  );

  const scan = (dir: string) => {
    const list = readdirSortedForSync(dir);
    for (const file of list) {
      if (file === '.cache') continue;
      const filePath = path.join(dir, file);
      const stat = fs.statSync(filePath);

      if (stat.isDirectory()) {
        scan(filePath);
      } else if (/\.(jpg|jpeg|png|webp|bmp)$/i.test(file)) {
        const ext = path.extname(file);
        const baseName = path.basename(file, ext);
        const txtPath = path.join(dir, baseName + '.txt');
        const relFromDatasets = path.relative(datasetsDir, filePath).replace(/\\/g, '/');
        const relativePath = 'datasets/' + relFromDatasets;
        const metaKey = relFromDatasets;
        const id = crypto.createHash('md5').update(relativePath).digest('hex');

        const existing = getExistingStatus.get(id) as
          | { status?: string; assignedWorker?: string | null; sourceType?: string | null }
          | undefined;
        const fileMeta = legacyMetadata[metaKey] || {};

        const folderName = folderFromAbsoluteImagePath(datasetsDir, filePath, validWorkers);

        db.prepare('INSERT INTO temp_ids (id) VALUES (?)').run(id);

        insertTask.run(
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
        );
      }
    }
  };

  db.transaction(() => {
    if (isPartialSync) {
      for (const relPath of includePaths) {
        const fullPath = path.join(datasetsDir, relPath);
        if (fs.existsSync(fullPath)) scan(fullPath);
      }
    } else {
      scan(datasetsDir);
    }
    const now = Date.now();
    if (!isPartialSync) {
      recordDeletions.run(now);
      deleteMissing.run();
    }
  })();
  db.exec('DROP TABLE IF EXISTS temp_ids');
}
