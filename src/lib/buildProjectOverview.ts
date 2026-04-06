import type Database from 'better-sqlite3';
import { resolveProjectMapEntryForFolder } from './legacyMaps.js';
import type { DatasetsStore } from './datasetsStore.js';
import { normalizeWorkflowSourceType, projectVlmSourceFilesListFromRow } from './datasetsStore.js';
import {
  effectiveAssignedWorkerForTaskFolder,
  effectiveSourceTypeForTaskFolder,
  mergeWorkerFolderBreakdownFromDbRows
} from './mappingRulesApply.js';
import { resolveProjectMapFilesystem, resolveProjectMapVlm } from './projectMapFilesystem.js';

export function buildProjectOverview(db: Database.Database, store: DatasetsStore, hasVlmTasks: boolean) {
  const projects = store.readProjects();
  const projectsForRules = projects as Record<string, { workflowSourceType?: string }>;
  const rawMap = store.readProjectMap();

  const folderStatsSql = hasVlmTasks
    ? `
        SELECT
          folder,
          sourceType,
          COUNT(*) as taskCount,
          COUNT(CASE WHEN assignedWorker IS NOT NULL AND TRIM(LOWER(assignedWorker)) NOT IN ('', 'unassigned', 'admin') THEN 1 END) as allocatedCount,
          COUNT(CASE WHEN status IN ('SUBMITTED', 'APPROVED') THEN 1 END) as completedCount,
          MAX(COALESCE(lastUpdated, 0)) as lastUpdated,
          MAX(COALESCE(assignedWorker, '')) as assignedWorker
        FROM (
          SELECT folder, status, lastUpdated, assignedWorker, COALESCE(sourceType, 'native-yolo') as sourceType FROM tasks
          UNION ALL
          SELECT folder, status, lastUpdated, assignedWorker, 'vlm-review' as sourceType FROM vlm_tasks
        ) t
        GROUP BY folder, sourceType
      `
    : `
        SELECT
          folder,
          sourceType,
          COUNT(*) as taskCount,
          COUNT(CASE WHEN assignedWorker IS NOT NULL AND TRIM(LOWER(assignedWorker)) NOT IN ('', 'unassigned', 'admin') THEN 1 END) as allocatedCount,
          COUNT(CASE WHEN status IN ('SUBMITTED', 'APPROVED') THEN 1 END) as completedCount,
          MAX(COALESCE(lastUpdated, 0)) as lastUpdated,
          MAX(COALESCE(assignedWorker, '')) as assignedWorker
        FROM (
          SELECT folder, status, lastUpdated, assignedWorker, COALESCE(sourceType, 'native-yolo') as sourceType FROM tasks
        ) t
        GROUP BY folder, sourceType
      `;

  const folderStatsRows = db.prepare(folderStatsSql).all() as Record<string, unknown>[];

  const getVlmFoldersBySourceFile = (sourceFile: string): string[] => {
    if (!hasVlmTasks) return [];
    try {
      return (
        db.prepare('SELECT DISTINCT folder FROM vlm_tasks WHERE sourceFile = ?').all(sourceFile) as Array<{
          folder: string;
        }>
      )
        .map((r) => String(r.folder || '').trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  };

  const projectMapForEffective: Record<string, { projectId: string; updatedAt: number }> = {
    ...rawMap,
    ...resolveProjectMapVlm(projects, getVlmFoldersBySourceFile)
  };

  const folderStatsBySource = new Map<
    string,
    Map<'native-yolo' | 'vlm-review' | 'image-classification', Record<string, unknown>>
  >();
  const folderStatsMergedMap = new Map<string, Record<string, unknown>>();

  for (const row of folderStatsRows) {
    const folder = String(row.folder || '');
    if (!folder) continue;
    const effectiveSt = effectiveSourceTypeForTaskFolder(
      folder,
      row.sourceType as string | null | undefined,
      projectMapForEffective,
      projectsForRules
    );
    const normalizedRow = {
      folder,
      taskCount: Number(row.taskCount || 0),
      allocatedCount: Number(row.allocatedCount || 0),
      completedCount: Number(row.completedCount || 0),
      lastUpdated: Number(row.lastUpdated || 0),
      assignedWorker: row.assignedWorker ? String(row.assignedWorker) : ''
    };
    const sourceMap =
      folderStatsBySource.get(folder) ||
      new Map<'native-yolo' | 'vlm-review' | 'image-classification', Record<string, unknown>>();
    const prevByEff = sourceMap.get(effectiveSt);
    if (prevByEff) {
      sourceMap.set(effectiveSt, {
        folder,
        taskCount: Number(prevByEff.taskCount || 0) + normalizedRow.taskCount,
        allocatedCount: Number(prevByEff.allocatedCount || 0) + normalizedRow.allocatedCount,
        completedCount: Number(prevByEff.completedCount || 0) + normalizedRow.completedCount,
        lastUpdated: Math.max(Number(prevByEff.lastUpdated || 0), normalizedRow.lastUpdated),
        assignedWorker: normalizedRow.assignedWorker || String(prevByEff.assignedWorker || '')
      });
    } else {
      sourceMap.set(effectiveSt, normalizedRow);
    }
    folderStatsBySource.set(folder, sourceMap);

    const merged = (folderStatsMergedMap.get(folder) as Record<string, unknown>) || {
      folder,
      taskCount: 0,
      allocatedCount: 0,
      completedCount: 0,
      nativeTaskCount: 0,
      vlmTaskCount: 0,
      classificationTaskCount: 0,
      lastUpdated: 0,
      assignedWorker: ''
    };
    const nextNativeTaskCount =
      Number(merged.nativeTaskCount || 0) + (effectiveSt === 'native-yolo' ? normalizedRow.taskCount : 0);
    const nextVlmTaskCount =
      Number(merged.vlmTaskCount || 0) + (effectiveSt === 'vlm-review' ? normalizedRow.taskCount : 0);
    const nextClassificationTaskCount =
      Number(merged.classificationTaskCount || 0) +
      (effectiveSt === 'image-classification' ? normalizedRow.taskCount : 0);
    folderStatsMergedMap.set(folder, {
      folder,
      taskCount: Number(merged.taskCount || 0) + normalizedRow.taskCount,
      allocatedCount: Number(merged.allocatedCount || 0) + normalizedRow.allocatedCount,
      completedCount: Number(merged.completedCount || 0) + normalizedRow.completedCount,
      nativeTaskCount: nextNativeTaskCount,
      vlmTaskCount: nextVlmTaskCount,
      classificationTaskCount: nextClassificationTaskCount,
      lastUpdated: Math.max(Number(merged.lastUpdated || 0), normalizedRow.lastUpdated),
      assignedWorker: normalizedRow.assignedWorker || merged.assignedWorker || ''
    });
  }

  const isHiddenFromMapping = (folder: string) => {
    const f = String(folder || '').trim();
    return (
      f === 'images_vlm' ||
      f.startsWith('images_vlm/') ||
      f === '_trash' ||
      f.startsWith('_trash/') ||
      f === 'test' ||
      f.startsWith('test/')
    );
  };
  const folderStats = Array.from(folderStatsMergedMap.values()).filter(
    (row) => !isHiddenFromMapping(String((row as { folder?: string }).folder || ''))
  );

  const wmapOv = store.readWorkerFolderMap();
  for (const row of folderStats) {
    const r = row as { folder: string; assignedWorker?: string };
    r.assignedWorker =
      effectiveAssignedWorkerForTaskFolder(r.folder, r.assignedWorker, wmapOv) || '';
  }

  const existingFolders = new Set(folderStats.map((row) => String((row as { folder?: string }).folder || '')));

  const projectMap = {
    ...resolveProjectMapFilesystem(rawMap, existingFolders),
    ...resolveProjectMapVlm(projects, getVlmFoldersBySourceFile)
  };

  const workerBreakdownSql = hasVlmTasks
    ? `
        SELECT
          folder,
          TRIM(COALESCE(assignedWorker, '')) as dbWorker,
          COUNT(*) as taskCount,
          COUNT(CASE WHEN status IN ('SUBMITTED', 'APPROVED') THEN 1 END) as completedCount,
          MAX(COALESCE(lastUpdated, 0)) as lastUpdated
        FROM (
          SELECT folder, status, lastUpdated, assignedWorker FROM tasks
          UNION ALL
          SELECT folder, status, lastUpdated, assignedWorker FROM vlm_tasks
        ) u
        GROUP BY folder, TRIM(COALESCE(assignedWorker, ''))
      `
    : `
        SELECT
          folder,
          TRIM(COALESCE(assignedWorker, '')) as dbWorker,
          COUNT(*) as taskCount,
          COUNT(CASE WHEN status IN ('SUBMITTED', 'APPROVED') THEN 1 END) as completedCount,
          MAX(COALESCE(lastUpdated, 0)) as lastUpdated
        FROM tasks
        GROUP BY folder, TRIM(COALESCE(assignedWorker, ''))
      `;

  const workerBreakdownRaw = db.prepare(workerBreakdownSql).all() as Record<string, unknown>[];
  const workerFolderBreakdown = mergeWorkerFolderBreakdownFromDbRows(workerBreakdownRaw, wmapOv)
    .filter((r) => !isHiddenFromMapping(r.folder))
    .map((r) => {
      const pid = resolveProjectMapEntryForFolder(r.folder, projectMap)?.projectId;
      return pid ? { ...r, projectId: pid } : { ...r };
    });

  const statsByProject = new Map<string, { allocated: number; completed: number; folderCount: number }>();
  for (const row of folderStats) {
    const r = row as { folder: string };
    const resolvedMap = resolveProjectMapEntryForFolder(r.folder, projectMap);
    const projectId = resolvedMap?.projectId;
    if (projectId) {
      (row as { projectId?: string }).projectId = projectId;
      const project = projects[projectId];
      const isVlmGlobals =
        normalizeWorkflowSourceType(project?.workflowSourceType) === 'vlm-review' &&
        projectVlmSourceFilesListFromRow(project as Record<string, unknown>).length > 0;
      if (isVlmGlobals) continue;

      const workflowSourceType = normalizeWorkflowSourceType(project?.workflowSourceType);
      let sourceStats = folderStatsBySource.get(r.folder)?.get(workflowSourceType);
      if (!sourceStats || Number(sourceStats.taskCount || 0) === 0) {
        const sm = folderStatsBySource.get(r.folder);
        if (sm && sm.size > 0) {
          sourceStats = Array.from(sm.values()).reduce(
            (
              acc: { taskCount: number; allocatedCount: number; completedCount: number },
              s
            ) => ({
              taskCount: acc.taskCount + Number((s as { taskCount?: number }).taskCount || 0),
              allocatedCount: acc.allocatedCount + Number((s as { allocatedCount?: number }).allocatedCount || 0),
              completedCount: acc.completedCount + Number((s as { completedCount?: number }).completedCount || 0)
            }),
            { taskCount: 0, allocatedCount: 0, completedCount: 0 }
          );
        }
      }
      if (!sourceStats) {
        sourceStats = { taskCount: 0, allocatedCount: 0, completedCount: 0 };
      }
      const allocatedCount = Number(sourceStats.allocatedCount || 0);
      const current = statsByProject.get(projectId) || { allocated: 0, completed: 0, folderCount: 0 };
      statsByProject.set(projectId, {
        allocated: current.allocated + allocatedCount,
        completed: current.completed + Number(sourceStats.completedCount || 0),
        folderCount: current.folderCount + (Number(sourceStats.taskCount || 0) > 0 ? 1 : 0)
      });
    }
  }

  if (hasVlmTasks) {
    for (const project of Object.values(projects)) {
      if (normalizeWorkflowSourceType(project?.workflowSourceType) !== 'vlm-review') continue;
      const vlmSf = projectVlmSourceFilesListFromRow(project as Record<string, unknown>);
      if (vlmSf.length === 0) continue;
      try {
        const ph = vlmSf.map(() => '?').join(',');
        const row = db
          .prepare(
            `
            SELECT 
              COUNT(CASE WHEN assignedWorker IS NOT NULL AND TRIM(LOWER(assignedWorker)) NOT IN ('', 'unassigned', 'admin') THEN 1 END) as allocatedCount, 
              COUNT(CASE WHEN status IN ('SUBMITTED', 'APPROVED') AND assignedWorker IS NOT NULL AND TRIM(LOWER(assignedWorker)) NOT IN ('', 'unassigned', 'admin') THEN 1 END) as completedCount,
              COUNT(DISTINCT folder) as folderCount
            FROM vlm_tasks WHERE sourceFile IN (${ph})
          `
          )
          .get(...vlmSf) as {
          allocatedCount: number;
          completedCount: number;
          folderCount: number;
        };
        const pid = String(project.id);
        const current = statsByProject.get(pid) || { allocated: 0, completed: 0, folderCount: 0 };
        statsByProject.set(pid, {
          allocated: current.allocated + Number(row?.allocatedCount || 0),
          completed: current.completed + Number(row?.completedCount || 0),
          folderCount: current.folderCount + Number(row?.folderCount || 0)
        });
      } catch {
        /* ignore */
      }
    }
  }

  const finalProjects = Object.values(projects).map((p) => {
    if (p.status === 'ARCHIVED' && p.archiveSnapshot && typeof p.archiveSnapshot === 'object') {
      const snap = p.archiveSnapshot as { project?: Record<string, unknown> };
      const s = snap.project;
      if (s) {
        return {
          ...p,
          allocated: s.allocated ?? 0,
          completed: s.completed ?? 0,
          folderCount: s.folderCount ?? 0,
          progress: s.progress ?? 0
        };
      }
    }
    const pid = String(p.id);
    const stats = statsByProject.get(pid) || { allocated: 0, completed: 0, folderCount: 0 };
    const targetTotal = Number(p.targetTotal || 0);
    return {
      ...p,
      allocated: stats.allocated,
      completed: stats.completed,
      folderCount: stats.folderCount,
      progress: targetTotal > 0 ? Number(((stats.completed / targetTotal) * 100).toFixed(2)) : 0
    };
  });

  const unassignedFolders = folderStats.filter(
    (row) => !resolveProjectMapEntryForFolder((row as { folder: string }).folder, projectMap)?.projectId
  );
  const unassignedStats = {
    folderCount: unassignedFolders.length,
    allocated: unassignedFolders.reduce((acc, row) => acc + Number((row as { taskCount?: number }).taskCount || 0), 0),
    completed: unassignedFolders.reduce(
      (acc, row) => acc + Number((row as { completedCount?: number }).completedCount || 0),
      0
    )
  };

  return {
    projects: finalProjects,
    projectMap,
    workerFolderMap: store.readWorkerFolderMap(),
    unassigned: unassignedStats,
    folders: folderStats,
    workerFolderBreakdown
  };
}
