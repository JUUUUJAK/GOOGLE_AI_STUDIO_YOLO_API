import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';

export function getVlmDbPath(projectRoot: string): string {
  return path.resolve(projectRoot, 'VLM', 'tasks.db');
}

export function parseVlmTimestamp(input: unknown): number {
  if (input === null || input === undefined) return 0;
  const asNumber = Number(input);
  if (Number.isFinite(asNumber) && asNumber > 0) {
    return asNumber < 1e12 ? Math.floor(asNumber * 1000) : Math.floor(asNumber);
  }
  const parsed = Date.parse(String(input));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function normalizeVlmToTaskStatus(status: unknown, ratingCode: unknown): string {
  const normalizedStatus = String(status || '').toLowerCase();
  const code = Number(ratingCode);
  if (normalizedStatus === 'validated' || code === 9 || code === 0) return 'APPROVED';
  if (normalizedStatus === 'worked' || code === 8 || code === 1 || code === 2) return 'SUBMITTED';
  if (normalizedStatus === 'assigned') return 'IN_PROGRESS';
  return 'TODO';
}

export function buildVlmFolderName(sourceFile: string): string {
  const base = path.basename(String(sourceFile || 'vlm_migrated'), path.extname(String(sourceFile || '')));
  return `VLM_${base || 'migrated'}`;
}

export function toNumericLike(value: unknown): number {
  const n = Number(String(value || '').replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
}

export function listVlmImportJsonFiles(datasetsRoot: string) {
  const datasetsDir = path.resolve(datasetsRoot);
  const importDir = path.resolve(datasetsDir, 'vlm_import');
  const candidateDirs = [datasetsDir, importDir];
  const unique = new Set<string>();
  candidateDirs.forEach((dirPath) => {
    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) return;
    fs.readdirSync(dirPath).forEach((name) => {
      if (!/\.json$/i.test(name)) return;
      if (name.startsWith('_')) return;
      if (name.toLowerCase() === 'users.json') return;
      unique.add(path.join(dirPath, name));
    });
  });
  return Array.from(unique)
    .sort((a, b) => a.localeCompare(b))
    .map((absolutePath) => ({
      fileName: path.basename(absolutePath),
      absolutePath,
      relativePath: path.relative(datasetsDir, absolutePath).replace(/\\/g, '/')
    }));
}

const IMAGE_FILE_EXT_RE = /\.(jpg|jpeg|png|webp|bmp|gif)$/i;
const imagesVlmCache = new Map<string, { builtAt: number; byBase: Map<string, string[]> }>();
const IMAGE_INDEX_TTL_MS = 30000;

export function buildImagesVlmIndex(datasetsRoot: string): Map<string, string[]> {
  const now = Date.now();
  const cached = imagesVlmCache.get(datasetsRoot);
  if (cached && now - cached.builtAt < IMAGE_INDEX_TTL_MS) {
    return cached.byBase;
  }
  const imagesRoot = path.resolve(datasetsRoot, 'images_vlm');
  const byBase = new Map<string, string[]>();
  const stack = [imagesRoot];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    if (!fs.existsSync(current)) continue;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
        continue;
      }
      if (!IMAGE_FILE_EXT_RE.test(entry.name)) continue;
      const rel = path.relative(imagesRoot, abs).replace(/\\/g, '/');
      const base = path.basename(entry.name).toLowerCase();
      const list = byBase.get(base) || [];
      list.push(rel);
      byBase.set(base, list);
    }
  }
  imagesVlmCache.set(datasetsRoot, { builtAt: now, byBase });
  return byBase;
}

export function applyImagePathMappings(
  rawPath: string,
  mappings?: Array<{ from?: string; to?: string }>
): string {
  if (!Array.isArray(mappings) || mappings.length === 0) return rawPath;
  let output = String(rawPath || '');
  for (const rule of mappings) {
    const from = String(rule?.from || '');
    const to = String(rule?.to || '');
    if (!from) continue;
    if (output.includes(from)) {
      output = output.split(from).join(to);
    }
  }
  return output;
}

