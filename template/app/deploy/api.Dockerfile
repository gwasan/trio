FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.33.4 --activate

COPY package.json pnpm-workspace.yaml .npmrc ./
COPY apps ./apps
COPY config ./config
# trio init --tgz-dir pins file:tgz packages. The glob copies nothing when tgz/ is absent.
COPY tg[z] ./tgz/

RUN pnpm install --ignore-scripts

ARG TEAM
ENV TEAM=${TEAM}
ENV PORT=3000

WORKDIR /app/apps/${TEAM}/api

RUN pnpm exec nest build

EXPOSE 3000

CMD node dist/main.js
