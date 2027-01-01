FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

# Installs only the workspace's own trio pin. trio init --tgz-dir writes file:tgz/, so GitHub is not needed.
WORKDIR /app
COPY package.json ./workspace.json
COPY tg[z] ./tgz/
RUN node -e 'const fs = require("fs"); const { dependencies } = JSON.parse(fs.readFileSync("workspace.json")); fs.writeFileSync("package.json", JSON.stringify({ private: true, dependencies: { trio: dependencies.trio } }))' \
 && corepack enable && corepack prepare pnpm@10.33.4 --activate \
 && pnpm install --prod

FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

# git and gh serve GitHub delivery mode. Both come from Debian, so no build step reaches GitHub.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git gh procps \
 && rm -rf /var/lib/apt/lists/*

COPY --from=0 /app/node_modules /app/node_modules

RUN npm install -g opencode-ai@1.19.6 && opencode --version \
 && mkdir -p /opt/opencode-plugin /opt/playwright \
 && npm install --prefix /opt/opencode-plugin --omit=dev @opencode-ai/plugin@1.19.6 \
 && npm install --prefix /opt/playwright --omit=dev playwright@1.66.0 @playwright/test@1.66.0 @axe-core/playwright@4.14.1 axe-core@4.14.1 \
 && /opt/playwright/node_modules/.bin/playwright install --with-deps chromium \
 && chmod -R a+rX /opt/opencode-plugin /opt/playwright /root/.cache/ms-playwright

ENV TRIO_BUILDER_DRIVER=opencode
ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080
CMD ["node", "/app/node_modules/trio/dist/platform/portal/src/server.js"]
