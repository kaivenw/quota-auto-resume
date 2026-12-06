#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/quota-auto-resume"

mkdir -p "${TARGET_DIR}"

rsync -a --delete \
  --exclude='.git' \
  --exclude='.DS_Store' \
  --exclude='node_modules' \
  --exclude='install.sh' \
  "${SRC_DIR}/" "${TARGET_DIR}/"

chmod +x "${TARGET_DIR}/hooks/on-stop.mjs"

echo "Installed quota-auto-resume plugin to: ${TARGET_DIR}"
echo "Next step: Open Antigravity Automations/Sidecars dashboard and enable '额度重置自动续跑'."
