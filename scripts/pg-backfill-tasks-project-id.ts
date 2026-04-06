/**
 * tasks.folder = folder_project_map.folder 인 행에 project_id 백필
 *
 *   DATABASE_URL=... npx tsx scripts/pg-backfill-tasks-project-id.ts
 */
import 'dotenv/config';
import pg from 'pg';
import { backfillTasksProjectId } from '../src/lib/datasetProjectsPg.js';

async function main() {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error('DATABASE_URL 이 필요합니다.');
  const pool = new pg.Pool({ connectionString: url });
  const client = await pool.connect();
  try {
    const n = await backfillTasksProjectId(client);
    console.log('백필된 task 행 수:', n);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
