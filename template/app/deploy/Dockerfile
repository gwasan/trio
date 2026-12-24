FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.33.4 --activate

COPY package.json pnpm-workspace.yaml .npmrc trio.config.yaml ./
# A --target-repo workspace has no apps/, and only trio init --tgz-dir writes tgz/. A glob copies nothing then.
COPY app[s] ./apps/
COPY tg[z] ./tgz/
COPY config ./config
COPY deploy ./deploy

RUN pnpm install

ENV PORT=8080
ENV TRIO_APP_ROOT=/app
EXPOSE 8080

CMD ["pnpm", "exec", "trio", "dev"]
