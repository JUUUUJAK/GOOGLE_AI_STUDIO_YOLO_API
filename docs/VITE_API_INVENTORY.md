# 레거시 Vite 미들웨어 `/api` 인벤토리

**소스:** [`GOOGLE_AI_STUDIO_YOLO/vite.config.ts`](../../GOOGLE_AI_STUDIO_YOLO/vite.config.ts) (`fileSystemMiddleware` 내부)  
**목적:** `YOLO_API_STUDIO`로 엔드포인트를 옮길 때 체크리스트로 사용. 메서드·쿼리는 구현부를 따라가며 보완.

## 분류보내기 (미들웨어 최상단, GET 전용)

| 경로 | 메서드 | 비고 |
|------|--------|------|
| `/api/plugins/classification/export` | GET | `projectId`, `format=json\|csv` |
| `/api/export/classification` | GET | 동일 별칭 |

## 플러그인 / VLM

| 접두 | 메서드 | 비고 |
|------|--------|------|
| `/api/plugins` | GET | 목록 |
| `/api/plugins/vlm/dry-run` | GET | |
| `/api/plugins/vlm/import-json/files` | GET | |
| `/api/plugins/vlm/export-json/files` | GET | |
| `/api/plugins/vlm/assign/source-files` | GET | |
| `/api/plugins/vlm/import-json` | POST, DELETE | |
| `/api/plugins/vlm/assign` | POST | |
| `/api/plugins/vlm/unassign` | POST | |
| `/api/plugins/vlm/export-json` | POST | |
| `/api/plugins/vlm/migrate` | POST | |

## 작업·데이터셋·라벨·파일

| 접두 | 메서드 | 비고 |
|------|--------|------|
| `/api/datasets` | GET | `ids`, `limit`, `offset`, `lastUpdated`, `lastId`, `worker`, `folder`, `sort`(updated\|name\|id) |
| `/api/datasets/count` | GET | `folder`, `worker` — 건수만 |
| `/api/datasets/folder-metrics` | GET | `folder`, `worker`(선택) — 폴더별 상태·수정 건수 집계 |
| `/api/task` | GET | `id` |
| `/api/metadata` | POST | |
| `/api/folder-metadata` | GET/POST 등 | 경로 세부는 구현 참고 |
| `/api/label-files` | GET | |
| `/api/label` | GET | `path` |
| `/api/assign-worker` | POST | |
| `/api/task-commit` | POST | |
| `/api/save` | POST | 파일 쓰기 |
| `/api/upload-image` | POST | |

## 사용자·이슈·휴가·일정

| 접두 | 메서드 | 비고 |
|------|--------|------|
| `/api/users` | GET/POST 등 | |
| `/api/login` | POST | |
| `/api/issues/resolve` | POST | |
| `/api/issues/count` | GET | |
| `/api/issues` | GET/POST 등 | |
| `/api/vacations` | GET/POST 등 | |
| `/api/schedule/board` | GET | |

## 프로젝트·맵·그룹

| 접두 | 메서드 | 비고 |
|------|--------|------|
| `/api/projects/detail` | GET | |
| `/api/projects/overview` | GET | |
| `/api/projects/archive` | POST | |
| `/api/projects/restore` | POST | |
| `/api/projects/map` | GET/POST 등 | |
| `/api/worker-folder-map` | GET/POST 등 | |
| `/api/projects` | GET/POST 등 | CRUD |
| `/api/groups` | GET/POST 등 | |

## 동기화·로그·분석

| 접두 | 메서드 | 비고 |
|------|--------|------|
| `/api/sync` | POST | `?full=1` 전체 스캔 |
| `/api/sync/delta` | GET | |
| `/api/logs` | GET/POST 등 | |
| `/api/analytics/daily` | GET | |
| `/api/analytics/range` | GET | |
| `/api/analytics/summary` | GET | |

## 기타

| 접두 | 메서드 | 비고 |
|------|--------|------|
| `/api/convert-folder` | POST | |

---

**정적 파일:** 이미지 등은 `datasets/` 트리와 별도 미들웨어로 서빙되는 경로가 있을 수 있음 — 본 문서는 `/api` 접두만 정리.

**마이그레이션 순서 제안:** 읽기 전용 조회(`GET /api/datasets`, `GET /api/task`, `GET /api/projects/*`) → 쓰기·동기화 → VLM/플러그인 대용량 작업.

**YOLO_API_STUDIO 구현 상태 (이 레포):**

- `GET /api/datasets`, `GET /api/task` — `src/routes/datasetsAndTask.ts`
- `POST /api/metadata`, `POST /api/task-commit`, `POST /api/save` — `src/routes/taskWriteRoutes.ts`, 메타 갱신 `src/lib/taskMetadataUpdate.ts`
- `GET/POST /api/folder-metadata`, `POST /api/assign-worker`, `POST /api/sync`, `GET /api/sync/delta` — `src/routes/syncFolderAssignRoutes.ts`, `src/lib/syncFilesToDb.ts`, `src/lib/legacyMaps.ts`
- `GET /api/label`, `GET /api/label-files`, `GET/POST /api/users`, `POST /api/login` — `src/routes/labelUsersAuthRoutes.ts`
- `GET/POST /api/logs`, `GET /api/analytics/*`, `GET /api/schedule/board` — `src/routes/logsAnalyticsScheduleRoutes.ts`, `src/lib/analyticsRange.ts`
- `GET/POST/DELETE /api/vacations`, 이슈 API — `src/routes/vacationsIssuesRoutes.ts`
- 정적 `/datasets/*` — `src/index.ts` + `@fastify/static`
- `GET /api/projects/overview`, CRUD·map·worker-folder-map·archive·restore, `GET/POST /api/groups` — `src/routes/projectsAndGroupsRoutes.ts`, `src/lib/buildProjectOverview.ts`, `src/lib/datasetsStore.ts`
- **미구현:** `GET /api/projects/detail` (501 스텁), `POST /api/convert-folder`, 대부분 `/api/plugins/*`
- `GET/POST /api/logs`, `GET /api/analytics/*`, `GET /api/schedule/board` — `src/routes/logsAnalyticsScheduleRoutes.ts`, `src/lib/analyticsRange.ts`
- `GET/POST/DELETE /api/vacations`, `GET/POST /api/issues`, `GET /api/issues/count`, `POST /api/issues/resolve` — `src/routes/vacationsIssuesRoutes.ts`
- 정적 `GET /datasets/*` — `src/index.ts` (`@fastify/static`)
- `GET`/`POST /api/folder-metadata`, `POST /api/assign-worker`, `POST /api/sync`, `GET /api/sync/delta` — `src/routes/syncFolderAssignRoutes.ts`, 스캔 로직 `src/lib/syncFilesToDb.ts` + 맵 헬퍼 `src/lib/legacyMaps.ts`
