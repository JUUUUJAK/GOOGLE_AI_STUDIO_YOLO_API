# YOLO API Studio

레거시 `GOOGLE_AI_STUDIO_YOLO`의 Vite 내장 `/api`를 **이 폴더만**으로 실행하는 Fastify 서버입니다.  
원본 레포는 수정하지 않아도 됩니다.

---

## 폴더 통째로 옮겨서 바로 실행

1. **전체 폴더**(`YOLO_API_STUDIO`)를 USB·다른 PC·서버 등 원하는 위치로 복사합니다.
2. 그 위치에서 터미널을 열고:
   ```bash
   npm install
   ```
   - **OS를 바꾼 경우**(예: Windows → Linux) 반드시 새 환경에서 다시 `npm install` 하세요. `better-sqlite3`, `sharp`는 네이티브 모듈이라 재빌드됩니다.
3. 환경 파일(선택이지만 권장):
   ```bash
   copy .env.example .env
   ```
   Linux/macOS: `cp .env.example .env`  
   `.env`에서 `DATASETS_ROOT`, `DB_PATH`만 맞추면 됩니다. 안 만들면 **기본값** `./data/datasets`, `./data/datasets.db`(프로젝트 루트 기준)를 사용합니다.
4. **데이터**를 둡니다(둘 중 하나):
   - `data/datasets/` 에 이미지·작업자 폴더, `data/datasets.db` 에 SQLite 복사  
   - 또는 `.env`에 기존 레거시 경로를 절대 경로로 지정
5. 실행:
   ```bash
   npm run dev
   ```
   프로덕션 빌드:
   ```bash
   npm run build
   npm start
   ```

**요구 사항:** Node.js **18.18+** (권장 20 LTS)

**동작 확인**

- [http://127.0.0.1:3001/health](http://127.0.0.1:3001/health)
- [http://127.0.0.1:3001/api/v1/info](http://127.0.0.1:3001/api/v1/info) — `datasetsRoot`, `dbPath`, `projectRoot` 확인

`datasets.db`가 없으면 DB를 여는 API는 실패합니다. 파일을 배치한 뒤 다시 호출하세요.

### 로그인 `users.json`

`POST /api/login`은 다음 경로 중 **존재하는 첫 번째** `users.json`을 읽습니다.

1. `{PROJECT_ROOT}/users.json`  
2. **API 프로세스 cwd**의 `users.json` (보통 `YOLO_API_STUDIO` 폴더에서 실행 시 그 안의 파일)  
3. `{PROJECT_ROOT}/../users.json` (예: `PROJECT_ROOT`가 `.../data`일 때 상위의 `users.json`)

`accountType`은 응답 시 `ADMIN` / `WORKER`로 정규화됩니다.  
레거시 UI와 동일한 계정을 쓰려면 `GOOGLE_AI_STUDIO_YOLO`의 `users.json`을 위 경로 중 하나에 두거나, `PROJECT_ROOT`를 UI 레포 루트로 지정하세요.

---

## 경로 규칙 (요약)

| 변수 | 기본값 | 설명 |
|------|--------|------|
| `PORT` | `3001` | HTTP 포트 |
| `DATASETS_ROOT` | `<폴더>/data/datasets` | 정적 `/datasets/*`, 폴더 동기화 등 |
| `DB_PATH` | `<폴더>/data/datasets.db` | SQLite |
| `PROJECT_ROOT` | `DATASETS_ROOT`가 `.../datasets`면 그 **부모**, 아니면 `process.cwd()` | `POST /api/save`, 라벨, `users.json`, `VLM/tasks.db` 등 |

모든 기본 경로는 **`npm run dev` / `npm start` 실행 시 현재 작업 디렉터리(cwd)** 기준입니다. 반드시 `YOLO_API_STUDIO` 루트에서 실행하세요.

---

## 레거시 UI와 붙이기

Vite 쪽에서 `/api`를 이 서버로 프록시하고, `vite.config.ts`의 `/api` 미들웨어는 단계적으로 끄면 됩니다. 자세한 목록은 `docs/VITE_API_INVENTORY.md` 참고.

---

## API 요약 (레거시 호환 위주)

- **데이터:** `GET /api/datasets`, `GET /api/task?id=`
- **쓰기:** `POST /api/metadata`, `POST /api/task-commit`, `POST /api/save`, `POST /api/upload-image` 등
- **폴더·동기화:** `folder-metadata`, `assign-worker`, `sync`, `sync/delta`
- **로그·분석·스케줄:** `logs`, `analytics/*`, `schedule/board`
- **휴가·이슈:** `vacations`, `issues*`
- **정적:** `GET /datasets/*`
- **프로젝트·그룹:** `projects/overview`, **`projects/detail`**, `projects/map`, `groups`, `archive`/`restore`, **`GET /metrics`**
- **플러그인·VLM:** `/api/plugins/*`, 분류 export, VLM import/export/assign/migrate
- **이미지:** `POST /api/convert-folder` (webp, sharp)

---

## PostgreSQL로 DB 이전할 때

**작업 폴더는 항상 이 레포 루트**(`package.json`이 있는 `YOLO_API_STUDIO`)입니다.  
`migrations/schema.postgres.sql`(스키마)와 `scripts/sqlite-to-pg-migrate.ts`(데이터 복사)는 이 루트 기준 상대 경로이며, `npm run migrate:pg:*` 도 여기서만 실행합니다.

- **전체 순서·명령 표:** [docs/db-migration-sequence.md](docs/db-migration-sequence.md)
- **DDL 폴더 안내:** [migrations/README.md](migrations/README.md)

---

## 문서

- [docs/VITE_API_INVENTORY.md](docs/VITE_API_INVENTORY.md) — 레거시 `/api` 목록
- [docs/STORAGE_SPEC.md](docs/STORAGE_SPEC.md) — 저장소·ID 관례
- [docs/COPY_CHECKLIST.md](docs/COPY_CHECKLIST.md) — 데이터 복사 체크리스트

---

## Git에 넣지 않는 것

`.gitignore`에 `node_modules`, `dist`, `.env`, 실제 `data/datasets/**`, `data/*.db` 등이 있습니다.  
**배포 시**는 폴더째 압축하거나, 저장소 + `npm install` + `data/` 복사 방식 중 선택하면 됩니다.
