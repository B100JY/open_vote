#!/usr/bin/env bash
# 새/기존 AWS open_vote 전용 릴리스 묶음. Git 커밋 스냅샷에서 Linux 빌드한다.
# usage: bash scripts/aws-build-release.sh /path/to/repo /path/to/output.tgz
set -euo pipefail
REPO="${1:-$PWD}"
OUT="${2:-/tmp/open_vote-release.tgz}"
ROOT="$(cd "$REPO" && pwd)"
INFRA_PACK="$(cd "$ROOT/../aws_migration/infra/deploy" && pwd)/pack-release.sh"
[ -f "$INFRA_PACK" ] || { echo "배포 공통 pack-release.sh 없음"; exit 1; }
BUILD="$(mktemp -d)"
trap 'rm -rf "$BUILD"' EXIT
REV="$(git -C "$ROOT" rev-parse --short HEAD)"
git -C "$ROOT" archive HEAD | tar -xf - -C "$BUILD"
cd "$BUILD"
export NEXT_TELEMETRY_DISABLED=1
npm ci --no-audit --no-fund
npm run build
node scripts/aws-package-migration.mjs "$BUILD/aws-migrate"
node scripts/aws-package-worker.mjs "$BUILD/aws-worker"
bash "$INFRA_PACK" --out "$OUT" --release "$REV" \
  --web "$BUILD/.next/standalone" --web-static "$BUILD/.next/static" \
  --web-public "$BUILD/public" --migrate "$BUILD/aws-migrate" --worker "$BUILD/aws-worker"
echo "PASS Linux release built from $REV"
