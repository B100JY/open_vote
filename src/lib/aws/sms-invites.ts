import "server-only";

import type { PoolClient } from "pg";
import { createVoterCode, formatVoterCode, getVoterCodePepper, hashVoterCode } from "@/lib/voter-code";
import { createVoterToken, hashVoterToken } from "@/lib/voter-token";
import { getSmsPrices } from "@/lib/billing";
import { defaultSmsTitle, checkSmsTitle } from "@/lib/sms-title";
import { COMPACT_TEMPLATE, checkCompactTitle, type SmsFormat } from "@/lib/sms-format";
import { getAwsPool } from "./db";
import { ELECTION_UUID } from "./election-store";
import { sealSmsPayload } from "./sms-payload";
import { awsSmsQueueEnabled } from "./sms-outbox";

type Target = {
  id: string; phone: string; voter_name: string | null;
};
type Election = { name: string; sms_title: string | null; status: string; ends_at: string | null };
type Quote = { count: number; balance: number; standard: number; compact: number; legacyCredit: number };

export type QueueInviteParams = {
  electionId: string; actorId: string | null; baseUrl: string;
  voterIds?: string[]; resendAll?: boolean; format: SmsFormat;
  smsTitle?: string; kind?: "bulk" | "admin" | "self";
  dryRun?: boolean;
};
export type QueueInviteResult =
  | { ok: true; requested: number; queued: number; reserved: number;
      dryRun: boolean; quote: Quote | null; resendCount: number | null }
  | { ok: false; status: number; error: string; message: string };

function reject(status: number, error: string, message: string): QueueInviteResult {
  return { ok: false, status, error, message };
}

/** 익명 유권자 정보를 외부에는 노출하지 않는 서버 내부 계산. */
async function loadTargets(client: PoolClient, params: QueueInviteParams): Promise<Target[]> {
  const { rows } = await client.query<Target>(
    `SELECT id::text,phone,voter_name
      FROM app_open_vote.voter_registry
      WHERE election_id=$1::uuid AND NOT has_voted AND phone IS NOT NULL
        AND ($2::boolean OR invited_at IS NULL)
        AND ($3::uuid[] IS NULL OR id=ANY($3::uuid[]))
      ORDER BY id LIMIT 501`,
    [params.electionId, params.resendAll || !!params.voterIds,
      params.voterIds ?? null],
  );
  return rows;
}

