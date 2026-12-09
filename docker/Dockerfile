FROM node:22-alpine

WORKDIR /usr/src/app

COPY app/package.json app/package-lock.json ./
RUN npm ci --omit=dev

COPY app/src ./src

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]