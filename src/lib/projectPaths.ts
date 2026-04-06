import path from 'path';

/** 레거시: vite.config 위치(프로젝트 루트). DATASETS_ROOT가 .../datasets 이면 상위를 루트로 추정 */
export function resolveProjectRoot(datasetsRoot: string): string {
  const env = process.env.PROJECT_ROOT?.trim();
  if (env) return path.resolve(env);
  const base = path.basename(datasetsRoot.replace(/\\/g, '/'));
  if (base.toLowerCase() === 'datasets') {
    return path.dirname(path.resolve(datasetsRoot));
  }
  return process.cwd();
}

/** datasets/... 등 프로젝트 루트 기준 경로만 허용 (path traversal 방지) */
export function resolveUnderProjectRoot(projectRoot: string, userPath: string): string {
  if (!userPath || typeof userPath !== 'string') {
    throw new Error('path required');
  }
  const root = path.resolve(projectRoot);
  const candidate = path.isAbsolute(userPath)
    ? path.resolve(userPath)
    : path.resolve(root, userPath);
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (candidate !== root && !candidate.startsWith(rootWithSep)) {
    throw new Error('Path escapes project root');
  }
  return candidate;
}
