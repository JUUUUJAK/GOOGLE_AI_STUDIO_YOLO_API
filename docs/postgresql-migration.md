# SQLite → PostgreSQL 마이그레이션 (가이드)

전체 전환은 **별도 릴리스·스테이징 검증** 단위로 진행합니다. 이 문서는 범위와 권장 순서만 정리합니다.

**실행 단계별 플랜(인벤토리·SQL 이식·데이터·스위치):** [postgresql-migration-plan.md](./postgresql-migration-plan.md)

**SQLite 파일 → PostgreSQL 실행 순서(명령어):** [db-migration-sequence.md](./db-migration-sequence.md)

## 전제

- 현재 스키마는 `better-sqlite3` + 동적 마이그레이션(런타임 `CREATE TABLE IF NOT EXISTS`)에 가깝습니다.
- `tasks` / `vlm_tasks` 및 동기화·매핑·로그 라우트가 동일 DB를 공유합니다.

## 권장 단계

1. **스키마 덤프**: 운영 `datasets.db`에서 `sqlite3 .schema` 또는 메타 테이블 목록을 확보하고, PostgreSQL용 DDL 초안을 작성합니다.
2. **타입 매핑**: `INTEGER`/`TEXT`/`REAL`, `BOOLEAN`(SQLite 0/1) → PG `boolean`/`int`/`text` 정리.
3. **데이터 이전**: 소규모는 CSV/pgloader; 대용량은 배치 INSERT + 무결성 검증.
4. **애플리케이션**: `getReadDb`/`getWriteDb`를 PG 풀(`pg` 등)로 교체하거나, 어댑터 레이어를 두고 라우트는 SQL만 이식합니다.
5. **스테이징**: 읽기 전용 트래픽으로 집계·목록 API(`/api/datasets`, `/api/datasets/folder-metrics` 등) 회귀 후 쓰기 경로 전환.

## 스텁

- SQL 덤프 자동 생성 스크립트는 DB 버전·로컬 확장에 따라 달라져 레포에 고정 파일로 두지 않습니다. 위 1단계 산출물을 소스로 삼으세요.

---
*2026-03-03*
