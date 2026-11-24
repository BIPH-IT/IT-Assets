#!/usr/bin/env bash
# 并行期切换 / 回滚 Runbook（I4）
# 用户 2026-11-19 敲定：新旧系统可长期并行、不设固定下线时点、上线窗口不对齐学期。
# 本脚本只做「检查与提示」，不执行任何不可逆操作。
set -euo pipefail
MODE="${1:-status}"   # status | check | rollback
API="${API_BASE:-https://asset.example.edu.cn/api}"
TOKEN="${ASSET_TOKEN:?需提供具有 IT 主管权限的 Bearer token}"

case "$MODE" in
  status)
    curl -sf -H "Authorization: Bearer $TOKEN" "$API/ops/engineering/status" | head -c 4000 ;;
  check)
    echo "[cutover] 上线准入检查项："
    echo "  1. 2000 台存量台账完整率 100%、编码唯一（/migration/validate GO）"
    echo "  2. 场地管理员与财务审批人已在 /settings 按真实人事配置"
    echo "  3. I2 门槛：PDA 2 台 + 发卡器 + 打印机到位，21 组粘贴式标签 POC 通过"
    echo "  4. HR 双模式与 ITSM(asset_code) 联调通过，死信队列为空"
    echo "  5. 并行期差异清单连续归零（/ops/parallel/check），由 IT 主管评估下线时点"
    echo "  6. 备份与恢复演练通过；read_log 分区归档保留 >=3 年"
    curl -sf -H "Authorization: Bearer $TOKEN" "$API/ops/i2-gate" ;;
  rollback)
    echo "[cutover] 回滚原则：只回滚「贴标/绑定批次」，不回滚资产卡片。" 
    echo "  批次解绑 + EPC 入黑名单；旧二维码系统保持只读并行，随时可继续作为账源。"
    echo "  禁止：删除 asset 记录、复用 asset_code、重建编码序列、直连改五受控字段。" ;;
  *) echo "用法: $0 status|check|rollback"; exit 1 ;;
esac
