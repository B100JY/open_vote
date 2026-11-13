import { readAwsEmailSession } from "./email-voter";
import "server-only";

import { createHash } from "node:crypto";
import { getAwsPool } from "./db";
import { getAwsRequestMember } from "./request-member";
import { ELECTION_UUID } from "./election-store";
import { isSameOriginMutation } from "./origin-guard";
import { getVoterCodePepper, hashVoterCode, normalizeVoterCode } from "@/lib/voter-code";
import { auditSigner } from "@/lib/native-audit-server";
import { canonical, hashObject, verifySignature, type Manifest, type Signed, type AuditEvent, type AuditBundle } from "@/lib/native-audit";
import type { ElectionResults, PublicBallotLedger } from "@/lib/types";

type StoredAudit = {
  manifest: Manifest; manifest_hash: string; head: string;
  height: number; final_event: AuditEvent | null;
};
type Credential = {
  id: string; election_id: string; has_voted: boolean;
  token_expires_at: Date | string | null; phone: string | null;
};
const HASH = /^[0-9a-f]{64}$/;
const tokenDigest = (token: string) => createHash("sha256").update(token.trim()).digest("hex");

/**
 * 독립 데이터베이스의 유권자 자격. 전화번호/이메일만 입력한 요청은 인증하지 않는다.
 * 문자 token/코드 또는 검증된 Better Auth의 member_session만 허용한다.
 * 이메일 인증 투표는 SES 신원 확인을 별도로 구현하기 전까지 거부한다.
 */
export async function resolveAwsAuditCredential(
  request: Request,
  body: Record<string, unknown>,
  opts: { allowExpired?: boolean } = {},
): Promise<Credential | null> {
  let selector: string;
  let args: unknown[];
  if (typeof body.token === "string" && body.token.length > 0 && body.token.length <= 512) {
    selector = "v.token_hash=$1";
    args = [tokenDigest(body.token)];
  } else if (body.code !== undefined) {
    const code = normalizeVoterCode(body.code);
    const pepper = getVoterCodePepper();
    if (!code || !pepper) return null;
    selector = "v.code_hash=$1";
    args = [hashVoterCode(code, pepper)];
  } else {
    if (typeof body.electionId !== "string" || !ELECTION_UUID.test(body.electionId)) return null;
    if (!isSameOriginMutation(request)) return null;
    const session = await readAwsEmailSession(request, body.electionId);
    if (session) {
      selector = "v.election_id=$1::uuid AND e.auth_mode='email_link' AND v.id=$2::uuid";
      args = [body.electionId, session.registryId];
    } else {
      const member = await getAwsRequestMember(request);
      if (!member) return null;
      selector = "v.election_id=$1::uuid AND e.auth_mode='member_session' AND v.auth_user_id=$2::uuid";
      args = [body.electionId, member.authUserId];
    }
  }
  const { rows } = await getAwsPool().query<Credential>(
    `SELECT v.id::text,v.election_id::text,v.has_voted,v.token_expires_at,v.phone
      FROM app_open_vote.voter_registry v
      JOIN app_open_vote.elections e ON e.id=v.election_id
      WHERE ${selector} LIMIT 1`,
    args,
  );
  const row = rows[0];
  if (!row) return null;
  if (!opts.allowExpired && row.token_expires_at &&
      new Date(row.token_expires_at).getTime() <= Date.now()) return null;
  return row;
}

/** SQL 함수는 audit_elections와 voter_registry를 잠그고 투표지·공개 이벤트를 원자적 기록한다. */
export async function castAwsAuditBallot(
  voterId: string, selection: unknown, receiptHash: string,
  commitment: string, manifestHash: string, grant: string | null,
) {
  const { rows } = await getAwsPool().query<{ result: {
    success?: boolean; error?: string; message?: string;
  } }>(
    `SELECT app_open_vote.audit_cast(
      $1::uuid,$2::jsonb,$3::text,$4::text,$5::text,$6::text
    ) AS result`,
    [voterId, JSON.stringify(selection), receiptHash, commitment, manifestHash,
      grant ? tokenDigest(grant) : null],
  );
  return rows[0]?.result ?? null;
}

export async function loadAwsAudit(id: string): Promise<StoredAudit | null> {
  if (!ELECTION_UUID.test(id)) return null;
  const { rows } = await getAwsPool().query<StoredAudit>(
    `SELECT manifest,manifest_hash,head,height,final_event
       FROM app_open_vote.audit_elections WHERE election_id=$1::uuid`, [id],
  );
  return rows[0] ?? null;
}

/** 최초 서명을 우선 반환하고 키가 다른 서명/DB 응답 변조를 거부한다. */
async function sealAwsCommitted<T>(
  id: string, index: number, payload: T, manifest: Manifest,
): Promise<Signed<T>> {
  const pool = getAwsPool();
  const { rows: stored } = await pool.query<{ envelope: Signed<T> }>(
    `SELECT envelope FROM app_open_vote.audit_seals
       WHERE election_id=$1::uuid AND index=$2::integer`, [id, index],
  );
  if (stored[0]) {
    const signed = stored[0].envelope;
    if (canonical(signed.payload) !== canonical(payload) ||
        !await verifySignature(signed, manifest)) throw new Error("AUDIT_SEAL_INVALID");
    return signed;
  }
  const signer = auditSigner();
  if (signer.keyId !== manifest.keyId) throw new Error("AUDIT_SIGNER_MISMATCH");
  const signed = signer.seal(payload);
  const { rows } = await pool.query<{ envelope: Signed<T> }>(
    `SELECT app_open_vote.audit_save_seal($1::uuid,$2::integer,$3::jsonb) AS envelope`,
    [id, index, JSON.stringify(signed)],
  );
  const saved = rows[0]?.envelope;
  if (!saved || !await verifySignature(saved, manifest) ||
      canonical(saved.payload) !== canonical(payload)) throw new Error("AUDIT_SEAL_INVALID");
  return saved;
}

