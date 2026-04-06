# 프로젝트·폴더 맵 PG 정규화 — 운영자 절차

이 문서는 코드에 반영된 **1차 구현**(마이그레이션 SQL, 시드/백필 스크립트, `POST /api/sync?full=1&excludeArchived=1`, `POST /api/projects/map` PG 이중 기록)을 기준으로, **직접 수행해야 하는 작업**을 정리합니다.

## 1. 한 번만: PostgreSQL에 DDL 적용

저장소 루트 `YOLO_API_STUDIO`에서:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/002_dataset_projects_normalize.postgres.sql
```

- `schema.postgres.sql`는 **이미 적용된 상태**여야 합니다 (`tasks` 테이블 존재).
- 적용 후 `\d dataset_projects`, `\d folder_project_map`, `\d+ tasks` 로 `project_id` 컬럼을 확인합니다.

## 2. 한 번(또는 JSON을 대량 수정한 뒤): JSON → PG 시드

`datasets` 루트에 `_projects.json`, `_project_map.json`이 있어야 합니다.

```bash
cd YOLO_API_STUDIO
set DATABASE_URL=postgresql://...
set DATASETS_ROOT=C:\path\to\datasets
npm run seed:pg:projects
```

- **의미:** JSON 내용을 `dataset_projects`, `folder_project_map`에 upsert합니다.
- PG 맵이 **비어 있으면** `excludeArchived` 동기화는 JSON 폴더 목록으로 폴백합니다. 운영에서 PG를 기준으로 쓰려면 시드를 맞춰 두는 것이 좋습니다.

## 3. 선택: `tasks.project_id` 백필

`tasks.folder`가 `folder_project_map.folder`와 **문자열이 정확히 같을 때만** `project_id`가 채워집니다 (`worker/하위폴더` 등 불일치는 수동 정리 필요).

```bash
npm run backfill:pg:task-project-id
```

## 4. 일상: 아카이브 제외 “전체에 가까운” 동기화

기존 `full=1`은 디스크 전체 스캔입니다. **활성 프로젝트에 매핑된 폴더만** 스캔하려면:

```http
POST /api/sync?full=1&excludeArchived=1
```

- 비동기 job이 시작되며, `GET /api/sync/job/:jobId`로 상태를 확인합니다.
- **전제:** (권장) `folder_project_map`에 행이 있고, 디스크에 해당 상대 경로가 존재해야 합니다. 없으면 job이 에러로 끝날 수 있습니다.

## 5. UI에서 프로젝트 맵을 바꿀 때

`POST /api/projects/map`은 기존처럼 **JSON을 갱신**하고, **PG 백엔드**이며 `002` 테이블이 있으면 **동시에 PG**도 갱신합니다. 새 `projectId`는 JSON에 프로젝트가 있어야 하며, 그때 `dataset_projects`에 upsert됩니다.

**추가 동작 (PG):** 맵을 넣거나 뺀 뒤, 해당 폴더 **접두와 일치하는** `tasks`(native-yolo)에 **`project_id`를 전파**하거나(맵 삭제 시 NULL) 합니다.

## 5b. 한 번에 등록 + 동기화: `POST /api/datasets/adopt`

본문 JSON 예:

```json
{
  "paths": ["worker1/배치01", "작업폴더A"],
  "projectId": "프로젝트-id",
  "assignedWorker": "작업자이름"
}
```

- `paths`: `datasets` 기준 **상대 경로**(디스크에 실제 존재하는 것만 처리).
- `_project_map.json` + (PG면) `folder_project_map` 갱신, **`tasks.project_id` 전파**, 선택 시 **해당 서브트리 native task에 `assignedWorker`** + `folder_metadata` 반영.
- 이어서 **선택 폴더 스캔**(`syncFilesToDb` / `syncFilesToDbPg`)으로 `tasks` 적재·갱신.
- `assignedWorker` 생략·`Unassigned`·빈 문자열이면 배정 단계는 건너뜀.

## 5c. 동기화 시 `project_id`

PG에 `folder_project_map`이 있으면 **스캔 upsert 시** 각 task의 `folder`에 맞는 **가장 긴 접두 매칭**으로 `project_id`를 넣습니다(마이그레이션·컬럼 없으면 기존과 동일 동작).

## 6. 아직 자동화되지 않은 부분 (직접 또는 후속 작업)

| 항목 | 설명 |
|------|------|
| `POST /api/projects`·아카이브/복원 | 현재는 **JSON만** 갱신. PG `dataset_projects`를 항상 맞추려면 동일 라우트에 PG upsert를 추가하는 후속이 필요합니다. |
| **완료된 파일만 별도 경로로 이동** | **미구현**. 이동 시 `imageUrl`/task `id` 정책과 로그·이슈 참조를 함께 설계해야 함. |
| 부분 동기화 시 사라진 폴더 prune | **미구현**입니다. |
| 프론트의 Vite 내장 SQLite 제거 | **미구현**입니다. API만 쓰도록 배포·설정은 별도입니다. |
| `buildProjectOverviewPg` 등이 JSON만 읽는 경로 | overview/상세는 여전히 **파일 store** 기준일 수 있으므로, “DB만 진실”로 통일하려면 해당 빌더를 PG 조회로 바꾸는 작업이 필요합니다. |

## 7. 장애 시 확인 순서

1. `002` 마이그레이션 적용 여부  
2. `npm run seed:pg:projects` 최신 여부  
3. `excludeArchived` 실패 시: 활성 맵 폴더가 디스크에 실제로 있는지(워커 하위 경로 포함)  
4. `POST /api/projects/map` FK 오류 시: 해당 `projectId`가 `_projects.json`에 존재하는지  
