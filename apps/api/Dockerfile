# syntax=docker/dockerfile:1
# Imagen de producción de la API (NestJS). Construir desde la raíz del repo:
#   docker build -f apps/api/Dockerfile -t closy-api .
# Configuración en runtime solo por variables de entorno (fly secrets); ningún .env entra a la
# imagen (.dockerignore). Ver docs/delivery-agent/PRODUCCION.md §3.4 y §4.

FROM node:20-alpine AS base
# openssl: requerido por los engines de Prisma en Alpine
RUN apk add --no-cache openssl && corepack enable
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
WORKDIR /repo

# -------- build: dependencias, cliente Prisma y compilación --------
FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile
RUN pnpm db:generate
RUN rm -f apps/api/tsconfig.build.tsbuildinfo && pnpm --filter @closy-bot/api build

# -------- runtime --------
FROM base AS runtime
ENV NODE_ENV=production
ENV PORT=3000

# Workspace con node_modules (pnpm usa symlinks entre la raíz y apps/api), el build y el schema
# (para `npx prisma db push` desde una consola de mantenimiento).
COPY --from=build --chown=node:node /repo/package.json /repo/pnpm-workspace.yaml ./
COPY --from=build --chown=node:node /repo/node_modules ./node_modules
COPY --from=build --chown=node:node /repo/prisma ./prisma
COPY --from=build --chown=node:node /repo/apps/api/package.json ./apps/api/package.json
COPY --from=build --chown=node:node /repo/apps/api/node_modules ./apps/api/node_modules
COPY --from=build --chown=node:node /repo/apps/api/dist ./apps/api/dist

USER node
WORKDIR /repo/apps/api
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" > /dev/null || exit 1

CMD ["node", "dist/main"]
