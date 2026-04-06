import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { resolveUnderProjectRoot } from '../lib/projectPaths.js';

/**
 * 레거시: users.json 은 UI/프로젝트 루트.
 * YOLO_API_STUDIO 기본값에서 PROJECT_ROOT 가 .../data 로 잡히면 루트의 users.json 을 놓치므로 후보를 순회합니다.
 */
function usersJsonCandidates(projectRoot: string): string[] {
  const cwd = process.cwd();
  return [
    path.resolve(projectRoot, 'users.json'),
    path.resolve(cwd, 'users.json'),
    path.resolve(projectRoot, '..', 'users.json')
  ];
}

function resolveExistingUsersJsonPath(projectRoot: string): string | null {
  for (const p of usersJsonCandidates(projectRoot)) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** 새로 만들 때: 이미 있으면 그 파일, 없으면 projectRoot 기준 (레거시와 동일 우선) */
function resolveUsersJsonPathForWrite(projectRoot: string): string {
  return resolveExistingUsersJsonPath(projectRoot) ?? path.resolve(projectRoot, 'users.json');
}

function normalizeAccountType(raw?: string): 'ADMIN' | 'WORKER' {
  const u = String(raw ?? 'WORKER').trim().toUpperCase();
  return u === 'ADMIN' ? 'ADMIN' : 'WORKER';
}

/** GET /api/label, /api/label-files, /api/users, POST /api/users, POST /api/login — 레거시 vite.config 동일 */
export function registerLabelUsersAuthRoutes(
  app: FastifyInstance,
  opts: { projectRoot: string }
) {
  const { projectRoot } = opts;

  app.get('/api/label-files', async (req, reply) => {
    try {
      const labelsDir = path.resolve(projectRoot, 'labels');
      if (!fs.existsSync(labelsDir)) {
        fs.mkdirSync(labelsDir, { recursive: true });
      }
      const files = fs.readdirSync(labelsDir).filter((f) => f.endsWith('.txt'));
      return reply.type('application/json').send(files);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.get('/api/label', async (req, reply) => {
    try {
      const q = req.query as Record<string, string | string[] | undefined>;
      const raw = q.path;
      const labelPath = Array.isArray(raw) ? raw[0] : raw;
      if (!labelPath) {
        return reply.status(400).type('text/plain').send('Path required');
      }
      const fullPath = resolveUnderProjectRoot(projectRoot, labelPath);
      if (fs.existsSync(fullPath)) {
        const content = fs.readFileSync(fullPath, 'utf-8');
        return reply.type('text/plain').send(content);
      }
      return reply.type('text/plain').send('');
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).type('text/plain').send(msg);
    }
  });

  app.get('/api/users', async (_req, reply) => {
    try {
      const usersPath = resolveExistingUsersJsonPath(projectRoot);
      if (usersPath) {
        const users = JSON.parse(fs.readFileSync(usersPath, 'utf-8'));
        return reply.type('application/json').send(users);
      }
      return reply.type('application/json').send([]);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/users', async (req, reply) => {
    try {
      const data = req.body as {
        username?: string;
        password?: string;
        accountType?: string;
      };
      if (!data?.username) {
        return reply.status(400).send({ error: 'username is required' });
      }

      const usersPath = resolveUsersJsonPathForWrite(projectRoot);
      let users: Array<{ username: string; password?: string; accountType?: string }> = [];
      if (fs.existsSync(usersPath)) {
        users = JSON.parse(fs.readFileSync(usersPath, 'utf-8'));
      }

      const existingUserIndex = users.findIndex((u) => u.username === data.username);

      if (existingUserIndex >= 0) {
        if (data.password !== undefined) users[existingUserIndex].password = data.password;
        if (data.accountType) users[existingUserIndex].accountType = data.accountType;
      } else {
        users.push({
          username: data.username,
          password: data.password,
          accountType: data.accountType || 'WORKER'
        });
      }

      fs.writeFileSync(usersPath, JSON.stringify(users, null, 2), 'utf-8');
      return reply.send({ success: true });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });

  app.post('/api/login', async (req, reply) => {
    try {
      const { username, password } = req.body as { username?: string; password?: string };
      const usersPath = resolveExistingUsersJsonPath(projectRoot);

      if (!usersPath) {
        req.log.warn({ projectRoot, cwd: process.cwd() }, 'users.json not found in candidates');
        return reply.status(401).send({ error: 'Invalid credentials' });
      }

      const users = JSON.parse(fs.readFileSync(usersPath, 'utf-8')) as Array<{
        username: string;
        password?: string;
        accountType?: string;
      }>;
      const user = users.find((u) => u.username === username && u.password === password);

      if (user) {
        return reply.send({
          username: user.username,
          accountType: normalizeAccountType(user.accountType),
          token: 'mock-token-' + Date.now()
        });
      }
      return reply.status(401).send({ error: 'Invalid credentials' });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      req.log.error(e);
      return reply.status(500).send({ error: msg });
    }
  });
}
