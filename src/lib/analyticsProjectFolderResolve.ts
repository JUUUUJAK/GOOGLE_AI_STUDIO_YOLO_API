import { resolveProjectMapEntryForFolder } from './legacyMaps.js';
import { buildVlmFolderName } from './vlmPluginHelpers.js';
import { projectVlmSourceFilesListFromRow } from './datasetsStore.js';

/**
 * 프로젝트 리포트: _project_map 이 없을 때 VLM 로그 folder(`VLM_<stem>`)를
 * _projects.json 의 vlmSourceFiles 와 맞춰 projectId 로 귀속한다.
 */
export function resolveProjectIdForAnalyticsFolder(
  folderName: string,
  projectMap: Record<string, { projectId: string; updatedAt: number }>,
  projects: Record<string, Record<string, unknown>>
): { projectId: string; mappedKey: string } | null {
  const mapped = resolveProjectMapEntryForFolder(folderName, projectMap);
  if (mapped) return { projectId: mapped.projectId, mappedKey: mapped.mappedKey };

  const normalized = String(folderName || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  const leaf = normalized.includes('/') ? normalized.slice(normalized.lastIndexOf('/') + 1) : normalized;
  if (!/^VLM_/i.test(leaf)) return null;

  for (const [projectId, row] of Object.entries(projects)) {
    const wf = String(row?.workflowSourceType || '').trim().toLowerCase();
    const files = projectVlmSourceFilesListFromRow(row);
    if (wf !== 'vlm-review' && files.length === 0) continue;
    for (const sf of files) {
      const vlmFolder = buildVlmFolderName(sf);
      if (vlmFolder === leaf || vlmFolder === normalized || normalized.endsWith('/' + vlmFolder)) {
        return { projectId, mappedKey: leaf };
      }
    }
  }
  return null;
}
