# AWS 이전 — 독립 연락처·그룹 CRUD

- 2026-11-14 KST, `feat/aws-independence-20261109`, 운영 미적용.
- `/api/contacts`의 GET/POST/PATCH/DELETE를 AWS Better Auth 세션·`app_open_vote` 독립 PostgreSQL에 연결.
- 목록(연락처+그룹+소속) 조회는 `owner_id`로 제한, 회원마다 다른 데이터는 표시하지 않는다.
- 그룹 생성/수정, 단건·최대 500개 연락처 가져오기(기존 `workspace_import_contacts`·`workspace_import_contact_sheet` 재사용), 그룹 소속 변경, 삭제에 소유자 조건 적용.
- 연락처·그룹 삭제 시 소속 관계를 먼저 삭제하고 동일 DB 트랜잭션으로 해당 소유자 본인 데이터만 제거. SQL 값은 모두 바인드 파라미터로 전달하며 테이블/함수 이름은 서버 상수에서만 선택.
- AWS 모드에서 위 4개 메서드만 API 경계 허용, 기존 운영 Supabase 모드 보존.
- 로컬 Next.js + 격리 PostgreSQL17 통합시험에서 미로그인 401, 본인 그룹·연락처 저장/조회, 다른 계정의 그룹 배정 404, 다른 계정의 삭제가 본인 행에 영향 없음, 그룹 삭제 이후 소속 정리, 본인 삭제를 검증.
- `npm test`: 173/173, `npm run test:aws-election-api`, `npx tsc --noEmit`, `npm run lint`, `npm run build` 통과. **실 AWS PostgreSQL18.6과 실제 데이터 미확인.**
- API 표면에서 남은 레거시 경로는 별도로 차단/이전 필요. 운영 외부 연동·사용자·실문자·실메일·포인트·DB 변경 없음.
