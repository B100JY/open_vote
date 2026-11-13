# AWS 독립 모아이투표 — 이메일 유권자 인증·SES 발송기

- 작성일: 2026-11-13
- 구현 브랜치: `feat/aws-independence-20261109`
- 운영 적용: **하지 않음** (원격 푸시·실 SES 전송·운영 DB/DNS·실계정 접근 금지)

## 구성

- `db/aws-incremental/20261113_email_voter_ses.sql`을 **독립 AWS DB 전용** 후속 스키마로 추가한다.
  - `aws_email_magic_links`: 선거별 유권자·SHA-256 토큰 해시, 15분 만료·일회성 소비
  - `aws_email_voter_sessions`: 별도 서버 세션 해시, 1시간 만료·폐기 상태
  - `aws_email_outbox`: AES-256-GCM 암호문/상태. `pending → sending → accepted|failed|unknown`
- `/api/vote/email/request`: 등록 여부 노출하지 않고 같은 응답. 1시간 3회 제한, 대기/발송중/불명확 상태는 시간이 지나도 신규 요청 보류. `email_link` 선거 명부와 기간/상태 확인.
- `scripts/aws-email-worker.mjs`: 별도 프로세스에서 AES 봉인 메시지 복원 후 AWS SDK SESv2 `SendEmailCommand` 전송. `sending`에서 재시작/크래시/타임아웃은 자동 재시도하지 않으며 `unknown` 처리. 서버가 명확하게 거부한 요청만 `failed`.
- 인증 URL은 `/vote/<id>/email-verify#token=...` 형식. 토큰은 fragment에 있어 기본 HTTP 요청/서버 access log에 포함되지 않으며, 브라우저의 인증 버튼 클릭 후에만 `POST /api/vote/email/verify`에서 1회 소비한다. 화면이 열릴 때 토큰을 주소에서 즉시 제거한다.
- 성공하면 `moai_email_<election uuid without dashes>` Secure(운영)/HttpOnly/SameSite=Lax 쿠키 발급. 서명된 공유 Supabase Bearer와 무관한 전용 독립 데이터베이스 세션이며 /api/auth/status, 비공개 선거 내용, 일반 기표 및 감사 선거 인증 경로에 연결했다. 로그아웃은 해당 세션만 폐기.
- Better Auth `member_session` 선거는 별도 Google 계정 로그인으로 분기하며, 기존 레거시 Supabase 세션은 legacy 모드에서 그대로 유지한다.
- 운영에서는 `VOTE_LINK_BASE_URL` 또는 `NEXT_PUBLIC_APP_URL`의 고정 origin을 필수로 사용하고, 요청에서 유입된 Host/Origin 문자열로 이메일 링크 대상 도메인을 정하지 않는다.

## 운영 전 준비사항

1. 별도 승인 후 **독립 PostgreSQL**에 후속 SQL 적용 및 PG18.6 데이터/권한 전수 검증. 공유 Supabase에 적용 금지.
2. SES 도메인·발신 주소 검증, 리전, IAM 최소 권한, SES 계정의 sandbox 해제 여부 및 운영 메일 비용·제한 승인.
3. `VOTE_AWS_EMAIL_OUTBOX_KEY`를 64자 hex 암호키로 준비하고 백업·회전 정책 수립. 키는 DB/소스/로그 저장 금지. `VOTE_AWS_EMAIL_QUEUE_ENABLED=true` 설정 시 실제 전송 전에도 이메일 outbox에 개인정보 암호문을 기록하므로 운영 승인 후에만 활성화.
4. 실제 발송은 별도 허가 뒤 `VOTE_AWS_EMAIL_SEND_ENABLED=true`, 두 AWS 전환 플래그 true, `AWS_REGION`, `VOTE_AWS_SES_FROM_EMAIL` 및 독립 DB IAM 접속을 준비한 경우에만 `node scripts/aws-email-worker.mjs --execute` 실행. 작업자가 기동하지 않으면 인증 메일은 전송되지 않는다.
5. 이메일 미수신·발송 불명확·분쟁 대응을 위한 관리자 상태 조회/수동 대조 절차 및 인증 링크 만료/세션 삭제 정책을 운영 전 추가한다.
6. 실제 Gmail/네이버/다양한 기기(특히 Android)의 링크 열기/검증/투표 확인, SES DNS DKIM/SPF/DMARC와 반송/수신 거부, 리전 설정은 **아직 테스트하지 않음**.

## 검증

- `npm run test:aws-election-api`: 폐기 가능한 로컬 PostgreSQL 17 + Next.js 실 HTTP + 가짜 SES 발송기로 확인. 회원 이메일 동일성만으로 기표 401, 명부 조회 방지 균일 응답, 1회용 URL 소비 및 재사용 403, 쿠키 발급/등록·비공개 선거 내용·기표/중복표 방어/로그아웃, SES 타임아웃 상태 unknown + 2시간 경과 후에도 재발송 차단 PASS.
- `npm test`: 173/173, 이메일 AES-GCM 변조·목적 식별자·비밀키 변경/누락 차단 테스트 포함.
- `npx tsc --noEmit`, `npm run lint`, `npm run build`, `npm run test:aws-auth-db`, `npm run test:aws-legacy-db`, `npm run test:audit-db` 통과.
- 실제 이메일/운영 계정/클라우드/운영 DB/원격 서비스에 접근하거나 데이터를 변경하지 않음. 이메일 발송 기능은 **운영 준비 완료가 아님**.

## 유의점

- 미확정 전송은 재시도/발송비 보상을 자동 처리하지 않는다. 관리자가 외부 SES 수신 결과와 처리 내역을 대조해야 한다.
- 소스 의존성 `@aws-sdk/client-sesv2` 추가. `npm install`의 audit 출력에서 moderate 보안 경고가 있었으며, 업데이트 영향 검토 없이 자동 수정하지 않았다.
- UI 전체 Supabase 제거 및 외부 연동·대시보드·관리자 기타 API, 운영 PG18.6 실검증은 별도 단계다.
