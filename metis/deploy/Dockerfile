FROM node:22-slim AS build
WORKDIR /opt/metis/metis
COPY metis/package*.json ./
RUN npm ci --omit=dev
COPY metis/client client
COPY metis/citations citations
RUN npm run build:client

FROM node:22-slim
WORKDIR /opt/metis/metis
COPY --from=build /opt/metis/metis/node_modules ./node_modules
COPY --from=build /opt/metis/metis/client ./client
COPY metis/agents ./agents
COPY metis/service ./service
COPY metis/citations ./citations
COPY metis/package.json metis/openapi.yaml metis/events.schema.json ./
COPY styles /opt/metis/styles
COPY chrome/content/zotero/locale/csl /opt/metis/chrome/content/zotero/locale/csl
COPY COPYING /opt/metis/COPYING
RUN test -s /opt/metis/styles/apa.csl && test -s /opt/metis/chrome/content/zotero/locale/csl/locales-en-US.xml && mkdir /data && chown node:node /data
ARG METIS_BUILD_REVISION
RUN if [ -n "$METIS_BUILD_REVISION" ]; then \
      test "${#METIS_BUILD_REVISION}" -eq 40 && printf '%s\n' "$METIS_BUILD_REVISION" | grep -xEq '[0-9a-f]{40}' && \
      printf '%s\n' "$METIS_BUILD_REVISION" > build-revision; \
    fi
LABEL org.opencontainers.image.revision=$METIS_BUILD_REVISION
USER node
ENV METIS_BIND=0.0.0.0 METIS_BLOB_ROOT=/data/blobs
EXPOSE 8091
CMD ["node", "service/server.mjs"]
