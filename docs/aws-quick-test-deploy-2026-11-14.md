# 모아이투표 — AWS 빠른 테스트 배포 진행 기록

기준일 2026-11-14 KST · 현재 **AWS 서버 등록과 Linux 배포 묶음 스테이징 완료, 앱 기동/DB 생성은 아직 미완료**.

## 이번 테스트 배포 전략

사용자 결정: 이용자 없는 테스트 앱이므로 구 Supabase 계정/선거 데이터 이관·호환 코드를 기다리지 않고 **새 빈 독립 open_vote DB에서 바로 개발·검증**. 기존 Supabase/Vercel 운영 리소스는 유지, 다른 앱 자료 삭제/수정 금지.

### 2026-11-19 작업자 묶음 준비

- 이후 Linux 릴리스는 웹·DB 실행기와 함께 `worker/index.js`를 포함한다. 서버의 기존 `7b0e187` 묶음은 웹·DB 실행기까지만 포함한다.
- 첫 AWS 테스트는 기존 웹 전용 유닛으로 진행한다. 문자·메일 각각 대기열과 실발송 플래그를 모두 끈 상태로 헬스와 투표 흐름을 확인한다.
- 발송 기능 검증 단계에서 공통 인프라 담당이 `--worker`를 등록한다. `VOTE_AWS_SMS_SEND_ENABLED`와 `VOTE_AWS_EMAIL_SEND_ENABLED`가 모두 꺼져 있으면 작업자는 DB에 접속하지 않고 정상 종료한다. 발송 모드에는 두 AWS 전환 플래그, DB TLS 검증, 해당 서비스 설정이 필요하다.
- 작업자는 SMS·이메일 대기열을 번갈아 확인한다. 정지 신호를 받으면 새 작업을 가져오지 않고 현재 작업의 정산을 마친 뒤 종료한다. 공급자 요청 시간 제한은 15초이며 SES SDK의 자동 재시도를 끈다. 중단·응답 불명 상태는 기존 대조 절차를 따른다.

### 실제 수행한 것

- 앱 서버: Lightsail 앱 전용 서버 `bluerdot-app-2`, Ubuntu SSH 읽기 확인, PostgreSQL 클라이언트 18.6.
- `sudo bluerdot-install-app open_vote 9030 vote.bluerdot.net --web-mem 400M` 수행.
  - `/etc/bluerdot/apps.conf`에 등록, 전용 시스템 사용자·systemd `open_vote-web` 및 Caddy 독립 스니펫 준비. 앱은 아직 시작하지 않음.
  - 기존 `nozolink-web`, `scrizzle-web` 모두 active 확인.
- AWS 서버의 `/etc/bluerdot/open_vote.env`에 **서버 안에서** 별도의 Better Auth/코드 pepper/암호화 outbox/감사 서명 비밀키를 생성하고, 두 AWS 전환 플래그 true, verify TLS true를 설정했다. SMS 및 SES 대기열/실발송 플래그는 false. 비밀값은 출력·저장소 커밋/전송하지 않음.
  - 전용 `DATABASE_URL`: **아직 없음**.
  - 독립 Google OAuth client ID/secret: **아직 없음**(로그인 기능 비활성).
- `scripts/aws-migrate.mjs`: PostgreSQL 17 합성 빈 `open_vote` DB에서 `open_vote_migrate` 소유자 역할로 baseline+후속 마이그레이션 24개를 안전하게 적용, 동일 파일 재실행 건너뛰기·체크섬/권한/잘못된 DB 거부 통과. **AWS 관리형 PG18.6 실제 DDL 적용은 아직 안 함.**
- `scripts/aws-build-release.sh`: WSL Ubuntu Linux에서 Git 커밋 `7b0e187` 스냅샷을 `npm ci`·`npm run build`하여 Next standalone+DDL 러너를 묶음으로 생성.
  - Windows 임시 산출물: `C:\Users\BJY\AppData\Local\Temp\open_vote-7b0e187.tgz` (~20MiB), 로컬 작업트리와 별개.
  - 서버 스테이징: `/home/deploy/incoming/open_vote-7b0e187.tgz` (deploy 읽기 가능), sha256 동등·`RELEASE`, `web/server.js`, `migrate/index.js` 포함·민감 파일 없음 확인.

### 아직 막힌 필수 한 단계: 사람만 DB 마스터 비밀번호 입력

앱별 DB 분리 보안 규칙에 따라, `bluerdot-create-app-db`는 실제 서버의 **TTY에서 사람에게만** DB 마스터 비밀번호를 묻는다. 비밀번호를 AI에게 전달하거나 채팅에 붙여넣지 않는다.

사용자가 AWS Lightsail `bluerdot-app-2` 브라우저 SSH 또는 본인의 SSH 터미널에서 직접 실행:

```bash
sudo bluerdot-create-app-db open_vote
```

프롬프트에 관리형 DB의 **기존 마스터 비밀번호를 직접 입력**한다. 스크립트가 전용 `open_vote` DB와 `open_vote_migrate`/`open_vote_app` 역할을 만들고 두 DB URL을 서버 내 권한 제한 파일에만 저장한다. 출력에서 app/migrate 접속 OK 확인. 기존 다른 앱 DB·기존 공유 Supabase 변경 금지.

그 후의 절차(실행 전 실제 DB 상태·백업/권한 확인):

```bash
sudo bluerdot-migrate open_vote /home/deploy/incoming/open_vote-7b0e187.tgz
sudo bluerdot-release open_vote /home/deploy/incoming/open_vote-7b0e187.tgz
curl -fsS http://127.0.0.1:9030/api/v1/health
```

`bluerdot-release`는 60초 내부 health 실패 시 자동 복귀하도록 설계됨. 최초 배포는 롤백할 이전 릴리스가 없으므로 DB/env를 확인한 뒤 실행. Google OAuth 미설정에서는 회원 로그인은 503; AWS SES/SMS는 비활성 상태. DNS는 옛 Vercel을 유지하다 AWS 내부 health/기표 스모크 검증 후 변경할 것.

### 남은 기능

- 실제 DB 마스터 절차 → AWS PG18.6에 초기 DDL 적용 → 앱 기동·HTTP 검사
- Google OAuth 콘솔에 새 `https://vote.bluerdot.net/api/aws-auth/callback/google` 리디렉션 허용 및 서버 내 독립 클라이언트 설정, 테스트 관리자 연결
- 외부 API v1/관리자 알림 등 미이전 기능은 AWS에서 기본 503 차단. 테스트 단계에서는 우선 비활성.
- 실제 SMS/SES 워커/요금·반송 점검, DNS 전환, 공개 운영 안정성/백업·복원 확인. 사용자 후속 승인 필요.
