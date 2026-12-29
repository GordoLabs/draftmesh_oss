# syntax=docker/dockerfile:1
# ---------------------------------------------------------------------------
# DraftMesh as a container: the same host `npx draftmesh start` runs, with a
# folder store on the mounted volume and builtin sign-in because the bind is not
# loopback.
#
#   docker build -t ghcr.io/gordolabs/draftmesh_oss .
#   docker run -p 127.0.0.1:4400:4400 -v "$PWD:/data" ghcr.io/gordolabs/draftmesh_oss
#
# On Linux, add --user "$(id -u):$(id -g)" so files written to the bind mount
# belong to you. Builtin sign-in over plain http is meant for http://localhost
# on this computer; a team server uses docker-compose.yml (Caddy + TLS).
#
# Three stages. Without --target you get the last one, `runtime`.
# `build` compiles the publishable package (pnpm build:package) and packs it; `runtime` installs that tarball, plus pdfkit for PDF export and
# @workos-inc/node for WorkOS sign-in at the versions the package's own manifest
# names, so the final image holds installed packages and not the source tree.
# `deployer` is another program, the GordoLabs Deployer as a server
# (docs/deployment.md): one bundle, and the Terraform configuration it applies.
# No build secrets, no credential ARGs, and --ignore-scripts on every npm install.
# ---------------------------------------------------------------------------
ARG NODE_IMAGE=node:26-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818

FROM ${NODE_IMAGE} AS build
WORKDIR /src
# The root package.json packageManager version.
RUN npm install -g --ignore-scripts pnpm@10.33.2
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
# The full commit SHA to stamp as gitHead. Optional: the build context has no
# .git, so without it the package carries no gitHead. An empty value is unset
# rather than passed on, because build.mjs refuses anything but a full SHA.
ARG DRAFTMESH_BUILD_COMMIT=
RUN pnpm install --offline --frozen-lockfile \
 && if [ -n "$DRAFTMESH_BUILD_COMMIT" ]; then export DRAFTMESH_BUILD_COMMIT; else unset DRAFTMESH_BUILD_COMMIT; fi \
 && pnpm build:package \
 && mkdir /out && npm pack ./apps/daemon/dist --pack-destination /out \
 && node apps/desktop/build.mjs --server && cp -r apps/desktop/dist-server /deployer

# The Deployer looks for the next line in a repository before it offers to deploy itself from there.
FROM ${NODE_IMAGE} AS deployer
LABEL org.opencontainers.image.source="https://github.com/GordoLabs/draftmesh_oss" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.title="GordoLabs Deployer"
# Terraform and its providers check certificates against the system's own list.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data && chown node:node /data && chmod 700 /data
COPY --from=build /deployer/ /app/
COPY deploy/terraform/ /app/terraform/
COPY apps/desktop/locks/ /app/locks/
ENV NODE_ENV=production \
    DRAFTMESH_BIND=0.0.0.0 \
    DRAFTMESH_PORT=4400 \
    DRAFTMESH_PUBLIC_ORIGIN=http://localhost:4400 \
    DRAFTMESH_DEPLOYER_DATA=/data
WORKDIR /data
VOLUME ["/data"]
USER node
EXPOSE 4400
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node","-e","fetch('http://127.0.0.1:'+(process.env.DRAFTMESH_PORT||4400)+'/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["node", "/app/server.cjs"]

FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.source="https://github.com/GordoLabs/draftmesh_oss" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.title="DraftMesh"
COPY --from=build /out/ /tmp/pkg/
RUN npm install -g --ignore-scripts --omit=dev /tmp/pkg/draftmesh-*.tgz \
 && PDFKIT_VERSION="$(node -p "require('$(npm root -g)/draftmesh/package.json').peerDependencies.pdfkit")" \
 && npm install -g --ignore-scripts --omit=dev "pdfkit@$PDFKIT_VERSION" \
 && WORKOS_VERSION="$(node -p "require('$(npm root -g)/draftmesh/package.json').peerDependencies['@workos-inc/node']")" \
 && npm install -g --ignore-scripts --omit=dev "@workos-inc/node@$WORKOS_VERSION" \
 && rm -rf /tmp/pkg /root/.npm \
 && mkdir -p /data && chown node:node /data
# No DRAFTMESH_AUTH_PROVIDER: a non-loopback bind with no provider named means
# builtin. The meta DB defaults to sqlite:./.draftmesh/meta.db, relative to
# /data, so it lives on the volume too.
ENV NODE_ENV=production \
    DRAFTMESH_BIND=0.0.0.0 \
    DRAFTMESH_PORT=4400 \
    DRAFTMESH_PUBLIC_ORIGIN=http://localhost:4400 \
    DRAFTMESH_STORE=file:/data
WORKDIR /data
VOLUME ["/data"]
USER node
EXPOSE 4400
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node","-e","fetch('http://127.0.0.1:'+(process.env.DRAFTMESH_PORT||4400)+'/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["draftmesh"]
CMD ["start"]
