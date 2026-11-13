import "server-only";

import type { PoolClient } from "pg";
import { getAwsPool } from "./db";
import type { CreateElectionInput, CreateElectionResult, ElectionRow, VoterRow } from "@/lib/create-election";
import { auditSigner } from "@/lib/native-audit-server";

export const ELECTION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** pg가 timestamp를 Date로 반환한다. 기존 Supabase JSON 응답처럼 ISO로 직렬화한다. */
export function pgWire<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

type CreateRpc = {
  success?: boolean; error?: string; message?: string; election_id?: string;
  voter_count?: number; cost?: number; balance?: number; required?: number;
};

/**
 * 생성+명부+감사 규칙+문자 제목+기록을 하나의 PostgreSQL 트랜잭션에서 처리한다.
 * 문자 발송/과금은 여기서 절대 수행하지 않는다(기존 단가 0 정책).
 */
export async function createElectionAws(input: CreateElectionInput): Promise<CreateElectionResult> {
  if (input.smsRequired && (process.env.VOTE_AWS_SMS_QUEUE_ENABLED !== "true" ||
      !/^[a-f0-9]{64}$/i.test(process.env.VOTE_AWS_SMS_OUTBOX_KEY ?? "") ||
      !process.env.MOAI_OTP_TEMPLATE)) {
    return { ok: false, status: 503, error: "otp_not_configured", message: "문자 인증 발송이 준비되지 않아 과금 전에 중단했습니다." };
  }
  let signer: ReturnType<typeof auditSigner> | undefined;
  if (input.audit || input.smsRequired) {
    try { signer = auditSigner(); }
    catch {
      return { ok: false, status: 503, error: "audit_not_configured", message: "감사 서명키가 준비되지 않았습니다. 과금 전에 요청을 중단했습니다." };
    }
  }
  const args = {
    p_creator: input.creatorId,
    p_organization_name: input.organizationName?.trim() ?? "",
    p_description_public: input.descriptionPublic === true,
    p_name: input.name.trim(),
    p_description: input.description?.trim() ?? "",
    p_candidates: input.candidates,
    p_voters: input.voters,
    p_unit_price: 0,
    p_starts_at: input.startsAt.toISOString(),
    p_ends_at: input.endsAt.toISOString(),
    p_ballot_type: input.rules.ballot_type,
    p_min_choices: input.rules.min_choices,
    p_max_choices: input.rules.max_choices,
    p_allow_blank: input.rules.allow_blank,
  };
  const client = await getAwsPool().connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    const { rows: created } = await client.query<{ result: CreateRpc }>(
      `SELECT app_open_vote.workspace_create_billed(
        $1::jsonb,$2::jsonb,$3::text,$4::boolean,$5::boolean
      ) AS result`,
      [JSON.stringify(args), signer ? JSON.stringify(signer.publicKey) : null,
        signer?.keyId ?? null, input.smsRequired === true,
        input.contentRestricted !== false],
    );
    const result = created[0]?.result;
    if (!result?.success || !result.election_id) {
      await client.query("ROLLBACK");
      const status = result?.error === "insufficient_credits" ? 402 : 400;
      return {
        ok: false,
        status,
        error: result?.error ?? "create_failed",
        message: result?.error === "insufficient_credits"
          ? `포인트 잔액이 부족합니다. (필요 ${Number(result?.required ?? 0).toLocaleString()}P, 보유 ${Number(result?.balance ?? 0).toLocaleString()}P)`
          : (result?.message ?? "투표 생성에 실패했습니다."),
      };
    }
    if (input.smsTitle) {
      await client.query(
        "UPDATE app_open_vote.elections SET sms_title=$2 WHERE id=$1::uuid",
        [result.election_id, input.smsTitle],
      );
    }
    const [election, voters] = await Promise.all([
      // pg는 한 클라이언트에서 동시 쿼리를 순차 처리하므로 한 트랜잭션에서 안전하게 조회.
      client.query<ElectionRow>("SELECT * FROM app_open_vote.elections WHERE id=$1::uuid", [result.election_id]),
      client.query<VoterRow>(`SELECT * FROM app_open_vote.voter_registry
        WHERE election_id=$1::uuid ORDER BY created_at ASC, id ASC`, [result.election_id]),
    ]);
    if (!election.rows[0]) throw new Error("CREATED_ELECTION_MISSING");
    await client.query(`INSERT INTO app_open_vote.audit_logs
      (event_type,election_id,details)
      VALUES ('voter_registry_created',$1::uuid,$2::jsonb)`, [
      result.election_id,
      JSON.stringify({
        count: result.voter_count ?? input.voters.length,
        cost: result.cost ?? 0,
        unit_price: 0,
        actor: input.creatorId,
        created_at: new Date().toISOString(),
      }),
    ]);
    await client.query("COMMIT");
    committed = true;
    return {
      ok: true,
      election: pgWire<ElectionRow>(election.rows[0]),
      voters: pgWire<VoterRow[]>(voters.rows),
      billing: {
        unitPrice: 0, voterCount: result.voter_count ?? input.voters.length,
        cost: result.cost ?? 0, balance: result.balance ?? 0,
      },
    };
  } catch {
    if (!committed) await client.query("ROLLBACK").catch(() => undefined);
    return { ok: false, status: 500, error: "internal_error", message: "투표 생성 중 오류가 발생했습니다." };
  } finally {
    client.release();
  }
}

