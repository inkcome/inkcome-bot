# Ink farming bot. Node 24 is required for the built-in SQLite module (node:sqlite).
FROM node:24-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts

# Run node directly (not through npm/npx) so it receives SIGTERM on redeploy and can finish running rounds first.
CMD ["node", "--import", "tsx", "src/index.ts"]
