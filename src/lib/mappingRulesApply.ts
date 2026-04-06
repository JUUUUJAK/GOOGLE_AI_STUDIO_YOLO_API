import { escapeSqlLikePatternPrefix, folderSubtreeMatchSql } from './sqlLike.js';
import {
  resolveProjectMapEntryForFolder,
  resolveWorkerFolderMapEntryForFolder
} from './legacyMaps.js';
import { normalizeWorkflowSourceType } from './datasetsStore.js';

export function effectiveSourceTypeForTaskFolder(
  folderName: string,
  rowSourceType: string | null | undefined,
  projectMap: Record<string, { projectId: string; updatedAt: number }>,
  projects: Record<string, { workflowSourceType?: string }>
): ReturnType<typeof normalizeWorkflowSourceType> {
  const entry = resolveProjectMapEntryForFolder(folderName, projectMap);
  if (entry?.projectId && projects[entry.projectId]) {
    return normalizeWorkflowSourceType(projects[entry.projectId].workflowSourceType);
  }
  return normalizeWorkflowSourceType(rowSourceType);
}

export function effectiveAssignedWorkerForTaskFolder(
  folderName: string,
  rowAssigned: string | null | undefined,
  workerFolderMap: Record<string, { workerName: string; updatedAt: number }>
): string | null {
  const r = rowAssigned != null ? String(rowAssigned).trim() : '';
  if (r && r.toLowerCase() !== 'unassigned') {
    return r;
  }
  const e = resolveWorkerFolderMapEntryForFolder(folderName, workerFolderMap);
  if (e?.workerName != null) {
    const w = String(e.workerName).trim();
    if (w && w.toLowerCase() !== 'unassigned') return w;
    return null;
  }
  return null;
}

/** DB (folder, raw assignedWorker) 그룹을 effective 작업자 기준으로 합산 — 작업자 Work List 수량용 */
export function mergeWorkerFolderBreakdownFromDbRows(
  rows: Record<string, unknown>[],
  workerFolderMap: Record<string, { workerName: string; updatedAt: number }>
): Array<{
  folder: string;
  assignedWorker: string;
  taskCount: number;
  completedCount: number;
  lastUpdated: number;
}> {
  const out = new Map<
    string,
    { folder: string; assignedWorker: string; taskCount: number; completedCount: number; lastUpdated: number }
  >();
  for (const row of rows) {
    const folder = String(row.folder ?? (row as { Folder?: string }).Folder ?? '').trim();
    if (!folder) continue;
    const dbW = String(row.dbWorker ?? (row as { dbworker?: string }).dbworker ?? '').trim();
    const eff = effectiveAssignedWorkerForTaskFolder(folder, dbW || null, workerFolderMap) || '';
    const key = `${folder}\0${eff}`;
    const prev = out.get(key);
    const tc = Number(row.taskCount ?? 0);
    const cc = Number(row.completedCount ?? 0);
    const lu = Number(row.lastUpdated ?? 0);
    out.set(key, {
      folder,
      assignedWorker: eff,
      taskCount: (prev?.taskCount ?? 0) + tc,
      completedCount: (prev?.completedCount ?? 0) + cc,
      lastUpdated: Math.max(prev?.lastUpdated ?? 0, lu)
    });
  }
  return Array.from(out.values());
}

/** API 응답 행: DB assignedWorker 우선, 비어 있을 때만 _worker_folder_map 적용. _project_map 은 sourceType 보정용 */
export function applyMappingRulesToTaskRow(
  row: Record<string, unknown>,
  projectMap: Record<string, { projectId: string; updatedAt: number }>,
  projects: Record<string, { workflowSourceType?: string }>,
  workerFolderMap: Record<string, { workerName: string; updatedAt: number }>
): Record<string, unknown> {
  const folder = String(row.folder ?? '');
  const st = effectiveSourceTypeForTaskFolder(folder, row.sourceType as string, projectMap, projects);
  const aw = effectiveAssignedWorkerForTaskFolder(folder, row.assignedWorker as string, workerFolderMap);
  return { ...row, sourceType: st, assignedWorker: aw };
}

/**
 * 작업자 필터: (1) DB에 해당 작업자로 배정됨 (2) DB 미배정이면서 _worker_folder_map 접두에 속함.
 * effectiveAssignedWorker(DB 우선)와 동일하게 맞춘 뒤, 응답에서 assignedWorker 일치로 한 번 더 거름.
 */
export function buildListWhereWithWorkerRules(
  workerFilter: string,
  folderFilter: string,
  workerFolderMap: Record<string, { workerName: string; updatedAt: number }>,
  forPostgres: boolean
): { clause: string; params: unknown[] } {
  const workerCol = forPostgres ? '"assignedWorker"' : 'assignedWorker';
  const unassignedSql = forPostgres
    ? `(${workerCol} IS NULL OR TRIM(COALESCE(${workerCol}, '')) = '' OR LOWER(TRIM(COALESCE(${workerCol}, ''))) = 'unassigned')`
    : `(assignedWorker IS NULL OR TRIM(COALESCE(assignedWorker, '')) = '' OR LOWER(TRIM(COALESCE(assignedWorker, ''))) = 'unassigned')`;
  const whereArr: string[] = [];
  const whereParams: unknown[] = [];
  const wf = String(workerFilter || '').trim();
  if (wf) {
    const mapPairs: Array<[string, string]> = [];
    Object.entries(workerFolderMap).forEach(([prefix, rec]) => {
      if (String(rec.workerName || '').trim() !== wf) return;
      const p = String(prefix || '').replace(/\\/g, '/').replace(/\/+$/, '');
      if (!p) return;
      mapPairs.push([p, escapeSqlLikePatternPrefix(p)]);
    });
    let workerPredicateSql: string;
    if (mapPairs.length === 0) {
      workerPredicateSql = `${workerCol} = ?`;
      whereParams.push(wf);
    } else {
      const mapOr = mapPairs.map(() => `(folder = ? OR folder LIKE ? ESCAPE '\\')`).join(' OR ');
      workerPredicateSql = `(${workerCol} = ? OR (${unassignedSql} AND (${mapOr})))`;
      whereParams.push(wf);
      for (const [p, like] of mapPairs) {
        whereParams.push(p, like);
      }
    }
    whereArr.push(`(${workerPredicateSql})`);
  }
  const sub = folderSubtreeMatchSql(folderFilter, forPostgres);
  if (sub) {
    whereArr.push(sub.sql);
    whereParams.push(...sub.params);
  }
  const clause = whereArr.length > 0 ? `WHERE ${whereArr.join(' AND ')}` : '';
  return { clause, params: whereParams };
}
