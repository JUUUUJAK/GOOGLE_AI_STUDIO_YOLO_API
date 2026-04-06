YOLO_API_STUDIO 포터블 데이터 위치
================================

기본 설정( .env 없음 ):
  - DB:        data/datasets.db
  - 이미지 등: data/datasets/

레거시 GOOGLE_AI_STUDIO_YOLO 에서 가져올 때:
  - datasets 폴더 -> data/datasets/
  - datasets.db   -> data/datasets.db

다른 경로에 두려면 프로젝트 루트에 .env 를 만들고
  DATASETS_ROOT=...
  DB_PATH=...
 를 지정하세요. (.env.example 참고)
