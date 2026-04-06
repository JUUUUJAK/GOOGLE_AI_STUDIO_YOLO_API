/**
 * _projects.json / _project_map.json 을 현재 YOLO_API_STUDIO(datasetsStore·POST /api/projects) 스키마에 맞게 정규화.
 * 사용: npx tsx scripts/normalize-dataset-json.ts [datasetsRoot]
 * 기본 datasetsRoot: ./data/datasets
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { normalizeWorkflowSourceType } from '../src/lib/datasetsStore.js';

type Workflow = ReturnType<typeof normalizeWorkflowSourceType>;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(__dirname, '..', 'data', 'datasets');
const datasetsRoot = path.resolve(process.argv[2] || defaultRoot);

function normFolderKey(f: string): string {
  return String(f || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function normalizeClass(c: unknown): { id: number; name: string } | null {
  if (!c || typeof c !== 'object') return null;
  const o = c as Record<string, unknown>;
  const rawId = o.id ?? o.classId;
  const id = typeof rawId === 'number' && Number.isFinite(rawId) ? rawId : Number(rawId);
  const name = String(o.name ?? o.label ?? '').trim();
  if (!Number.isFinite(id)) return null;
  return { id, name: name || `class-${id}` };
}

function normalizeClassificationClasses(raw: unknown): Array<{ id: number; name: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ id: number; name: string }> = [];
  for (const x of raw) {
    const y = normalizeClass(x);
    if (y) out.push(y);
  }
  return out;
}

/** archiveSnapshot 내부 project 행만 스키마 맞춤(재귀 archiveSnapshot 없음) */
function normalizeSnapshotProject(r: Record<string, unknown>, idFallback: string): Record<string, unknown> {
  const wf = normalizeWorkflowSourceType(r.workflowSourceType);
  const id = String(r.id || idFallback).trim() || idFallback;
  const base: Record<string, unknown> = {
    ...r,
    id,
    name: String(r.name || id).trim(),
    targetTotal: Math.max(0, Number(r.targetTotal || 0)),
    workflowSourceType: wf,
    visibleToWorkers: r.visibleToWorkers === undefined ? true : Boolean(r.visibleToWorkers),
    status: String(r.status || '').toUpperCase() === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE'
  };
  if (wf === 'vlm-review' && r.vlmSourceFile != null && String(r.vlmSourceFile).trim()) {
    base.vlmSourceFile = String(r.vlmSourceFile).trim();
  } else {
    delete base.vlmSourceFile;
  }
  if (wf === 'image-classification') {
    base.classificationClasses = normalizeClassificationClasses(r.classificationClasses);
  } else {
    delete base.classificationClasses;
  }
  delete base.archiveSnapshot;
  return base;
}

function normalizeProjectRow(r: Record<string, unknown>, objectKey: string): Record<string, unknown> {
  const wf = normalizeWorkflowSourceType(r.workflowSourceType);
  const id = String(r.id || objectKey).trim() || objectKey;
  const status = String(r.status || '').toUpperCase() === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE';

  const out: Record<string, unknown> = {
    id,
    name: String(r.name || id).trim(),
    targetTotal: Math.max(0, Number(r.targetTotal || 0)),
    workflowSourceType: wf,
    visibleToWorkers: r.visibleToWorkers === undefined ? true : Boolean(r.visibleToWorkers),
    status,
    createdAt: Number(r.createdAt || 0) || Date.now(),
    updatedAt: Number(r.updatedAt || 0) || Date.now()
  };

  if (wf === 'vlm-review' && r.vlmSourceFile != null && String(r.vlmSourceFile).trim()) {
    out.vlmSourceFile = String(r.vlmSourceFile).trim();
  }

  if (wf === 'image-classification') {
    out.classificationClasses = normalizeClassificationClasses(r.classificationClasses);
  }

  if (status === 'ARCHIVED' && r.archivedAt != null && Number(r.archivedAt) > 0) {
    out.archivedAt = Number(r.archivedAt);
  }

  if (r.archiveSnapshot && typeof r.archiveSnapshot === 'object') {
    const snap = { ...(r.archiveSnapshot as Record<string, unknown>) };
    if (snap.project && typeof snap.project === 'object') {
      snap.project = normalizeSnapshotProject(snap.project as Record<string, unknown>, id);
    }
    out.archiveSnapshot = snap;
  }

  return out;
}

function main() {
  const projectsPath = path.join(datasetsRoot, '_projects.json');
  const mapPath = path.join(datasetsRoot, '_project_map.json');

  if (!fs.existsSync(projectsPath)) {
    console.error('missing', projectsPath);
    process.exit(1);
  }

  const rawProjects = JSON.parse(fs.readFileSync(projectsPath, 'utf-8')) as Record<string, unknown>;
  if (!rawProjects || typeof rawProjects !== 'object' || Array.isArray(rawProjects)) {
    console.error('_projects.json must be an object');
    process.exit(1);
  }

  const nextProjects: Record<string, unknown> = {};
  const seenIds = new Set<string>();
  for (const [k, v] of Object.entries(rawProjects)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const row = normalizeProjectRow(v as Record<string, unknown>, k);
    const id = String(row.id);
    if (seenIds.has(id)) {
      console.warn('duplicate project id (later wins):', id);
    }
    seenIds.add(id);
    nextProjects[id] = row;
  }

  fs.writeFileSync(projectsPath, JSON.stringify(nextProjects, null, 2), 'utf-8');
  console.log('wrote', projectsPath, 'keys:', Object.keys(nextProjects).length);

  if (fs.existsSync(mapPath)) {
    const rawMap = JSON.parse(fs.readFileSync(mapPath, 'utf-8')) as Record<string, unknown>;
    const nextMap: Record<string, { projectId: string; updatedAt: number }> = {};
    if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
      for (const [k, v] of Object.entries(rawMap)) {
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
        const e = v as Record<string, unknown>;
        const projectId = String(e.projectId ?? '').trim();
        if (!projectId) continue;
        const nk = normFolderKey(k);
        if (!nk) continue;
        nextMap[nk] = {
          projectId,
          updatedAt: Number(e.updatedAt || 0) || Date.now()
        };
      }
    }
    fs.writeFileSync(mapPath, JSON.stringify(nextMap, null, 2), 'utf-8');
    console.log('wrote', mapPath, 'keys:', Object.keys(nextMap).length);
  } else {
    console.warn('skip (missing)', mapPath);
  }
}

main();