/** 예약·링크/코드 해시 교체·암호화된 발송 대기열 입력을 단일 DB 트랜잭션에서 확정. */
export async function queueAwsVoteInvites(params: QueueInviteParams): Promise<QueueInviteResult> {
  if (!ELECTION_UUID.test(params.electionId) ||
      (params.voterIds && (!params.voterIds.length || params.voterIds.some(id=>!ELECTION_UUID.test(id))))) {
    return reject(400, "invalid_targets", "대상 명부가 올바르지 않습니다.");
  }
  const configuredOriginRaw=process.env.VOTE_LINK_BASE_URL||process.env.NEXT_PUBLIC_APP_URL||"";
  const configuredOrigin=configuredOriginRaw.endsWith("/") ?
    configuredOriginRaw.slice(0,-1) : configuredOriginRaw;
  if (process.env.NODE_ENV !== "development" && !configuredOrigin) {
    return reject(503,"invalid_vote_url","고정된 투표 서비스 주소를 확인해주세요.");
  }
  if (configuredOrigin && configuredOrigin !== params.baseUrl) {
    return reject(503,"invalid_vote_url","투표 서비스 주소가 설정값과 일치하지 않습니다.");
  }
  if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?$/i.test(params.baseUrl) &&
      !(process.env.NODE_ENV === "development" && /^http:\/\/127\.0\.0\.1:[0-9]+$/.test(params.baseUrl))) {
    return reject(503, "invalid_vote_url", "투표 링크 주소가 준비되지 않았습니다.");
  }
  if (!awsSmsQueueEnabled() || !getVoterCodePepper()) {
    return reject(503, "sms_queue_not_configured", "문자 대기열 설정을 확인할 수 없습니다.");
  }
  const client = await getAwsPool().connect();
  try {
    await client.query("BEGIN");
    const { rows: elections } = await client.query<Election>(
      `SELECT name,sms_title,status,ends_at FROM app_open_vote.elections
         WHERE id=$1::uuid AND trashed_at IS NULL FOR UPDATE`, [params.electionId],
    );
    const election = elections[0];
    if (!election || election.status !== "active" ||
        (election.ends_at && new Date(election.ends_at).getTime() <= Date.now())) {
      await client.query("ROLLBACK");
      return reject(409, "not_active", "진행 중인 선거만 문자를 예약할 수 있습니다.");
    }
    const check = params.format === "compact"
      ? checkCompactTitle(params.smsTitle ?? election.sms_title ?? election.name)
      : checkSmsTitle(params.smsTitle ?? election.sms_title);
    if (!check.ok) {
      await client.query("ROLLBACK");
      return reject(400, "invalid_sms_title", check.message);
    }
    const title = check.value || defaultSmsTitle(election.name);
    const targets = await loadTargets(client, params);
    if (targets.length > 500) {
      await client.query("ROLLBACK");
      return reject(400, "too_many_targets", "1회 최대 500명까지 예약할 수 있습니다.");
    }
    const prices = getSmsPrices();
    const { rows: quoted } = await client.query<{ result: Quote }>(
      `SELECT app_open_vote.sms_quote(
        $1::uuid,$2::uuid[],$3::integer,$4::integer) AS result`,
      [params.electionId, targets.map(t=>t.id), prices.standard, prices.compact],
    );
    const quote = quoted[0]?.result ?? null;
    if (params.dryRun || targets.length === 0) {
      await client.query("ROLLBACK");
      return { ok:true, requested:targets.length,queued:0,reserved:0,dryRun:true,
        quote,resendCount:null };
    }

    const { rows: reserved } = await client.query<{ result: {
      ok: boolean; error?: string; items?: { id: string; dispatch: string; resendCount?: number }[];
      reserved?: number;
    } }>(`SELECT app_open_vote.sms_reserve(
      $1::uuid,$2::uuid[],$3::text,$4::text,$5::integer,$6::uuid,$7::boolean) AS result`,
      [params.electionId,targets.map(t=>t.id),params.format,params.kind ?? "bulk",
        prices[params.format],params.actorId,!params.voterIds && !params.resendAll],
    );
    const data = reserved[0]?.result;
    if (!data?.ok || data.items?.length !== targets.length) {
      await client.query("ROLLBACK");
      return reject(data?.error === "insufficient_credits" ? 402 : 409,
        data?.error ?? "reserve_failed", "발송비·대상 명부·보류 중인 전송을 확인해주세요.");
    }
    let resendCount: number | null = null;
    for (const item of data.items) {
      const target = targets.find(t=>t.id===item.id);
      if (!target) throw new Error("SMS_TARGET_CHANGED");
      const token = createVoterToken(), code = createVoterCode();
      const issuedHash = hashVoterToken(token);
      const { rows: rotated } = await client.query<{ previous: {
        id: string; previous_hash: string | null; previous_code_hash: string | null;
      }[] }>(
        `SELECT app_open_vote.rotate_voter_tokens($1::uuid,$2::jsonb) AS previous`,
        [params.electionId,JSON.stringify([{
          id: target.id, hash: issuedHash, code_hash: hashVoterCode(code, getVoterCodePepper()!),
        }])],
      );
      const previous = rotated[0]?.previous?.[0];
      if (!previous || previous.id !== target.id) throw new Error("SMS_ROTATION_FAILED");
      const variables: Record<string,string> = params.format === "compact"
        ? { title, code: formatVoterCode(code) }
        : { title, name: target.voter_name?.trim() || "유권자",
          url: `${params.baseUrl}/v/${token}`, code: formatVoterCode(code) };
      const sealed = sealSmsPayload({
        phone:target.phone, variables,
        template:params.format === "compact" ? COMPACT_TEMPLATE :
          (process.env.SIMPLY_NOTIFIER_TEMPLATE ?? "투표안내"),
        previousHash:previous.previous_hash,
        previousCodeHash:previous.previous_code_hash,issuedHash,
      },`invite:${item.dispatch}`);
      await client.query(
        `INSERT INTO app_open_vote.aws_sms_outbox
        (kind,entity_id,election_id,registry_id,payload_sealed,provider_key)
        VALUES ('invite',$1::uuid,$2::uuid,$3::uuid,$4::text,$5::text)`,
        [item.dispatch,params.electionId,target.id,sealed,`moai-invite-${item.dispatch}`],
      );
      resendCount = item.resendCount ?? null;
    }
    await client.query("COMMIT");
    return { ok:true,requested:targets.length,queued:targets.length,
      reserved:Number(data.reserved??0),dryRun:false,quote,resendCount };
  } catch {
    await client.query("ROLLBACK").catch(()=>undefined);
    return reject(503, "sms_queue_failed", "문자 예약 상태를 확인하지 못했습니다. 재발송하지 말고 운영자에게 문의해주세요.");
  } finally {client.release();}
}
