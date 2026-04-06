# 읽기 레플리카 / 읽기 전용 DB 경로 운영

## 환경 변수

- `DB_PATH`: 쓰기·동기화에 사용하는 SQLite 파일(또는 향후 PG write DSN).
- `DB_READ_PATH`(선택): **조회** 전용으로 열 파일 경로. 비우면 `DB_PATH`와 동일 파일을 **readonly 연결**로 한 번 더 엽니다.

## 의미 있는 분리

- `DB_READ_PATH`가 `DB_PATH`와 **동일 경로**이면, 프로세스 내에서 연결만 둘로 나뉠 뿐 디스크·락 경합 완화 효과는 제한적입니다.
- **스냅샷 복사본**을 주기적으로 두고 `DB_READ_PATH`를 그 파일로 지정하면, 읽기 부하를 다른 디스크/노드로 분산할 수 있습니다(복제 지연 허용 시).

## 기동 로그

- 서버 기동 시 `DB_READ_PATH`가 설정되어 있고 `DB_PATH`와 같으면 **경고 로그**를 남깁니다.
- 다른 경로면 `readDbPath` / `writeDbPath`를 info로 출력합니다.

## PostgreSQL 전환 시

- 읽기 인스턴스(또는 `default_transaction_read_only=on` 세션)에 조회 라우트만 연결하는 패턴으로 동일 개념을 이식합니다. 상세는 [postgresql-migration.md](./postgresql-migration.md).

---
*2026-03-03*
