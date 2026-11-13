#!/usr/bin/env python3
"""Server-only initial open_vote environment. Run as root on bluerdot-app-2.
Never prints credentials; only fills dedicated app's env file, never reads other apps.
"""
import json
import os
import secrets
import subprocess
from pathlib import Path

file=Path("/etc/bluerdot/open_vote.env")
if os.geteuid()!=0 or not file.exists():
    raise SystemExit("OPEN_VOTE_ENV_NOT_READY")
raw=file.read_text(encoding="utf8").splitlines()
values={}
for line in raw:
    if line and not line.startswith("#") and "=" in line:
        k,v=line.split("=",1)
        values[k]=v
defaults={
    "NODE_ENV":"production",
    "PORT":"9030",
    "HOSTNAME":"127.0.0.1",
    "BETTER_AUTH_URL":"https://vote.bluerdot.net",
    "PUBLIC_BASE_URL":"https://vote.bluerdot.net",
    "VOTE_LINK_BASE_URL":"https://vote.bluerdot.net",
    "NEXT_PUBLIC_APP_URL":"https://vote.bluerdot.net",
    "VOTE_AWS_AUTH_PREVIEW":"true",
    "VOTE_AWS_DATA_PREVIEW":"true",
    "VOTE_DB_SSL_VERIFY":"true",
    "VOTE_AWS_SMS_QUEUE_ENABLED":"false",
    "VOTE_AWS_SMS_SEND_ENABLED":"false",
    "VOTE_AWS_EMAIL_QUEUE_ENABLED":"false",
    "VOTE_AWS_EMAIL_SEND_ENABLED":"false",
}
for k,v in defaults.items():
    if not values.get(k):
        values[k]=v
for k in ("BETTER_AUTH_SECRET","OPENVOTE_CODE_PEPPER",
          "VOTE_AWS_SMS_OUTBOX_KEY","VOTE_AWS_EMAIL_OUTBOX_KEY"):
    if not values.get(k):
        values[k]=secrets.token_hex(32)
if not values.get("MOAI_AUDIT_PRIVATE_JWK"):
    script='const {generateKeyPairSync}=require("node:crypto");const k=generateKeyPairSync("ec",{namedCurve:"prime256v1"}).privateKey.export({format:"jwk"});process.stdout.write(JSON.stringify(k))'
    jwk=subprocess.check_output(["/usr/bin/node","-e",script],text=True,timeout=10)
    if json.loads(jwk).get("crv")!="P-256":
        raise SystemExit("UNEXPECTED_AUDIT_KEY")
    values["MOAI_AUDIT_PRIVATE_JWK"]="'"+jwk+"'"
existing=set()
result=[]
for line in raw:
    if not line or line.startswith("#") or "=" not in line:
        result.append(line)
        continue
    key=line.split("=",1)[0]
    if key not in existing:
        result.append(key+"="+values[key])
        existing.add(key)
for key,value in values.items():
    if key not in existing:
        result.append(key+"="+value)
content="\n".join(result)+"\n"
tmp=file.with_name(file.name+".new")
old_umask=os.umask(0o077)
try:
    tmp.write_text(content,encoding="utf8")
    os.chmod(tmp,0o640)
    import grp
    os.chown(tmp,0,grp.getgrnam("open_vote").gr_gid)
    os.replace(tmp,file)
finally:
    os.umask(old_umask)
print("PASS open_vote environment ready (secrets generated on host; SMS/SES disabled)")
print("DATABASE_URL:", "configured" if values.get("DATABASE_URL") else "requires human DB provisioning")
print("Google OAuth:", "configured" if values.get("GOOGLE_OAUTH_CLIENT_ID") and values.get("GOOGLE_OAUTH_CLIENT_SECRET") else "not configured")
