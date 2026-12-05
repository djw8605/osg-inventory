# syntax=docker/dockerfile:1.7
#
# One image, two commands (the final stage; `test` is a separate target):
#   web:    node server.js           (default CMD; Next.js standalone server)
#   worker: node dist/worker/cli.cjs (single-file bundle; only better-sqlite3 is external)
# plus a read-only stdio MCP server, run on demand: node dist/mcp/cli.cjs --db /data/inventory.db
#
# Alpine keeps the runtime small: no full node_modules (Next's standalone trace instead), and
# git/openssh without Debian's Perl. The pinned Go tools are static binaries and run anywhere.
ARG NODE_VERSION=24

# ---------- dependencies ----------
FROM node:${NODE_VERSION}-alpine AS deps
WORKDIR /app
# Build tools only in case a native module has no prebuilt binary for this platform.
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci

# ---------- build ----------
FROM deps AS build
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build && npm run build:worker

# ---------- pinned CLI tools (checksums from each project's release page) ----------
FROM debian:bookworm-slim AS tools
ARG TARGETARCH
ARG KUSTOMIZE_VERSION=5.8.3
ARG KUSTOMIZE_SHA256_amd64=cb9e31198d3f63b44848bd0afc4c8efc56e6cfef9c93a4a39a211940e6decd61
ARG KUSTOMIZE_SHA256_arm64=9867b76482cfc6d25b546abc1d2b5a32bd137505aba640649b4b378f64f6d68f
ARG HELM_VERSION=4.2.3
ARG HELM_SHA256_amd64=e9b88b4ee95b18c706839c28d3a0220e5bc470e9cd9262410c90793c45ff8b7c
ARG HELM_SHA256_arm64=21abd9354d39b2cd79a8d76be6912cd137a983cbf997193503fb8a6a6e2f2785
ARG SYFT_VERSION=1.57.2
ARG SYFT_SHA256_amd64=ad92bd3ec1b94a3df01d4d0aec199afa9c42b72e86da436ff5f837914d32706b
ARG SYFT_SHA256_arm64=8efe605309c98798e1ee0cffdcf8c05ca26819b4cd44c0b03650f1e963e9bdb6
ARG CRANE_VERSION=0.22.1
ARG CRANE_SHA256_amd64=0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0
ARG CRANE_SHA256_arm64=898c0cff975f898a33e8c4580bdafb0e7c02c7faa33374e946762f97c4ab7110
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
RUN arch="${TARGETARCH:-amd64}"; \
    case "$arch" in amd64) crane_arch=x86_64 ;; arm64) crane_arch=arm64 ;; *) echo "unsupported arch $arch"; exit 1 ;; esac; \
    sha() { local v="$1_SHA256_${arch}"; echo "${!v}"; }; \
    fetch() { curl -fsSL -o "$2" "$1" && echo "$3  $2" | sha256sum -c -; }; \
    fetch "https://github.com/kubernetes-sigs/kustomize/releases/download/kustomize%2Fv${KUSTOMIZE_VERSION}/kustomize_v${KUSTOMIZE_VERSION}_linux_${arch}.tar.gz" /tmp/kustomize.tgz "$(sha KUSTOMIZE)"; \
    tar -xzf /tmp/kustomize.tgz -C /usr/local/bin kustomize; \
    fetch "https://get.helm.sh/helm-v${HELM_VERSION}-linux-${arch}.tar.gz" /tmp/helm.tgz "$(sha HELM)"; \
    tar -xzf /tmp/helm.tgz -C /usr/local/bin --strip-components=1 "linux-${arch}/helm"; \
    fetch "https://github.com/anchore/syft/releases/download/v${SYFT_VERSION}/syft_${SYFT_VERSION}_linux_${arch}.tar.gz" /tmp/syft.tgz "$(sha SYFT)"; \
    tar -xzf /tmp/syft.tgz -C /usr/local/bin syft; \
    fetch "https://github.com/google/go-containerregistry/releases/download/v${CRANE_VERSION}/go-containerregistry_Linux_${crane_arch}.tar.gz" /tmp/crane.tgz "$(sha CRANE)"; \
    tar -xzf /tmp/crane.tgz -C /usr/local/bin crane; \
    chmod 0755 /usr/local/bin/kustomize /usr/local/bin/helm /usr/local/bin/syft /usr/local/bin/crane; \
    rm -f /tmp/*.tgz

# ---------- test suite (docker compose --profile test run --rm test) ----------
FROM deps AS test
RUN apk add --no-cache git ca-certificates
COPY --from=tools /usr/local/bin/kustomize /usr/local/bin/helm /usr/local/bin/syft /usr/local/bin/crane /usr/local/bin/
COPY . .
CMD ["npx", "vitest", "run"]

# ---------- runtime ----------
FROM node:${NODE_VERSION}-alpine AS runtime
RUN apk add --no-cache git openssh-client ca-certificates
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    SYFT_CHECK_FOR_APP_UPDATE=false
COPY --from=tools /usr/local/bin/kustomize /usr/local/bin/helm /usr/local/bin/syft /usr/local/bin/crane /usr/local/bin/
# Web: the standalone server with its traced node_modules (includes better-sqlite3 for the worker too).
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
# Worker and MCP server: single-file bundles.
COPY --from=build /app/dist ./dist
COPY --from=build /app/config ./config
# Named volumes inherit this ownership, so the non-root user can write the database.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
CMD ["node", "server.js"]