export function resolveVlmImagePath(
  datasetsRoot: string,
  rawInput: string,
  mappings?: Array<{ from?: string; to?: string }>
) {
  const imagesRoot = path.resolve(datasetsRoot, 'images_vlm');
  const mappedInput = applyImagePathMappings(String(rawInput || ''), mappings);
  const raw = mappedInput
    .replace(/[?#].*$/, '')
    .replace(/\\/g, '/')
    .replace(/^[A-Za-z]:/, '')
    .trim();
  const candidates = new Set<string>();
  const pushCandidate = (value: string) => {
    const cleaned = String(value || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/^\.\//, '');
    if (!cleaned) return;
    candidates.add(cleaned);
  };
  pushCandidate(raw);
  const lowered = raw.toLowerCase();
  for (const token of [
    'images_vlm/',
    'datasets/images_vlm/',
    '/datasets/images_vlm/',
    'datasets/',
    '/datasets/'
  ]) {
    const idx = lowered.indexOf(token);
    if (idx >= 0) {
      pushCandidate(raw.substring(idx + token.length));
    }
  }
  if (raw.includes('://')) {
    try {
      const parsed = new URL(raw);
      pushCandidate(parsed.pathname || '');
    } catch {
      /* ignore */
    }
  }

  const existingExact = Array.from(candidates).find((rel) => fs.existsSync(path.resolve(imagesRoot, rel)));
  if (existingExact) {
    return {
      imageRel: existingExact,
      imageAbsolute: path.resolve(imagesRoot, existingExact),
      imageExists: true,
      resolvedBy: 'exact'
    };
  }

  const baseName = path.basename(raw || '').toLowerCase();
  if (baseName) {
    const byBase = buildImagesVlmIndex(datasetsRoot);
    const matched = byBase.get(baseName) || [];
    if (matched.length === 1) {
      const rel = matched[0];
      return {
        imageRel: rel,
        imageAbsolute: path.resolve(imagesRoot, rel),
        imageExists: true,
        resolvedBy: 'basename-unique'
      };
    }
    if (matched.length > 1) {
      const rel = [...matched].sort((a, b) => a.length - b.length)[0];
      return {
        imageRel: rel,
        imageAbsolute: path.resolve(imagesRoot, rel),
        imageExists: true,
        resolvedBy: 'basename-multi'
      };
    }
  }

  const fallback = Array.from(candidates)[0] || '';
  return {
    imageRel: fallback,
    imageAbsolute: fallback ? path.resolve(imagesRoot, fallback) : '',
    imageExists: fallback ? fs.existsSync(path.resolve(imagesRoot, fallback)) : false,
    resolvedBy: 'fallback'
  };
}

export function normalizeJsonItemToTask(
  datasetsRoot: string,
  item: Record<string, unknown>,
  sourceFile: string,
  mappings?: Array<{ from?: string; to?: string }>
) {
  const sourceRefId = String(item?.index ?? item?.id ?? '').trim();
  const originalImage = String(item?.image || '').trim();
  const resolvedImage = resolveVlmImagePath(datasetsRoot, originalImage, mappings);
  const imageRel = String(resolvedImage.imageRel || '').trim().replace(/^\/+/, '');
  const taskId = `vlm-json:${sourceFile}:${sourceRefId || crypto.createHash('md5').update(JSON.stringify(item || {})).digest('hex')}`;
  const imageUrl = imageRel ? `/datasets/images_vlm/${imageRel}` : '';
  const imageExists = Boolean(resolvedImage.imageExists);
  const conversations = Array.isArray(item?.conversations) ? item.conversations : [];
  const gptAnswer =
    (conversations as { from?: string; value?: string }[]).find((c) =>
      ['gpt', 'assistant', 'model'].includes(String(c?.from || '').toLowerCase())
    )?.value || '';
  const sourceData = JSON.stringify({
    sourceType: 'vlm-review',
    rawData: item,
    rawResultData: {
      answer: String(gptAnswer || '')
    },
    legacyImage: originalImage || null,
    resolvedImagePath: imageRel || null,
    resolvedImageBy: resolvedImage.resolvedBy
  });
  return {
    sourceFile,
    sourceRefId,
    taskId,
    imageRel,
    imageUrl,
    imageExists,
    taskRecord: {
      id: taskId,
      name: imageRel ? path.basename(imageRel) : `vlm_json_${sourceRefId || 'row'}.json`,
      folder: buildVlmFolderName(sourceFile),
      imageUrl,
      txtPath: null,
      assignedWorker: null,
      status: 'TODO',
      reviewerNotes: '',
      isModified: 0,
      lastUpdated: Date.now(),
      sourceType: 'vlm-review',
      sourceRefId,
      sourceFile,
      sourceData
    }
  };
}

export function mergeVlmConversationAnswer(rawData: Record<string, unknown>, answer: string) {
  const output =
    rawData && typeof rawData === 'object' ? JSON.parse(JSON.stringify(rawData)) : ({} as Record<string, unknown>);
  const conv = Array.isArray(output.conversations) ? [...(output.conversations as unknown[])] : [];
  const targetIdx = conv.findIndex((c) =>
    ['gpt', 'assistant', 'model'].includes(
      String((c && typeof c === 'object' && 'from' in c ? (c as { from?: string }).from : '') || '').toLowerCase()
    )
  );
  if (targetIdx >= 0) {
    conv[targetIdx] = { ...(conv[targetIdx] as object), value: String(answer || '') };
  } else {
    conv.push({ from: 'gpt', value: String(answer || '') });
  }
  output.conversations = conv;
  return output;
}

export function toExportResultLabel(reviewResultLike: unknown, statusLike: unknown): string {
  const review = String(reviewResultLike || '').toUpperCase();
  if (review === 'NEEDS_FIX_VP') return '수정필요(vp)';
  if (review === 'NEEDS_FIX_DETAIL') return '수정필요(detail)';
  if (review === 'NORMAL') return '정상';
  const status = String(statusLike || '').toUpperCase();
  if (status === 'SUBMITTED' || status === 'APPROVED') return '정상';
  if (status === 'IN_PROGRESS' || status === 'REJECTED') return '수정필요';
  return '정상';
}

export function listVlmExportFilesFromDb(db: Database.Database) {
  const rows = db
    .prepare(
      `
        SELECT
          COALESCE(sourceFile, '') as sourceFile,
          COUNT(*) as totalTasks,
          SUM(CASE WHEN status IN ('SUBMITTED', 'APPROVED') THEN 1 ELSE 0 END) as submittedTasks,
          MAX(COALESCE(lastUpdated, 0)) as lastUpdated
        FROM vlm_tasks
        WHERE COALESCE(sourceFile, '') <> ''
        GROUP BY COALESCE(sourceFile, '')
        ORDER BY sourceFile ASC
      `
    )
    .all() as Record<string, unknown>[];
  return rows.map((row) => ({
    sourceFile: String(row.sourceFile || ''),
    totalTasks: Number(row.totalTasks || 0),
    submittedTasks: Number(row.submittedTasks || 0),
    lastUpdated: Number(row.lastUpdated || 0)
  }));
}

export function readVlmRows(vlmDbPath: string, limit: number, offset: number) {
  if (!fs.existsSync(vlmDbPath)) {
    throw new Error(`VLM DB not found at ${vlmDbPath}`);
  }
  const vlmDb = new Database(vlmDbPath, { readonly: true, fileMustExist: true });
  try {
    const total = Number((vlmDb.prepare(`SELECT COUNT(*) as c FROM tasks`).get() as { c?: number })?.c || 0);
    const rows = vlmDb
      .prepare(
        `
          SELECT
            id,
            original_id,
            data,
            result_data,
            status,
            assigned_to,
            source_file,
            rating_code,
            user,
            completed_at,
            validator,
            valid_at,
            valid_comment,
            admin_comment
          FROM tasks
          ORDER BY id ASC
          LIMIT ? OFFSET ?
        `
      )
      .all(limit, offset);
    return { total, rows };
  } finally {
    vlmDb.close();
  }
}
