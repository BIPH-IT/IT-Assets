# =============================================================================
# 资产管理系统 · 生产镜像（多阶段 / 非 root / 自带健康检查）
# 构建：从 asset-system/ 作为 context
#   docker build -f engineering/Dockerfile -t it-assets:2.1 .
# 真实 LDAPS 联调时加 --build-arg INSTALL_LDAP=1
#
# 注意：镜像内绝不 COPY data/（运行时缓存）与 tests/；绝不带 --reset 启动，
# 种子数据只在显式执行 docker.sh init-db 时装载。
# =============================================================================

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-alpine AS runtime
ARG INSTALL_LDAP=0
ENV NODE_ENV=production \
    ENGINE=pg \
    PORT=8765 \
    TZ=Asia/Shanghai

WORKDIR /app
RUN addgroup -S asset && adduser -S -G asset asset \
    && mkdir -p /app/engineering/reports /app/engineering/data/photos \
    && chown -R asset:asset /app

COPY --from=deps --chown=asset:asset /app/node_modules ./node_modules
COPY --chown=asset:asset package.json ./
COPY --chown=asset:asset server.js ./
COPY --chown=asset:asset public ./public
COPY --chown=asset:asset engineering ./engineering

# ldapts 不是默认依赖：未安装时适配器明确报 LDAP_DRIVER_MISSING，不伪造连接成功
RUN if [ "$INSTALL_LDAP" = "1" ]; then \
      npm install --omit=dev --no-audit --no-fund ldapts; \
    fi

USER asset
EXPOSE 8765

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8765/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# 生产不自动 --reset：数据由 ETL/迁移脚本装入，重启绝不重建种子数据
CMD ["node", "server.js", "--engine=pg"]
