# 모아이투표 독립 SMS outbox/worker — 로컬 개발 및 운영 사전 검토

작성일 2026-11-13 · 대상: `feat/aws-independence-20261109` · **운영 미배포**

## 처리 원칙

1. Next.js API가 SMS를 즉시 전송하지 않고 독립 PostgreSQL의 `app_open_vote.aws_sms_outbox`에 **AES-256-GCM으로 암호화한 수신번호·투표 링크·코드 또는 OTP**를 저장한다. 키는 별도 서버 환경변수 `VOTE_AWS_SMS_OUTBOX_KEY`(64자 hex)이며 저장소나 DB에 원문으로 기록하지 않는다. 암호화 목적값 `otp:<challenge>` / `invite:<dispatch>`를 추가 인증 데이터(AAD)로 묶는다.
2. 감사 OTP 요청은 한 트랜잭션 안에서 `audit_otp_issue` 예약·크레딧 차감과 outbox 입력을 수행한다. 이미 대기/처리중/불명확한 발송이 있으면 새 OTP를 발급하지 않는다.
3. 투표 안내 문자/관리자 재발송은 기존 `sms_quote`·`sms_reserve`·`rotate_voter_tokens`를 같은 트랜잭션에서 실행하고, 발급할 개인 링크·코드는 outbox 암호문에만 담는다. 대상 1회 최대 500명. 기존 토큰/코드 해시는 확정 실패 시 복구를 위해 암호화된 암호문 내부에만 보관한다.
4. 워커는 `pending` 1건을 행 잠금 `FOR UPDATE SKIP LOCKED`으로 `sending` 점유하고 COMMIT한다. 이 순간 이후 프로세스 중단·응답 지연·서버 오류 등은 **자동 재시도하지 않는다**. `sending`/ `unknown`은 관리자 확인 대상이다. 제공자 호출 전 자격·마감·중복투표 여부를 재검증한다.
5. 공급자 응답으로 발송 성공이 확정되면 `sent` 정산. 명확한 실패(수신번호 오류, 4xx 거부, 정확한 실패 항목 또는 발송 전 자격 불일치)에서만 `failed` 정산 + 예약액 환불, 투표 링크/코드 복구. 네트워크 타임아웃·5xx·응답 손실은 `unknown`으로 남기고 **환불·재전송 금지**. 정산 트랜잭션 안에 outbox 상태도 같이 저장하여 이중 환불을 막는다.
6. 성공/실패 상태는 민감한 봉인 페이로드를 삭제한다. 불명확 결과는 대조 전까지 암호문을 보관한다. 워커 로그는 작업 UUID/종류/상태만 기록하고 수신자·코드·OTP를 출력하지 않는다.

## 실제 운영 전 필수 절차

- 우선 **사용자가 승인한 범위에서만** 독립 DB 후속 SQL `db/aws-incremental/20261113_sms_outbox.sql`을 적용(공유 Supabase 절대 사용 금지), 사전 백업 및 권한/롤백 확인. 기존 `20261113_admin_credit_requests.sql`도 순서대로 적용.
- 테스트와 초기 프로덕션에서는 `VOTE_AWS_SMS_QUEUE_ENABLED`, `VOTE_AWS_SMS_SEND_ENABLED` 둘 다 미설정/false. 앱 전환 전 별도 승인 필요.
- `VOTE_AWS_SMS_QUEUE_ENABLED=true`: **예약·차감은 수행하지만 전송은 하지 않음**. 실제 발송이 허가되고 워커 준비·템플릿·요율/잔액 확인이 끝난 상태에서만 켤 것.
- `VOTE_AWS_SMS_SEND_ENABLED=true`와 두 AWS preview 플래그가 모두 켜진 경우에만 `node scripts/aws-sms-worker.mjs --execute`를 **별도 승인 후** 실행. 프로그램은 대기열을 현재 비어 있을 때까지 처리하고 종료. `getNotifierConfig()`의 HMAC 인증·사업자 설정 필요. 서버의 systemd/cron 배포 설정은 공통 인프라 담당과 운영 승인 후 별도 실행.
- 전환 전 검증: PG18.6, 링크 도메인, 공개/비공개 선거, 감사 OTP, 재발송·환불 포인트 원장, 처리중 crash 모의, 공급자 멱등 키 및 재조회 API, 암호키 백업/회전·데이터 보존 정책, 운영자 수동 정산 UI.
- 시스템 특성: `sending`이나 `unknown`은 자동 재시도/환불하지 않으므로 **공급자 배송 기록 대조 및 수동 조정 운영 도구**가 필요하다. 대량 발송은 예약 500건이 한 번에 대기열에 들어갈 수 있지만 기본 워커는 단건 순차 처리한다.

## 격리 검증

- `npm run test:aws-election-api`: Windows 로컬 PG17/Next 실HTTP, synthetic AES 키, 가짜 provider 함수로 문자 서버/고객/실주소 미접속:
  - OTP 동시 예약 차단·한 건 차감·확정 실패 환불·성공 확인·불명확 전송 보류.
  - 안내 문자 2명 예약/비밀 암호문/개인링크·코드 발급·중복 예약 거부, 성공/실패 한 건씩 정산/환불/토큰 복구, 관리자 재발송 타임아웃 보류·중복 전송 거부.
- `npm test`: SMS AES 목적 AAD, 임의 변조, 다른 키, 설정 누락 시 거부.
- **실 문자, AWS 운영 DB, 현행 Supabase, DNS, 운영 결제/포인트, 원격 배포는 변경하지 않았다**.

## 아직 남은 부분

- 실제 provider 수신 확인과 `unknown` 수동 해소 UI/운영지침, 발송 대기열 관리/상태 조회, 배송/비밀키 관리 자동화.
- **자체 유권자 코드 재발송**(`/api/vote/resend`)과 이메일 SES 경로, 관리자 SMS 상세 현황 등의 추가 API는 아직 이전 대기. 사용자가 허락하지 않은 실전송 금지.
