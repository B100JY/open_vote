import "server-only";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-response";
import { requireElectionActor } from "./election-authority";
import { getAwsPool } from "./db";
import { ELECTION_UUID } from "./election-store";

type Contact = { id: string; name: string; phone: string; groupIds?: string[] };
type Group = { id: string; name: string };

function cleanUuid(value: unknown): value is string {
  return typeof value === "string" && ELECTION_UUID.test(value);
}
function noCache(body: Record<string, unknown>, status=200) {
  return NextResponse.json(body,{status,headers:{"Cache-Control":"private, no-store"}});
}
async function auth(request: Request, mutation=false) {
  return requireElectionActor(request,{mutation});
}

export async function awsContactsGet(request: Request) {
  const actor=await auth(request);
  if(!actor.ok)return jsonError(actor.message,actor.status,actor.error);
  try{
    const db=getAwsPool();
    const [contacts,groups,memberships]=await Promise.all([
      db.query<Contact>(`SELECT id::text,name,phone FROM app_open_vote.contacts
        WHERE owner_id=$1::uuid ORDER BY name,id LIMIT 10001`,[actor.userId]),
      db.query<Group>(`SELECT id::text,name FROM app_open_vote.contact_groups
        WHERE owner_id=$1::uuid ORDER BY name,id LIMIT 10001`,[actor.userId]),
      db.query<{contact_id:string;group_id:string}>(`SELECT contact_id::text,group_id::text
        FROM app_open_vote.contact_memberships WHERE owner_id=$1::uuid
        ORDER BY contact_id,group_id LIMIT 100001`,[actor.userId]),
    ]);
    if(contacts.rows.length>10000||groups.rows.length>10000||memberships.rows.length>100000)
      return jsonError("명부 조회 제한을 초과했습니다.",413);
    const byContact=new Map<string,string[]>();
    for(const m of memberships.rows){
      const items=byContact.get(m.contact_id)??[];
      items.push(m.group_id);byContact.set(m.contact_id,items);
    }
    return noCache({contacts:contacts.rows.map(row=>({
      ...row,groupIds:byContact.get(row.id)??[],
    })),groups:groups.rows});
  }catch{return jsonError("명부를 불러오지 못했습니다.",503);}
}

export async function awsContactsPost(request: Request) {
  const actor=await auth(request,true);
  if(!actor.ok)return jsonError(actor.message,actor.status,actor.error);
  const body=(await request.json().catch(()=>null)) as Record<string,unknown>|null;
  if(!body)return jsonError("입력값을 확인해주세요.",400);
  const db=getAwsPool();
  if(body.kind==="group"){
    const name=typeof body.name==="string"?body.name.trim():"";
    if(!name||name.length>60)return jsonError("그룹 이름은 1~60자입니다.",400);
    if(body.id!==undefined && !cleanUuid(body.id))return jsonError("그룹 정보가 올바르지 않습니다.",400);
    try{
      const {rows}=await db.query<Group>(body.id?
        `UPDATE app_open_vote.contact_groups SET name=$3::text
          WHERE owner_id=$1::uuid AND id=$2::uuid RETURNING id::text,name`:
        `INSERT INTO app_open_vote.contact_groups(owner_id,name)
          VALUES ($1::uuid,$2::text) RETURNING id::text,name`,
        body.id?[actor.userId,body.id,name]:[actor.userId,name]);
      if(!rows[0])return jsonError("그룹을 찾을 수 없습니다.",404);
      return noCache({group:rows[0]});
    }catch{return jsonError("그룹을 저장하지 못했습니다. 이름 중복을 확인해주세요.",409);}
  }
  const items=Array.isArray(body.contacts)?body.contacts:[body];
  if(!items.length||items.length>500)return jsonError("한 번에 500명까지 가져올 수 있습니다.",400);
  const sheet=body.kind==="sheet_import";
  const normalized=[];
  for(const item of items){
    if(!item||typeof item!=="object")return jsonError("연락처 형식을 확인해주세요.",400);
    const v=item as Record<string,unknown>;
    const name=typeof v.name==="string"?v.name.trim():"";
    const phone=typeof v.phone==="string"?v.phone.replace(/\D/g,""):"";
    const groupIds=Array.isArray(v.groupIds)?[...new Set(v.groupIds)]:[];
    const groupNames=sheet&&Array.isArray(v.groupNames)?
      [...new Set(v.groupNames.map(g=>typeof g==="string"?g.trim():""))]:[];
    if(!name||name.length>60||!/^0[1-9][0-9]{7,9}$/.test(phone)||
       (v.id!==undefined&&v.id!==null&&!cleanUuid(v.id))||
       groupIds.some(id=>!cleanUuid(id))||
       (sheet&&(!Array.isArray(v.groupNames)||groupNames.length>20||
         groupNames.some(g=>!g||g.length>60||/[\x00-\x1f]/.test(g)))))
      return jsonError("이름·전화번호·그룹을 확인해주세요.",400);
    normalized.push({p_owner:actor.userId,p_id:v.id??null,p_name:name,p_phone:phone,
      p_groups:groupIds,...(sheet?{p_group_names:groupNames}:{})});
  }
  try{
    const {rows}=await db.query<{saved:number}>(`SELECT app_open_vote.${sheet?
      "workspace_import_contact_sheet":"workspace_import_contacts"}($1::uuid,$2::jsonb) AS saved`,
      [actor.userId,JSON.stringify(normalized)]);
    return noCache({saved:rows[0]?.saved??0});
  }catch{return jsonError("저장하지 못했습니다. 중복 번호·그룹을 확인해주세요. 변경 사항은 반영되지 않았습니다.",409);}
}

