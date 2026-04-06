import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import crypto from 'crypto';
import type { FastifyInstance } from 'fastify';

export function registerConvertFolderRoutes(app: FastifyInstance, datasetsRoot: string) {
  app.post('/api/convert-folder', async (req, reply) => {
    try {
      const body = req.body as { folderName?: string; limit?: number; offset?: number };
      const { folderName, limit, offset } = body;
      if (!folderName) {
        return reply.status(400).send({ error: 'folderName is required' });
      }
      const datasetsDir = path.resolve(datasetsRoot);
      const cacheDir = path.join(datasetsDir, '.cache');
      if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });

      let targetFolder = path.join(datasetsDir, folderName);
      if (!fs.existsSync(targetFolder)) {
        const workers = fs
          .readdirSync(datasetsDir)
          .filter((f) => fs.statSync(path.join(datasetsDir, f)).isDirectory());
        for (const w of workers) {
          const p = path.join(datasetsDir, w, folderName);
          if (fs.existsSync(p)) {
            targetFolder = p;
            break;
          }
        }
      }

      if (!fs.existsSync(targetFolder)) {
        return reply.status(404).send({ error: 'Folder not found' });
      }

      const getImagesByDir = (dir: string): string[] => {
        let results: string[] = [];
        const list = fs.readdirSync(dir);
        for (const file of list) {
          const filePath = path.join(dir, file);
          const stat = fs.statSync(filePath);
          if (stat.isDirectory()) {
            results = results.concat(getImagesByDir(filePath));
          } else if (/\.(jpg|jpeg|png|bmp)$/i.test(file)) {
            results.push(filePath);
          }
        }
        return results;
      };
      const allImages = getImagesByDir(targetFolder);
      const start = offset || 0;
      const end = limit ? start + limit : allImages.length;
      const images = allImages.slice(start, end);

      const concurrency = 5;
      for (let i = 0; i < images.length; i += concurrency) {
        const chunk = images.slice(i, i + concurrency);
        await Promise.all(
          chunk.map(async (filePath) => {
            const relativeToDatasets = path.relative(datasetsDir, filePath).replace(/\\/g, '/');
            const cacheKey = crypto.createHash('md5').update(relativeToDatasets).digest('hex') + '.webp';
            const cachePath = path.join(cacheDir, cacheKey);
            if (!fs.existsSync(cachePath)) {
              try {
                await sharp(filePath).webp({ quality: 80 }).toFile(cachePath);
              } catch (e: unknown) {
                req.log.error(
                  { err: e },
                  `Conversion failed for ${filePath}: ${e instanceof Error ? e.message : String(e)}`
                );
              }
            }
          })
        );
      }

      return reply.send({
        success: true,
        count: images.length,
        total: allImages.length,
        offset: start,
        limit: limit
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });
}
