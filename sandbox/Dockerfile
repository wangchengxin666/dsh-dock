# ---------------------------------------------------------------------------
# Binary sources: reuse the official images instead of downloading tarballs.
# ---------------------------------------------------------------------------
# Full image prefix for Docker Hub images. Defaults to Docker Hub; override
# DOCKER_REGISTRY (e.g. your-registry.example.com/docker) in restricted networks.
ARG DOCKER_REGISTRY=docker.io/library
ARG CADDY_VERSION=2.11.9
ARG DEBIAN_VERSION=13-slim

FROM ${DOCKER_REGISTRY}/caddy:${CADDY_VERSION}-alpine AS caddy-bin

# ---------------------------------------------------------------------------
# Runtime image
# ---------------------------------------------------------------------------
FROM ${DOCKER_REGISTRY}/debian:${DEBIAN_VERSION}

ARG NODE_VERSION=24.22.3
ARG DSH_VERSION=0.2.3-alpha.2
ARG INSTALL_BROWSER=false
ARG WORKSPACE_UID=1000
ARG WORKSPACE_GID=1000
# Optional Debian mirror host or URL (e.g. https://mirrors.aliyun.com),
# Node.js dist mirror (e.g. https://mirrors.aliyun.com/nodejs-release),
# npm registry, and PyPI index URL (e.g. https://mirrors.aliyun.com/pypi/simple/).
ARG APT_MIRROR=deb.debian.org
ARG NODE_MIRROR=https://nodejs.org/dist
ARG NPM_REGISTRY=
ARG PIP_INDEX_URL=https://pypi.org/simple/

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=UTC \
    TOOLCHAIN_DIR=/opt/toolchain \
    CHROME_BIN=/usr/bin/chromium \
    CHROMIUM_PATH=/usr/bin/chromium \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium \
    PATH=/opt/toolchain/bin:/usr/local/bin:/home/workspace/.npm-global/bin:/home/workspace/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin

