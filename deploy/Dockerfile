FROM public.ecr.aws/docker/library/node:22-bookworm-slim

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.33.4 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY platform ./platform
COPY packages ./packages
COPY config ./config
COPY migrations ./migrations

RUN pnpm install --frozen-lockfile --ignore-scripts --prod

ENV PORT=8080
EXPOSE 8080

CMD ["node", "--experimental-strip-types", "platform/portal/src/server.ts"]
