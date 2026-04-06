/** 레거시 vite.config escapeSqlLikePatternPrefix */
export function escapeSqlLikePatternPrefix(folder: string): string {
  const n = String(folder || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return n.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_') + '/%';
}

/**
 * datasets 루트 기준 상대 폴더 경로 → tasks / vlm_tasks 의 "imageUrl" LIKE 접두.
 * 작업자명 상위 폴더 때문에 DB `folder` 와 디스크 경로가 달라도, imageUrl 은 `/datasets/...` 로 일치함.
 */
export function datasetsRelPathToImageUrlLikePrefix(diskRelPath: string): string | null {
  const norm = String(diskRelPath || '').replace(/\\/g, '/').replace(/\/+$/, '').trim();
  if (!norm) return null;
  const esc = norm.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
  return `/datasets/${esc}/%`;
}

/**
 * _project_map 키(짧은 접두)와 DB tasks.folder(이미지 직계 부모 전체 경로) 불일치 시에도
 * 매핑 루트 아래 서브트리를 포함한다. 배정·검수 큐 fetch·count와 PG propagate* 와 동일 기준.
 */
export function folderSubtreeMatchSql(
  folderFilter: string,
  forPostgres: boolean
): { sql: string; params: unknown[] } | null {
  const norm = String(folderFilter || '').replace(/\\/g, '/').replace(/\/+$/, '').trim();
  if (!norm) return null;
  const likePat = escapeSqlLikePatternPrefix(norm);
  const imgLike = datasetsRelPathToImageUrlLikePrefix(norm);
  const imgCol = forPostgres ? '"imageUrl"' : 'imageUrl';
  if (imgLike) {
    return {
      sql: `(folder = ? OR folder LIKE ? ESCAPE '\\' OR ${imgCol} LIKE ? ESCAPE '\\')`,
      params: [norm, likePat, imgLike]
    };
  }
  return {
    sql: `(folder = ? OR folder LIKE ? ESCAPE '\\')`,
    params: [norm, likePat]
  };
}

/**
 * 분류 결과 export: tasks.project_id(PG만) + 맵 루트별 서브트리.
 * 배분 후 `folder`가 루트보다 깊어도 포함되며, `project_id`만 맞는 행도 포함.
 */
export function buildClassificationExportTasksWhere(
  folderRoots: string[],
  projectId: string | null | undefined,
  forPostgres: boolean
): { sql: string; params: unknown[] } {
  const roots = [
    ...new Set(
      folderRoots
        .map((x) => String(x || '').replace(/\\/g, '/').replace(/\/+$/, '').trim())
        .filter(Boolean)
    )
  ];
  const orParts: string[] = [];
  const subtreeParams: unknown[] = [];
  for (const root of roots) {
    const m = folderSubtreeMatchSql(root, forPostgres);
    if (!m) continue;
    orParts.push(`(${m.sql})`);
    subtreeParams.push(...m.params);
  }
  const pid = projectId != null ? String(projectId).trim() : '';
  if (forPostgres && pid) {
    if (orParts.length > 0) {
      return {
        sql: `(project_id = ? OR (${orParts.join(' OR ')}))`,
        params: [pid, ...subtreeParams]
      };
    }
    return { sql: `project_id = ?`, params: [pid] };
  }
  if (orParts.length === 0) {
    return { sql: '0', params: [] };
  }
  return { sql: `(${orParts.join(' OR ')})`, params: subtreeParams };
}

/** `/datasets/foo/bar.jpg` → `foo/bar.jpg` (datasets 루트 상대) */
export function imageUrlToDatasetsRel(imageUrl: string): string | null {
  let s = String(imageUrl || '').trim();
  if (!s) return null;
  s = s.replace(/^\/+/, '');
  if (!s.toLowerCase().startsWith('datasets/')) return null;
  return s.slice('datasets/'.length);
}
