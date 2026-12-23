FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.33.4 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY platform ./platform
COPY packages ./packages
COPY config ./config
COPY migrations ./migrations
COPY template/app/deploy/bedrock.mjs ./template/app/deploy/bedrock.mjs

RUN pnpm install --frozen-lockfile --ignore-scripts --prod

ENV PORT=8080
EXPOSE 8080

CMD ["node", "--experimental-strip-types", "platform/portal/src/server.ts"]
