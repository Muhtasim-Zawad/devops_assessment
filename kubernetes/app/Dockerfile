FROM node:22-alpine
WORKDIR /app
COPY package.json .
RUN npm install --omit=dev
COPY server.js .
ARG VERSION=v1
ENV APP_VERSION=$VERSION
EXPOSE 3000
CMD ["node", "server.js"]
