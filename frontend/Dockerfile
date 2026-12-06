FROM node:20-alpine AS builder

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci

COPY . .
RUN npm run build

# ── Express serving ───────────────────────────────────────────────────────────
FROM node:20-alpine AS final

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --only=production

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server.js ./server.js

# Unprivileged user, so listen above 1024 (Kubernetes does not let non-root bind :80).
ENV PORT=8080
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s CMD wget -qO /dev/null http://127.0.0.1:8080/ || exit 1
CMD ["npm", "start"]
