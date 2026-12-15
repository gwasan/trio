FROM node:22-bookworm-slim

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.33.4 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY apis ./apis
COPY screens ./screens
COPY platform ./platform
COPY config ./config

RUN pnpm install --frozen-lockfile --ignore-scripts --prod

ENV PORT=8080
EXPOSE 8080

CMD ["node", "--experimental-strip-types", "platform/portal/src/server.ts"]
