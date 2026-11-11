import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isSameOriginMutation } from "../aws/origin-guard.ts";

const read = (name: string) => readFileSync(join(process.cwd(), name), "utf8");

test("운영 프록시의 내부 request.url 대신 신뢰한 Better Auth URL만 CSRF 출처로 인정", () => {
  const before = process.env.BETTER_AUTH_URL;
  try {
    process.env.BETTER_AUTH_URL = "https://vote.bluerdot.net";
    const input = (origin: string) => new Request("http://127.0.0.1:9030/api/elections", {
      method: "POST", headers: { Origin: origin },
    });
    assert.equal(isSameOriginMutation(input("https://vote.bluerdot.net")), true);
    assert.equal(isSameOriginMutation(input("http://127.0.0.1:9030")), false);
    assert.equal(isSameOriginMutation(input("https://vote.bluerdot.net.attacker.invalid")), false);
  } finally {
    if (before === undefined) delete process.env.BETTER_AUTH_URL;
    else process.env.BETTER_AUTH_URL = before;
  }
});

test("AWS 선거 생성·리스트·상태 변경에서 동일 모드 게이트와 앱 회원 인증을 통과해야 한다", () => {
  const route = read("src/app/api/elections/route.ts");
  assert.match(route, /getAwsBackendMode/);
  assert.match(route, /listAwsElectionRows/);
  assert.match(route, /requireElectionActor\(request, \{ mutation: true \}\)/);
  assert.match(route, /createBilledElection\(/);
  const create = read("src/lib/create-election.ts");
  assert.match(create, /createElectionAws\(input\)/);
  assert.match(create, /getAwsBackendMode/);
  const own = read("src/app/api/elections/[id]/route.ts");
  assert.match(own, /readAwsElectionDetail/);
  assert.match(own, /updateAwsElectionStatus/);
  assert.match(own, /requireElectionActor\(request, \{ mutation: true \}\)/);
});

test("유권자 명부/라이프사이클은 관리자·생성자 권한과 선거 소유권 검사를 거친다", () => {
  const roster = read("src/app/api/elections/[id]/participants/route.ts");
  assert.match(roster, /requireElectionActor\(request\)/);
  assert.match(roster, /canManageAws/);
  assert.match(roster, /readAwsRoster/);
  const lifecycle = read("src/app/api/elections/[id]/lifecycle/route.ts");
  assert.match(lifecycle, /requireElectionActor\(request, \{ mutation: true \}\)/);
  assert.match(lifecycle, /changeAwsElectionLifecycle/);
  const store = read("src/lib/aws/election-store.ts");
  assert.match(store, /SELECT created_by::text FROM app_open_vote\.elections WHERE id=\$1::uuid FOR UPDATE/);
  assert.match(store, /workspace_trash\(\$1::uuid,\$2::boolean\)/);
  assert.match(store, /workspace_schedule\(\$1::uuid,\$2::timestamptz\)/);
  assert.match(store, /INSERT INTO app_open_vote\.audit_logs/);
});

test("개별 표·명부의 비밀 연결 필드는 조회에 추가하지 않고 공개 목록에서 제한한다", () => {
  const store = read("src/lib/aws/election-store.ts");
  const roster = store.split("export async function readAwsRoster")[1]?.split("export async function")[0] ?? "";
  assert.match(roster, /has_voted, invited_at, created_at, admin_resend_count/);
  assert.doesNotMatch(roster, /token_hash|code_hash|voted_at|updated_at/);
  const list = read("src/app/api/elections/route.ts");
  assert.match(list, /restricted: true/);
  assert.match(list, /description: null/);
});
