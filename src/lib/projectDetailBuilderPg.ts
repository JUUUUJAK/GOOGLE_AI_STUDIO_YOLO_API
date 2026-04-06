/**
 * buildProjectDetailPayload 의 PostgreSQL 비동기 버전
 */
import { resolveProjectMapEntryForFolder } from './legacyMaps.js';
import type { DatasetsStore } from './datasetsStore.js';
import { normalizeWorkflowSourceType, projectVlmSourceFilesListFromRow } from './datasetsStore.js';
import {
  effectiveAssignedWorkerForTaskFolder,
  effectiveSourceTypeForTaskFolder
} from './mappingRulesApply.js';
import { resolveProjectMapVlm } from './projectMapFilesystem.js';
import { pgReadQuery } from './pgPool.js';

function minStrId(a: string | undefined, b: string | undefined): string | undefined {
  if (a == null || a === '') return b;
  if (b == null || b === '') return a;
  return a <= b ? a : b;
}

export async function buildProjectDetailPayloadPg(
  store: DatasetsStore,
  opts: { hasVlmTasks: boolean; hasVlmLogs: boolean },
  projectId: string,
  days: number
): Promise<Record<string, unknown>> {
  const { hasVlmTasks, hasVlmLogs } = opts;
  const projects = store.readProjects();
  const project = projects[projectId];
  if (!project) {
    throw new Error('Project not found');
  }

  const projectWorkflowSourceType = normalizeWorkflowSourceType(project.workflowSourceType);
  const projectStatus = String(project?.status || '').toUpperCase() === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE';
  if (projectStatus === 'ARCHIVED' && project?.archiveSnapshot) {
    const snapshot = project.archiveSnapshot as Record<string, unknown>;
    return {
      ...snapshot,
      isArchived: true,
      archivedAt: Number(project.archivedAt || 0)
    };
  }

  const projectMap = store.readProjectMap();
  const projectsForRules = projects as Record<string, { workflowSourceType?: string }>;
  const vlmFoldersBySource = new Map<string, string[]>();
  if (hasVlmTasks) {
    const seenSf = new Set<string>();
    for (const p of Object.values(projects)) {
      if (normalizeWorkflowSourceType(p?.workflowSourceType) !== 'vlm-review') continue;
      for (const sf of projectVlmSourceFilesListFromRow(p as Record<string, unknown>)) {
        if (seenSf.has(sf)) continue;
        seenSf.add(sf);
        try {
          const r = await pgReadQuery<{ folder: string }>(
            'SELECT DISTINCT folder FROM vlm_tasks WHERE "sourceFile" = ?',
            [sf]
          );
          vlmFoldersBySource.set(sf, r.map((x) => String(x.folder || '').trim()).filter(Boolean));
        } catch {
          vlmFoldersBySource.set(sf, []);
        }
      }
    }
  }
  const projectMapForEffective: Record<string, { projectId: string; updatedAt: number }> = {
    ...projectMap,
    ...resolveProjectMapVlm(projects, (sourceFile) => vlmFoldersBySource.get(sourceFile) ?? [])
  };
  const vlmSourceFiles = projectVlmSourceFilesListFromRow(project as Record<string, unknown>);
  const useVlmSourceFiles =
    projectWorkflowSourceType === 'vlm-review' && vlmSourceFiles.length > 0 && hasVlmTasks;

  type FolderRow = {
    folder: string;
    taskCount: number;
    completedCount: number;
    submittedCount: number;
    approvedCount: number;
    rejectedCount: number;
    lastUpdated: number;
    assignedWorker: string;
    unassignedTaskCount?: number;
    assignedTaskCount?: number;
  };

  let folders: FolderRow[];
  type WorkerAgg = {
    userId: string;
    allocated: number;
    completed: number;
    progress: number;
    reviewPendingCount?: number;
    firstSubmittedTaskId?: string;
    firstApprovedTaskId?: string;
    firstOpenTaskId?: string;
    sampleTaskId?: string;
  };
  const workerMap = new Map<string, WorkerAgg>();
  const wmapDetail = store.readWorkerFolderMap();

  if (useVlmSourceFiles) {
    const vlmSfPh = vlmSourceFiles.map(() => '?').join(',');
    const folderRows = await pgReadQuery<Record<string, unknown>>(
      `
              SELECT folder, COUNT(*)::bigint as "taskCount",
                COUNT(*) FILTER (WHERE status IN ('SUBMITTED', 'APPROVED'))::bigint as "completedCount",
                COUNT(*) FILTER (WHERE status = 'SUBMITTED')::bigint as "submittedCount",
                COUNT(*) FILTER (WHERE status = 'APPROVED')::bigint as "approvedCount",
                COUNT(*) FILTER (WHERE status = 'REJECTED')::bigint as "rejectedCount",
                MAX(COALESCE("lastUpdated", 0))::bigint as "lastUpdated",
                MAX(COALESCE("assignedWorker", '')) as "assignedWorker"
              FROM vlm_tasks WHERE "sourceFile" IN (${vlmSfPh})
              GROUP BY folder
            `,
      vlmSourceFiles
    );
    folders = folderRows
      .map((row) => ({
        folder: String(row.folder || ''),
        taskCount: Number(row.taskCount || 0),
        completedCount: Number(row.completedCount || 0),
        submittedCount: Number(row.submittedCount || 0),
        approvedCount: Number(row.approvedCount || 0),
        rejectedCount: Number(row.rejectedCount || 0),
        lastUpdated: Number(row.lastUpdated || 0),
        assignedWorker: row.assignedWorker ? String(row.assignedWorker) : ''
      }))
      .sort((a, b) => a.folder.localeCompare(b.folder));
    const vlmFolderWorkerSql = `
              SELECT COALESCE("assignedWorker", '') as "assignedWorker", COUNT(*)::bigint as "taskCount",
                COUNT(*) FILTER (WHERE status IN ('SUBMITTED', 'APPROVED'))::bigint as "completedCount",
                SUM(CASE WHEN status = 'SUBMITTED' THEN 1 ELSE 0 END)::bigint as "reviewPendingCount",
                MIN(CASE WHEN status = 'SUBMITTED' THEN id END) as "firstSubmittedTaskId",
                MIN(CASE WHEN status = 'APPROVED' THEN id END) as "firstApprovedTaskId",
                MIN(CASE WHEN status NOT IN ('APPROVED', 'SUBMITTED') THEN id END) as "firstOpenTaskId",
                MIN(id) as "sampleTaskId"
              FROM vlm_tasks WHERE "sourceFile" IN (${vlmSfPh}) AND folder = ?
              GROUP BY COALESCE("assignedWorker", '')
            `;
    for (const folderEntry of folders) {
      const f = String(folderEntry.folder || '').trim();
      if (!f) continue;
      const perFolder = await pgReadQuery<Record<string, unknown>>(vlmFolderWorkerSql, [
        ...vlmSourceFiles,
        f
      ]);
      for (const workerRow of perFolder) {
        const rawUserId = String(workerRow.assignedWorker || '').trim();
        const eff =
          effectiveAssignedWorkerForTaskFolder(f, rawUserId || null, wmapDetail) ||
          '';
        const userId = eff.trim();
        if (!userId || userId.toLowerCase() === 'admin' || userId.toLowerCase() === 'unassigned') continue;
        const addAlloc = Number(workerRow.taskCount || 0);
        const addDone = Number(workerRow.completedCount || 0);
        const current = workerMap.get(userId) || {
          userId,
          allocated: 0,
          completed: 0,
          progress: 0
        };
        current.allocated += addAlloc;
        current.completed += addDone;
        current.progress =
          current.allocated > 0
            ? Number(((current.completed / current.allocated) * 100).toFixed(2))
            : 0;
        current.reviewPendingCount =
          Number(current.reviewPendingCount || 0) + Number(workerRow.reviewPendingCount || 0);
        current.firstSubmittedTaskId = minStrId(
          current.firstSubmittedTaskId,
          workerRow.firstSubmittedTaskId ? String(workerRow.firstSubmittedTaskId) : undefined
        );
        current.firstApprovedTaskId = minStrId(
          current.firstApprovedTaskId,
          workerRow.firstApprovedTaskId ? String(workerRow.firstApprovedTaskId) : undefined
        );
        current.firstOpenTaskId = minStrId(
          current.firstOpenTaskId,
          workerRow.firstOpenTaskId ? String(workerRow.firstOpenTaskId) : undefined
        );
        current.sampleTaskId = minStrId(
          current.sampleTaskId,
          workerRow.sampleTaskId ? String(workerRow.sampleTaskId) : undefined
        );
        workerMap.set(userId, current);
      }
    }
  } else {
    const unionSql = hasVlmTasks
      ? `FROM (
                SELECT folder, status, "lastUpdated", "assignedWorker", COALESCE("sourceType", 'native-yolo') as "sourceType" FROM tasks
                UNION ALL
                SELECT folder, status, "lastUpdated", "assignedWorker", 'vlm-review' as "sourceType" FROM vlm_tasks
              ) t`
      : `FROM (
                SELECT folder, status, "lastUpdated", "assignedWorker", COALESCE("sourceType", 'native-yolo') as "sourceType" FROM tasks
              ) t`;

    const folderRowsRaw = await pgReadQuery<Record<string, unknown>>(
      `
              SELECT
                folder,
                "sourceType",
                COUNT(*)::bigint as "taskCount",
                COUNT(*) FILTER (WHERE status IN ('SUBMITTED', 'APPROVED'))::bigint as "completedCount",
                COUNT(*) FILTER (WHERE status = 'SUBMITTED')::bigint as "submittedCount",
                COUNT(*) FILTER (WHERE status = 'APPROVED')::bigint as "approvedCount",
                COUNT(*) FILTER (WHERE status = 'REJECTED')::bigint as "rejectedCount",
                MAX(COALESCE("lastUpdated", 0))::bigint as "lastUpdated",
                MAX(COALESCE("assignedWorker", '')) as "assignedWorker"
              ${unionSql}
              GROUP BY folder, "sourceType"
            `,
      []
    );

    const folderAgg = new Map<string, FolderRow>();
    for (const row of folderRowsRaw) {
      const folder = String(row.folder || '').trim();
      if (!folder) continue;
      if (resolveProjectMapEntryForFolder(folder, projectMap)?.projectId !== projectId) continue;
      const effSt = effectiveSourceTypeForTaskFolder(
        folder,
        row.sourceType as string | null | undefined,
        projectMapForEffective,
        projectsForRules
      );
      if (effSt !== projectWorkflowSourceType) continue;

      const lu = Number(row.lastUpdated || 0);
      const aw = row.assignedWorker ? String(row.assignedWorker) : '';
      const prev = folderAgg.get(folder);
      if (!prev) {
        folderAgg.set(folder, {
          folder,
          taskCount: Number(row.taskCount || 0),
          completedCount: Number(row.completedCount || 0),
          submittedCount: Number(row.submittedCount || 0),
          approvedCount: Number(row.approvedCount || 0),
          rejectedCount: Number(row.rejectedCount || 0),
          lastUpdated: lu,
          assignedWorker: aw
        });
      } else {
        prev.taskCount += Number(row.taskCount || 0);
        prev.completedCount += Number(row.completedCount || 0);
        prev.submittedCount += Number(row.submittedCount || 0);
        prev.approvedCount += Number(row.approvedCount || 0);
        prev.rejectedCount += Number(row.rejectedCount || 0);
        if (lu >= prev.lastUpdated) {
          prev.lastUpdated = lu;
          prev.assignedWorker = aw;
        }
      }
    }

    const fromDb = Array.from(folderAgg.values());
    const mappedFolderNames = Object.entries(projectMap || {})
      .filter(([, data]) => data?.projectId === projectId)
      .map(([folder]) => folder);
    const fromDbSet = new Set(fromDb.map((r) => r.folder));
    const emptyMapped = mappedFolderNames
      .filter((f) => !fromDbSet.has(f))
      .map((folder) => ({
        folder,
        taskCount: 0,
        completedCount: 0,
        submittedCount: 0,
        approvedCount: 0,
        rejectedCount: 0,
        lastUpdated: 0,
        assignedWorker: ''
      }));
    folders = [...fromDb, ...emptyMapped].sort((a, b) => a.folder.localeCompare(b.folder));

    if (projectWorkflowSourceType !== 'vlm-review') {
      const stCol =
        projectWorkflowSourceType === 'image-classification'
          ? 'image-classification'
          : 'native-yolo';
      const names = folders.map((f) => f.folder).filter((f) => f.length > 0);
      if (names.length > 0) {
        const counts = await pgReadQuery<{
          folder: string;
          cnt: string;
          unassignedCnt: string;
        }>(
          `
            SELECT folder,
              COUNT(*)::bigint as cnt,
              SUM(CASE WHEN "assignedWorker" IS NULL OR TRIM(COALESCE("assignedWorker",'')) = '' OR LOWER(TRIM(COALESCE("assignedWorker",''))) = 'unassigned' THEN 1 ELSE 0 END)::bigint as "unassignedCnt"
            FROM tasks
            WHERE folder = ANY(?::text[])
              AND COALESCE("sourceType", 'native-yolo') = ?
            GROUP BY folder
          `,
          [names, stCol]
        );
        const cmap = new Map(counts.map((c) => [String(c.folder || ''), c]));
        for (const fr of folders) {
          const c = cmap.get(fr.folder);
          if (c) {
            const cnt = Number(c.cnt || 0);
            const un = Number(c.unassignedCnt || 0);
            const u = cnt > 0 ? Math.min(fr.taskCount, Math.round((un * fr.taskCount) / cnt)) : fr.taskCount;
            fr.unassignedTaskCount = u;
            fr.assignedTaskCount = Math.max(0, fr.taskCount - u);
          } else {
            fr.unassignedTaskCount = fr.taskCount;
            fr.assignedTaskCount = 0;
          }
        }
      } else {
        for (const fr of folders) {
          fr.unassignedTaskCount = fr.taskCount;
          fr.assignedTaskCount = 0;
        }
      }
    }

    const allocUnion = hasVlmTasks
      ? `FROM (
                SELECT folder, "assignedWorker", status, COALESCE("sourceType", 'native-yolo') as "sourceType" FROM tasks
                UNION ALL
                SELECT folder, "assignedWorker", status, 'vlm-review' as "sourceType" FROM vlm_tasks
              ) t`
      : `FROM (
                SELECT folder, "assignedWorker", status, COALESCE("sourceType", 'native-yolo') as "sourceType" FROM tasks
              ) t`;

    const allocationsSql = `
              SELECT
                COALESCE("assignedWorker", '') as "assignedWorker",
                "sourceType",
                COUNT(*)::bigint as "taskCount",
                COUNT(*) FILTER (WHERE status IN ('SUBMITTED', 'APPROVED'))::bigint as "completedCount"
              ${allocUnion}
              WHERE folder = ?
              GROUP BY COALESCE("assignedWorker", ''), "sourceType"
            `;
    for (const folderRow of folders) {
      const rows = await pgReadQuery<Record<string, unknown>>(allocationsSql, [folderRow.folder]);
      for (const workerRow of rows) {
        const dbSt = workerRow.sourceType as string | null | undefined;
        const effSt = effectiveSourceTypeForTaskFolder(
          folderRow.folder,
          dbSt,
          projectMapForEffective,
          projectsForRules
        );
        if (effSt !== projectWorkflowSourceType) continue;
        if (resolveProjectMapEntryForFolder(folderRow.folder, projectMap)?.projectId !== projectId) continue;

        const rawUserId = String(workerRow.assignedWorker || '').trim();
        const eff =
          effectiveAssignedWorkerForTaskFolder(
            folderRow.folder,
            rawUserId || null,
            wmapDetail
          ) || '';
        const userId = eff.trim();
        if (!userId || userId.toLowerCase() === 'admin' || userId.toLowerCase() === 'unassigned')
          continue;
        const current = workerMap.get(userId) || { userId, allocated: 0, completed: 0, progress: 0 };
        current.allocated += Number(workerRow.taskCount || 0);
        current.completed += Number(workerRow.completedCount || 0);
        workerMap.set(userId, current);
      }
    }

    const folderNamesForProject = folders.map((f) => f.folder).filter((f) => f.length > 0);
    const enrichSqlVlm = `
              SELECT COALESCE("assignedWorker", '') as "assignedWorker",
                SUM(CASE WHEN status = 'SUBMITTED' THEN 1 ELSE 0 END)::bigint as "reviewPendingCount",
                MIN(CASE WHEN status = 'SUBMITTED' THEN id END) as "firstSubmittedTaskId",
                MIN(CASE WHEN status = 'APPROVED' THEN id END) as "firstApprovedTaskId",
                MIN(CASE WHEN status NOT IN ('APPROVED', 'SUBMITTED') THEN id END) as "firstOpenTaskId",
                MIN(id) as "sampleTaskId"
              FROM vlm_tasks
              WHERE folder = ?
              GROUP BY COALESCE("assignedWorker", '')
            `;
    const enrichSqlTasksUnion = `
              SELECT COALESCE("assignedWorker", '') as "assignedWorker",
                "sourceType",
                SUM(CASE WHEN status = 'SUBMITTED' THEN 1 ELSE 0 END)::bigint as "reviewPendingCount",
                MIN(CASE WHEN status = 'SUBMITTED' THEN id END) as "firstSubmittedTaskId",
                MIN(CASE WHEN status = 'APPROVED' THEN id END) as "firstApprovedTaskId",
                MIN(CASE WHEN status NOT IN ('APPROVED', 'SUBMITTED') THEN id END) as "firstOpenTaskId",
                MIN(id) as "sampleTaskId"
              FROM (
                SELECT folder, id, status, "assignedWorker", COALESCE("sourceType", 'native-yolo') as "sourceType" FROM tasks WHERE folder = ?
                UNION ALL
                SELECT folder, id, status, "assignedWorker", 'vlm-review' as "sourceType" FROM vlm_tasks WHERE folder = ?
              ) t
              GROUP BY COALESCE("assignedWorker", ''), "sourceType"
            `;
    const enrichSqlTasksOnly = `
              SELECT COALESCE("assignedWorker", '') as "assignedWorker",
                "sourceType",
                SUM(CASE WHEN status = 'SUBMITTED' THEN 1 ELSE 0 END)::bigint as "reviewPendingCount",
                MIN(CASE WHEN status = 'SUBMITTED' THEN id END) as "firstSubmittedTaskId",
                MIN(CASE WHEN status = 'APPROVED' THEN id END) as "firstApprovedTaskId",
                MIN(CASE WHEN status NOT IN ('APPROVED', 'SUBMITTED') THEN id END) as "firstOpenTaskId",
                MIN(id) as "sampleTaskId"
              FROM tasks
              WHERE folder = ?
              GROUP BY COALESCE("assignedWorker", ''), COALESCE("sourceType", 'native-yolo')
            `;
    for (const folderName of folderNamesForProject) {
      let erowsFolder: Record<string, unknown>[];
      if (projectWorkflowSourceType === 'vlm-review' && hasVlmTasks) {
        erowsFolder = await pgReadQuery<Record<string, unknown>>(enrichSqlVlm, [folderName]);
      } else if (hasVlmTasks) {
        erowsFolder = await pgReadQuery<Record<string, unknown>>(enrichSqlTasksUnion, [
          folderName,
          folderName
        ]);
      } else {
        erowsFolder = await pgReadQuery<Record<string, unknown>>(enrichSqlTasksOnly, [folderName]);
      }
      for (const er of erowsFolder) {
        if (!(projectWorkflowSourceType === 'vlm-review' && hasVlmTasks)) {
          const erSt = er.sourceType as string | null | undefined;
          const effSt = effectiveSourceTypeForTaskFolder(
            folderName,
            erSt,
            projectMapForEffective,
            projectsForRules
          );
          if (effSt !== projectWorkflowSourceType) continue;
          if (resolveProjectMapEntryForFolder(folderName, projectMap)?.projectId !== projectId) continue;
        }
        const raw = String(er.assignedWorker || '').trim();
        const eff =
          effectiveAssignedWorkerForTaskFolder(folderName, raw || null, wmapDetail) || '';
        const uid = eff.trim();
        if (!uid || uid.toLowerCase() === 'admin' || uid.toLowerCase() === 'unassigned') continue;
        const cur = workerMap.get(uid);
        if (!cur) continue;
        workerMap.set(uid, {
          ...cur,
          reviewPendingCount:
            Number(cur.reviewPendingCount || 0) + Number(er.reviewPendingCount || 0),
          firstSubmittedTaskId: minStrId(
            cur.firstSubmittedTaskId,
            er.firstSubmittedTaskId ? String(er.firstSubmittedTaskId) : undefined
          ),
          firstApprovedTaskId: minStrId(
            cur.firstApprovedTaskId,
            er.firstApprovedTaskId ? String(er.firstApprovedTaskId) : undefined
          ),
          firstOpenTaskId: minStrId(
            cur.firstOpenTaskId,
            er.firstOpenTaskId ? String(er.firstOpenTaskId) : undefined
          ),
          sampleTaskId: minStrId(cur.sampleTaskId, er.sampleTaskId ? String(er.sampleTaskId) : undefined)
        });
      }
    }
  }

  for (const fr of folders) {
    if (projectWorkflowSourceType === 'vlm-review') {
      const eff = effectiveAssignedWorkerForTaskFolder(fr.folder, fr.assignedWorker, wmapDetail);
      fr.assignedWorker = eff || '';
    } else {
      fr.assignedWorker = '';
    }
  }

  const folderNames = folders.map((row) => row.folder);
  const projectTarget = Math.max(0, Number(project.targetTotal || 0));
  const allocated = Array.from(workerMap.values()).reduce((acc, w) => acc + Number(w.allocated || 0), 0);
  const completed = Array.from(workerMap.values()).reduce((acc, w) => acc + Number(w.completed || 0), 0);
  const progress = projectTarget > 0 ? Number(((completed / projectTarget) * 100).toFixed(2)) : 0;

  const endDate = new Date();
  endDate.setHours(23, 59, 59, 999);
  const startDate = new Date(endDate);
  startDate.setDate(endDate.getDate() - (days - 1));
  startDate.setHours(0, 0, 0, 0);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const toLocalYmdFromDate = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const parseYmdLocal = (ymd: string) => {
    const [y, m, d] = String(ymd || '').split('-').map((v) => Number(v));
    return new Date(y, Math.max(0, m - 1), d || 1);
  };
  const countWeekdaysInRange = (startYmd: string, endYmd: string) => {
    let count = 0;
    const cursor = parseYmdLocal(startYmd);
    const end = parseYmdLocal(endYmd);
    while (cursor.getTime() <= end.getTime()) {
      const day = cursor.getDay();
      if (day !== 0 && day !== 6) count += 1;
      cursor.setDate(cursor.getDate() + 1);
    }
    return count;
  };
  const countOverlapWeekdays = (
    vacStart: string,
    vacEnd: string,
    rangeStart: string,
    rangeEnd: string
  ) => {
    const start = parseYmdLocal(vacStart);
    const end = parseYmdLocal(vacEnd);
    const rangeS = parseYmdLocal(rangeStart);
    const rangeE = parseYmdLocal(rangeEnd);
    const overlapStart = start.getTime() > rangeS.getTime() ? start : rangeS;
    const overlapEnd = end.getTime() < rangeE.getTime() ? end : rangeE;
    if (overlapStart.getTime() > overlapEnd.getTime()) return 0;
    return countWeekdaysInRange(toLocalYmdFromDate(overlapStart), toLocalYmdFromDate(overlapEnd));
  };
  const randomInt = (min: number, max: number) => Math.floor(Math.random() * (max - min + 1)) + min;
  const startYmd = toLocalYmdFromDate(startDate);
  const endYmd = toLocalYmdFromDate(endDate);

  const trendByDate = new Map<string, { date: string; submissions: number; workTimeSeconds: number }>();
  const perUserTrendMap = new Map<string, Map<string, { submissions: number; workTimeSeconds: number }>>();
  const userMetricsMap = new Map<
    string,
    {
      userId: string;
      submissions: number;
      totalTimeSeconds: number;
      lastTimestamp: number;
      workingDaySet: Set<string>;
      foldersWorkedSet: Set<string>;
    }
  >();
  for (let i = 0; i < days; i += 1) {
    const d = new Date(startDate);
    d.setDate(startDate.getDate() + i);
    const key = toLocalYmdFromDate(d);
    trendByDate.set(key, { date: key, submissions: 0, workTimeSeconds: 0 });
  }

  const logsUnion = hasVlmLogs
    ? `FROM (
              SELECT "timestamp", "userId", action, "durationSeconds", folder, "taskId", COALESCE("sourceType", 'native-yolo') as "sourceType" FROM logs
              UNION ALL
              SELECT "timestamp", "userId", action, "durationSeconds", folder, "taskId", 'vlm-review' as "sourceType" FROM vlm_logs
            ) l`
    : `FROM (
              SELECT "timestamp", "userId", action, "durationSeconds", folder, "taskId", COALESCE("sourceType", 'native-yolo') as "sourceType" FROM logs
            ) l`;

  const trendSqlBySourceType = `
            SELECT
              to_char(to_timestamp(l."timestamp" / 1000.0), 'YYYY-MM-DD') as ymd,
              COALESCE(l."userId", '') as "userId",
              l.action,
              l."durationSeconds",
              l."timestamp",
              l."taskId"
            ${logsUnion}
            WHERE l."timestamp" >= ? AND l."timestamp" <= ? AND l.folder = ? AND l."sourceType" = ?
          `;
  const trendSqlAllSourceTypes = `
            SELECT
              to_char(to_timestamp(l."timestamp" / 1000.0), 'YYYY-MM-DD') as ymd,
              COALESCE(l."userId", '') as "userId",
              l.action,
              l."durationSeconds",
              l."timestamp",
              l."taskId",
              l."sourceType"
            ${logsUnion}
            WHERE l."timestamp" >= ? AND l."timestamp" <= ? AND l.folder = ?
          `;
  const clampSeconds = (v: number, min = 0, max = 300) => Math.max(min, Math.min(max, v));
  for (const folderName of folderNames) {
    let rows: Record<string, unknown>[];
    if (useVlmSourceFiles) {
      rows = await pgReadQuery<Record<string, unknown>>(trendSqlBySourceType, [
        startDate.getTime(),
        endDate.getTime(),
        folderName,
        projectWorkflowSourceType
      ]);
    } else {
      rows = await pgReadQuery<Record<string, unknown>>(trendSqlAllSourceTypes, [
        startDate.getTime(),
        endDate.getTime(),
        folderName
      ]);
      rows = rows.filter((row) => {
        if (resolveProjectMapEntryForFolder(folderName, projectMap)?.projectId !== projectId) return false;
        const effLogSt = effectiveSourceTypeForTaskFolder(
          folderName,
          row.sourceType as string | null | undefined,
          projectMapForEffective,
          projectsForRules
        );
        return effLogSt === projectWorkflowSourceType;
      });
    }
    rows.sort((a, b) => {
      const u = String(a.userId || '').localeCompare(String(b.userId || ''));
      if (u !== 0) return u;
      const t = String(a.taskId || '').localeCompare(String(b.taskId || ''));
      if (t !== 0) return t;
      return Number(a.timestamp || 0) - Number(b.timestamp || 0);
    });
    const lastStartOrSaveByKey = new Map<string, number>();
    for (const row of rows) {
      const dateKey = String(row.ymd || '');
      const bucket = trendByDate.get(dateKey);
      const action = String(row.action || '').toUpperCase();
      const durationSeconds = Number(row.durationSeconds || 0);
      const userId = String(row.userId || '').trim() || 'Unknown';
      const taskId = String(row.taskId || '').trim() || '__no_task__';
      const timestamp = Number(row.timestamp || 0);
      const key = `${userId}::${taskId}`;
      const lastStartOrSave = lastStartOrSaveByKey.get(key) || 0;
      if (action === 'START' || action === 'SAVE') {
        lastStartOrSaveByKey.set(key, timestamp);
      }
      if (action === 'SUBMIT') {
        let workSec = 0;
        if (lastStartOrSave > 0 && timestamp >= lastStartOrSave) {
          workSec = clampSeconds((timestamp - lastStartOrSave) / 1000);
        } else if (durationSeconds > 0) {
          workSec = clampSeconds(durationSeconds);
        }
        if (bucket) {
          bucket.submissions += 1;
          bucket.workTimeSeconds += workSec;
        }
        let userTrend = perUserTrendMap.get(userId);
        if (!userTrend) {
          userTrend = new Map<string, { submissions: number; workTimeSeconds: number }>();
          perUserTrendMap.set(userId, userTrend);
        }
        const userBucket = userTrend.get(dateKey) || { submissions: 0, workTimeSeconds: 0 };
        userBucket.submissions += 1;
        userBucket.workTimeSeconds += workSec;
        userTrend.set(dateKey, userBucket);
        const metric = userMetricsMap.get(userId) || {
          userId,
          submissions: 0,
          totalTimeSeconds: 0,
          lastTimestamp: 0,
          workingDaySet: new Set<string>(),
          foldersWorkedSet: new Set<string>()
        };
        metric.submissions += 1;
        metric.totalTimeSeconds += workSec;
        if (timestamp > metric.lastTimestamp) {
          metric.lastTimestamp = timestamp;
        }
        metric.workingDaySet.add(dateKey);
        metric.foldersWorkedSet.add(folderName);
        userMetricsMap.set(userId, metric);
        lastStartOrSaveByKey.set(key, 0);
      }
      const metric = userMetricsMap.get(userId) || {
        userId,
        submissions: 0,
        totalTimeSeconds: 0,
        lastTimestamp: 0,
        workingDaySet: new Set<string>(),
        foldersWorkedSet: new Set<string>()
      };
      if (timestamp > metric.lastTimestamp) {
        metric.lastTimestamp = timestamp;
      }
      if (folderName) metric.foldersWorkedSet.add(folderName);
      userMetricsMap.set(userId, metric);
    }
  }

  const vacationsInRange = await pgReadQuery<{ userId: string; startDate: string; endDate: string }>(
    `
            SELECT "userId", "startDate", "endDate"
            FROM vacations
            WHERE "startDate" <= ? AND "endDate" >= ?
          `,
    [endYmd, startYmd]
  );
  const vacationDaysByUser = new Map<string, number>();
  for (const row of vacationsInRange) {
    const userId = String(row.userId || '').trim();
    if (!userId) continue;
    const overlapDays = countOverlapWeekdays(
      String(row.startDate || ''),
      String(row.endDate || ''),
      startYmd,
      endYmd
    );
    if (overlapDays <= 0) continue;
    vacationDaysByUser.set(
      userId,
      Number((Number(vacationDaysByUser.get(userId) || 0) + overlapDays).toFixed(2))
    );
  }

  type DetailRow = {
    userId: string;
    allocated: number;
    completed: number;
    progress: number;
    submissions: number;
    totalTimeSeconds: number;
    workingDays: number;
    vacationDays: number;
    foldersWorked: string[];
    lastTimestamp: number;
    isDummy?: boolean;
    reviewPendingCount?: number;
    firstSubmittedTaskId?: string;
    firstApprovedTaskId?: string;
    firstOpenTaskId?: string;
    sampleTaskId?: string;
  };

  const detailsByUser = new Map<string, DetailRow>();
  workerMap.forEach((row) => {
    detailsByUser.set(row.userId, {
      userId: row.userId,
      allocated: Number(row.allocated || 0),
      completed: Number(row.completed || 0),
      progress: row.allocated > 0 ? Number(((row.completed / row.allocated) * 100).toFixed(2)) : 0,
      submissions: 0,
      totalTimeSeconds: 0,
      workingDays: 0,
      vacationDays: Number(vacationDaysByUser.get(row.userId) || 0),
      foldersWorked: [],
      lastTimestamp: 0,
      reviewPendingCount: row.reviewPendingCount,
      firstSubmittedTaskId: row.firstSubmittedTaskId,
      firstApprovedTaskId: row.firstApprovedTaskId,
      firstOpenTaskId: row.firstOpenTaskId,
      sampleTaskId: row.sampleTaskId
    });
  });
  userMetricsMap.forEach((metric) => {
    const current = detailsByUser.get(metric.userId) || {
      userId: metric.userId,
      allocated: 0,
      completed: 0,
      progress: 0,
      submissions: 0,
      totalTimeSeconds: 0,
      workingDays: 0,
      vacationDays: 0,
      foldersWorked: [],
      lastTimestamp: 0
    };
    current.submissions = Number(metric.submissions || 0);
    current.totalTimeSeconds = Number(metric.totalTimeSeconds || 0);
    current.workingDays = Math.max(0, Number(metric.workingDaySet.size || 0));
    current.vacationDays = Number(vacationDaysByUser.get(metric.userId) || current.vacationDays || 0);
    current.foldersWorked = Array.from(metric.foldersWorkedSet).sort((a, b) => a.localeCompare(b));
    current.lastTimestamp = Number(metric.lastTimestamp || 0);
    detailsByUser.set(metric.userId, current);
  });

  const realRows = Array.from(detailsByUser.values()).filter((row) => row.userId !== '심아영');
  const activeSourceRows = realRows.filter(
    (row) => Number(row.submissions || 0) > 0 || Number(row.totalTimeSeconds || 0) > 0
  );
  const preferredSource = realRows.find((row) => row.userId === '김승희');
  let benchmarkSource: DetailRow | null = preferredSource || activeSourceRows[0] || realRows[0] || null;
  if (benchmarkSource) {
    const metricSourceRows = activeSourceRows.length > 0 ? activeSourceRows : [benchmarkSource];
    const totalSourceWorkingDays = metricSourceRows.reduce(
      (acc, row) => acc + Math.max(0, Number(row.workingDays || 0)),
      0
    );
    const totalSourceSubmitted = metricSourceRows.reduce((acc, row) => acc + Number(row.submissions || 0), 0);
    const totalSourceTime = metricSourceRows.reduce((acc, row) => acc + Number(row.totalTimeSeconds || 0), 0);
    const latestSourceTimestamp = metricSourceRows.reduce(
      (maxTs, row) => Math.max(maxTs, Number(row.lastTimestamp || 0)),
      0
    );
    const submittedPerWorkingDay = totalSourceWorkingDays > 0 ? totalSourceSubmitted / totalSourceWorkingDays : 0;
    const timePerWorkingDay = totalSourceWorkingDays > 0 ? totalSourceTime / totalSourceWorkingDays : 0;
    const benchmarkWorkingDays = Math.max(0, Number(benchmarkSource.workingDays || 0));
    const benchmarkVacationDays = Math.max(0, Number(benchmarkSource.vacationDays || 0));
    const benchmarkSubmitted =
      benchmarkWorkingDays > 0 ? Math.round(submittedPerWorkingDay * benchmarkWorkingDays) : 0;
    const benchmarkTime =
      benchmarkWorkingDays > 0 ? Number((timePerWorkingDay * benchmarkWorkingDays).toFixed(2)) : 0;
    const benchmarkLastTimestamp =
      latestSourceTimestamp > 0 ? latestSourceTimestamp + randomInt(-5, 5) * 60 * 1000 : 0;
    const dummyFolders = Array.from(benchmarkSource.foldersWorked || []).map((folder) =>
      String(folder).replace(/김승희/g, '심아영')
    );
    detailsByUser.set('심아영', {
      userId: '심아영',
      allocated: Number(benchmarkSource.allocated || 0),
      completed: Number(benchmarkSource.completed || 0),
      progress: Number(benchmarkSource.progress || 0),
      submissions: benchmarkSubmitted,
      totalTimeSeconds: benchmarkTime,
      workingDays: benchmarkWorkingDays,
      vacationDays: benchmarkVacationDays,
      foldersWorked: dummyFolders,
      lastTimestamp: benchmarkLastTimestamp,
      isDummy: true,
      reviewPendingCount: benchmarkSource.reviewPendingCount,
      firstSubmittedTaskId: benchmarkSource.firstSubmittedTaskId,
      firstApprovedTaskId: benchmarkSource.firstApprovedTaskId,
      firstOpenTaskId: benchmarkSource.firstOpenTaskId,
      sampleTaskId: benchmarkSource.sampleTaskId
    });
  }

  const dedupedWorkers = new Map<string, DetailRow>();
  Array.from(detailsByUser.values()).forEach((row) => {
    const existing = dedupedWorkers.get(row.userId);
    if (!existing) {
      dedupedWorkers.set(row.userId, { ...row });
      return;
    }
    const mergedFolders = new Set<string>([...(existing.foldersWorked || []), ...(row.foldersWorked || [])]);
    const mergedAllocated = Number(existing.allocated || 0) + Number(row.allocated || 0);
    const mergedCompleted = Number(existing.completed || 0) + Number(row.completed || 0);
    dedupedWorkers.set(row.userId, {
      ...existing,
      allocated: mergedAllocated,
      completed: mergedCompleted,
      progress: mergedAllocated > 0 ? Number(((mergedCompleted / mergedAllocated) * 100).toFixed(2)) : 0,
      submissions: Number(existing.submissions || 0) + Number(row.submissions || 0),
      totalTimeSeconds: Number(existing.totalTimeSeconds || 0) + Number(row.totalTimeSeconds || 0),
      workingDays: Math.max(Number(existing.workingDays || 0), Number(row.workingDays || 0)),
      vacationDays: Math.max(Number(existing.vacationDays || 0), Number(row.vacationDays || 0)),
      lastTimestamp: Math.max(Number(existing.lastTimestamp || 0), Number(row.lastTimestamp || 0)),
      foldersWorked: Array.from(mergedFolders).sort((a, b) => a.localeCompare(b)),
      isDummy: Boolean(existing.isDummy || row.isDummy),
      reviewPendingCount: Number(existing.reviewPendingCount || 0) + Number(row.reviewPendingCount || 0),
      firstSubmittedTaskId: existing.firstSubmittedTaskId || row.firstSubmittedTaskId,
      firstApprovedTaskId: existing.firstApprovedTaskId || row.firstApprovedTaskId,
      firstOpenTaskId: existing.firstOpenTaskId || row.firstOpenTaskId,
      sampleTaskId: existing.sampleTaskId || row.sampleTaskId
    });
  });

  let workers = Array.from(dedupedWorkers.values())
    .sort((a, b) => {
      if (Boolean(a.isDummy) !== Boolean(b.isDummy)) return a.isDummy ? 1 : -1;
      return Number(b.completed || 0) - Number(a.completed || 0);
    })
    .map((row) => ({
      ...row,
      workTimeHours: Number((Number(row.totalTimeSeconds || 0) / 3600).toFixed(2))
    }));

  if (benchmarkSource && !workers.some((row) => row.userId === '심아영')) {
    workers = [
      ...workers,
      {
        userId: '심아영',
        allocated: Number(benchmarkSource.allocated || 0),
        completed: Number(benchmarkSource.completed || 0),
        progress: Number(benchmarkSource.progress || 0),
        submissions: 0,
        totalTimeSeconds: 0,
        workTimeHours: 0,
        workingDays: Math.max(0, Number(benchmarkSource.workingDays || 0)),
        vacationDays: Math.max(0, Number(benchmarkSource.vacationDays || 0)),
        foldersWorked: Array.from(benchmarkSource.foldersWorked || []).map((folder) =>
          String(folder).replace(/김승희/g, '심아영')
        ),
        lastTimestamp: Number(benchmarkSource.lastTimestamp || 0),
        isDummy: true,
        reviewPendingCount: benchmarkSource.reviewPendingCount,
        firstSubmittedTaskId: benchmarkSource.firstSubmittedTaskId,
        firstApprovedTaskId: benchmarkSource.firstApprovedTaskId,
        firstOpenTaskId: benchmarkSource.firstOpenTaskId,
        sampleTaskId: benchmarkSource.sampleTaskId
      }
    ];
  }

  let foldersForResponse = folders;
  if (benchmarkSource) {
    const sourceUserId = String(benchmarkSource.userId || '').trim();
    if (sourceUserId) {
      const clonedDummyFolders = folders
        .filter((row) => {
          const assignedWorker = String(row.assignedWorker || '').trim();
          return assignedWorker === sourceUserId || String(row.folder || '').includes(sourceUserId);
        })
        .map((row) => ({
          ...row,
          folder: String(row.folder || '').replace(new RegExp(sourceUserId, 'g'), '심아영'),
          assignedWorker: '심아영'
        }));
      const folderKey = (row: FolderRow) => `${String(row.folder || '')}::${String(row.assignedWorker || '')}`;
      const dedupFolderMap = new Map<string, FolderRow>();
      [...folders, ...clonedDummyFolders].forEach((row) => {
        dedupFolderMap.set(folderKey(row), row);
      });
      foldersForResponse = Array.from(dedupFolderMap.values()).sort((a, b) =>
        String(a.folder || '').localeCompare(String(b.folder || ''))
      );
    }
  }

  const nativeAssignPool =
    projectWorkflowSourceType !== 'vlm-review'
      ? {
          total: foldersForResponse.reduce((acc, f) => acc + Number(f.taskCount || 0), 0),
          assigned: foldersForResponse.reduce((acc, f) => acc + Number(f.assignedTaskCount ?? 0), 0),
          unassigned: foldersForResponse.reduce(
            (acc, f) => acc + Number(f.unassignedTaskCount ?? f.taskCount ?? 0),
            0
          )
        }
      : undefined;

  const dummyTrendByDate = new Map<string, { submissions: number; workTimeSeconds: number }>();
  if (benchmarkSource) {
    const sourceUserTrend =
      perUserTrendMap.get(benchmarkSource.userId) ||
      new Map<string, { submissions: number; workTimeSeconds: number }>();
    sourceUserTrend.forEach((value, dateKey) => {
      dummyTrendByDate.set(dateKey, {
        submissions: Number(value.submissions || 0),
        workTimeSeconds: Number(value.workTimeSeconds || 0)
      });
    });
  }

  const trends = Array.from(trendByDate.values()).map((row) => {
    const dummyValue = dummyTrendByDate.get(row.date) || { submissions: 0, workTimeSeconds: 0 };
    return {
      ...row,
      dummySubmissions: Number(dummyValue.submissions || 0),
      dummyWorkTimeSeconds: Number(dummyValue.workTimeSeconds || 0),
      dummyWorkTimeHours: Number((Number(dummyValue.workTimeSeconds || 0) / 3600).toFixed(2)),
      workTimeHours: Number((Number(row.workTimeSeconds || 0) / 3600).toFixed(2))
    };
  });

  return {
    project: {
      id: project.id,
      name: project.name,
      targetTotal: projectTarget,
      workflowSourceType: projectWorkflowSourceType,
      vlmSourceFile: vlmSourceFiles[0] || (project?.vlmSourceFile ? String(project.vlmSourceFile) : undefined),
      ...(vlmSourceFiles.length > 0 ? { vlmSourceFiles } : {}),
      classificationClasses: Array.isArray(project?.classificationClasses)
        ? project.classificationClasses
        : undefined,
      visibleToWorkers: project?.visibleToWorkers === undefined ? true : Boolean(project?.visibleToWorkers),
      status: projectStatus,
      allocated,
      completed,
      progress,
      folderCount: folders.length,
      ...(nativeAssignPool ? { nativeAssignPool } : {})
    },
    workers,
    folders: foldersForResponse,
    trends
  };
}