RUN if [ -n "${APT_MIRROR}" ] && [ "${APT_MIRROR}" != "deb.debian.org" ]; then \
      case "${APT_MIRROR}" in \
        http://*|https://*) mirror_url="${APT_MIRROR%/}" ;; \
        *) mirror_url="https://${APT_MIRROR}" ;; \
      esac; \
      sed -i "s|https\\?://deb.debian.org|${mirror_url}|g; s|https\\?://security.debian.org|${mirror_url}|g" /etc/apt/sources.list.d/debian.sources; \
      if [ ! -s /etc/ssl/certs/ca-certificates.crt ] && case "${mirror_url}" in https://*) true;; *) false;; esac; then \
        apt-get -o Acquire::Retries=5 -o Acquire::https::Verify-Peer=false update \
        && apt-get -o Acquire::Retries=5 -o Acquire::https::Verify-Peer=false install -y --no-install-recommends ca-certificates; \
      fi; \
    fi \
 && apt-get -o Acquire::Retries=5 update \
 && apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
      ca-certificates curl wget git openssh-client gnupg \
      build-essential pkg-config libssl-dev zlib1g-dev libffi-dev libsqlite3-dev \
      libicu-dev libunwind8 \
      python3 python3-venv python3-pip python3-dev pipx \
      jq ripgrep fd-find unzip zip xz-utils tar less nano vim-tiny tmux cron \
      procps htop iproute2 dnsutils netcat-openbsd rsync file tzdata \
      supervisor bubblewrap \
      locales fontconfig fonts-wqy-microhei \
 && localedef -i zh_CN -f UTF-8 zh_CN.UTF-8 \
 && fc-cache -f \
 && rm -rf /var/lib/apt/lists/* \
 && ln -sf /usr/bin/fdfind /usr/local/bin/fd

# Optional Headless Chromium + Xvfb layer (enable with --build-arg INSTALL_BROWSER=true)
RUN if [ "${INSTALL_BROWSER}" = "true" ]; then \
      apt-get -o Acquire::Retries=5 update \
      && apt-get -o Acquire::Retries=5 install -y --no-install-recommends chromium xvfb dbus-x11 \
      && rm -rf /var/lib/apt/lists/*; \
    fi

# ---------------------------------------------------------------------------
# Node.js (DSH itself requires Node >= 24.9)
# ---------------------------------------------------------------------------
# Set automatically by BuildKit; default keeps plain docker build on amd64.
ARG TARGETARCH=amd64
RUN set -eux; \
    case "${TARGETARCH}" in \
      amd64) node_arch=x64 ;; \
      arm64) node_arch=arm64 ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    node_mirror="${NODE_MIRROR:-https://nodejs.org/dist}"; \
    case "${node_mirror}" in \
      http://*|https://*) node_mirror="${node_mirror%/}" ;; \
      *) node_mirror="https://${node_mirror%/}" ;; \
    esac; \
    curl -fsSL --retry 3 "${node_mirror}/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" -o /tmp/node.tar.xz; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner; \
    rm -f /tmp/node.tar.xz; \
    node --version; npm --version

# npm >= 11.6 blocks dependency install scripts unless approved. DSH needs
# node-pty's prebuild and koffi's native build, so allow the pinned packages'
# scripts explicitly for this build-time install.
ARG DSH_PACKAGE_VERSION=
RUN set -eux; \
    registry_flag=""; \
    if [ -n "${NPM_REGISTRY}" ]; then registry_flag="--registry=${NPM_REGISTRY}"; fi; \
    dsh_ver="${DSH_PACKAGE_VERSION:-${DSH_VERSION}}"; \
    npm install -g --no-fund --no-audit --dangerously-allow-all-scripts ${registry_flag} \
      "pnpm@10" "@deepseek-ai/dsh@${dsh_ver}" \
 && npm cache clean --force

# ---------------------------------------------------------------------------
# Reverse proxy binary
# ---------------------------------------------------------------------------
COPY --from=caddy-bin /usr/bin/caddy /usr/local/bin/caddy

# ---------------------------------------------------------------------------
# Optional custom / enterprise CA bundle. Installed only if PEM certificates
# are present in sandbox/ca-bundle.crt, or mounted into /etc/dsh/ca/*.crt at runtime.
# ---------------------------------------------------------------------------
RUN mkdir -p /etc/dsh/ca
COPY sandbox/ca-bundle.crt /tmp/ca-bundle.crt
RUN if grep -q "^-----BEGIN CERTIFICATE-----" /tmp/ca-bundle.crt 2>/dev/null; then \
      cp /tmp/ca-bundle.crt /usr/local/share/ca-certificates/custom-ca-bundle.crt; \
      update-ca-certificates; \
    fi \
 && rm -f /tmp/ca-bundle.crt

# Node uses its own store; Go/Python/git honor these. The file is regenerated
# by update-ca-certificates and includes both Debian roots and any custom CAs.
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    CURL_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    GIT_SSL_CAINFO=/etc/ssl/certs/ca-certificates.crt

# ---------------------------------------------------------------------------
# uv (Python package & runtime manager, installed via pip using PIP_INDEX_URL)
# ---------------------------------------------------------------------------
RUN set -eux; \
    pip_index="${PIP_INDEX_URL:-https://pypi.org/simple/}"; \
    trusted_flag=""; \
    case "${pip_index}" in \
      http://*) trusted_host="${pip_index#http://}"; trusted_host="${trusted_host%%/*}"; trusted_host="${trusted_host%%:*}"; trusted_flag="--trusted-host ${trusted_host}" ;; \
    esac; \
    pip3 install --no-cache-dir --break-system-packages --root-user-action=ignore \
      --index-url "${pip_index}" ${trusted_flag} uv; \
    uv --version; \
    uvx --version

# ---------------------------------------------------------------------------
# Optional custom toolchains (installed into /opt/toolchain when INSTALL_TOOLCHAIN=true).
# Scripts in sandbox/toolchain/toolchain.d/*.sh run in sorted filename order.
# ---------------------------------------------------------------------------
ARG INSTALL_TOOLCHAIN=false
COPY sandbox/toolchain/ /tmp/toolchain-src/
RUN find /tmp/toolchain-src -type f -name '*.sh' -exec sed -i 's/\r$//' {} + \
 && chmod +x /tmp/toolchain-src/install.sh \
 && INSTALL_TOOLCHAIN="${INSTALL_TOOLCHAIN}" TARGETARCH="${TARGETARCH}" /tmp/toolchain-src/install.sh \
 && rm -rf /tmp/toolchain-src

# ---------------------------------------------------------------------------
# Users: workspace is the only account the agent runs as; caddy runs the proxy daemon.
# ---------------------------------------------------------------------------
RUN set -eux; \
    groupadd -g "${WORKSPACE_GID}" workspace; \
    useradd -m -u "${WORKSPACE_UID}" -g workspace -s /bin/bash workspace; \
    groupadd -r caddy; \
    useradd -r -g caddy -d /var/lib/caddy -s /usr/sbin/nologin caddy; \
    \
    install -d -o workspace -g workspace -m 0755 /home/workspace /home/workspace/.dsh; \
    install -d -o workspace -g caddy     -m 2775 /home/workspace/.dsh-sandbox /home/workspace/.dsh-sandbox/caddy /home/workspace/.dsh-sandbox/caddy/apps.d; \
    install -d -o caddy     -g caddy     -m 0755 /var/lib/caddy /var/lib/caddy/.config /var/lib/caddy/.local/share; \
    install -d -o workspace -g workspace -m 0755 /home/workspace/.npm-global /home/workspace/.local /home/workspace/.local/bin /home/workspace/logs; \
    \
    printf '# Drop-in Caddy routes. See sandbox-expose(1).\n' > /home/workspace/.dsh-sandbox/caddy/apps.d/00-empty.caddy; \
    chown workspace:caddy /home/workspace/.dsh-sandbox/caddy/apps.d/00-empty.caddy; \
    chmod 0644 /home/workspace/.dsh-sandbox/caddy/apps.d/00-empty.caddy; \
    \
    printf 'prefix=/home/workspace/.npm-global\n' > /home/workspace/.npmrc; \
    chown workspace:workspace /home/workspace/.npmrc

# ---------------------------------------------------------------------------
# Application files & built-in DSH plugins
# ---------------------------------------------------------------------------
COPY sandbox/rootfs/ /
COPY plugins/ /opt/dsh-plugins/
RUN rm -rf /opt/dsh-plugins/*/.test /opt/dsh-plugins/*/node_modules /opt/dsh-plugins/*/.gitignore /opt/dsh-plugins/icons \
 && find /opt/dsh-plugins -type f ! -name '.sync-stamp' -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | awk '{print $1}' > /opt/dsh-plugins/.sync-stamp \
 && chmod -R a+rX /opt/dsh-plugins \
 && sed -i 's/\r$//' \
      /usr/local/bin/dsh-web \
      /usr/local/bin/entrypoint.sh \
      /usr/local/bin/dsh-dock-config \
      /usr/local/bin/render-caddyfile.sh \
      /usr/local/bin/sandbox-cron \
      /usr/local/bin/sandbox-expose \
      /usr/local/bin/sandbox-service \
      /usr/local/bin/user-services \
      /etc/dsh/*.yml \
      /etc/dsh/skills/*/*.md \
      /opt/dsh-gateway-auth/* \
      /etc/profile.d/toolchain.sh \
      /etc/supervisor/supervisord.conf \
 && chmod 0755 /usr /usr/local /usr/local/bin /etc /etc/dsh /etc/profile.d /etc/supervisor /opt /opt/dsh-gateway-auth \
 && chmod -R a+rX /etc/dsh /opt/dsh-gateway-auth \
 && chmod 0755 /usr/local/bin/* \
 && chmod 0644 /etc/profile.d/toolchain.sh /etc/supervisor/supervisord.conf \
 && grep -Fq '/opt/toolchain/env.sh' /etc/bash.bashrc \
    || printf '\n[ -r /opt/toolchain/env.sh ] && . /opt/toolchain/env.sh\n' >> /etc/bash.bashrc

# Pre-initialize the Web profile and install all 6 built-in workbench plugins
# offline during build so fresh container volumes boot in seconds without pnpm
# checking registry.npmjs.org for update-notifier banners.
USER workspace
RUN mkdir -p /home/workspace/.config/pnpm \
 && printf 'update-notifier=false\n' > /home/workspace/.config/pnpm/rc \
 && HOME=/home/workspace DSH_HOME=/home/workspace/.dsh dsh --profile web --help >/dev/null \
 && marker=/home/workspace/.dsh/.auto_installed_plugins \
 && : > "${marker}" \
 && for plugin_dir in custom-theme file-manager sandbox-memory app-gateway webhook-triggers self-evolve; do \
      CI=true npm_config_update_notifier=false pnpm_config_update_notifier=false \
      HOME=/home/workspace DSH_HOME=/home/workspace/.dsh \
        dsh plugin --profile web add "file:/opt/dsh-plugins/${plugin_dir}"; \
      printf '@dsh-dock/%s\n' "${plugin_dir}" >> "${marker}"; \
    done \
 && cp -f /opt/dsh-plugins/.sync-stamp /home/workspace/.dsh/.plugins_sync_stamp
USER root

# Build-time guard: none, basic, and forward_auth Caddyfiles must all parse cleanly.
RUN APPS_DIR=/home/workspace/.dsh-sandbox/caddy/apps.d /usr/local/bin/render-caddyfile.sh /tmp/Caddyfile.none \
 && caddy validate --config /tmp/Caddyfile.none --adapter caddyfile \
 && TEST_HASH=$(caddy hash-password --plaintext test-pass) \
 && CADDY_AUTH_MODE=basic CADDY_AUTH_USER=admin CADDY_AUTH_PASSWORD_HASH="${TEST_HASH}" \
      APPS_DIR=/home/workspace/.dsh-sandbox/caddy/apps.d /usr/local/bin/render-caddyfile.sh /tmp/Caddyfile.basic \
 && caddy validate --config /tmp/Caddyfile.basic --adapter caddyfile \
 && CADDY_AUTH_MODE=forward_auth CADDY_FORWARD_AUTH_URL=http://oauth2-proxy:4180 \
      CADDY_ALLOWED_EMAILS='alice@example.com,bob+work@corp.org' \
      APPS_DIR=/home/workspace/.dsh-sandbox/caddy/apps.d /usr/local/bin/render-caddyfile.sh /tmp/Caddyfile.fwd \
 && caddy validate --config /tmp/Caddyfile.fwd --adapter caddyfile \
 && rm -f /tmp/Caddyfile.none /tmp/Caddyfile.basic /tmp/Caddyfile.fwd

ENV DSH_HOME=/home/workspace/.dsh \
    DSH_PERMISSION_MODE=danger-full-access \
    APPS_DIR=/home/workspace/.dsh-sandbox/caddy/apps.d

WORKDIR /home/workspace
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${CADDY_PORT:-8080}/healthz" || exit 1

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
