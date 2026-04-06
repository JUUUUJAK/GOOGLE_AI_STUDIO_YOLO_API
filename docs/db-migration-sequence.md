# SQLite → PostgreSQL 이전 — 작업 위치·파일·명령 (한 장 요약)

## 1. 어디서 실행하나 (가장 중요)

**모든 명령은 `YOLO_API_STUDIO` 레포의 루트 폴더에서만 실행합니다.**

- 이 폴더에 `package.json`이 있어야 합니다.
- Windows 예: `C:\YOLO_API_STUDIO`
- 다른 경로에 복사해 두었다면 **그 복사본의 루트**로 이동합니다.

```powershell
cd C:\YOLO_API_STUDIO
```

`GOOGLE_AI_STUDIO_YOLO`(UI 레포) 루트가 아닙니다. **API 전용 폴더**입니다.

---

## 2. 관련 파일이 물리적으로 어디 있나 (루트 기준)

| 역할 | 상대 경로 | 설명 |
|------|-----------|------|
| PostgreSQL DDL (테이블·인덱스 생성) | `migrations/schema.postgres.sql` | `psql -f` 또는 스키마 전용 npm 스크립트가 읽음 |
| SQLite → PG 데이터 복사 스크립트 | `scripts/sqlite-to-pg-migrate.ts` | 직접 실행 시 `npx tsx scripts/...` |
| 이 문서 | `docs/db-migration-sequence.md` | 순서·트러블슈팅 |
| 환경 변수 예시 | `.env.example` | `DATABASE_URL`, `SQLITE_PATH`, `DB_BACKEND` 등 |

`schema.postgres.sql`과 `sqlite-to-pg-migrate.ts`는 **서로 짝**입니다:  
먼저 스키마로 빈 테이블을 만들고, 스크립트가 SQLite 파일에서 행을 채웁니다.

---

## 3. 어떤 명령을 쓰나 (항상 루트에서)

아래는 **현재 디렉터리가 `YOLO_API_STUDIO` 루트**라고 가정합니다.  
먼저 `.env`에 `DATABASE_URL`을 넣고, SQLite 원본 경로는 `SQLITE_PATH` 또는 기본 `./data/datasets.db`를 씁니다.

| 목적 | 명령 |
|------|------|
| 의존성 설치(최초 1회) | `npm install` |
| PG에 **스키마만** 적용 (psql 없을 때) | `npm run migrate:pg:schema` |
| 스키마는 이미 있고 **데이터만** SQLite에서 복사 | `npm run migrate:pg:data` |
| 스키마 적용 + PG 테이블 비우기 + 데이터 다시 넣기 (덮어쓰기) | `npm run migrate:pg:refresh` |

`package.json`의 `scripts`가 위 명령을 `tsx scripts/sqlite-to-pg-migrate.ts`에 옵션을 붙여 호출합니다.

**psql이 설치된 경우** 스키마만 수동으로 넣을 때(오류 메시지가 보기 좋음):

```powershell
cd C:\YOLO_API_STUDIO
$env:DATABASE_URL = "postgresql://user:pass@127.0.0.1:5432/mydb"
psql $env:DATABASE_URL -v ON_ERROR_STOP=1 -f migrations/schema.postgres.sql
```

**스크립트만 직접 돌릴 때** (루트에서):

```powershell
cd C:\YOLO_API_STUDIO
npx tsx scripts/sqlite-to-pg-migrate.ts --sqlite=D:\backup\datasets.db
```

(`DATABASE_URL`은 `.env` 또는 환경변수에 필요합니다.)

---

## 4. 권장 순서 (처음 한 번)

1. `cd` 로 **YOLO_API_STUDIO 루트** 이동  
2. `copy .env.example .env` 후 `DATABASE_URL`, 필요 시 `SQLITE_PATH` 수정  
3. `npm install`  
4. `npm run migrate:pg:schema` **또는** `psql ... -f migrations/schema.postgres.sql`  
5. `npm run migrate:pg:data`  
6. `.env`에 `DB_BACKEND=postgres` 추가 후 `npm run dev`  
7. `http://127.0.0.1:3001/api/v1/db/stats` 로 행 수 확인  

덮어쓰기가 필요하면 4~5 대신 **`npm run migrate:pg:refresh`** 한 번으로 4+TRUNCATE+5에 해당합니다.

---

## 5. 사전 준비 (PostgreSQL 쪽)

- PG 서버에 DB·유저 생성(pgAdmin 등).  
- `.env`의 `DATABASE_URL` 형식: `postgresql://USER:PASSWORD@HOST:5432/DBNAME`  
- (선택) 읽기 전용: `DATABASE_READ_URL`

---

## 6. 검증·운영

- 검증: `GET /api/v1/db/stats` (`DB_BACKEND=postgres` 로 서버 기동 후)  
- 운영: `.env`에 `DB_BACKEND=postgres`, `DATASETS_ROOT`는 기존과 동일하게 이미지·JSON 경로 유지  

---

## 7. 문제 시

- **`tasks` UNIQUE (`imageUrl`)** — SQLite에 동일 `imageUrl` 중복이 있으면 INSERT 실패. 중복 정리 후 재실행.  
- **SQLite `SQLITE_CORRUPT` / `vlm_tasks` invalid rootpage** — 해당 SQLite 파일 손상. 다른 백업 파일로 `SQLITE_PATH` 변경 또는 `vlm_tasks` 복구 후 재시도.  
- **스키마 오류** — `psql -f migrations/schema.postgres.sql`로 전문 확인 권장.  

---

## 8. 더 읽을 곳

- [postgresql-migration-plan.md](./postgresql-migration-plan.md) — 전체 전환 플랜  
- [postgresql-migration.md](./postgresql-migration.md) — 개요·링크  
