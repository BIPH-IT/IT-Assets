FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.js ./
COPY public ./public
COPY engineering ./engineering
COPY data ./data
ENV NODE_ENV=production ENGINE=pg PORT=8765 TZ=Asia/Shanghai
EXPOSE 8765
# 不自动 --reset：生产数据由 ETL/迁移脚本装入，重启绝不重建种子数据
CMD ["node", "server.js", "--engine=pg"]
