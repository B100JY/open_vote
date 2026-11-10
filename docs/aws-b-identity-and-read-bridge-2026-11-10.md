# 모아이투표 AWS B단계 — 회원 인증 이관 및 첫 데이터 조회 브리지

> **2026-11-10 후속 변경:** `VOTE_AWS_DATA_PREVIEW` 단독 활성은 이제 금지된다. `VOTE_AWS_AUTH_PREVIEW=true`와 함께 켜야 새 인증·데이터를 사용하며, 한쪽만 켜면 실패 처리한다. 실제 최신 사양은 [서버 세션·권한 브리지](aws-b-session-guard-2026-11-10.md)를 참고한다.

작성 2026-11-10 · 브랜치 `feat/aws-independence-20261109`

## 원칙

- 기존 UI/주소/JSON 형식을 유지한다.
- 공유 Supabase의 인증 사용자·비밀번호·세션을 **수정/삭제하지 않는다**.
- 신규 DB는 앱 전용 `vote_auth` + `app_open_vote` 스키마를 사용하며 현재 운영 DB는 읽기 전용으로도 이번 단계에서 사용하지 않았다.
- 새 Google 계정이 **이메일만 일치한다는 이유로 구 계정에 연결되지 않도록** Google의 불변 `sub`를 기존 원본 메타데이터와 대조한다.
- 운영 환경에서 `VOTE_AWS_DATA_PREVIEW`, `VOTE_AWS_AUTH_PREVIEW`는 모두 **기본 비활성**이며 실데이터 이전·API 검증 전에는 활성화 금지.

## 구현

1. `src/lib/aws/legacy-identity-import.ts`: 원본 회원 UUID, 정규화된 공개 연락처 이메일, 표시 이름, 기존 역할, 이메일 검증값, `auth.users.app_metadata.app='open_vote'` 및 Google `sub`를 가진 **신뢰된 입력 자료**를 검증하고, 새 `vote_auth.user` 및 `vote_auth.account`에 UUID/subject 1:1로 생성한다. SERIALIZABLE 트랜잭션, 재실행 무변경, 중복·다른 신원 소유권 충돌 시 전체 롤백.
2. `scripts/import-aws-identities.mjs`: 신원 이전 **dry-run 기본값**. `--apply`는 `DATABASE_URL_MIGRATE`, `VOTE_AWS_MEMBER_IMPORT_CONFIRM=APPROVED_NEW_DB_ONLY`, `VOTE_DB_SSL_VERIFY=true`, 목표 DB 이름 `open_vote`가 모두 일치할 때만 허용. 공유 Supabase의 `postgres` DB 및 Supabase 호스트는 거부. 사용자·이메일·UUID·Google-sub·파일 경로는 로그에 출력하지 않음.
3. `drizzle/aws/0001_condemned_doomsday.sql`: `vote_auth.account(provider_id,account_id)` 유일 인덱스. 한 Google 계정이 여러 회원에 연결되는 것을 DB에서도 차단.
4. `src/lib/aws/authorization.ts` 및 `auth.ts`: Better Auth의 신규 사용자/계정 자동 생성 거부, 세션 생성 때 독립 `members`의 역할(`admin/creator`)·이메일·검증 상태를 재확인. `pending/suspended`는 거부. 기존 인증 경로는 여전히 Supabase 유지.
5. `src/lib/aws/read-model.ts`: DB를 직접 조회해 기존 JSON 계약과 같은 키로 회원 정보, 포인트 잔액·최근 거래 내역, 공개 홈 선거 목록·통계를 가져오는 파라미터화 SQL.
6. 조건부 조회 경로(`VOTE_AWS_DATA_PREVIEW=true`일 때만):
   - `GET /api/elections/public-summary`: 공개 선거 목록/통계의 DB 읽기
   - `GET /api/credits`: 로그인/인가 방식은 아직 기존 Supabase, DB 읽기만 PostgreSQL
   - `getMemberByAuthId`: 회원·역할 DB 읽기
   - `PATCH /api/auth/me`: 표시 이름 업데이트를 PostgreSQL의 **해당 UUID+회원 ID**로만 제한
   - 위 이외의 API 수십 개는 아직 Supabase 호출을 사용함. **이 기능 플래그는 전체 백엔드 전환용이 아니다.**
7. `.gitignore`: 개인정보 CSV 및 로컬 인증 스냅샷 저장 디렉터리 `db/aws-private/`의 Git 추적 방지.

## 이전 입력 예시 (가상의 값만)

