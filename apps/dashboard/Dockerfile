# syntax=docker/dockerfile:1
# Imagen de producción del dashboard (Next.js). El despliegue recomendado es Vercel
# (docs/delivery-agent/PRODUCCION.md §3.5); esta imagen es la alternativa autoalojada.
# Construir desde la raíz del repo, pasando las variables públicas (se fijan en build):
#   docker build -f apps/dashboard/Dockerfile \
#     --build-arg NEXT_PUBLIC_API_URL=https://api.<dominio> -t closy-dashboard .

FROM node:20-alpine AS base
RUN corepack enable
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
WORKDIR /repo

FROM base AS build
ARG NEXT_PUBLIC_API_URL
ARG NEXT_PUBLIC_FEATURES_MODE=mvp
ARG NEXT_PUBLIC_MULTI_CHANNEL_ENABLED=false
ARG NEXT_PUBLIC_INSTAGRAM_ENABLED=false
ARG NEXT_PUBLIC_INDUSTRIES_ENABLED=false
ARG NEXT_PUBLIC_PLAYBOOK_EDITOR_ENABLED=false
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL \
    NEXT_PUBLIC_FEATURES_MODE=$NEXT_PUBLIC_FEATURES_MODE \
    NEXT_PUBLIC_MULTI_CHANNEL_ENABLED=$NEXT_PUBLIC_MULTI_CHANNEL_ENABLED \
    NEXT_PUBLIC_INSTAGRAM_ENABLED=$NEXT_PUBLIC_INSTAGRAM_ENABLED \
    NEXT_PUBLIC_INDUSTRIES_ENABLED=$NEXT_PUBLIC_INDUSTRIES_ENABLED \
    NEXT_PUBLIC_PLAYBOOK_EDITOR_ENABLED=$NEXT_PUBLIC_PLAYBOOK_EDITOR_ENABLED
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile
RUN pnpm --filter @closy-bot/dashboard build

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=build --chown=node:node /repo /repo
USER node
WORKDIR /repo/apps/dashboard
EXPOSE 3000
CMD ["pnpm", "start"]
