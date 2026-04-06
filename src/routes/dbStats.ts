import fs from 'fs';
import type { FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { isPostgresBackend } from '../lib/databaseMode.js';
import { getPgReadPool } from '../lib/pgPool.js';

/** 읽기 전용으로 DB 열어 테이블·행 수 요약 (이전/검증용). PostgreSQL 모드에서는 읽기 풀 메타를 사용합니다. */
export function registerDbStatsRoutes(app: FastifyInstance, dbPath: string) {
  app.get('/api/v1/db/stats', async (_req, reply) => {
    if (isPostgresBackend()) {
      try {
        const pool = getPgReadPool();
        const tablesRes = await pool.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables
           WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
           ORDER BY table_name`
        );
        const tables = tablesRes.rows.map((r) => r.table_name);
        const rowCounts: Record<string, number | string> = {};
        for (const name of tables) {
          const ident = `"${name.replace(/"/g, '""')}"`;
          try {
            const c = await pool.query<{ c: string }>(`SELECT COUNT(*)::bigint AS c FROM ${ident}`);
            rowCounts[name] = Number(c.rows[0]?.c ?? 0);
          } catch {
            rowCounts[name] = 'count_failed';
          }
        }
        return reply.send({
          ok: true,
          backend: 'postgres',
          dbPath: null,
          userVersion: null,
          tables,
          rowCounts
        });
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return reply.status(500).send({ ok: false, error: msg, backend: 'postgres' });
      }
    }

    if (!fs.existsSync(dbPath)) {
      return reply.status(404).send({
        ok: false,
        error: 'DB file not found',
        dbPath
      });
    }

    let db: Database.Database;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return reply.status(500).send({ ok: false, error: msg, dbPath });
    }

    try {
      const tables = db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
        )
        .all() as { name: string }[];

      const rowCounts: Record<string, number | string> = {};
      for (const { name } of tables) {
        try {
          const row = db.prepare(`SELECT COUNT(*) AS c FROM "${name.replace(/"/g, '""')}"`).get() as {
            c: number;
          };
          rowCounts[name] = Number(row.c);
        } catch {
          rowCounts[name] = 'count_failed';
        }
      }

      const userVersion = db.prepare('PRAGMA user_version').get() as { user_version: number };

      return reply.send({
        ok: true,
        backend: 'sqlite',
        dbPath,
        userVersion: userVersion?.user_version ?? 0,
        tables: tables.map((t) => t.name),
        rowCounts
      });
    } finally {
      db.close();
    }
  });
}
