# 스토리지·ID 정책 (레거시 기준 초안)

레거시 `vite.config.ts` + `datasets.db` 스키마를 기준으로 API 분리 시 계약을 맞추기 위한 메모.

## 경로 (환경변수)

| 변수 | 의미 | 기본 (YOLO_API_STUDIO) |
|------|------|-------------------------|
| `DATASETS_ROOT` | 이미지·라벨·JSON 등 데이터 루트 | `data/datasets` |
| `DB_PATH` | SQLite 파일 | `data/datasets.db` |

운영 복사 없이 테스트하려면 `.env`에 레거시 절대 경로를 넣을 수 있음 (파일 잠금 주의).

## SQLite — 주요 테이블 (이름만)

- **`tasks`** — YOLO·분류 등 일반 작업 (`sourceType`, `sourceRefId`, `sourceFile`, `sourceData` JSON)
- **`vlm_tasks`** — VLM 검수 작업 (컬럼 세트는 `tasks`와 유사하게 사용)
- **`logs`**, **`vlm_logs`** — 작업 로그 (분석·대시보드에서 UNION)
- **`task_issues`** — 이슈/검수 플로우
- 기타 마이그레이션용 임시 테이블은 `sqlite_master`로 확인

**Task ID 관례 (코드 기준):**

- 네이티브 YOLO: 보통 폴더/파일 기반 문자열 ID
- VLM: `vlm:` 접두 등 — `datasets` API에서 `tasks` ∪ `vlm_tasks` 병합

## 파일 시스템

- **`datasets/images/`** 등 — 이미지 경로는 DB의 `imageUrl` / 폴더명과 연동
- **`datasets/labels/`** — YOLO `.txt` 라벨 (`/api/label`, `/api/label-files`)
- **`datasets/_projects.json`**, **`_project_map.json`**, **`_worker_folder_map.json`** — 프로젝트·폴더 매핑 (API에서 읽기/쓰기)
- **`datasets/classification_export/`** — 분류보내기 출력

## API v1 네이밍 (신규 서버)

- 레거시와 동시에 둘 경우: 경로를 `/api/v1/...`로 새로 정의하고, 나중에 클라이언트가 `VITE_API_URL`로 전환
- 1:1 포팅 시에는 기존 `/api/...` 유지 여부를 배포 단에서 프록시로 결정
