import fs from 'fs';
import path from 'path';

export type WorkflowSourceType = 'native-yolo' | 'vlm-review' | 'image-classification';

export function readJsonSafe<T>(targetPath: string, fallback: T): T {
  try {
    if (!fs.existsSync(targetPath)) return fallback;
    const raw = fs.readFileSync(targetPath, 'utf-8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function normalizeWorkflowSourceType(input: unknown): WorkflowSourceType {
  const s = String(input || '').trim().toLowerCase();
  if (s === 'vlm-review') return 'vlm-review';
  if (s === 'image-classification') return 'image-classification';
  return 'native-yolo';
}

export function mergeUniqueTrimmedStrings(values: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    const s = String(v || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/** `_projects.json` 행에서 VLM 원본 JSON 파일명 목록 (단일 필드·배열·레거시 호환) */
export function projectVlmSourceFilesListFromRow(row: Record<string, unknown> | undefined | null): string[] {
  if (!row) return [];
  const fromArr = Array.isArray(row.vlmSourceFiles)
    ? mergeUniqueTrimmedStrings((row.vlmSourceFiles as unknown[]).map((v) => String(v || '')))
    : [];
  if (fromArr.length > 0) return fromArr;
  const single = row.vlmSourceFile ? String(row.vlmSourceFile).trim() : '';
  return single ? [single] : [];
}

export function createDatasetsStore(datasetsRoot: string) {
  const root = path.resolve(datasetsRoot);
  const projectsPath = path.join(root, '_projects.json');
  const projectMapPath = path.join(root, '_project_map.json');
  const workerFolderMapPath = path.join(root, '_worker_folder_map.json');
  const groupsPath = path.join(root, '_groups.json');

  const ensureDatasetsDir = () => {
    if (!fs.existsSync(root)) {
      fs.mkdirSync(root, { recursive: true });
    }
  };

  const readProjects = (): Record<string, Record<string, unknown>> => {
    const data = readJsonSafe(projectsPath, {});
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const normalized: Record<string, Record<string, unknown>> = {};
      Object.entries(data).forEach(([key, row]) => {
        const r = row as Record<string, unknown>;
        const wf = normalizeWorkflowSourceType(r?.workflowSourceType);
        const rawArr = Array.isArray(r?.vlmSourceFiles)
          ? mergeUniqueTrimmedStrings((r.vlmSourceFiles as unknown[]).map((v) => String(v || '')))
          : [];
        const singleLegacy = r?.vlmSourceFile ? String(r.vlmSourceFile).trim() : '';
        const vlmFiles = rawArr.length > 0 ? rawArr : singleLegacy ? [singleLegacy] : [];
        normalized[key] = {
          ...r,
          workflowSourceType: wf,
          vlmSourceFiles: vlmFiles.length > 0 ? vlmFiles : undefined,
          vlmSourceFile: vlmFiles.length > 0 ? vlmFiles[0] : undefined,
          classificationClasses: Array.isArray(r?.classificationClasses)
            ? r.classificationClasses
            : undefined,
          visibleToWorkers:
            r?.visibleToWorkers === undefined ? true : Boolean(r?.visibleToWorkers),
          status: String(r?.status || '').toUpperCase() === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE'
        };
      });
      return normalized;
    }
    return {};
  };

  const writeProjects = (projects: Record<string, unknown>) => {
    ensureDatasetsDir();
    fs.writeFileSync(projectsPath, JSON.stringify(projects, null, 2), 'utf-8');
  };

  const readProjectMap = (): Record<string, { projectId: string; updatedAt: number }> => {
    const data = readJsonSafe(projectMapPath, {});
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, { projectId: string; updatedAt: number }>;
    return {};
  };

  const writeProjectMap = (projectMap: Record<string, unknown>) => {
    ensureDatasetsDir();
    fs.writeFileSync(projectMapPath, JSON.stringify(projectMap, null, 2), 'utf-8');
  };

  const readWorkerFolderMap = (): Record<string, { workerName: string; updatedAt: number }> => {
    const data = readJsonSafe(workerFolderMapPath, {});
    if (data && typeof data === 'object' && !Array.isArray(data))
      return data as Record<string, { workerName: string; updatedAt: number }>;
    return {};
  };

  const writeWorkerFolderMap = (m: Record<string, unknown>) => {
    ensureDatasetsDir();
    fs.writeFileSync(workerFolderMapPath, JSON.stringify(m, null, 2), 'utf-8');
  };

  const toProjectId = (name: string) => {
    const base = String(name || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9가-힣]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return base || `project-${Date.now()}`;
  };

  return {
    root,
    projectsPath,
    projectMapPath,
    workerFolderMapPath,
    groupsPath,
    readProjects,
    writeProjects,
    readProjectMap,
    writeProjectMap,
    readWorkerFolderMap,
    writeWorkerFolderMap,
    toProjectId,
    ensureDatasetsDir
  };
}

export type DatasetsStore = ReturnType<typeof createDatasetsStore>;