```json
{
  "format": "open-vote-auth-identity-v1",
  "members": [
    {
      "auth_user_id": "11111111-1111-4111-8111-111111111111",
      "email": "synthetic@example.invalid",
      "display_name": "가상 회원",
      "role": "creator",
      "email_verified": true,
      "origin_app": "open_vote",
      "google_sub": "123456789012345678901"
    }
  ]
}
```

- 원본에서 이 JSON을 만든다면 반드시 현재 `app_open_vote.members`와 해당 `auth.users`의 `app_metadata.app`/기존 `google_sub`를 같은 UUID 기준으로 **읽기 전용** 대조해야 한다. 요청자가 임의 작성한 메일/sub 입력은 회원 소유권 증명이 아니다.
- `google_sub: null`이면 **Google 연결을 만들지 않는다**. 이전 비밀번호 계정 등에 대한 별도 본인 확인·재연결 절차가 필요하다.
- `app_open_vote.members` 원본을 독립 DB에 복원하기 **전에** 인증 UUID skeleton을 먼저 넣어야 FK 12개를 위반하지 않는다. 이 단계는 그 skeleton만 생성하고 전체 데이터는 복원하지 않는다.
- `role`은 현재 인증 테이블에 직접 기록되지 않으며 복원된 `app_open_vote.members`에서만 결정된다. 다른 앱 역할을 복제하지 않는다.
- 운영 회원이 늘었거나 구글 계정/이메일이 바뀌었으면 전환 직전 스냅샷을 새로 만들어야 한다.
- 실제 JSON은 절대 공개 저장소나 채팅에 첨부하지 않는다. 예: `db/aws-private/identity-snapshot.json` (Git ignored), 권한 제한, 리허설 후 삭제.

## 시험 및 실행 준비

읽기 전용 검증(신규 DB 연결 없음):

```bash
node scripts/import-aws-identities.mjs --input db/aws-private/identity-snapshot.json
```

사용자와 인프라 담당이 **새 독립 DB로의 실데이터 반영을 별도 승인**하기 전에는 `--apply`를 사용하지 않는다. 실제 적용은 승인 후 전용 마이그레이션 계정으로만 수행해야 한다.

실행한 검증:
- `npm test`: 155/155 통과(신규 회원/Google 중복/타 앱 차단 등 5개 순수 검증)
- `npm run test:aws-legacy-db`: 로컬 임시 PostgreSQL 17에서 동일 UUID·Google sub 재이관, 충돌 전체 롤백, 별도 확인 대상 수, 회원 role/session 부적격 거부, PostgreSQL 공개 선거·포인트·회원 DTO 확인 통과
- `npm run test:aws-auth-db`: Better Auth 테이블/기본 FK/권한 통과(0001 추가 이후)
- `npm run test:audit-db`: 기존 동시 기표·비밀투표·감사/문자 예약·환불 회귀 통과
- TypeScript/ESLint/Next.js standalone 빌드 통과
- 가상 회원 자료로 CLI dry-run 정상, `--apply` 승인 플래그 없는 경우 차단 확인.

## 미완료·주의

- 운영 회원 원본 추출/실데이터 수집/새 AWS DB 적용/Google 실로그인 시험 **하지 않았다**.
- 새 Better Auth 시험 경로와 기존 프런트 로그인 연결은 미완료. Google `sub` 일치만으로 앱 UI가 자동 전환되는 것은 아니다.
- 초기 데이터 이전에서 잔액·원장·기표·영수증/감사 서명 전체 대조와 PostgreSQL 18.6 호환성 확인이 필요하다.
- 기존 46개 API 중 현재 2개 경로의 **읽기 부분**을 독립 DB 조건부로 연결했다. `PATCH /api/auth/me` 표시 이름은 별도 조건부 쓰기지만 운영 플래그 미활성 상태이다. 나머지 보호 API의 인증과 데이터 계층, SES 유권자 이메일 링크, worker/Cron은 미완료.
- 중간 등급 npm 의존성 보안 경고는 기존에 확인되었고 아직 미해결. 운영 배포 전 검토.
- 통계/공개 API에 `VOTE_AWS_DATA_PREVIEW`를 실제 서버에서 활성화하기 전에는 **기존 API JSON 골든 비교와 본인 권한 검증**을 수행해야 한다.

다음 구현 순서: 독립 Better Auth에 로그인한 회원의 서버 세션 확인→`getRequestMember`/인가를 대체하는 어댑터 → 투표 생성/포인트 SMS 등 보호 API를 단계별 전환 → SES/worker → 합성 PG18 시험·실데이터 대조 리허설.
