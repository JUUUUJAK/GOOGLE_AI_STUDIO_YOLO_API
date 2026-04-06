import fs from 'fs';
import path from 'path';
import { getValidWorkerUsernames } from './legacyMaps.js';

/** 디스크에 실제 존재하는 datasets 상대 경로만 반환 (기존 /api/sync 부분 동기화와 동일 규칙) */
export function buildDiskIncludePaths(
  datasetsDir: string,
  projectRoot: string,
  folderNames: string[]
): string[] {
  const validWorkers = getValidWorkerUsernames(projectRoot);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const folderName of folderNames) {
    const candidates = [folderName, ...validWorkers.map((w) => `${w}/${folderName}`)];
    for (const relPath of candidates) {
      if (seen.has(relPath)) continue;
      const fullPath = path.join(datasetsDir, relPath);
      if (fs.existsSync(fullPath)) {
        seen.add(relPath);
        out.push(relPath);
      }
    }
  }
  return out;
}
