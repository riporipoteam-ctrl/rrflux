# Flux VM API — zero-dep Node 24 (node:sqlite needs >=22.5; 24 = tested)
FROM node:24-alpine
WORKDIR /app
COPY server.mjs ./
# optional: COPY seed.json ./  (catalogue/announcements/rooms, see seed.example.json)
ENV PORT=8787 DB_PATH=/data/flux-vm.db NODE_ENV=production
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/health || exit 1
CMD ["node", "server.mjs"]
