import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';

let writeDb: Database.Database | null = null;
let writePathResolved: string | null = null;

let readDb: Database.Database | null = null;
let readPathResolved: string | null = null;

function resolveReadPath(writePath: string): string {
  const raw = process.env.DB_READ_PATH?.trim();
  if (raw) return path.resolve(raw);
  return path.resolve(writePath);
}

/** 쓰기·트랜잭션용 (동기화, save, 매핑 변경 등) */
export function getWriteDb(dbPath: string): Database.Database {
  const p = path.resolve(dbPath);
  if (!fs.existsSync(p)) {
    throw new Error(`SQLite file not found: ${p}`);
  }
  if (writeDb && writePathResolved === p) {
    return writeDb;
  }
  if (writeDb) {
    try {
      writeDb.close();
    } catch {
      /* ignore */
    }
  }
  writePathResolved = p;
  writeDb = new Database(p);
  return writeDb;
}

/**
 * 조회 전용. DB_READ_PATH 가 없으면 주 DB 파일을 readonly 로 별도 연결(읽기/쓰기 커넥션 분리).
 * 복제본 파일을 두면 읽기만 별도 디스크로 분리 가능(향후 PG 전환 전 단계).
 */
export function getReadDb(dbPath: string): Database.Database {
  const writeP = path.resolve(dbPath);
  const readP = resolveReadPath(dbPath);
  if (!fs.existsSync(readP)) {
    throw new Error(`SQLite read file not found: ${readP}`);
  }
  if (readDb && readPathResolved === readP) {
    return readDb;
  }
  if (readDb) {
    try {
      readDb.close();
    } catch {
      /* ignore */
    }
  }
  readPathResolved = readP;
  readDb = new Database(readP, { readonly: true, fileMustExist: true });
  return readDb;
}

/** @deprecated getWriteDb 권장 */
export function getDb(dbPath: string): Database.Database {
  return getWriteDb(dbPath);
}

export function hasTable(db: Database.Database, name: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name) as { x: number } | undefined;
  return !!row;
}
