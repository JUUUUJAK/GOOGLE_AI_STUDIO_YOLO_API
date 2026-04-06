import fs from 'fs';
import path from 'path';

/** 레거시 vite.config.ts 와 동일 (서버 전용 복사) */
export function resolveProjectMapEntryForFolder(
  folderName: string,
  projectMap: Record<string, { projectId: string; updatedAt: number }>
): ({ projectId: string; updatedAt: number } & { mappedKey: string }) | null {
  const normalized = String(folderName || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  if (!normalized || normalized === 'Unsorted') return null;
  let current = normalized;
  for (;;) {
    const mapping = projectMap[current];
    if (mapping?.projectId) return { ...mapping, mappedKey: current };
    const slash = current.lastIndexOf('/');
    if (slash < 0) break;
    current = current.slice(0, slash);
  }
  return null;
}

export function resolveWorkerFolderMapEntryForFolder(
  folderName: string,
  workerFolderMap: Record<string, { workerName: string; updatedAt: number }>
): ({ workerName: string; updatedAt: number } & { mappedKey: string }) | null {
  const normalized = String(folderName || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  if (!normalized || normalized === 'Unsorted') return null;
  let current = normalized;
  for (;;) {
    const mapping = workerFolderMap[current];
    const w = mapping?.workerName != null ? String(mapping.workerName).trim() : '';
    if (w && w.toLowerCase() !== 'unassigned') {
      return { ...mapping, workerName: w, mappedKey: current };
    }
    const slash = current.lastIndexOf('/');
    if (slash < 0) break;
    current = current.slice(0, slash);
  }
  return null;
}

export function resolveSourceTypeForFolderFromMaps(
  folderName: string,
  projectMap: Record<string, { projectId: string; updatedAt: number }>,
  projects: Record<string, { workflowSourceType?: string }>
): string {
  const entry = resolveProjectMapEntryForFolder(folderName, projectMap);
  if (!entry) return 'native-yolo';
  const proj = projects[entry.projectId];
  if (!proj) return 'native-yolo';
  const wf = String(proj.workflowSourceType || '').trim().toLowerCase();
  if (wf === 'image-classification') return 'image-classification';
  if (wf === 'vlm-review') return 'vlm-review';
  return 'native-yolo';
}

export function getValidWorkerUsernames(projectRoot: string): string[] {
  const usersPath = path.join(projectRoot, 'users.json');
  let validWorkers: string[] = [];
  if (fs.existsSync(usersPath)) {
    try {
      validWorkers = JSON.parse(fs.readFileSync(usersPath, 'utf-8'))
        .filter((u: { accountType?: string }) => u.accountType === 'WORKER')
        .map((u: { username: string }) => u.username);
    } catch {
      /* ignore */
    }
  }
  return validWorkers;
}

export function toNativeYoloFolderFromDatasetsRelativePath(
  datasetsRelativePath: string,
  validWorkers: string[]
): string {
  const normalized = String(datasetsRelativePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return 'Unsorted';
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) return 'Unsorted';

  const workerSet = new Set(validWorkers.map((name) => String(name || '').trim()).filter(Boolean));
  const startsWithWorker = parts.length > 1 && workerSet.has(parts[0]);
  const withoutWorker = startsWithWorker ? parts.slice(1) : parts;
  if (withoutWorker.length <= 1) return 'Unsorted';

  const folderParts = withoutWorker.slice(0, -1);
  return folderParts.length > 0 ? folderParts.join('/') : 'Unsorted';
}

export function folderFromAbsoluteImagePath(
  datasetsDir: string,
  filePath: string,
  validWorkers: string[]
): string {
  const rel = path.relative(datasetsDir, filePath).replace(/\\/g, '/');
  return toNativeYoloFolderFromDatasetsRelativePath(rel, validWorkers);
}
