FROM public.ecr.aws/docker/library/node:22-bookworm-slim

WORKDIR /srv
COPY deploy/aws/agent.mjs /srv/agent.mjs

ENV PORT=8091
EXPOSE 8091
USER node

CMD ["node", "/srv/agent.mjs"]
