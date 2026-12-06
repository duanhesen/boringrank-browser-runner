FROM mcr.microsoft.com/playwright:v1.52.0-noble

WORKDIR /app

COPY package.json tsconfig.json ./
RUN npm install --omit=dev && npm install --no-save typescript @types/node @types/ws

COPY src ./src
RUN npx tsc

RUN mkdir -p /data/profiles /tmp/br-uploads

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787
ENV DATA_DIR=/data
ENV MAX_ACTIVE_CONTEXTS=3
ENV MAX_LIVE_TABS=6
ENV CONTEXT_IDLE_TTL_MS=300000

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
