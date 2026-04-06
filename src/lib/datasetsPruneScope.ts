import fs from 'fs';
import path from 'path';
import type { PoolClient } from 'pg';
import type Database from 'better-sqlite3';
import { hasTable } from './dbConnection.js';
import {
  datasetsRelPathToImageUrlLikePrefix,
  escapeSqlLikePatternPrefix,
  imageUrlToDatasetsRel
} from './sqlLike.js';
import { pgTableExists } from './pgPool.js';

function normSeg(p: string): string {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .trim();
}

function assertNoTraversal(rel: string): void {
  const parts = rel.split('/').filter(Boolean);
  if (parts.some((x) => x === '..' || x === '.')) {
    throw new Error('path segments .. or . are not allowed');
  }
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function absoluteImageFile(datasetsDir: string, imageUrl: string): string | null {
  const rel = imageUrlToDatasetsRel(imageUrl);
  if (!rel) return null;
  return path.join(datasetsDir, rel);
}

export type PruneMissingRootsResult = {
  dryRun: boolean;
  deletedNative: number;
  deletedVlm: number;
  skippedPaths: string[];
  errors: string[];
};

/** 각 경로는 datasets 아래에 존재하면 안 됨(폴더/파일). 해당 접두의 DB 작업만 정리 */
export async function pruneMissingFolderRootsPg(
  client: PoolClient,
  datasetsDir: string,
  rawPaths: string[],
  dryRun: boolean
): Promise<PruneMissingRootsResult> {
  const errors: string[] = [];
  const skippedPaths: string[] = [];
  const norms = [...new Set(rawPaths.map(normSeg).filter(Boolean))];
  for (const n of norms) {
    assertNoTraversal(n);
    const abs = path.join(datasetsDir, n);
    if (fs.existsSync(abs)) {
      skippedPaths.push(n);
      errors.push(`경로가 디스크에 남아 있어 건너뜀: ${n}`);
    }
  }
  const targets = norms.filter((n) => !skippedPaths.includes(n));
  if (!targets.length) {
    return { dryRun, deletedNative: 0, deletedVlm: 0, skippedPaths, errors };
  }

  const hasVlm = await pgTableExists('vlm_tasks');
  let deletedNative = 0;
  let deletedVlm = 0;
  const now = Date.now();

  const collectNativeIds = async (): Promise<string[]> => {
    const ids = new Set<string>();
    for (const n of targets) {
      const like = datasetsRelPathToImageUrlLikePrefix(n);
      const exact = `/datasets/${n.replace(/\\/g, '/')}`;
      const res = await client.query<{ id: string }>(
        `
        SELECT id FROM tasks
        WHERE COALESCE("sourceType", 'native-yolo') = 'native-yolo'
          AND (
            "imageUrl" = $1
            OR ($2::text IS NOT NULL AND "imageUrl" LIKE $2 ESCAPE '\\')
          )
      `,
        [exact, like]
      );
      for (const r of res.rows) ids.add(r.id);
    }
    return [...ids];
  };

  const collectVlmIds = async (): Promise<string[]> => {
    if (!hasVlm) return [];
    const ids = new Set<string>();
    for (const n of targets) {
      const like = datasetsRelPathToImageUrlLikePrefix(n);
      const exact = `/datasets/${n.replace(/\\/g, '/')}`;
      const res = await client.query<{ id: string }>(
        `
        SELECT id FROM vlm_tasks
        WHERE "imageUrl" = $1
           OR ($2::text IS NOT NULL AND "imageUrl" LIKE $2 ESCAPE '\\')
      `,
        [exact, like]
      );
      for (const r of res.rows) ids.add(r.id);
    }
    return [...ids];
  };

  const nativeIds = await collectNativeIds();
  const vlmIds = await collectVlmIds();

  if (dryRun) {
    return {
      dryRun: true,
      deletedNative: nativeIds.length,
      deletedVlm: vlmIds.length,
      skippedPaths,
      errors
    };
  }

  await client.query('BEGIN');
  try {
    for (const part of chunk(nativeIds, 400)) {
      if (!part.length) continue;
      await client.query(`DELETE FROM task_issues WHERE "taskId" = ANY($1::text[])`, [part]);
      await client.query(`DELETE FROM logs WHERE "taskId" = ANY($1::text[])`, [part]);
      if (await pgTableExists('vlm_logs')) {
        await client.query(`DELETE FROM vlm_logs WHERE "taskId" = ANY($1::text[])`, [part]);
      }
      await client.query(
        `
        INSERT INTO deleted_tasks (id, "sourceType", timestamp)
        SELECT id, COALESCE("sourceType", 'native-yolo'), $2
        FROM tasks WHERE id = ANY($1::text[])
        ON CONFLICT (id) DO NOTHING
      `,
        [part, now]
      );
      const del = await client.query(`DELETE FROM tasks WHERE id = ANY($1::text[])`, [part]);
      deletedNative += del.rowCount ?? 0;
    }
    for (const part of chunk(vlmIds, 400)) {
      if (!part.length) continue;
      await client.query(`DELETE FROM task_issues WHERE "taskId" = ANY($1::text[])`, [part]);
      await client.query(`DELETE FROM logs WHERE "taskId" = ANY($1::text[])`, [part]);
      if (await pgTableExists('vlm_logs')) {
        await client.query(`DELETE FROM vlm_logs WHERE "taskId" = ANY($1::text[])`, [part]);
      }
      await client.query(
        `
        INSERT INTO deleted_tasks (id, "sourceType", timestamp)
        SELECT id, COALESCE("sourceType", 'vlm-review'), $2
        FROM vlm_tasks WHERE id = ANY($1::text[])
        ON CONFLICT (id) DO NOTHING
      `,
        [part, now]
      );
      const del = await client.query(`DELETE FROM vlm_tasks WHERE id = ANY($1::text[])`, [part]);
      deletedVlm += del.rowCount ?? 0;
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }

  return { dryRun: false, deletedNative, deletedVlm, skippedPaths, errors };
}

export function pruneMissingFolderRootsSqlite(
  db: Database.Database,
  datasetsDir: string,
  rawPaths: string[],
  dryRun: boolean
): PruneMissingRootsResult {
  const errors: string[] = [];
  const skippedPaths: string[] = [];
  const norms = [...new Set(rawPaths.map(normSeg).filter(Boolean))];
  for (const n of norms) {
    assertNoTraversal(n);
    const abs = path.join(datasetsDir, n);
    if (fs.existsSync(abs)) {
      skippedPaths.push(n);
      errors.push(`경로가 디스크에 남아 있어 건너뜀: ${n}`);
    }
  }
  const targets = norms.filter((n) => !skippedPaths.includes(n));
  if (!targets.length) {
    return { dryRun, deletedNative: 0, deletedVlm: 0, skippedPaths, errors };
  }

  const useVlm = hasTable(db, 'vlm_tasks');
  const useVlmLogs = hasTable(db, 'vlm_logs');
  const collectNativeIds = (): string[] => {
    const ids = new Set<string>();
    for (const n of targets) {
      const like = datasetsRelPathToImageUrlLikePrefix(n);
      const exact = `/datasets/${n.replace(/\\/g, '/')}`;
      const rows = like
        ? (db
            .prepare(
              `SELECT id FROM tasks
               WHERE COALESCE(sourceType, 'native-yolo') = 'native-yolo'
                 AND (imageUrl = ? OR imageUrl LIKE ? ESCAPE '\\')`
            )
            .all(exact, like) as { id: string }[])
        : (db
            .prepare(
              `SELECT id FROM tasks
               WHERE COALESCE(sourceType, 'native-yolo') = 'native-yolo'
                 AND imageUrl = ?`
            )
            .all(exact) as { id: string }[]);
      for (const r of rows) ids.add(r.id);
    }
    return [...ids];
  };

  const collectVlmIds = (): string[] => {
    if (!useVlm) return [];
    const ids = new Set<string>();
    for (const n of targets) {
      const like = datasetsRelPathToImageUrlLikePrefix(n);
      const exact = `/datasets/${n.replace(/\\/g, '/')}`;
      const rows = like
        ? (db
            .prepare(`SELECT id FROM vlm_tasks WHERE imageUrl = ? OR imageUrl LIKE ? ESCAPE '\\'`)
            .all(exact, like) as { id: string }[])
        : (db.prepare(`SELECT id FROM vlm_tasks WHERE imageUrl = ?`).all(exact) as { id: string }[]);
      for (const r of rows) ids.add(r.id);
    }
    return [...ids];
  };

  const nativeIds = collectNativeIds();
  const vlmIds = collectVlmIds();

  if (dryRun) {
    return {
      dryRun: true,
      deletedNative: nativeIds.length,
      deletedVlm: vlmIds.length,
      skippedPaths,
      errors
    };
  }

  const now = Date.now();
  let deletedNative = 0;
  let deletedVlm = 0;

  const delIssue = db.prepare('DELETE FROM task_issues WHERE taskId = ?');
  const delLogs = db.prepare('DELETE FROM logs WHERE taskId = ?');
  const delVlmLogs = useVlmLogs ? db.prepare('DELETE FROM vlm_logs WHERE taskId = ?') : null;
  const insDel = db.prepare(
    'INSERT OR IGNORE INTO deleted_tasks (id, sourceType, timestamp) VALUES (?, ?, ?)'
  );
  const delTask = db.prepare('DELETE FROM tasks WHERE id = ?');
  const delVlm = useVlm ? db.prepare('DELETE FROM vlm_tasks WHERE id = ?') : null;

  const tx = db.transaction(() => {
    for (const id of nativeIds) {
      delIssue.run(id);
      delLogs.run(id);
      delVlmLogs?.run(id);
      const row = db.prepare('SELECT COALESCE(sourceType, ?) AS st FROM tasks WHERE id = ?').get('native-yolo', id) as
        | { st: string }
        | undefined;
      if (row) insDel.run(id, row.st, now);
      deletedNative += delTask.run(id).changes;
    }
    if (delVlm) {
      for (const id of vlmIds) {
        delIssue.run(id);
        delLogs.run(id);
        delVlmLogs?.run(id);
        const row = db.prepare('SELECT COALESCE(sourceType, ?) AS st FROM vlm_tasks WHERE id = ?').get('vlm-review', id) as
          | { st: string }
          | undefined;
        if (row) insDel.run(id, row.st, now);
        deletedVlm += delVlm.run(id).changes;
      }
    }
  });
  tx();

  return { dryRun: false, deletedNative, deletedVlm, skippedPaths, errors };
}

export type PruneStaleUnderFoldersResult = {
  dryRun: boolean;
  deletedNative: number;
  deletedVlm: number;
  skippedFolders: string[];
  errors: string[];
};

/** 폴더는 디스크에 있어야 함. 그 아래 imageUrl 기준 파일이 없는 작업만 DB에서 제거 */
export async function pruneStaleFilesUnderFoldersPg(
  client: PoolClient,
  datasetsDir: string,
  rawFolders: string[],
  dryRun: boolean
): Promise<PruneStaleUnderFoldersResult> {
  const errors: string[] = [];
  const skippedFolders: string[] = [];
  const folders = [...new Set(rawFolders.map(normSeg).filter(Boolean))];
  const hasVlm = await pgTableExists('vlm_tasks');

  for (const f of folders) {
    assertNoTraversal(f);
    const abs = path.join(datasetsDir, f);
    if (!fs.existsSync(abs)) {
      skippedFolders.push(f);
      errors.push(`폴더가 디스크에 없음: ${f}`);
    } else if (!fs.statSync(abs).isDirectory()) {
      skippedFolders.push(f);
      errors.push(`파일만 있고 폴더가 아님: ${f}`);
    }
  }

  const targets = folders.filter((f) => !skippedFolders.includes(f));
  if (!targets.length) {
    return { dryRun, deletedNative: 0, deletedVlm: 0, skippedFolders, errors };
  }

  const collectStaleNative = async (): Promise<string[]> => {
    const ids: string[] = [];
    for (const f of targets) {
      const like = datasetsRelPathToImageUrlLikePrefix(f);
      if (!like) continue;
      const res = await client.query<{ id: string; imageUrl: string }>(
        `
        SELECT id, "imageUrl" FROM tasks
        WHERE COALESCE("sourceType", 'native-yolo') = 'native-yolo'
          AND "imageUrl" LIKE $1 ESCAPE '\\'
      `,
        [like]
      );
      for (const r of res.rows) {
        const full = absoluteImageFile(datasetsDir, r.imageUrl);
        if (full && !fs.existsSync(full)) ids.push(r.id);
      }
    }
    return [...new Set(ids)];
  };

  const collectStaleVlm = async (): Promise<string[]> => {
    if (!hasVlm) return [];
    const ids: string[] = [];
    for (const f of targets) {
      const like = datasetsRelPathToImageUrlLikePrefix(f);
      if (!like) continue;
      const res = await client.query<{ id: string; imageUrl: string }>(
        `SELECT id, "imageUrl" FROM vlm_tasks WHERE "imageUrl" LIKE $1 ESCAPE '\\'`,
        [like]
      );
      for (const r of res.rows) {
        const full = absoluteImageFile(datasetsDir, r.imageUrl);
        if (full && !fs.existsSync(full)) ids.push(r.id);
      }
    }
    return [...new Set(ids)];
  };

  const nativeIds = await collectStaleNative();
  const vlmIds = await collectStaleVlm();

  if (dryRun) {
    return {
      dryRun: true,
      deletedNative: nativeIds.length,
      deletedVlm: vlmIds.length,
      skippedFolders,
      errors
    };
  }

  let deletedNative = 0;
  let deletedVlm = 0;
  const now = Date.now();

  await client.query('BEGIN');
  try {
    for (const part of chunk(nativeIds, 400)) {
      if (!part.length) continue;
      await client.query(`DELETE FROM task_issues WHERE "taskId" = ANY($1::text[])`, [part]);
      await client.query(`DELETE FROM logs WHERE "taskId" = ANY($1::text[])`, [part]);
      if (await pgTableExists('vlm_logs')) {
        await client.query(`DELETE FROM vlm_logs WHERE "taskId" = ANY($1::text[])`, [part]);
      }
      await client.query(
        `
        INSERT INTO deleted_tasks (id, "sourceType", timestamp)
        SELECT id, COALESCE("sourceType", 'native-yolo'), $2
        FROM tasks WHERE id = ANY($1::text[])
        ON CONFLICT (id) DO NOTHING
      `,
        [part, now]
      );
      const del = await client.query(`DELETE FROM tasks WHERE id = ANY($1::text[])`, [part]);
      deletedNative += del.rowCount ?? 0;
    }
    for (const part of chunk(vlmIds, 400)) {
      if (!part.length) continue;
      await client.query(`DELETE FROM task_issues WHERE "taskId" = ANY($1::text[])`, [part]);
      await client.query(`DELETE FROM logs WHERE "taskId" = ANY($1::text[])`, [part]);
      if (await pgTableExists('vlm_logs')) {
        await client.query(`DELETE FROM vlm_logs WHERE "taskId" = ANY($1::text[])`, [part]);
      }
      await client.query(
        `
        INSERT INTO deleted_tasks (id, "sourceType", timestamp)
        SELECT id, COALESCE("sourceType", 'vlm-review'), $2
        FROM vlm_tasks WHERE id = ANY($1::text[])
        ON CONFLICT (id) DO NOTHING
      `,
        [part, now]
      );
      const del = await client.query(`DELETE FROM vlm_tasks WHERE id = ANY($1::text[])`, [part]);
      deletedVlm += del.rowCount ?? 0;
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }

  return { dryRun: false, deletedNative, deletedVlm, skippedFolders, errors };
}

export function pruneStaleFilesUnderFoldersSqlite(
  db: Database.Database,
  datasetsDir: string,
  rawFolders: string[],
  dryRun: boolean
): PruneStaleUnderFoldersResult {
  const errors: string[] = [];
  const skippedFolders: string[] = [];
  const folders = [...new Set(rawFolders.map(normSeg).filter(Boolean))];
  const useVlm = hasTable(db, 'vlm_tasks');
  const useVlmLogs = hasTable(db, 'vlm_logs');

  for (const f of folders) {
    assertNoTraversal(f);
    const abs = path.join(datasetsDir, f);
    if (!fs.existsSync(abs)) {
      skippedFolders.push(f);
      errors.push(`폴더가 디스크에 없음: ${f}`);
    } else if (!fs.statSync(abs).isDirectory()) {
      skippedFolders.push(f);
      errors.push(`파일만 있고 폴더가 아님: ${f}`);
    }
  }

  const targets = folders.filter((f) => !skippedFolders.includes(f));
  if (!targets.length) {
    return { dryRun, deletedNative: 0, deletedVlm: 0, skippedFolders, errors };
  }

  const collectStaleNative = (): string[] => {
    const ids = new Set<string>();
    for (const f of targets) {
      const like = datasetsRelPathToImageUrlLikePrefix(f);
      if (!like) continue;
      const rows = db
        .prepare(
          `SELECT id, imageUrl FROM tasks
           WHERE COALESCE(sourceType, 'native-yolo') = 'native-yolo'
             AND imageUrl LIKE ? ESCAPE '\\'`
        )
        .all(like) as { id: string; imageUrl: string }[];
      for (const r of rows) {
        const full = absoluteImageFile(datasetsDir, r.imageUrl);
        if (full && !fs.existsSync(full)) ids.add(r.id);
      }
    }
    return [...ids];
  };

  const collectStaleVlm = (): string[] => {
    if (!useVlm) return [];
    const ids = new Set<string>();
    for (const f of targets) {
      const like = datasetsRelPathToImageUrlLikePrefix(f);
      if (!like) continue;
      const rows = db
        .prepare(`SELECT id, imageUrl FROM vlm_tasks WHERE imageUrl LIKE ? ESCAPE '\\'`)
        .all(like) as { id: string; imageUrl: string }[];
      for (const r of rows) {
        const full = absoluteImageFile(datasetsDir, r.imageUrl);
        if (full && !fs.existsSync(full)) ids.add(r.id);
      }
    }
    return [...ids];
  };

  const nativeIds = collectStaleNative();
  const vlmIds = collectStaleVlm();

  if (dryRun) {
    return {
      dryRun: true,
      deletedNative: nativeIds.length,
      deletedVlm: vlmIds.length,
      skippedFolders,
      errors
    };
  }

  const now = Date.now();
  let deletedNative = 0;
  let deletedVlm = 0;

  const delIssue = db.prepare('DELETE FROM task_issues WHERE taskId = ?');
  const delLogs = db.prepare('DELETE FROM logs WHERE taskId = ?');
  const delVlmLogs = useVlmLogs ? db.prepare('DELETE FROM vlm_logs WHERE taskId = ?') : null;
  const insDel = db.prepare(
    'INSERT OR IGNORE INTO deleted_tasks (id, sourceType, timestamp) VALUES (?, ?, ?)'
  );
  const delTask = db.prepare('DELETE FROM tasks WHERE id = ?');
  const delVlm = useVlm ? db.prepare('DELETE FROM vlm_tasks WHERE id = ?') : null;

  const tx = db.transaction(() => {
    for (const id of nativeIds) {
      delIssue.run(id);
      delLogs.run(id);
      delVlmLogs?.run(id);
      const row = db.prepare('SELECT COALESCE(sourceType, ?) AS st FROM tasks WHERE id = ?').get('native-yolo', id) as
        | { st: string }
        | undefined;
      if (row) insDel.run(id, row.st, now);
      deletedNative += delTask.run(id).changes;
    }
    if (delVlm) {
      for (const id of vlmIds) {
        delIssue.run(id);
        delLogs.run(id);
        delVlmLogs?.run(id);
        const row = db.prepare('SELECT COALESCE(sourceType, ?) AS st FROM vlm_tasks WHERE id = ?').get('vlm-review', id) as
          | { st: string }
          | undefined;
        if (row) insDel.run(id, row.st, now);
        deletedVlm += delVlm.run(id).changes;
      }
    }
  });
  tx();

  return { dryRun: false, deletedNative, deletedVlm, skippedFolders, errors };
}

export type DeleteTasksUnderPrefixesResult = {
  dryRun: boolean;
  deletedNative: number;
  deletedVlm: number;
  errors: string[];
};

/**
 * datasets 상대 경로 접두별로 folder 또는 imageUrl 이 일치하는 네이티브·VLM 작업을 DB에서 삭제.
 * 디스크에 파일이 있어도 삭제함(다음 동기화 시 재등록 가능).
 */
export async function deleteTasksUnderFolderPrefixesPg(
  client: PoolClient,
  rawFolders: string[],
  dryRun: boolean
): Promise<DeleteTasksUnderPrefixesResult> {
  const errors: string[] = [];
  const norms = [...new Set(rawFolders.map(normSeg).filter(Boolean))];
  const targets: string[] = [];
  for (const n of norms) {
    try {
      assertNoTraversal(n);
      targets.push(n);
    } catch (e) {
      errors.push(`${n}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!targets.length) {
    return { dryRun, deletedNative: 0, deletedVlm: 0, errors };
  }

  const hasVlm = await pgTableExists('vlm_tasks');
  let deletedNative = 0;
  let deletedVlm = 0;
  const now = Date.now();

  const collectNativeIds = async (): Promise<string[]> => {
    const ids = new Set<string>();
    for (const n of targets) {
      const likeImg = datasetsRelPathToImageUrlLikePrefix(n);
      const exactImg = `/datasets/${n.replace(/\\/g, '/')}`;
      const likeFolder = escapeSqlLikePatternPrefix(n);
      const res = await client.query<{ id: string }>(
        `
        SELECT id FROM tasks
        WHERE COALESCE("sourceType", 'native-yolo') = 'native-yolo'
          AND (
            folder = $1 OR folder LIKE $2 ESCAPE '\\'
            OR "imageUrl" = $3
            OR ($4::text IS NOT NULL AND "imageUrl" LIKE $4 ESCAPE '\\')
          )
      `,
        [n, likeFolder, exactImg, likeImg]
      );
      for (const r of res.rows) ids.add(r.id);
    }
    return [...ids];
  };

  const collectVlmIds = async (): Promise<string[]> => {
    if (!hasVlm) return [];
    const ids = new Set<string>();
    for (const n of targets) {
      const likeImg = datasetsRelPathToImageUrlLikePrefix(n);
      const exactImg = `/datasets/${n.replace(/\\/g, '/')}`;
      const likeFolder = escapeSqlLikePatternPrefix(n);
      const res = await client.query<{ id: string }>(
        `
        SELECT id FROM vlm_tasks
        WHERE folder = $1 OR folder LIKE $2 ESCAPE '\\'
           OR "imageUrl" = $3
           OR ($4::text IS NOT NULL AND "imageUrl" LIKE $4 ESCAPE '\\')
      `,
        [n, likeFolder, exactImg, likeImg]
      );
      for (const r of res.rows) ids.add(r.id);
    }
    return [...ids];
  };

  const nativeIds = await collectNativeIds();
  const vlmIds = await collectVlmIds();

  if (dryRun) {
    return {
      dryRun: true,
      deletedNative: nativeIds.length,
      deletedVlm: vlmIds.length,
      errors
    };
  }

  await client.query('BEGIN');
  try {
    for (const part of chunk(nativeIds, 400)) {
      if (!part.length) continue;
      await client.query(`DELETE FROM task_issues WHERE "taskId" = ANY($1::text[])`, [part]);
      await client.query(`DELETE FROM logs WHERE "taskId" = ANY($1::text[])`, [part]);
      if (await pgTableExists('vlm_logs')) {
        await client.query(`DELETE FROM vlm_logs WHERE "taskId" = ANY($1::text[])`, [part]);
      }
      await client.query(
        `
        INSERT INTO deleted_tasks (id, "sourceType", timestamp)
        SELECT id, COALESCE("sourceType", 'native-yolo'), $2
        FROM tasks WHERE id = ANY($1::text[])
        ON CONFLICT (id) DO NOTHING
      `,
        [part, now]
      );
      const del = await client.query(`DELETE FROM tasks WHERE id = ANY($1::text[])`, [part]);
      deletedNative += del.rowCount ?? 0;
    }
    for (const part of chunk(vlmIds, 400)) {
      if (!part.length) continue;
      await client.query(`DELETE FROM task_issues WHERE "taskId" = ANY($1::text[])`, [part]);
      await client.query(`DELETE FROM logs WHERE "taskId" = ANY($1::text[])`, [part]);
      if (await pgTableExists('vlm_logs')) {
        await client.query(`DELETE FROM vlm_logs WHERE "taskId" = ANY($1::text[])`, [part]);
      }
      await client.query(
        `
        INSERT INTO deleted_tasks (id, "sourceType", timestamp)
        SELECT id, COALESCE("sourceType", 'vlm-review'), $2
        FROM vlm_tasks WHERE id = ANY($1::text[])
        ON CONFLICT (id) DO NOTHING
      `,
        [part, now]
      );
      const del = await client.query(`DELETE FROM vlm_tasks WHERE id = ANY($1::text[])`, [part]);
      deletedVlm += del.rowCount ?? 0;
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }

  return { dryRun: false, deletedNative, deletedVlm, errors };
}

export function deleteTasksUnderFolderPrefixesSqlite(
  db: Database.Database,
  rawFolders: string[],
  dryRun: boolean
): DeleteTasksUnderPrefixesResult {
  const errors: string[] = [];
  const norms = [...new Set(rawFolders.map(normSeg).filter(Boolean))];
  const targets: string[] = [];
  for (const n of norms) {
    try {
      assertNoTraversal(n);
      targets.push(n);
    } catch (e) {
      errors.push(`${n}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!targets.length) {
    return { dryRun, deletedNative: 0, deletedVlm: 0, errors };
  }

  const useVlm = hasTable(db, 'vlm_tasks');
  const useVlmLogs = hasTable(db, 'vlm_logs');

  const collectNativeIds = (): string[] => {
    const ids = new Set<string>();
    const stmt = db.prepare(
      `SELECT id FROM tasks
       WHERE COALESCE(sourceType, 'native-yolo') = 'native-yolo'
         AND (
           folder = ?
           OR folder LIKE ? ESCAPE '\\'
           OR imageUrl = ?
           OR ( ? IS NOT NULL AND imageUrl LIKE ? ESCAPE '\\' )
         )`
    );
    for (const n of targets) {
      const likeImg = datasetsRelPathToImageUrlLikePrefix(n);
      const exactImg = `/datasets/${n.replace(/\\/g, '/')}`;
      const likeFolder = escapeSqlLikePatternPrefix(n);
      const rows = stmt.all(n, likeFolder, exactImg, likeImg, likeImg) as { id: string }[];
      for (const r of rows) ids.add(r.id);
    }
    return [...ids];
  };

  const collectVlmIds = (): string[] => {
    if (!useVlm) return [];
    const ids = new Set<string>();
    const stmt = db.prepare(
      `SELECT id FROM vlm_tasks
       WHERE folder = ?
          OR folder LIKE ? ESCAPE '\\'
          OR imageUrl = ?
          OR ( ? IS NOT NULL AND imageUrl LIKE ? ESCAPE '\\' )`
    );
    for (const n of targets) {
      const likeImg = datasetsRelPathToImageUrlLikePrefix(n);
      const exactImg = `/datasets/${n.replace(/\\/g, '/')}`;
      const likeFolder = escapeSqlLikePatternPrefix(n);
      const rows = stmt.all(n, likeFolder, exactImg, likeImg, likeImg) as { id: string }[];
      for (const r of rows) ids.add(r.id);
    }
    return [...ids];
  };

  const nativeIds = collectNativeIds();
  const vlmIds = collectVlmIds();

  if (dryRun) {
    return {
      dryRun: true,
      deletedNative: nativeIds.length,
      deletedVlm: vlmIds.length,
      errors
    };
  }

  const now = Date.now();
  let deletedNative = 0;
  let deletedVlm = 0;

  const delIssue = db.prepare('DELETE FROM task_issues WHERE taskId = ?');
  const delLogs = db.prepare('DELETE FROM logs WHERE taskId = ?');
  const delVlmLogs = useVlmLogs ? db.prepare('DELETE FROM vlm_logs WHERE taskId = ?') : null;
  const insDel = db.prepare(
    'INSERT OR IGNORE INTO deleted_tasks (id, sourceType, timestamp) VALUES (?, ?, ?)'
  );
  const delTask = db.prepare('DELETE FROM tasks WHERE id = ?');
  const delVlm = useVlm ? db.prepare('DELETE FROM vlm_tasks WHERE id = ?') : null;

  const tx = db.transaction(() => {
    for (const id of nativeIds) {
      delIssue.run(id);
      delLogs.run(id);
      delVlmLogs?.run(id);
      const row = db.prepare('SELECT COALESCE(sourceType, ?) AS st FROM tasks WHERE id = ?').get('native-yolo', id) as
        | { st: string }
        | undefined;
      if (row) insDel.run(id, row.st, now);
      deletedNative += delTask.run(id).changes;
    }
    if (delVlm) {
      for (const id of vlmIds) {
        delIssue.run(id);
        delLogs.run(id);
        delVlmLogs?.run(id);
        const row = db.prepare('SELECT COALESCE(sourceType, ?) AS st FROM vlm_tasks WHERE id = ?').get('vlm-review', id) as
          | { st: string }
          | undefined;
        if (row) insDel.run(id, row.st, now);
        deletedVlm += delVlm.run(id).changes;
      }
    }
  });
  tx();

  return { dryRun: false, deletedNative, deletedVlm, errors };
}
