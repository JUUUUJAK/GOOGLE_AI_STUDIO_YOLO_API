# 레거시 → YOLO_API_STUDIO 복사 체크리스트

원본: `C:\GOOGLE_AI_STUDIO_YOLO` (경로는 환경에 맞게)

- [ ] `datasets/` → `YOLO_API_STUDIO/data/datasets/` (용량 주의, 샘플만도 가능)
- [ ] `datasets.db` → `YOLO_API_STUDIO/data/datasets.db` (스테이징용 복사본 권장)
- [ ] (선택) `users.json` → `data/users.json`
- [ ] (선택) `datasets/_projects.json`, `_project_map.json`, `_worker_folder_map.json` → `data/`

`.env` 에 `DATASETS_ROOT` / `DB_PATH` 로 원본 경로를 직접 가리킬 수도 있음 (복사 없이). 이 경우 원본 파일 잠금·손상에 주의.

**복사하지 않는 것:** `node_modules`, `vite.config.ts`, `App.tsx`, 대부분의 `components/` — UI는 레거시와 별도로 두거나 추후 이 레포에 새로 만듦.
