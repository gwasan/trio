FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

WORKDIR /srv
COPY --chmod=644 deploy/aws/memory.mjs /srv/memory.mjs
RUN mkdir -p /data && chown node:node /data

ENV PORT=8000
ENV MEMORY_FILE=/data/memory.sqlite
EXPOSE 8000
VOLUME /data
USER node

CMD ["node", "/srv/memory.mjs"]
