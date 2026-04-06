import fs from 'fs';
import path from 'path';

/**
 * readdir 순서는 OS·볼륨마다 달라 INSERT/탐색 순서가 흔들린다.
 * 동기화 스캔: 하위 디렉터리 먼저, 같은 층에서는 파일명 오름차순(숫자 인식).
 */
export function readdirSortedForSync(dir: string): string[] {
  let list: string[];
  try {
    list = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const entries: Array<{ name: string; isDir: boolean }> = [];
  for (const name of list) {
    const fp = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fp);
    } catch {
      continue;
    }
    entries.push({ name, isDir: stat.isDirectory() });
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
  return entries.map((e) => e.name);
}
