# 모아이투표 AWS B단계 — 문자 링크/코드 기표·개표·회원 목록

- 날짜: 2026-11-12 (Asia/Seoul)
- 작업 브랜치: `feat/aws-independence-20261109`
- 전제: 개발 브랜치에서만 진행. 실계정·실선거·실문자·운영 DB·AWS/Vercel/DNS/공유 Supabase 변경 금지.

## 이번 구현 내용

1. 사용자 승인으로 기존 미커밋 선거 CRUD·명부·상태/라이프사이클·통합시험 작업 12개 파일을 확인해 **`6909ac1`** 로 로컬 커밋. 165 단위시험 및 AWS 선거 API 통합시험/TypeScript/lint/build 통과.
2. `GET/POST /api/vote/link`, `POST /api/vote/code/status`, `POST /api/vote/code`: AWS 모드에서 원래의 `cast_link_ballot`·`cast_code_ballot` PostgreSQL 함수와 토큰/코드 해시 조회 사용. 레거시 Supabase 경로는 변경 없이 유지.
   - 입력 token 원문/PII를 결과·서버 로그에 기록하지 않고 해시로만 상태 조회.
   - 기표는 원본 DB 함수 내부에서 명부행 잠금·중복투표·선거기간·규칙·영수증 검증을 원자적으로 처리. 후보별 실시간 집계나 유권자-투표지 연결 값 추가 금지.
   - 비공개 선거 열람 쿠키를 기존 서명 체계로 발급. 코드 실패 응답에서 미등록·중복투표 구별 정보 비노출.
   - AWS 모드에서 기존 Supabase 기반 `scheduleNotifications()`를 실행하지 않음(새 AWS 알림 워커 아직 미구현).
3. `src/lib/aws/rate-limit-store.ts`: 독립 `app_open_vote.rate_limits`에 실패 횟수 기록. 한 IP/endpoint 동시 접근 시 PostgreSQL transaction advisory lock을 사용, 기존 5회/15분 제한을 유지. AWS DB 오류 시 허용으로 폴백하지 않으며 구 모드는 기존 rate-limit 구현 유지.
4. `GET /api/elections/[id]/results`, `GET /api/elections/[id]/ledger`: `closed` 이전에는 어떤 관리자/유권자에게도 득표 내용·공개 원장을 반환하지 않음. 종료 후 기존 DB 집계/해시순 공개원장 SQL 함수만 호출. 비공개 설명은 열람 권한이 없으면 필터링, 설정 불일치에는 503.
5. `GET /api/admin/members`: 독립 Better Auth 세션의 `admin` 권한을 검증하고 `app_open_vote.members`에서 최대 200명만 조회. 기존 응답 키 유지, auth_user_id·Google sub·비밀번호·토큰 미노출. 레거시 경로 유지.

## 로컬 시험 결과

- `npm run test:aws-election-api`: 독립 임시 PG17 + 실제 로컬 Next 서버 + 합성 Better Auth 서명쿠키로 **성공**.
  - AWS 선거 생성/명부/권한/상태 변경, SMS 링크 조회·기표, 코드 조회·기표, 중복투표 실패, 5회 코드 오류/15분 차단, 제한 선거 열람, 관리자 회원목록 조회 권한, 활성 선거의 결과/원장 비공개, 종료 후 집계/원장 공개.
  - 기표 직전·직후 명부 `created_at`/`updated_at` 동일 확인. 투표지에 명부 ID가 섞여 공개되지 않는지 검사. 조합원·문자번호는 합성값만 사용.
- `npm test`: **165/165** 통과.
- `npx tsc --noEmit`, `npm run lint`, `npm run build` 통과.
- `npm run test:aws-auth-db`, `npm run test:aws-legacy-db`, `npm run test:audit-db` 통과(이전 코드로 생성한 모든 격리 DB 시나리오 포함).
- 실제 실명·실결제·운영 서비스에 데이터 쓰기 또는 문자발송을 하지 않음.

## 아직 해결되지 않은 전환 차단 항목

1. `/api/vote`의 이메일/회원 세션 기반 기표는 기존 Supabase 인증에 의존. 독립 유권자 로그인·자격 검증/SES 이메일 처리 필요. AWS 모드에선 여전히 유권자 로그인 경로가 정상 완성되지 않음.
2. 감사 버전 1 선거: `audit_ballot_guard`는 `moai.commitment`가 없는 기표를 원자적으로 거부한다. **새 라우트에서는 감사 commitment·OTP·서명·원장 추가 처리를 아직 이관하지 않았음**. 이 상태로 AWS 모드를 켜면 감사 선거 참여가 실패할 수 있다. 투표 감사 트리거의 우회나 비밀투표 완화 금지.
3. `/api/admin/credits/grant`·회원 권한 변경·SMS 예약/재발송/초대·유권자 코드 재발급·일반 관리 API 다수가 Supabase 의존. 유료 포인트/문자 함수·환불·재시도 멱등성·실 provider 전송 분리 미완료.
4. `native-audit-server`, `scheduleNotifications`, cron/worker, SES 이메일, 내부 리허설 Google OAuth·Android PWA 세션 등 미완료.
5. PG18.6(목표 AWS DB) 검증, 실원장/비밀투표/포인트 및 문자 잔액 이관 전후 대조, 운영 권한/롤백·DNS 컷오버 승인 미완료.

## 안전 원칙

`VOTE_AWS_AUTH_PREVIEW`와 `VOTE_AWS_DATA_PREVIEW`는 실제 운영에서 여전히 둘 다 비활성화 상태로 유지한다. **이번 코드가 빌드되더라도 AWS 독립 모드의 전체 투표 서비스가 준비된 것은 아니다.** 실서비스 전환/마이그레이션은 모든 경로의 권한·금전·감사·실문자 리허설과 사용자 별도 승인 이후.
