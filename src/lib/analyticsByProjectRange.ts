import type Database from 'better-sqlite3';
import type { DatasetsStore } from './datasetsStore.js';
import { resolveProjectIdForAnalyticsFolder } from './analyticsProjectFolderResolve.js';

const UNMAPPED_PROJECT_ID = '__unmapped__';

function clampSeconds(v: number, min = 0, max = 300): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * 로그의 folder → _project_map 기준으로 묶어 프로젝트별 집계 (작업자 구분 없음).
 */
export function buildProjectAnalyticsRangeSqlite(
  db: Database.Database,
  store: DatasetsStore,
  allLogsFromSql: string,
  startTs: number,
  endTs: number
): Array<{
  projectId: string;
  projectName: string;
  submissions: number;
  approvals: number;
  rejections: number;
  workTime: number;
  manualBoxCount: number;
  folders: string[];
  lastActive: number;
}> {
  const projectMap = store.readProjectMap();
  const projects = store.readProjects();

  /** 작업자 리포트는 userId만 있으면 집계되지만, 프로젝트는 folder가 필요 — NULL/빈 값은 Unsorted로 묶음 */
  const effFolderExpr = `COALESCE(NULLIF(TRIM(l.folder), ''), 'Unsorted')`;

  const folderAgg = db
    .prepare(
      `
      SELECT
        ${effFolderExpr} as folder,
        COUNT(DISTINCT CASE
          WHEN UPPER(l.action) = 'SUBMIT' AND l.taskId IS NOT NULL AND TRIM(l.taskId) <> '' THEN l.taskId
        END) as submissions,
        COUNT(CASE WHEN UPPER(l.action) = 'APPROVE' THEN 1 END) as approvals,
        COUNT(CASE WHEN UPPER(l.action) = 'REJECT' THEN 1 END) as rejections,
        MAX(l.timestamp) as lastActive,
        SUM(CASE WHEN UPPER(l.action) = 'SUBMIT' THEN COALESCE(l.durationSeconds, 0) ELSE 0 END) as submitDurationSum
      FROM ${allLogsFromSql} l
      WHERE l.timestamp >= ? AND l.timestamp <= ?
      GROUP BY ${effFolderExpr}
    `
    )
    .all(startTs, endTs) as Array<{
    folder: string;
    submissions: number;
    approvals: number;
    rejections: number;
    lastActive: number;
    submitDurationSum: number;
  }>;

  const boxRows = db
    .prepare(
      `
      SELECT ${effFolderExpr} as folder, l.stats as stats
      FROM ${allLogsFromSql} l
      WHERE l.timestamp >= ? AND l.timestamp <= ?
        AND l.stats IS NOT NULL AND TRIM(l.stats) <> ''
        AND UPPER(l.action) = 'SUBMIT'
    `
    )
    .all(startTs, endTs) as Array<{ folder: string; stats: string }>;

  const manualByFolder: Record<string, number> = {};
  for (const r of boxRows) {
    const f = String(r.folder || '').trim();
    if (!f) continue;
    try {
      const s = JSON.parse(r.stats) as { manualBoxCount?: number };
      if (s.manualBoxCount) {
        manualByFolder[f] = (manualByFolder[f] || 0) + Number(s.manualBoxCount);
      }
    } catch {
      /* ignore */
    }
  }

  const sessionRows = db
    .prepare(
      `
      SELECT l.userId as userId, l.taskId as taskId, l.folder as folder,
        UPPER(l.action) as action, l.timestamp as timestamp, l.durationSeconds as durationSeconds
      FROM ${allLogsFromSql} l
      WHERE l.timestamp >= ? AND l.timestamp <= ?
        AND UPPER(l.action) IN ('START', 'SAVE', 'SUBMIT')
      ORDER BY l.userId ASC, l.taskId ASC, l.timestamp ASC
    `
    )
    .all(startTs, endTs) as Array<{
    userId: string;
    taskId: string;
    folder: string;
    action: string;
    timestamp: number;
    durationSeconds: number;
  }>;

  const workSecByFolder = new Map<string, number>();
  const lastStartByKey = new Map<string, { ts: number; folder: string }>();
  const normFolder = (raw: string, prevFolder: string) => {
    const t = String(raw || '').trim();
    if (t) return t;
    const p = String(prevFolder || '').trim();
    if (p) return p;
    return 'Unsorted';
  };

  for (const row of sessionRows) {
    const userId = String(row.userId || '').trim();
    const taskId = String(row.taskId || '').trim() || '__no_task__';
    const key = `${userId}::${taskId}`;
    const action = String(row.action || '').toUpperCase();
    const ts = Number(row.timestamp || 0);
    const rawFolder = String(row.folder || '').trim();
    const duration = Number(row.durationSeconds || 0);
    if (action === 'START' || action === 'SAVE') {
      const prev = lastStartByKey.get(key);
      lastStartByKey.set(key, { ts, folder: normFolder(rawFolder, prev?.folder || '') });
      continue;
    }
    if (action === 'SUBMIT') {
      const prev = lastStartByKey.get(key);
      const f = normFolder(rawFolder, prev?.folder || '');
      let deltaSec = 0;
      if (prev && prev.ts > 0 && ts >= prev.ts) {
        deltaSec = (ts - prev.ts) / 1000;
      } else if (duration > 0) {
        deltaSec = duration;
      }
      const safeSec = clampSeconds(Number(deltaSec || 0));
      workSecByFolder.set(f, (workSecByFolder.get(f) || 0) + safeSec);
      lastStartByKey.set(key, { ts: 0, folder: '' });
    }
  }

  const byProject = new Map<
    string,
    {
      submissions: number;
      approvals: number;
      rejections: number;
      workTime: number;
      manualBoxCount: number;
      folders: Set<string>;
      lastActive: number;
    }
  >();

  const ensure = (pid: string) => {
    if (!byProject.has(pid)) {
      byProject.set(pid, {
        submissions: 0,
        approvals: 0,
        rejections: 0,
        workTime: 0,
        manualBoxCount: 0,
        folders: new Set<string>(),
        lastActive: 0
      });
    }
    return byProject.get(pid)!;
  };

  for (const row of folderAgg) {
    const folder = String(row.folder || '').trim();
    if (!folder) continue;
    const resolved = resolveProjectIdForAnalyticsFolder(folder, projectMap, projects);
    const pid = resolved?.projectId ? String(resolved.projectId) : UNMAPPED_PROJECT_ID;
    const cur = ensure(pid);
    const sessionWt = workSecByFolder.get(folder) || 0;
    const fallbackWt = Number(row.submitDurationSum || 0);
    const wt = sessionWt > 0 ? sessionWt : fallbackWt;
    cur.submissions += Number(row.submissions || 0);
    cur.approvals += Number(row.approvals || 0);
    cur.rejections += Number(row.rejections || 0);
    cur.workTime += wt;
    cur.manualBoxCount += manualByFolder[folder] || 0;
    cur.folders.add(folder);
    cur.lastActive = Math.max(cur.lastActive, Number(row.lastActive || 0));
  }

  const projectName = (id: string) => {
    if (id === UNMAPPED_PROJECT_ID) return '프로젝트 미매핑';
    const p = projects[id];
    const n = p && typeof p.name === 'string' ? p.name.trim() : '';
    return n || id;
  };

  return Array.from(byProject.entries())
    .map(([projectId, v]) => ({
      projectId,
      projectName: projectName(projectId),
      submissions: v.submissions,
      approvals: v.approvals,
      rejections: v.rejections,
      workTime: Number(v.workTime.toFixed(2)),
      manualBoxCount: v.manualBoxCount,
      folders: Array.from(v.folders).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
      lastActive: v.lastActive
    }))
    .sort((a, b) => a.projectName.localeCompare(b.projectName, undefined, { numeric: true, sensitivity: 'base' }));
}
