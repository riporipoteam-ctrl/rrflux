# Flux VM API — zero-dep Node 24 (node:sqlite needs >=22.5; 24 = tested)
FROM node:24-alpine
WORKDIR /app
# password-compat.mjs (dual-verify login) and replication.mjs (outbox)
# are server.mjs imports; sync.mjs ships too so operators can
# import/verify inside the image.
COPY package.json server.mjs password-compat.mjs replication.mjs replication-relay.mjs sync.mjs seed.json start.sh ./
ENV PORT=8787 DB_PATH=/home/data/flux-vm.db NODE_ENV=production TRUST_PROXY=1
RUN mkdir -p /home/data && chown node:node /home/data
USER node
VOLUME /home/data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/health || exit 1
# start.sh spawns the replication relay when REPL_TOKEN+REPL_CF_BASE are
# set (relay was missing from the image, so a Docker deploy could never
# prove outbound), then execs the server.
CMD ["sh", "start.sh"]
