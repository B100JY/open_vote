import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export type EmailDelivery = { to:string; subject:string; text:string };

function secret(): Buffer {
  const key=process.env.VOTE_AWS_EMAIL_OUTBOX_KEY??"";
  if(!/^[a-f0-9]{64}$/i.test(key))throw Error("EMAIL_OUTBOX_KEY_MISSING");
  return Buffer.from(key,"hex");
}
export function sealEmailDelivery(payload:EmailDelivery,linkId:string) {
  const iv=randomBytes(12),cipher=createCipheriv("aes-256-gcm",secret(),iv);
  cipher.setAAD(Buffer.from(`email:${linkId}`));
  const value=Buffer.concat([cipher.update(JSON.stringify(payload),"utf8"),cipher.final()]);
  return [iv,cipher.getAuthTag(),value].map(x=>x.toString("base64url")).join(".");
}
export function openEmailDelivery(sealed:string,linkId:string):EmailDelivery {
  const parts=sealed.split(".");
  if(parts.length!==3)throw Error("EMAIL_PAYLOAD_INVALID");
  const [iv,tag,value]=parts.map(x=>Buffer.from(x,"base64url"));
  if(iv.length!==12||tag.length!==16||value.length>32768)throw Error("EMAIL_PAYLOAD_INVALID");
  const dec=createDecipheriv("aes-256-gcm",secret(),iv);
  dec.setAAD(Buffer.from(`email:${linkId}`));dec.setAuthTag(tag);
  const payload=JSON.parse(Buffer.concat([dec.update(value),dec.final()]).toString("utf8"));
  if(!payload||typeof payload.to!=="string"||
    typeof payload.subject!=="string"||typeof payload.text!=="string")throw Error("EMAIL_PAYLOAD_INVALID");
  return payload as EmailDelivery;
}