export async function awsContactsPatch(request: Request) {
  const actor=await auth(request,true);
  if(!actor.ok)return jsonError(actor.message,actor.status,actor.error);
  const b=(await request.json().catch(()=>null)) as Record<string,unknown>|null;
  if(!b||!cleanUuid(b.contactId)||!cleanUuid(b.groupId)||typeof b.assigned!=="boolean")
    return jsonError("연락처와 그룹을 확인해주세요.",400);
  const {contactId,groupId,assigned}=b as {contactId:string;groupId:string;assigned:boolean};
  try{
    const db=getAwsPool();
    const {rows}=await db.query<{existing:boolean}>(`SELECT
      EXISTS(SELECT 1 FROM app_open_vote.contacts WHERE owner_id=$1::uuid AND id=$2::uuid)
      AND EXISTS(SELECT 1 FROM app_open_vote.contact_groups WHERE owner_id=$1::uuid AND id=$3::uuid)
      AS existing`,[actor.userId,contactId,groupId]);
    if(!rows[0]?.existing)return jsonError("연락처 또는 그룹을 찾을 수 없습니다.",404);
    if(assigned){
      await db.query(`INSERT INTO app_open_vote.contact_memberships(owner_id,contact_id,group_id)
        VALUES($1::uuid,$2::uuid,$3::uuid) ON CONFLICT DO NOTHING`,
        [actor.userId,contactId,groupId]);
    }else{
      await db.query(`DELETE FROM app_open_vote.contact_memberships
        WHERE owner_id=$1::uuid AND contact_id=$2::uuid AND group_id=$3::uuid`,
        [actor.userId,contactId,groupId]);
    }
    return noCache({success:true,contactId,groupId,assigned});
  }catch{return jsonError("그룹 소속을 변경하지 못했습니다.",409);}
}

export async function awsContactsDelete(request: Request) {
  const actor=await auth(request,true);
  if(!actor.ok)return jsonError(actor.message,actor.status,actor.error);
  const b=(await request.json().catch(()=>null)) as Record<string,unknown>|null;
  const ids=b&&(Array.isArray(b.ids)?b.ids:[b.id]);
  if(!b||!["group","contact"].includes(String(b.kind))||!ids?.length||ids.length>200||
     ids.some(id=>!cleanUuid(id)))return jsonError("삭제할 항목을 확인해주세요.",400);
  const unique=[...new Set(ids as string[])];
  const group=b.kind==="group";
  const client=await getAwsPool().connect();
  try{
    await client.query("BEGIN");
    // 삭제 전 소유자/하위 관계를 동일 트랜잭션으로 제한.
    if(group){
      await client.query(`DELETE FROM app_open_vote.contact_memberships
         WHERE owner_id=$1::uuid AND group_id=ANY($2::uuid[])`,[actor.userId,unique]);
      await client.query(`DELETE FROM app_open_vote.contact_groups
         WHERE owner_id=$1::uuid AND id=ANY($2::uuid[])`,[actor.userId,unique]);
    }else{
      await client.query(`DELETE FROM app_open_vote.contact_memberships
         WHERE owner_id=$1::uuid AND contact_id=ANY($2::uuid[])`,[actor.userId,unique]);
      await client.query(`DELETE FROM app_open_vote.contacts
         WHERE owner_id=$1::uuid AND id=ANY($2::uuid[])`,[actor.userId,unique]);
    }
    await client.query("COMMIT");
    return noCache({success:true});
  }catch{
    await client.query("ROLLBACK").catch(()=>undefined);
    return jsonError("삭제하지 못했습니다.",409);
  }finally{client.release();}
}
