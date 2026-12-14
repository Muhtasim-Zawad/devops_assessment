FROM node:26-alpine
WORKDIR /app
RUN addgroup -S app && adduser -S app -G app

COPY app/package.json app/server.js ./
USER app
EXPOSE 3000
CMD ["node", "server.js"]