export type AwsActor = { userId: string; isAdmin: boolean };
export function canManageAws(actor: AwsActor, createdBy: string | null): boolean {
  return actor.isAdmin || (createdBy !== null && createdBy === actor.userId);
}

export async function readAwsElectionOwner(id: string): Promise<{
  id: string; name: string; created_by: string | null;
} | null> {
  const { rows } = await getAwsPool().query<{
    id: string; name: string; created_by: string | null;
  }>(`SELECT id::text, name, created_by::text FROM app_open_vote.elections WHERE id=$1::uuid`, [id]);
  return rows[0] ?? null;
}

export async function readAwsRoster(electionId: string) {
  const { rows } = await getAwsPool().query(`
    SELECT id::text, election_id::text, user_id::text, email, phone, voter_name,
           has_voted, invited_at, created_at, admin_resend_count
      FROM app_open_vote.voter_registry
     WHERE election_id=$1::uuid ORDER BY created_at ASC, id ASC`, [electionId]);
  return pgWire<VoterRow[]>(rows);
}

export async function updateAwsElectionStatus(
  id: string,
  actor: AwsActor,
  status: "draft" | "active" | "paused" | "closed",
): Promise<
  | { ok: true; election: Record<string, unknown> }
  | { ok: false; status: number; code: string; message: string }
> {
  const client = await getAwsPool().connect();
  try {
    await client.query("BEGIN");
    const { rows: previous } = await client.query<{ created_by: string | null }>(
      `SELECT created_by::text FROM app_open_vote.elections WHERE id=$1::uuid FOR UPDATE`,
      [id],
    );
    if (!previous[0]) {
      await client.query("ROLLBACK");
      return { ok: false, status: 404, code: "not_found", message: "선거 정보를 찾을 수 없습니다." };
    }
    if (!canManageAws(actor, previous[0].created_by)) {
      await client.query("ROLLBACK");
      return { ok: false, status: 403, code: "forbidden", message: "이 선거를 변경할 권한이 없습니다." };
    }
    let updated;
    try {
      updated = await client.query(
        `UPDATE app_open_vote.elections SET status=$2,updated_at=now()
         WHERE id=$1::uuid RETURNING *`,
        [id, status],
      );
    } catch (error) {
      await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23514") {
        return { ok: false, status: 409, code: "invalid_status_transition",
          message: "선거 상태를 변경할 수 없습니다." };
      }
      throw error;
    }
    await client.query(`INSERT INTO app_open_vote.audit_logs
      (event_type,election_id,details)
      VALUES ('election_status_changed',$1::uuid,$2::jsonb)`, [id, JSON.stringify({
      status, actor: actor.userId, changed_at: new Date().toISOString(),
    })]);
    await client.query("COMMIT");
    return { ok: true, election: pgWire<Record<string, unknown>>(updated.rows[0]) };
  } catch {
    await client.query("ROLLBACK").catch(() => undefined);
    return { ok: false, status: 500, code: "update_failed", message: "선거 상태를 변경하지 못했습니다." };
  } finally {
    client.release();
  }
}

