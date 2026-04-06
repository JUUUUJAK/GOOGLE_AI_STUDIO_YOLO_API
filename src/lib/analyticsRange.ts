import type Database from 'better-sqlite3';

/** 레거시 vite.config.ts 의 buildAnalyticsByRange 및 보조 함수 (ALL_LOGS_FROM 주입) */
export function createAnalyticsRangeBuilder(db: Database.Database, allLogsFrom: string) {
  const ALL_LOGS_FROM = allLogsFrom;
  const analyticsCache = new Map<string, { expiresAt: number; data: unknown[] }>();
  const ANALYTICS_CACHE_TTL_MS = 15_000;

  const clampSeconds = (v: number, min = 0, max = 300) => Math.max(min, Math.min(max, v));

  const buildLegacyWorkTimeByUser = (startTs: number, endTs: number) => {
    const rows = db
      .prepare(
        `
          SELECT
            l.userId as userId,
            SUM(
              CASE
                WHEN UPPER(l.action) = 'SUBMIT' THEN COALESCE(l.durationSeconds, 0)
                WHEN UPPER(l.action) = 'SAVE'
                  AND (l.taskId IS NULL OR NOT EXISTS (
                    SELECT 1
                    FROM ${ALL_LOGS_FROM} s
                    WHERE s.userId = l.userId
                      AND s.taskId = l.taskId
                      AND UPPER(s.action) = 'SUBMIT'
                      AND s.timestamp >= ?
                      AND s.timestamp <= ?
                  ))
                THEN COALESCE(l.durationSeconds, 0)
                ELSE 0
              END
            ) as workTime
          FROM ${ALL_LOGS_FROM} l
          WHERE l.timestamp >= ? AND l.timestamp <= ?
          GROUP BY l.userId
        `
      )
      .all(startTs, endTs, startTs, endTs) as { userId: string; workTime: number }[];
    const result = new Map<string, number>();
    for (const row of rows) {
      result.set(String(row.userId || ''), Number(row.workTime || 0));
    }
    return result;
  };

  const buildSubmitOnlyWorkTimeByUser = (startTs: number, endTs: number) => {
    const rows = db
      .prepare(
        `
          SELECT userId, SUM(COALESCE(durationSeconds, 0)) as workTime
          FROM ${ALL_LOGS_FROM}
          WHERE timestamp >= ? AND timestamp <= ?
            AND UPPER(action) = 'SUBMIT'
          GROUP BY userId
        `
      )
      .all(startTs, endTs) as { userId: string; workTime: number }[];
    const result = new Map<string, number>();
    for (const row of rows) {
      result.set(String(row.userId || ''), Number(row.workTime || 0));
    }
    return result;
  };

  const buildSessionWorkTimeByUser = (startTs: number, endTs: number) => {
    const rows = db
      .prepare(
        `
          SELECT userId, taskId, UPPER(action) as action, timestamp, durationSeconds
          FROM ${ALL_LOGS_FROM}
          WHERE timestamp >= ? AND timestamp <= ?
            AND UPPER(action) IN ('START', 'SAVE', 'SUBMIT')
          ORDER BY userId ASC, taskId ASC, timestamp ASC
        `
      )
      .all(startTs, endTs) as {
      userId: string;
      taskId: string;
      action: string;
      timestamp: number;
      durationSeconds: number;
    }[];
    const result = new Map<string, number>();
    const lastStartOrSaveByKey = new Map<string, number>();
    for (const row of rows) {
      const userId = String(row.userId || '').trim();
      if (!userId) continue;
      const taskId = String(row.taskId || '').trim() || '__no_task__';
      const key = `${userId}::${taskId}`;
      const action = String(row.action || '').toUpperCase();
      const ts = Number(row.timestamp || 0);
      const duration = Number(row.durationSeconds || 0);
      const lastStartOrSave = lastStartOrSaveByKey.get(key) || 0;
      if (action === 'START' || action === 'SAVE') {
        lastStartOrSaveByKey.set(key, ts);
        continue;
      }
      if (action === 'SUBMIT') {
        let deltaSec = 0;
        if (lastStartOrSave > 0 && ts >= lastStartOrSave) {
          deltaSec = (ts - lastStartOrSave) / 1000;
        } else if (duration > 0) {
          deltaSec = duration;
        }
        const safeSec = clampSeconds(Number(deltaSec || 0));
        result.set(userId, Number(result.get(userId) || 0) + safeSec);
        lastStartOrSaveByKey.set(key, 0);
      }
    }
    return result;
  };

  const buildHybridWorkTimeByUser = (startTs: number, endTs: number) => {
    const submitOnlyMap = buildSubmitOnlyWorkTimeByUser(startTs, endTs);
    const sessionMap = buildSessionWorkTimeByUser(startTs, endTs);
    const merged = new Map<string, number>();
    const keys = new Set([...submitOnlyMap.keys(), ...sessionMap.keys()]);
    for (const userId of keys) {
      const sessionValue = Number(sessionMap.get(userId) || 0);
      const fallbackValue = Number(submitOnlyMap.get(userId) || 0);
      merged.set(userId, sessionValue > 0 ? sessionValue : fallbackValue);
    }
    return merged;
  };

  const buildAnalyticsByRange = (startTs: number, endTs: number) => {
    const cacheKey = `${startTs}:${endTs}`;
    const now = Date.now();
    const cached = analyticsCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }
    const stats = db
      .prepare(
        `
          SELECT
            userId,
            role,
            COUNT(DISTINCT CASE WHEN UPPER(action) = 'SUBMIT' THEN taskId END) as submissions,
            COUNT(CASE WHEN UPPER(action) = 'APPROVE' THEN 1 END) as approvals,
            COUNT(CASE WHEN UPPER(action) = 'REJECT' THEN 1 END) as rejections,
            MAX(timestamp) as lastActive
          FROM ${ALL_LOGS_FROM} l
          WHERE l.timestamp >= ? AND l.timestamp <= ?
          GROUP BY userId
        `
      )
      .all(startTs, endTs) as Record<string, unknown>[];

    const folderRows = db
      .prepare(
        `
          SELECT DISTINCT userId, folder
          FROM ${ALL_LOGS_FROM}
          WHERE timestamp >= ? AND timestamp <= ?
            AND UPPER(action) = 'SUBMIT'
            AND folder IS NOT NULL
            AND TRIM(folder) <> ''
        `
      )
      .all(startTs, endTs) as { userId: string; folder: string }[];

    const foldersByUser: Record<string, Set<string>> = {};
    for (const row of folderRows) {
      const userId = String(row.userId || '');
      const folder = String(row.folder || '').trim();
      if (!userId || !folder) continue;
      if (!foldersByUser[userId]) foldersByUser[userId] = new Set<string>();
      foldersByUser[userId].add(folder);
    }

    const logsWithStats = db
      .prepare(
        `
          SELECT userId, stats FROM ${ALL_LOGS_FROM}
          WHERE timestamp >= ? AND timestamp <= ?
            AND stats IS NOT NULL
            AND UPPER(action) = 'SUBMIT'
        `
      )
      .all(startTs, endTs) as { userId: string; stats: string }[];

    const boxCounts: Record<string, number> = {};
    for (const l of logsWithStats) {
      if (l.stats) {
        try {
          const s = JSON.parse(l.stats) as { manualBoxCount?: number };
          if (s.manualBoxCount) {
            boxCounts[l.userId] = (boxCounts[l.userId] || 0) + s.manualBoxCount;
          }
        } catch {
          /* ignore */
        }
      }
    }
    const workTimeByUser = buildHybridWorkTimeByUser(startTs, endTs);

    const result = stats.map((s: Record<string, unknown>) => ({
      ...s,
      workTime: Number((workTimeByUser.get(String(s.userId || '')) || 0).toFixed(2)),
      manualBoxCount: boxCounts[String(s.userId)] || 0,
      folders: Array.from(foldersByUser[String(s.userId)] || [])
    }));

    analyticsCache.set(cacheKey, {
      expiresAt: now + ANALYTICS_CACHE_TTL_MS,
      data: result
    });
    return result;
  };

  return { buildAnalyticsByRange, buildHybridWorkTimeByUser };
}
