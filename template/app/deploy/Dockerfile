FROM public.ecr.aws/docker/library/node:22-bookworm-slim

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.33.4 --activate

COPY package.json pnpm-workspace.yaml .npmrc trio.config.yaml ./
COPY apis ./apis
COPY screens ./screens
COPY config ./config
COPY deploy ./deploy

RUN pnpm install --ignore-scripts

ENV PORT=8080
ENV TRIO_APP_ROOT=/app
EXPOSE 8080

CMD ["pnpm", "exec", "trio", "dev"]