/** 해당 선거 행을 잠그고 소유권을 검사한 뒤 원본 SQL 함수로 라이프사이클 처리. */
export async function changeAwsElectionLifecycle(
  id: string,
  actor: AwsActor,
  body: { action: "home_visibility"; days: number; contentRestricted?: boolean }
    | { action: "trash" | "restore" }
    | { action: "schedule"; startsAt: string },
): Promise<"ok" | "forbidden" | "not_found" | "conflict"> {
  const client: PoolClient = await getAwsPool().connect();
  try {
    await client.query("BEGIN");
    const { rows: current } = await client.query<{ created_by: string | null }>(
      "SELECT created_by::text FROM app_open_vote.elections WHERE id=$1::uuid FOR UPDATE",
      [id],
    );
    if (!current[0] || !canManageAws(actor, current[0].created_by)) {
      await client.query("ROLLBACK");
      return current[0] ? "forbidden" : "not_found";
    }
    if (body.action === "home_visibility") {
      const { rowCount } = await client.query(
        `UPDATE app_open_vote.elections SET home_closed_days=$2,
             content_restricted=COALESCE($3::boolean,content_restricted)
           WHERE id=$1::uuid AND trashed_at IS NULL RETURNING id`,
        [id, body.days, body.contentRestricted ?? null],
      );
      if (rowCount !== 1) { await client.query("ROLLBACK"); return "conflict"; }
    } else if (body.action === "schedule") {
      await client.query("SELECT app_open_vote.workspace_schedule($1::uuid,$2::timestamptz)", [id, body.startsAt]);
    } else {
      await client.query("SELECT app_open_vote.workspace_trash($1::uuid,$2::boolean)", [id, body.action === "restore"]);
    }
    await client.query("COMMIT");
    return "ok";
  } catch {
    await client.query("ROLLBACK").catch(() => undefined);
    return "conflict";
  } finally {
    client.release();
  }
}

export async function listAwsElectionRows(
  scope: "public" | "mine" | "all",
  actor: AwsActor | null,
  status: string | null,
  trash: boolean,
): Promise<Array<Record<string, unknown>>> {
  // 원본 GET의 "마감 후 종료" SQL 동작을 유지. 절대 유권자/투표 순서 자료를 조회하지 않는다.
  await getAwsPool().query("SELECT app_open_vote.close_expired_elections()");
  const allowed = scope === "public" ? ["active", "closed"] : ["draft","active","paused","closed"];
  const statusFilter = status && allowed.includes(status) ? status : null;
  const all = scope === "all";
  const mine = scope === "mine";
  const { rows } = await getAwsPool().query(`
    SELECT e.*, COALESCE(o.objection_count,0)::integer AS objection_count
      FROM app_open_vote.elections e
      LEFT JOIN (
        SELECT election_id,count(*)::integer AS objection_count
          FROM app_open_vote.election_objections GROUP BY election_id
      ) o ON o.election_id=e.id
     WHERE ($1::boolean = (e.trashed_at IS NOT NULL))
       AND ($2::boolean OR e.created_by=$3::uuid)
       AND ($4::boolean OR e.status IN ('active','closed'))
       AND ($5::text IS NULL OR e.status=$5)
     ORDER BY e.created_at DESC, e.id DESC
  `, [trash, all || scope==="public", mine ? actor!.userId : null, scope!=="public", statusFilter]);
  return pgWire<Array<Record<string, unknown>>>(rows);
}

export async function readAwsElectionDetail(id: string): Promise<{
  election: Record<string, unknown>; castCount: number; voterCount: number;
} | null> {
  await getAwsPool().query("SELECT app_open_vote.close_expired_elections()");
  const { rows } = await getAwsPool().query<{
    election: Record<string, unknown>; cast_count: string | number; voter_count: string | number;
  }>(`
    SELECT row_to_json(e)::jsonb AS election,
      (SELECT count(*) FROM app_open_vote.ballots WHERE election_id=e.id) AS cast_count,
      (SELECT count(*) FROM app_open_vote.voter_registry WHERE election_id=e.id) AS voter_count
    FROM app_open_vote.elections e WHERE e.id=$1::uuid
  `, [id]);
  const row = rows[0];
  if (!row) return null;
  return {
    election: pgWire<Record<string, unknown>>(row.election),
    castCount: Number(row.cast_count),
    voterCount: Number(row.voter_count),
  };
}
