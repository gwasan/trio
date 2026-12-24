FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.33.4 --activate

COPY package.json pnpm-workspace.yaml .npmrc ./
COPY apps ./apps
COPY config ./config
COPY deploy ./deploy
# trio init --tgz-dir pins file:tgz packages. The glob copies nothing when tgz/ is absent.
COPY tg[z] ./tgz/

RUN pnpm install --ignore-scripts

ARG TEAM
ARG BASE_PATH
ENV TEAM=${TEAM}
ENV BASE_PATH=${BASE_PATH}
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

RUN node deploy/configure-web.mjs
RUN pnpm --filter "@app/${TEAM}-web" exec next build

EXPOSE 3000

CMD pnpm --filter "@app/${TEAM}-web" exec next start -H 0.0.0.0 -p 3000
