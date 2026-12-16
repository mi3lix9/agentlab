# Valkey for queues outside a Valkey container: the host's (agentlab-queue.service, the host agent) and the one in each
# agent container. Built on the oldest C library agentlab supports (Ubuntu 22.04's glibc), so one binary runs on every
# supported host and in the agent image. Not static: Valkey loads its Lua engine through dlopen, which a static build
# lacks. The version follows the stacks' Valkey image (versions.json), which the dependency upgrade moves.
# Packages come over https only, so a network that lets just 443 out builds it: Ubuntu's base image has no CA list, so
# the first apt-get reads Alpine's until ca-certificates is installed.
FROM alpine:3 AS certs
FROM ubuntu:22.04 AS build
ARG VALKEY_VERSION
COPY --from=certs /etc/ssl/certs/ca-certificates.crt /tmp/bootstrap-ca.crt
RUN test -n "${VALKEY_VERSION}" \
 && sed -i 's|http://|https://|' /etc/apt/sources.list \
 && apt-get -o Acquire::https::CaInfo=/tmp/bootstrap-ca.crt update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::https::CaInfo=/tmp/bootstrap-ca.crt install -y -qq --no-install-recommends \
      ca-certificates >/dev/null \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      build-essential pkg-config curl >/dev/null \
 && curl -fsSL "https://github.com/valkey-io/valkey/archive/refs/tags/${VALKEY_VERSION}.tar.gz" | tar -xz -C /tmp \
 && make -C "/tmp/valkey-${VALKEY_VERSION}" -j"$(nproc)" BUILD_TLS=no USE_SYSTEMD=no >/dev/null \
 && install -D -s -m 755 "/tmp/valkey-${VALKEY_VERSION}/src/valkey-server" /out/valkey-server \
 && install -D -s -m 755 "/tmp/valkey-${VALKEY_VERSION}/src/valkey-cli" /out/valkey-cli \
 && /out/valkey-server --port 0 --unixsocket /tmp/check.sock --daemonize yes \
 && sleep 1 && /out/valkey-cli -s /tmp/check.sock ping | grep -q PONG

FROM scratch
COPY --from=build /out/ /
