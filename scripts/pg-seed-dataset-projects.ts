/**
 * _projects.json + _project_map.json → PostgreSQL dataset_projects / folder_project_map 시드
 *
 *   DATABASE_URL=... DATASETS_ROOT=/path/to/datasets npx tsx scripts/pg-seed-dataset-projects.ts
 */
import 'dotenv/config';
import pg from 'pg';
import { createDatasetsStore } from '../src/lib/datasetsStore.js';
import { seedDatasetProjectsFromStore } from '../src/lib/datasetProjectsPg.js';

function root(): string {
  const r = process.env.DATASETS_ROOT?.trim() || process.env.DATASETS_DIR?.trim();
  if (!r) throw new Error('DATASETS_ROOT (또는 DATASETS_DIR) 가 필요합니다.');
  return r;
}

async function main() {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error('DATABASE_URL 이 필요합니다.');
  const store = createDatasetsStore(root());
  const pool = new pg.Pool({ connectionString: url });
  const client = await pool.connect();
  try {
    const r = await seedDatasetProjectsFromStore(client, store);
    console.log('seed 완료:', r);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
