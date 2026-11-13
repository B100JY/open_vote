# AWS 독립 이전 B단계 — 관리자 포인트 지급·차감의 원자성/중복 방지

- 날짜: 2026-11-13 2125 KST
- 브랜치: `feat/aws-independence-20261109`
- 범위: 로컬 코드/임시 PostgreSQL17. 운영 DB, Supabase, 외부 발송·결제, 배포, DNS 변경 없음.

## 왜 바꾸었나

기존 `POST /api/admin/credits/grant`는 관리자 인증 후 `adjust_credits` RPC 호출, 뒤이어 별도 감사 로그를 기록했다. 브라우저 재시도·연결 오류로 요청을 두 번 실행하면 충전도 두 번 반영될 수 있고, 원장과 감사 이벤트가 동일 트랜잭션이 아니었다.

## 구현 내용

1. 독립 **후속 마이그레이션** `db/aws-incremental/20261113_admin_credit_requests.sql`:
   - `app_open_vote.admin_credit_requests` 테이블의 `request_id` 기본키, 관리자 UUID, 대상 UUID, 요청 해시(SHA-256), 포인트 거래 UUID(UNIQUE FK), 결과 잔액 저장.
   - 공개/비인가 클라이언트 접근 불가; 앱 계정은 SELECT/INSERT만 부여하고 UPDATE/DELETE를 취소. `assert_permission_baseline()` 포함. 반복 실행 가능.
   - **운영 DB에 적용하지 않음**. AWS 독립 배포 전에 마이그레이션 계정으로 별도 검토/승인 후 적용 필요; 이 테이블 없이 AWS 지급 요청 시 API는 503 실패(기존 시스템으로 자동 폴백 금지).

2. `src/lib/aws/admin-credit-grant.ts`:
   - 관리자 인증/Origin 검사 후 요청 UUID(`Idempotency-Key`)를 필수로 검증. 이메일·금액(±1억 이내의 정수)·메모(500자 이내)를 정규화해 요청 해시 계산.
   - PostgreSQL 트랜잭션에서 요청 UUID advisory lock → 기존 처리 결과 조회 → 모아이투표 전용 회원/인증 확인(회원 및 독립 Better Auth user 양쪽 확인) → 지갑 행 잠금 → 금액/원장/감사/요청 기록을 한 번에 COMMIT.
   - **동일 UUID·동일 입력·동일 관리자는 기존 결과(`replayed: true`)만 반환**. UUID 재사용 시 다른 금액/대상/사유/관리자는 409 충돌. 신규 지급 원장을 추가하지 않음.
   - 잔액 초과 차감, 유효하지 않은 대상, 잔액 안전 정수 범위 초과 시 롤백. 감사 로그 저장 등 임의 실패 시 전부 롤백하고 503 반환해 동일 요청으로 재시도하도록 안내.
   - 기존 Supabase 운영 분기는 수정하지 않음.

3. `src/app/admin/credits/page.tsx`:
   - 클라이언트가 `crypto.randomUUID()`로 요청 ID를 만들고, 동일 폼 값 재전송이면 이전 ID 재사용.
   - `sessionStorage`에는 입력값의 SHA-256과 UUID만 저장(이메일·금액·메모 원문 미저장). 응답 유실·새로고침 이후 동일 탭 재시도에 사용하고 정상 처리 뒤 삭제.
   - 중복 확인 응답은 새 지급처럼 표시하지 않고 `이미 처리된 요청` 안내. AWS/레거시 화면 구조 유지.

4. `src/lib/aws/api-boundary.ts`: AWS 독립 모드에서 정확히 `POST /api/admin/credits/grant`만 허용 목록에 추가. 미이전 문자 발송/연동 API는 계속 503.

## 로컬 검증

- `npm run test:aws-election-api`: 임시 PG17 + 로컬 Next 서버/Better Auth 합성 서명쿠키에서 관리자 전용 권한, Origin/키 검증, 승인된 별도 회원에게 500P 지급, **동일 UUID 병렬 2요청을 한번만 원장 기록**, 동일 UUID의 변경 금액 409, 잔액 초과 차감 거부, 정상 -200P 차감, 다른 거래 이후 이전 요청 재시도시 원본 잔액 반환, 감사 로그 저장 강제 실패시 잔액/거래/요청 기록 모두 롤백, 장애 해제 뒤 동일 UUID 재시도 성공 **PASS**.
- 후속 SQL을 임시 DB에 두 번 적용하고, `open_vote_app`의 SELECT/INSERT 허용 및 UPDATE/DELETE 거부 확인.
- `npm test`: 168/168 PASS; `npx tsc --noEmit`, `npm run lint`, `npm run build` PASS.
- `npm run test:aws-auth-db`, `npm run test:aws-legacy-db`, `npm run test:audit-db`: 합성/격리 PG17 PASS.

## 범위·주의사항

- UUID는 **동일한 요청에 대한 재시도만** 중복 방지한다. 서로 다른 UUID로 의도적으로 같은 금액을 지급하면 별도 거래로 처리된다. 운영상 입금번호·정산 근거 대조는 별도로 필요하다.
- 브라우저 세션 저장소를 삭제하거나 다른 기기에서 다시 제출하는 경우에는 UUID 보존이 보장되지 않는다. 서버 외부 결제 원장의 전역 중복 탐지는 향후 은행/결제사 참조번호를 받아 명시적으로 구현해야 한다.
- 실제 운영 DB의 migration/역할 권한, 운영 PostgreSQL18.6, 실결제·실로그인·모바일 브라우저는 미검증. 운영 AWS 전환 플래그는 비활성 유지.
- 다음 단계: 문자 발송 outbox·실패 정산/환불의 멱등 흐름; 외부 결제/입금 참조 중복 검증; 독립 SES 이메일/잔여 API·SSR, PG18.6 및 전체 데이터 이관 대조. 운영 전환은 사용자 별도 승인 후.
