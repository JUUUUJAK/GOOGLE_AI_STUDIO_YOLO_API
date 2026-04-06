import type { PoolClient } from 'pg';
import { getReadDb, hasTable } from './dbConnection.js';
import { isPostgresBackend } from './databaseMode.js';
import type { DatasetsStore } from './datasetsStore.js';
import {
  datasetProjectsTablesReady,
  loadFolderProjectPrefixes,
  resolveProjectIdForFolderName
} from './datasetProjectsPg.js';
import { getPgReadPool, pgTableExists } from './pgPool.js';
import { datasetsRelPathToImageUrlLikePrefix } from './sqlLike.js';

export type FsPathHint = {
  projectId: string | null;
  projectName: string | null;
  nativeTasks: number;
  vlmTasks: number;
};

function normRelPath(p: string): string {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function loadFolderProjectPrefixesFromStore(store: DatasetsStore): Array<{ folder: string; project_id: string }> {
  const map = store.readProjectMap();
  const projects = store.readProjects();
  const rows: Array<{ folder: string; project_id: string }> = [];
  for (const [folder, data] of Object.entries(map)) {
    const pid = data?.projectId;
    if (!pid) continue;
    const st = String(projects[pid]?.status || 'ACTIVE').toUpperCase();
    if (st === 'ARCHIVED') continue;
    const norm = normRelPath(folder);
    if (norm) rows.push({ folder: norm, project_id: pid });
  }
  rows.sort((a, b) => b.folder.length - a.folder.length);
  return rows;
}

function projectNameFromStore(store: DatasetsStore, projectId: string): string | null {
  const row = store.readProjects()[projectId];
  const n = row?.name != null ? String(row.name).trim() : '';
  return n || projectId || null;
}

/**
 * 디스크 트리 한 단계(직계 자식 relPath 목록)에 대한 요약.
 * 전체 트리가 아니라 전달된 paths 만 DB 집계 — 보통 수~수십 건.
 */
export async function computeFsHintsForRelPaths(
  relPaths: string[],
  dbPath: string,
  store: DatasetsStore
): Promise<Record<string, FsPathHint>> {
  const paths = [...new Set(relPaths.map(normRelPath).filter(Boolean))];
  const out: Record<string, FsPathHint> = {};
  for (const p of paths) {
    out[p] = { projectId: null, projectName: null, nativeTasks: 0, vlmTasks: 0 };
  }
  if (paths.length === 0) return out;

  let prefixes: Array<{ folder: string; project_id: string }> = [];

  try {
    if (isPostgresBackend()) {
      const pool = getPgReadPool() as unknown as PoolClient;
      if (await datasetProjectsTablesReady(pool)) {
        const nMap = await pool.query(`SELECT COUNT(*)::int AS n FROM folder_project_map`);
        const n = Number(nMap.rows[0]?.n || 0);
        if (n > 0) {
          prefixes = await loadFolderProjectPrefixes(pool);
        }
      }
    }
  } catch {
    prefixes = [];
  }

  if (prefixes.length === 0) {
    prefixes = loadFolderProjectPrefixesFromStore(store);
  }

  for (const p of paths) {
    const pid = resolveProjectIdForFolderName(prefixes, p);
    if (pid) {
      out[p].projectId = pid;
      out[p].projectName = projectNameFromStore(store, pid);
    }
  }

  try {
    if (isPostgresBackend()) {
      const pool = getPgReadPool();
      const hasVlm = await pgTableExists('vlm_tasks');
      for (const p of paths) {
        const imgLike = datasetsRelPathToImageUrlLikePrefix(p);
        if (!imgLike) continue;
        const rN = await pool.query<{ c: string }>(
          `
          SELECT COUNT(*)::bigint AS c
          FROM tasks
          WHERE COALESCE("sourceType", 'native-yolo') = 'native-yolo'
            AND "imageUrl" LIKE $1 ESCAPE '\\'
        `,
          [imgLike]
        );
        out[p].nativeTasks = Number(rN.rows[0]?.c ?? 0);
        if (hasVlm) {
          const rV = await pool.query<{ c: string }>(
            `
            SELECT COUNT(*)::bigint AS c
            FROM vlm_tasks
            WHERE "imageUrl" LIKE $1 ESCAPE '\\'
          `,
            [imgLike]
          );
          out[p].vlmTasks = Number(rV.rows[0]?.c ?? 0);
        }
      }
    } else {
      let db: ReturnType<typeof getReadDb>;
      try {
        db = getReadDb(dbPath);
      } catch {
        return out;
      }
      const vlm = hasTable(db, 'vlm_tasks');
      for (const p of paths) {
        const imgLike = datasetsRelPathToImageUrlLikePrefix(p);
        if (!imgLike) continue;
        const rowN = db
          .prepare(
            `SELECT COUNT(*) AS c FROM tasks
             WHERE COALESCE(sourceType, 'native-yolo') = 'native-yolo'
               AND imageUrl LIKE ? ESCAPE '\\'`
          )
          .get(imgLike) as { c: number };
        out[p].nativeTasks = Number(rowN?.c || 0);
        if (vlm) {
          const rowV = db
            .prepare(`SELECT COUNT(*) AS c FROM vlm_tasks WHERE imageUrl LIKE ? ESCAPE '\\'`)
            .get(imgLike) as { c: number };
          out[p].vlmTasks = Number(rowV?.c || 0);
        }
      }
    }
  } catch {
    /* hints 실패 시 프로젝트 매핑만이라도 유지 */
  }

  return out;
}
