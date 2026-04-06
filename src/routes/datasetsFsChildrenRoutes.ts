/**
 * UI 디스크 트리 — GET /api/datasets/fs-children
 * DATASETS_ROOT 기준 직계 하위 폴더만 반환 (GOOGLE_AI_STUDIO_YOLO docs/api-datasets-fs-children.md 와 동일 스펙)
 */
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import type { DatasetsStore } from '../lib/datasetsStore.js';
import { computeFsHintsForRelPaths } from '../lib/datasetsFsHints.js';

export function registerDatasetsFsChildrenRoutes(
  app: FastifyInstance,
  datasetsRoot: string,
  opts: { dbPath: string; store: DatasetsStore }
) {
  app.get('/api/datasets/fs-children', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const raw = q.path;
      const pathParam = String(Array.isArray(raw) ? raw[0] ?? '' : raw ?? '')
        .replace(/\\/g, '/')
        .trim();
      const segments = pathParam.split('/').filter((s) => s.length > 0);
      if (segments.some((s) => s === '..' || s === '.')) {
        return reply.code(400).type('application/json').send({ error: 'Invalid path' });
      }

      const resolvedRoot = path.resolve(datasetsRoot);
      const relFromRoot = segments.join('/');
      const targetDir = relFromRoot ? path.join(resolvedRoot, ...segments) : resolvedRoot;
      const resolvedTarget = path.resolve(targetDir);
      const relCheck = path.relative(resolvedRoot, resolvedTarget);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        return reply.code(400).type('application/json').send({ error: 'Path outside datasets root' });
      }

      if (!fs.existsSync(resolvedRoot)) {
        fs.mkdirSync(resolvedRoot, { recursive: true });
      }
      if (!fs.existsSync(resolvedTarget)) {
        return reply.code(404).type('application/json').send({ error: 'Not found' });
      }
      if (!fs.statSync(resolvedTarget).isDirectory()) {
        return reply.code(400).type('application/json').send({ error: 'Not a directory' });
      }

      const entries = fs.readdirSync(resolvedTarget, { withFileTypes: true });
      const children = entries
        .filter((d) => d.isDirectory())
        .map((d) => {
          const name = d.name;
          const relPath = relFromRoot ? `${relFromRoot}/${name}` : name;
          return { name, relPath };
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      const wantHintsRaw = q.hints;
      const wantHints =
        wantHintsRaw === '1' ||
        wantHintsRaw === 'true' ||
        (Array.isArray(wantHintsRaw) && String(wantHintsRaw[0]) === '1');

      if (wantHints && children.length > 0) {
        try {
          const hints = await computeFsHintsForRelPaths(
            children.map((c) => c.relPath),
            opts.dbPath,
            opts.store
          );
          return reply.type('application/json').send({ children, hints });
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          req.log.warn({ err: msg }, 'fs-children hints failed; returning children only');
        }
      }

      return reply.type('application/json').send({ children });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return reply.code(500).type('application/json').send({ error: msg });
    }
  });
}