export async function initializeAwsAudit(id: string, smsRequired: boolean) {
  const signer = auditSigner();
  const { rows } = await getAwsPool().query<{ manifest: Manifest }>(
    `SELECT app_open_vote.audit_setup($1::uuid,$2::jsonb,$3::text,$4::boolean) AS manifest`,
    [id, JSON.stringify(signer.publicKey), signer.keyId, smsRequired],
  );
  const manifest = rows[0]?.manifest;
  if (!manifest) throw new Error("AUDIT_SETUP_FAILED");
  return sealAwsCommitted(id, 0, manifest, manifest);
}

export async function publicAwsAudit(id: string, commitment?: string) {
  const audit = await loadAwsAudit(id);
  if (!audit) return null;
  const manifest = await sealAwsCommitted(id, 0, audit.manifest, audit.manifest);
  if (commitment) {
    if (!HASH.test(commitment)) throw new Error("AUDIT_COMMITMENT_INVALID");
    const { rows } = await getAwsPool().query<{ event: AuditEvent }>(
      `SELECT event FROM app_open_vote.audit_events
         WHERE election_id=$1::uuid AND commitment=$2::text LIMIT 1`, [id, commitment],
    );
    const witness = rows[0]
      ? await sealAwsCommitted(id, rows[0].event.index, rows[0].event, audit.manifest)
      : null;
    return { manifest, manifestHash: audit.manifest_hash, witness };
  }
  const { rows: last } = audit.height
    ? await getAwsPool().query<{ event: AuditEvent }>(
        `SELECT event FROM app_open_vote.audit_events
           WHERE election_id=$1::uuid AND index=$2::integer`, [id, audit.height],
      )
    : { rows: [] };
  const checkpoint = last[0]
    ? await sealAwsCommitted(id, audit.height, last[0].event, audit.manifest)
    : null;
  return {
    manifest, manifestHash: audit.manifest_hash,
    head: audit.head, height: audit.height, checkpoint,
  };
}

/** 마감 이후 결과와 공개 원장만 묶고, 최종 결과 해시를 재검증한다. */
export async function awsAuditBundle(id: string): Promise<AuditBundle> {
  const pool = getAwsPool();
  await pool.query("SELECT app_open_vote.close_expired_elections()");
  const a = await loadAwsAudit(id);
  if (!a?.final_event) throw new Error("AUDIT_NOT_FINAL");
  const [ledgerQuery, resultQuery, eventsQuery] = await Promise.all([
    pool.query<{ result: Record<string, unknown> }>(
      "SELECT app_open_vote.get_public_ballot_ledger($1::uuid) AS result", [id]),
    pool.query<{ result: Record<string, unknown> }>(
      "SELECT app_open_vote.get_election_results($1::uuid) AS result", [id]),
    pool.query<{ event: AuditEvent }>(
      `SELECT event FROM app_open_vote.audit_events
         WHERE election_id=$1::uuid ORDER BY index ASC`, [id]),
  ]);
  const rawLedger = ledgerQuery.rows[0]?.result;
  const rawResults = resultQuery.rows[0]?.result;
  if (rawLedger?.success !== true || rawResults?.success !== true)
    throw new Error("AUDIT_RESULTS_NOT_READY");
  const { success: _l, ...ledger } = rawLedger;
  const { success: _r, ...results } = rawResults;
  void _l; void _r;
  const events = eventsQuery.rows.map(row => row.event);
  if (events.length !== a.height ||
      a.final_event.payload?.resultHash !== await hashObject(results))
    throw new Error("AUDIT_FINAL_MISMATCH");
  return {
    format: "moai-audit-bundle-v1",
    manifest: await sealAwsCommitted(id, 0, a.manifest, a.manifest),
    events, ledger: ledger as PublicBallotLedger, results: results as ElectionResults,
    final: await sealAwsCommitted(id, a.height, a.final_event, a.manifest),
  };
}

/** 이미 독립 DB에 안전하게 발급·정산된 OTP만 검증한다. 발송은 전용 워커 이전에 금지. */
export async function confirmAwsAuditOtp(
  voterId: string, challenge: string, otp: string, grant: string,
): Promise<boolean> {
  const codeHash = createHash("sha256").update(`${challenge}:${otp}`).digest("hex");
  const grantHash = createHash("sha256").update(grant).digest("hex");
  const { rows } = await getAwsPool().query<{ confirmed: boolean }>(
    `SELECT app_open_vote.audit_otp_confirm(
       $1::uuid,$2::uuid,$3::text,$4::text
     ) AS confirmed`,
    [voterId, challenge, codeHash, grantHash],
  );
  return rows[0]?.confirmed === true;
}
