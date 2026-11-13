import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** OTP/투표 링크 원문은 outbox에 AES-256-GCM 봉인해서 보관한다. */
function keyFromEnv(): Buffer {
  const raw = process.env.VOTE_AWS_SMS_OUTBOX_KEY ?? "";
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error("SMS_OUTBOX_KEY_UNAVAILABLE");
  return Buffer.from(raw, "hex");
}

export type SmsPayload = {
  phone: string;
  variables: Record<string, string>;
  template: string;
  /** 실패가 확정됐을 때만 되돌릴 기존 토큰/코드 해시. */
  previousHash?: string | null;
  previousCodeHash?: string | null;
  issuedHash?: string;
};

export function sealSmsPayload(payload: SmsPayload, identity: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFromEnv(), iv);
  cipher.setAAD(Buffer.from(identity, "utf8"));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(v => v.toString("base64url")).join(".");
}

export function openSmsPayload(sealed: string, identity: string): SmsPayload {
  const parts = sealed.split(".");
  if (parts.length !== 3) throw new Error("SMS_PAYLOAD_INVALID");
  const iv = Buffer.from(parts[0], "base64url");
  const tag = Buffer.from(parts[1], "base64url");
  const ciphertext = Buffer.from(parts[2], "base64url");
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length > 16_384) {
    throw new Error("SMS_PAYLOAD_INVALID");
  }
  const decipher = createDecipheriv("aes-256-gcm", keyFromEnv(), iv);
  decipher.setAAD(Buffer.from(identity, "utf8"));
  decipher.setAuthTag(tag);
  const value = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8"));
  if (!value || typeof value.phone !== "string" || !/^01[0-9]{8,9}$/.test(value.phone) ||
      typeof value.variables !== "object" || typeof value.template !== "string") {
    throw new Error("SMS_PAYLOAD_INVALID");
  }
  return value as SmsPayload;
}
