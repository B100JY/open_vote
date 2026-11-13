import { getAwsBackendMode } from "@/lib/aws/backend-mode";
import { getAwsPool } from "@/lib/aws/db";
import { loadAwsAudit, awsAuditBundle } from "@/lib/aws/audit-store";
import { NextResponse } from "next/server";
import { auditBundle, loadAudit } from "@/lib/native-audit-server";
import { validReceiptWitness } from "@/lib/receipt-view-proof";
import { getServiceDbSupabase } from "@/lib/supabase/server";
import type { AuditEvent, Signed } from "@/lib/native-audit";

export const dynamic = "force-dynamic";

/**
 * Access closed-election audit material with a previously signed receipt.
 * This is NOT a general viewer bypass: the witness must have been signed by
 * the election's real key and match the stored cast event exactly.
 * Only the PUBLIC witness is sent; no vote hash, password or selection.
 */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const headers = { "Cache-Control": "private, no-store" };
  try {
    const { id } = await ctx.params;
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
      return NextResponse.json({ message: "선거 정보가 올바르지 않습니다." }, { status: 400, headers });
    }
    if (Number(request.headers.get("content-length") ?? 0) > 8_192) {
      return NextResponse.json({ message: "확인증 서명이 너무 큽니다." }, { status: 413, headers });
    }
    const raw = await request.text();
    if (raw.length > 8_192) return NextResponse.json({ message: "확인증 서명이 너무 큽니다." }, { status: 413, headers });
    const body = JSON.parse(raw) as { witness?: Signed<AuditEvent> };
    const witness = body?.witness;
    if (!witness || typeof witness !== "object" ||
      !witness.payload || typeof witness.signature !== "string" || typeof witness.keyId !== "string") {
      return NextResponse.json({ message: "유효한 접수 서명이 필요합니다." }, { status: 403, headers });
    }

    const mode=getAwsBackendMode();
    if(mode==="misconfigured")return NextResponse.json({message:"인증 설정을 확인할 수 없습니다."},{status:503,headers});
    const audit = mode==="aws" ? await loadAwsAudit(id) : await loadAudit(id);
    if (!audit?.final_event) {
      return NextResponse.json({ message: "선거가 종료된 뒤에 검증할 수 있습니다." }, { status: 409, headers });
    }
    const index = witness.payload.index;
    if (!Number.isSafeInteger(index) || index < 1 || index > 100_000) {
      return NextResponse.json({ message: "유효한 접수 서명이 필요합니다." }, { status: 403, headers });
    }
    let event:AuditEvent|undefined;
    if(mode==="aws"){
      const {rows}=await getAwsPool().query<{event:AuditEvent}>(
        "SELECT event FROM app_open_vote.audit_events WHERE election_id=$1::uuid AND index=$2::integer LIMIT 1",
        [id,index],
      );
      event=rows[0]?.event;
    }else{
      const {data,error}=await getServiceDbSupabase().from("audit_events")
        .select("event").eq("election_id",id).eq("index",index).maybeSingle();
      if(!error)event=data?.event as AuditEvent|undefined;
    }
    if (!event ||
      !await validReceiptWitness(witness, audit.manifest, id, event)) {
      return NextResponse.json({ message: "접수 서명이 공개 기록과 일치하지 않습니다." }, { status: 403, headers });
    }

    return NextResponse.json(mode==="aws" ? await awsAuditBundle(id) : await auditBundle(id), { headers });
  } catch {
    return NextResponse.json({ message: "검증 자료를 확인하지 못했습니다." }, { status: 503, headers });
  }
}
