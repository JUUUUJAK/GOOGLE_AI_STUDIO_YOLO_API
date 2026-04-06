import { normalizeWorkflowSourceType, projectVlmSourceFilesListFromRow } from './datasetsStore.js';

const normPath = (f: string) => String(f || '').replace(/\\/g, '/').replace(/\/+$/, '');

/**
 * _project_map 키는 할당 루트(짧은 접두)인 경우가 많고, tasks.folder 는 그 아래 전체 경로다.
 * 기존에는 existingFolders 와 키가 정확히 일치할 때만 맵을 넣어, 접두 매핑이 overview·클라이언트에서 전부 사라졌다.
 */
export function resolveProjectMapFilesystem(
  rawMap: Record<string, { projectId: string; updatedAt: number }>,
  existingFolders: Set<string>
): Record<string, { projectId: string; updatedAt: number }> {
  const out: Record<string, { projectId: string; updatedAt: number }> = {};
  const foldersArr = [...existingFolders].map(normPath).filter(Boolean);
  const existingNorm = new Set(foldersArr);

  Object.entries(rawMap || {}).forEach(([folder, mapping]) => {
    if (!mapping?.projectId) return;
    const keyNorm = normPath(folder);
    if (!keyNorm) return;
    const exact = existingNorm.has(keyNorm);
    const coversChild = foldersArr.some((ef) => ef === keyNorm || ef.startsWith(keyNorm + '/'));
    if (!exact && !coversChild) return;

    const entry = { projectId: String(mapping.projectId), updatedAt: Number(mapping.updatedAt || 0) };
    out[keyNorm] = entry;
    if (folder && normPath(folder) !== folder) {
      out[folder] = entry;
    }
  });
  return out;
}

export function resolveProjectMapVlm(
  projects: Record<string, Record<string, unknown>>,
  getVlmFoldersBySourceFile: (sourceFile: string) => string[]
): Record<string, { projectId: string; updatedAt: number }> {
  const out: Record<string, { projectId: string; updatedAt: number }> = {};
  Object.values(projects || {}).forEach((project) => {
    if (normalizeWorkflowSourceType(project?.workflowSourceType) !== 'vlm-review') return;
    const files = projectVlmSourceFilesListFromRow(project as Record<string, unknown>);
    const now = Number(project.updatedAt || Date.now());
    for (const sf of files) {
      const folders = getVlmFoldersBySourceFile(sf);
      folders.forEach((folder) => {
        if (folder) out[folder] = { projectId: String(project.id), updatedAt: now };
      });
    }
  });
  return out;
}
