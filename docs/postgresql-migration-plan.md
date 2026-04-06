# PostgreSQL 이전 실행 플랜

SQLite(`better-sqlite3`) 기반 **YOLO_API_STUDIO** 를 PostgreSQL로 옮기기 위한 단계별 계획입니다. 각 단계는 스테이징에서 검증 후 다음 단계로 진행합니다.

## 범위 요약

| 구분 | 내용 |
|------|------|
| 핵심 테이블 | `tasks`, `vlm_tasks`(존재 시) 및 동기화·로그·이슈·휴가·분석 라우트가 참조하는 모든 테이블 |
| 진입점 | [`src/lib/dbConnection.ts`](../src/lib/dbConnection.ts) 의 `getReadDb` / `getWriteDb` |
| SQL 분산 | [`routes/`](../src/routes/) 다수, [`lib/`](../src/lib/) (`syncFilesToDb`, `projectDetailBuilder`, `buildProjectOverview`, `analyticsRange`, `taskMetadataUpdate`, `vlmPluginHelpers` 등) |

## 단계 0: 인벤토리·스키마 고정 (1회)

1. 운영/스테이징 `datasets.db` 에서 전체 스키마 덤프: `sqlite3 datasets.db ".schema" > schema.sqlite.sql`
2. 애플리케이션에서 참조하는 테이블명을 코드 검색으로 교차 확인 (`FROM` / `INTO` / `JOIN`).
3. PostgreSQL DDL 초안(`schema.postgres.sql`) 작성: PK, 인덱스(`folder`, `assignedWorker`, `lastUpdated`, `status`, `sourceFile` 등 쿼리 패턴 기준).

## 단계 1: 연결 레이어 (코드 착수 1차)

1. 의존성: `pg` + 타입 `@types/pg` (또는 `postgres.js` 등 팀 표준).
2. 환경 변수(`.env.example` 참고):
   - `DATABASE_URL` (또는 `PGHOST`/`PGUSER`/`PGPASSWORD`/`PGDATABASE`)
   - 읽기 전용 URL 선택: `DATABASE_READ_URL` (레플리카; 없으면 쓰기 URL과 동일)
3. 새 모듈 예: `src/lib/pgPool.ts` — write pool / read pool, `DB_BACKEND=sqlite|postgres` 로 분기.
4. `getReadDb`/`getWriteDb` 시그니처는 **라우트 대량 수정을 피하기 위해** 어댑터 패턴 권장:
   - 옵션 A: `DbClient` 인터페이스(`query`, `queryOne`, `transaction`)를 두고 SQLite/PG 구현체 제공.
   - 옵션 B: 점진적 이전을 위해 조회 라우트만 PG, 쓰기는 SQLite(이중 쓰기는 비권장) — **비권장**, 스테이징에서만 단기 검증용.

## 단계 2: SQL 이식

1. **Placeholder**: SQLite `?` → PG `$1`, `$2`, … (또는 `pg` 의 이름 있는 파라미터 정책 통일).
2. **함수·문법**: `datetime('now')` 등 SQLite 전용 표현 → `NOW()` / `CURRENT_TIMESTAMP`.
3. **UNION / 서브쿼리**: [`datasetsAndTask.ts`](../src/routes/datasetsAndTask.ts), [`projectDetailBuilder.ts`](../src/lib/projectDetailBuilder.ts) 등은 PG에서 동일 결과인지 `EXPLAIN ANALYZE` 로 확인.
4. **동적 테이블 존재**: `hasTable(db, 'vlm_tasks')` → PG `information_schema.tables` 조회로 대체.
5. **트랜잭션**: `better-sqlite3` 동기 트랜잭션 → `pg` `BEGIN`/`COMMIT` 비동기; Fastify 핸들러는 `async/await` 정리.

## 단계 3: 데이터 이전

1. 스테이징 PG에 DDL 적용.
2. SQLite → PG: pgloader 또는 테이블별 CSV + `COPY`.
3. 검증: 행 수, `tasks`/`vlm_tasks` id 샘플, 폴더별 count, 대표 API 응답 JSON 비교.

## 단계 4: 애플리케이션 스위치

1. `DB_BACKEND=postgres` + `DATABASE_URL` 로 스테이징 기동.
2. 회귀 순서: `GET /api/datasets*`, `GET /api/task`, `GET /api/sync/delta`, 프로젝트/분석 → 이후 `POST` 동기화·커밋·매핑.
3. 운영 전환: 짧은 점검 시간 또는 읽기만 PG(가능 시) 후 쓰기 전환.

## 단계 5: SQLite 제거(선택)

1. 스테이징·운영 안정화 후 `better-sqlite3` 경로 코드 삭제 또는 `DB_BACKEND` 분기 제거.
2. 백업 정책을 PG 스냅샷/PITR 기준으로 문서화.

## 리스크·완화

- **쿼리 성능**: 목록·집계에 복합 인덱스 부족 시 풀 스캔 — 스테이징에서 실데이터 볼륨으로 측정.
- **동시성**: PG 전환 목적 중 하나; 긴 트랜잭션·락 대기 모니터링.
- **롤백**: 전환 구간에는 SQLite 덤프 + PG 덤프를 병행 보관.

## 구현 상태 (코드)

- `DB_BACKEND=postgres` + `DATABASE_URL` 시 기동 시 읽기 풀 `SELECT 1` 검증.
- **PostgreSQL 경로가 연결된 라우트**: `GET/POST /api/datasets*`, `GET /api/task`, `POST /api/metadata`, `POST /api/task-commit`, sync·폴더 매핑(`syncFolderAssignRoutes`), `GET/POST /api/logs`, `/api/analytics/*`, `/api/schedule/board`, 휴가·이슈(`vacationsIssuesRoutes`), 프로젝트 개요·상세·맵·`/metrics`·작업자 폴더 매핑(`projectsAndGroupsRoutes` + `buildProjectOverviewPg` / `projectDetailBuilderPg`), VLM·분류보내기 플러그인(`pluginsVlmRoutes` + `pluginsVlmPg`), `GET /api/v1/db/stats`(PG일 때 `information_schema` + 행 수).
- **SQLite(`DB_PATH`)**: `DB_BACKEND` 미설정 또는 `sqlite`일 때만 사용. `labelUsersAuth`·`datasetsFsChildren`·`convertFolder` 등 일부 라우트는 파일/JSON 중심이며 DB 분기는 해당 파일을 확인.

### PG 스키마 힌트 (태스크 목록 API)

- 컬럼명은 SQLite와 동일한 **camelCase**를 유지하려면 PostgreSQL에서 식별자를 따옴표로 생성해야 합니다. 예: `"imageUrl"`, `"assignedWorker"`, `"lastUpdated"`, `"isModified"`, `"sourceData"` 등.
- 실제 DDL은 기존 `datasets.db`의 `.schema`를 기준으로 작성하세요.

## 산출물 체크리스트

- [ ] `schema.sqlite.sql` / `migrations/schema.postgres.sql` (레포에 DDL 포함)
- [ ] 데이터 복사·검증: `npm run migrate:pg:*` + [db-migration-sequence.md](./db-migration-sequence.md)
- [ ] `DbClient` (또는 동등) + `DB_BACKEND` 분기
- [ ] 스테이징 회귀 결과(핵심 API 목록)
- [ ] 운영 `.env` 및 백업 런북

---
*플랜 작성일: 2026-03-24*
