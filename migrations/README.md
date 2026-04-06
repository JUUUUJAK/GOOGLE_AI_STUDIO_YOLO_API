# migrations/

이 폴더는 **PostgreSQL용 DDL**만 둡니다.

| 파일 | 용도 |
|------|------|
| `schema.postgres.sql` | 앱이 기대하는 테이블·인덱스 생성 (`tasks`, `logs`, `vlm_*` 등) |

**실행 위치:** 레포 루트 `YOLO_API_STUDIO`( `package.json` 있는 폴더).  
**실행 순서·명령어 전체:** 상위 문서 [docs/db-migration-sequence.md](../docs/db-migration-sequence.md) 를 본다.

요약:

- 스키마 적용: 루트에서 `npm run migrate:pg:schema` 또는 `psql ... -f migrations/schema.postgres.sql`
- 데이터 복사: 루트에서 `npm run migrate:pg:data` (내부적으로 `scripts/sqlite-to-pg-migrate.ts` 사용)
