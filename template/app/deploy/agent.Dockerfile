FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

WORKDIR /srv

COPY --chmod=644 agent.mjs bedrock.mjs /srv/

ENV PORT=8090
EXPOSE 8090
RUN mkdir -p /home/node/.cache/packages && chown -R node:node /home/node/.cache

RUN npm install -g opencode-ai@1.19.6 && opencode --version \
 && mkdir -p /opt/opencode-plugin \
 && npm install --prefix /opt/opencode-plugin --omit=dev @opencode-ai/plugin@1.19.6 \
 && chmod -R a+rX /opt/opencode-plugin

ENV TRIO_BUILDER_DRIVER=opencode

USER node

CMD ["node", "/srv/agent.mjs"]
