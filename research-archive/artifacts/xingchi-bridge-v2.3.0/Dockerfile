FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json ./
COPY src ./src
COPY vendor ./vendor

RUN mkdir -p /data && chown -R node:node /data /app
USER node

EXPOSE 18790
CMD ["node", "src/adapter.mjs"]
