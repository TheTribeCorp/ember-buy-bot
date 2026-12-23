FROM node:24-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY assets ./assets
RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production
VOLUME ["/app/data"]

CMD ["node", "dist/index.js"]
