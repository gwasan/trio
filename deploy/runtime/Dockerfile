FROM public.ecr.aws/docker/library/node:22-bookworm-slim

WORKDIR /srv
COPY deploy/runtime/serve.mjs deploy/runtime/providers.mjs /srv/

ENV PORT=8091
ENV TRIO_PROVIDER=fake
EXPOSE 8091
USER node

# Process entry for the chief of staff, engineer, and tester.
# TRIO_RUNTIME_IMAGE and images.runtime are the swap point when the runtime package moves.
CMD ["node", "/srv/serve.mjs"]
