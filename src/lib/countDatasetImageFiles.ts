import fs from 'fs';
import path from 'path';
import { readdirSortedForSync } from './readdirSortedForSync.js';

/** syncFilesToDbPg 스캔과 동일한 이미지 확장자 */
const IMAGE_FILE_RE = /\.(jpg|jpeg|png|webp|bmp)$/i;

/**
 * datasets 루트 기준으로, includePaths 가 비어 있으면 전체 트리를 순회하고
 * 아니면 각 상대 경로(파일 또는 폴더) 아래만 순회하여 이미지 파일 개수를 센다.
 */
export function countImagesInDatasetScope(datasetsDir: string, includePaths: string[]): number {
  const root = path.resolve(datasetsDir);
  let n = 0;

  const walkDir = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    const list = readdirSortedForSync(dir);
    for (const file of list) {
      if (file === '.cache') continue;
      const filePath = path.join(dir, file);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(filePath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walkDir(filePath);
      } else if (IMAGE_FILE_RE.test(file)) {
        n += 1;
      }
    }
  };

  const normalized = includePaths.map((p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '')).filter(Boolean);
  if (normalized.length === 0) {
    walkDir(root);
    return n;
  }
  for (const rel of normalized) {
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) continue;
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      walkDir(full);
    } else if (IMAGE_FILE_RE.test(path.basename(full))) {
      n += 1;
    }
  }
  return n;
}
