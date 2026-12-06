FROM mcr.microsoft.com/playwright:v1.52.0-noble

WORKDIR /app

COPY package.json tsconfig.json ./
RUN npm install --omit=dev && npm install --no-save typescript @types/node

COPY src ./src
RUN npx tsc

RUN mkdir -p /data/profiles /tmp/br-uploads

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787
ENV DATA_DIR=/data

EXPOSE 8787

CMD ["node", "dist/index.js"]
