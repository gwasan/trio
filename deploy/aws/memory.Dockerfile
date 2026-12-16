FROM public.ecr.aws/docker/library/node:22-bookworm-slim

WORKDIR /srv
COPY deploy/aws/memory.mjs /srv/memory.mjs
RUN mkdir -p /data && chown node:node /data

ENV PORT=8000
ENV MEMORY_FILE=/data/memory.json
EXPOSE 8000
VOLUME /data
USER node

CMD ["node", "/srv/memory.mjs"]
