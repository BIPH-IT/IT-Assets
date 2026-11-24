#!/usr/bin/env bash
# =============================================================================
# 生成测试用自签 TLS 证书（仅用于本地/联调，生产必须换 CA 签发证书）
# 用法：./scripts/gen-certs.sh [域名，默认 asset.example.edu.cn]
# =============================================================================
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE/.."

CN="${1:-asset.example.edu.cn}"
mkdir -p certs

openssl req -x509 -nodes -newkey rsa:2048 -days 365 \
  -keyout certs/privkey.pem \
  -out certs/fullchain.pem \
  -subj "/CN=${CN}" \
  -addext "subjectAltName=DNS:${CN},DNS:localhost,IP:127.0.0.1"

chmod 600 certs/privkey.pem
chmod 644 certs/fullchain.pem

echo "[certs] 已生成自签证书，CN=${CN}，有效期 365 天"
echo "[certs] 浏览器会提示不受信任，本地测试可手动信任；生产请替换为 CA 证书。"
