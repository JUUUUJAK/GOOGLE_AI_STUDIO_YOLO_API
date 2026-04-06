/**
 * YOLO API Studio — 레거시 UI와 분리된 API 전용 진입점.
 * 데이터는 환경변수로 지정한 경로만 사용 (레포 안에 datasets를 두지 않아도 됨).
 */
import 'dotenv/config';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import fs from 'fs';
import path from 'path';
import { registerDbStatsRoutes } from './routes/dbStats.js';
import { registerDatasetsFsChildrenRoutes } from './routes/datasetsFsChildrenRoutes.js';
import { registerDatasetsAndTaskRoutes } from './routes/datasetsAndTask.js';
import { registerTaskWriteRoutes } from './routes/taskWriteRoutes.js';
import { registerSyncFolderAssignRoutes } from './routes/syncFolderAssignRoutes.js';
import { registerLabelUsersAuthRoutes } from './routes/labelUsersAuthRoutes.js';
import { registerLogsAnalyticsScheduleRoutes } from './routes/logsAnalyticsScheduleRoutes.js';
import { registerVacationsIssuesRoutes } from './routes/vacationsIssuesRoutes.js';
import { registerProjectsAndGroupsRoutes } from './routes/projectsAndGroupsRoutes.js';
import { registerPluginsVlmRoutes } from './routes/pluginsVlmRoutes.js';
import { registerNativeTasksAssignRoutes } from './routes/nativeTasksAssignRoutes.js';
import { registerConvertFolderRoutes } from './routes/convertFolderRoutes.js';
import { createDatasetsStore } from './lib/datasetsStore.js';
import { resolveProjectRoot } from './lib/projectPaths.js';
import { isPostgresBackend, assertPostgresConfigured } from './lib/databaseMode.js';
import { verifyPgConnection } from './lib/pgPool.js';

const PORT = Number(process.env.PORT || 3001);
const DATASETS_ROOT = process.env.DATASETS_ROOT || path.resolve(process.cwd(), 'data/datasets');
const DB_PATH = process.env.DB_PATH || path.resolve(process.cwd(), 'data/datasets.db');
const PROJECT_ROOT = resolveProjectRoot(DATASETS_ROOT);

async function main() {
  const app = Fastify({ logger: true });
  const readPathRaw = process.env.DB_READ_PATH?.trim();
  if (readPathRaw) {
    const rp = path.resolve(readPathRaw);
    const wp = path.resolve(DB_PATH);
    if (rp === wp) {
      app.log.warn(
        'DB_READ_PATH resolves to the same file as DB_PATH — for replica semantics use a snapshot copy on a separate path.'
      );
    } else {
      app.log.info({ readDbPath: rp, writeDbPath: wp }, 'read/write SQLite paths');
    }
  }

  if (isPostgresBackend()) {
    assertPostgresConfigured();
    await verifyPgConnection();
    /** Windows 콘솔 기본 인코딩에서 한글 로그가 깨지므로 ASCII 메시지 사용 */
    app.log.warn(
      'DB_BACKEND=postgres: tasks/sync/logs/analytics/schedule/vacations/issues/project-map/VLM plugins use PostgreSQL; SQLite DB_PATH is unused. Keep schema/migrations and DATABASE_URL (and DATABASE_READ_URL if set) aligned.'
    );
  }

  await app.register(cors, { origin: true });

  const datasetsResolved = path.resolve(DATASETS_ROOT);
  if (fs.existsSync(datasetsResolved)) {
    await app.register(fastifyStatic, {
      root: datasetsResolved,
      prefix: '/datasets/',
      decorateReply: false
    });
  }

  app.get('/health', async () => ({
    ok: true,
    service: 'yolo-api-studio',
    ts: Date.now(),
    /** 배포판 구분용: 이 필드가 없거나 nativeAssign 이 false 이면 예전 빌드( native 배정 API 없음 ) */
    features: {
      nativeAssign: true,
      nativeUnassign: true
    }
  }));

  app.get('/api/v1/info', async () => ({
    ok: true,
    message: '별도 API 프로그램 — 엔드포인트는 여기서만 확장합니다.',
    datasetsRoot: DATASETS_ROOT,
    datasetsExists: fs.existsSync(DATASETS_ROOT),
    dbPath: DB_PATH,
    dbExists: fs.existsSync(DB_PATH),
    projectRoot: PROJECT_ROOT
  }));

  const store = createDatasetsStore(DATASETS_ROOT);

  registerDbStatsRoutes(app, DB_PATH);
  registerDatasetsFsChildrenRoutes(app, DATASETS_ROOT, { dbPath: DB_PATH, store });
  registerDatasetsAndTaskRoutes(app, DB_PATH, store);
  registerTaskWriteRoutes(app, DB_PATH, PROJECT_ROOT);
  registerSyncFolderAssignRoutes(app, {
    dbPath: DB_PATH,
    datasetsRoot: DATASETS_ROOT,
    projectRoot: PROJECT_ROOT,
    store
  });
  registerLabelUsersAuthRoutes(app, { projectRoot: PROJECT_ROOT });
  registerLogsAnalyticsScheduleRoutes(app, DB_PATH, store);
  registerVacationsIssuesRoutes(app, {
    dbPath: DB_PATH,
    datasetsRoot: DATASETS_ROOT,
    projectRoot: PROJECT_ROOT
  });
  registerProjectsAndGroupsRoutes(app, {
    dbPath: DB_PATH,
    datasetsRoot: DATASETS_ROOT,
    store
  });
  registerPluginsVlmRoutes(app, {
    dbPath: DB_PATH,
    datasetsRoot: DATASETS_ROOT,
    projectRoot: PROJECT_ROOT,
    store
  });
  registerNativeTasksAssignRoutes(app, { dbPath: DB_PATH, store });
  registerConvertFolderRoutes(app, DATASETS_ROOT);

  await app.listen({ port: PORT, host: '0.0.0.0' });
  app.log.info(
    `http://127.0.0.1:${PORT}  — projects detail, plugins/VLM, convert-folder, /metrics`
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
