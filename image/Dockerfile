# The agent image. Built by agentctl with the repo root as context: docker build -f image/Dockerfile . (with the Bun
# the release names, the Valkey agentctl built from host/valkey/Dockerfile and the pins in versions.json, which
# image/build-args prints for a build by hand).
ARG BUN_VERSION=1.4.5
ARG VALKEY_IMAGE
ARG NODE_IMAGE
FROM oven/bun:${BUN_VERSION} AS bun
FROM ${VALKEY_IMAGE} AS valkey

# A current git, built here: Debian ships 2.47 and the git project publishes source only. 2.48+ links worktrees by
# relative paths, so git run on a repository from another path (the host's) never takes its worktrees for gone.
# NO_RUST: 2.55+ builds its Rust parts by default and needs cargo; they are optional until git 3.0. The build's
# output goes to a log whose tail is printed when it fails.
FROM ${NODE_IMAGE} AS git
ARG GIT_VERSION
# The checksum kernel.org lists for the tarball (versions.json pins it with the version); empty on an install whose own pin
# predates it, which the dependency upgrade then gives one.
ARG GIT_SHA256
# Debian's mirrors over https, here and below: a network that lets only 443 out builds this image (the node image has the CA list).
RUN test -n "${GIT_VERSION}" && sed -i 's|http://|https://|' /etc/apt/sources.list.d/debian.sources \
 && apt-get update && apt-get install -y --no-install-recommends libcurl4-openssl-dev libexpat1-dev libssl-dev zlib1g-dev \
 && curl -fsSL -o /tmp/git.tar.xz "https://www.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz" \
 && { test -z "${GIT_SHA256}" || echo "${GIT_SHA256}  /tmp/git.tar.xz" | sha256sum -c -; } \
 && tar -xJf /tmp/git.tar.xz -C /tmp \
 && { make -C "/tmp/git-${GIT_VERSION}" -j"$(nproc)" prefix=/usr/local NO_TCLTK=1 NO_GETTEXT=1 NO_PERL=1 NO_PYTHON=1 NO_RUST=1 \
      DESTDIR=/out install >/tmp/git-build.log 2>&1 || { tail -n 40 /tmp/git-build.log >&2; exit 1; }; }

# Node >= 24.22.1 carries the CA list without the distrusted emSign root (see the CA step below).
FROM ${NODE_IMAGE}

ARG DEBIAN_FRONTEND=noninteractive
ARG TTYD_VERSION
# The checksum the release lists for ttyd.x86_64 (pinned with the version; empty on an install whose own pin predates it).
ARG TTYD_SHA256
# The ISO week agentctl builds in: a new week fetches the system packages below afresh (gh, Chrome, Docker, fixes).
ARG REFRESH

# Base and dev tools, gh, the browser stack, the Android emulator's runtime libraries (SDK comes from the host) and the iOS simulator's (x86sim comes from the host).
RUN test -n "${TTYD_VERSION}" && echo "system packages of ${REFRESH:-this build}" \
 && sed -i 's|http://|https://|' /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      git tmux jq ripgrep curl ca-certificates gnupg python3 python3-venv supervisor \
      openssh-client less unzip procps build-essential file \
      nano vim htop wget zip tree rsync lsof bash-completion man-db btrfs-progs \
      iputils-ping dnsutils netcat-openbsd postgresql-client redis-tools sqlite3 \
      xvfb x11vnc novnc websockify fonts-liberation fonts-noto-color-emoji fonts-noto-cjk \
      libpulse0 libgl1 libegl1 libgbm1 libnss3 libxcomposite1 libxcursor1 libxi6 libxtst6 libxdamage1 libxrandr2 \
      libxkbfile1 libasound2t64 libdbus-1-3 libbsd0 \
      libvulkan1 mesa-vulkan-drivers libglvnd0 libxext6 libx11-6 openssl iproute2 \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=amd64 signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg \
 && echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
      > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update && apt-get install -y --no-install-recommends gh google-chrome-stable \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL -o /usr/local/bin/ttyd "https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}/ttyd.x86_64" \
 && { test -z "${TTYD_SHA256}" || echo "${TTYD_SHA256}  /usr/local/bin/ttyd" | sha256sum -c -; } \
 && chmod 755 /usr/local/bin/ttyd

# pctx: code mode's MCP server (apps/backend/src/features/connectors/utils/codemode.ts), pinned by version and checksum; its Deno sandbox is built in.
ARG PCTX_VERSION
ARG PCTX_SHA256
RUN test -n "${PCTX_VERSION}" && test -n "${PCTX_SHA256}" && curl -fsSL -o /tmp/pctx.tar.gz \
      "https://github.com/portofcontext/pctx/releases/download/v${PCTX_VERSION}/pctx-x86_64-unknown-linux-gnu.tar.gz" \
 && echo "${PCTX_SHA256}  /tmp/pctx.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/pctx.tar.gz -C /tmp pctx-x86_64-unknown-linux-gnu/pctx \
 && install -m 755 /tmp/pctx-x86_64-unknown-linux-gnu/pctx /usr/local/bin/pctx \
 && rm -rf /tmp/pctx.tar.gz /tmp/pctx-x86_64-unknown-linux-gnu && pctx --version

# codebase-memory-mcp: the code index every agent's chats ask over MCP (apps/backend/src/features/code-index/utils/codeindex.ts), one static
# binary pinned by version and checksum. The portable build: it runs on any glibc.
ARG CBM_VERSION
ARG CBM_SHA256
RUN test -n "${CBM_VERSION}" && test -n "${CBM_SHA256}" && curl -fsSL -o /tmp/cbm.tar.gz \
      "https://github.com/DeusData/codebase-memory-mcp/releases/download/v${CBM_VERSION}/codebase-memory-mcp-linux-amd64-portable.tar.gz" \
 && echo "${CBM_SHA256}  /tmp/cbm.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/cbm.tar.gz -C /tmp codebase-memory-mcp \
 && install -m 755 /tmp/codebase-memory-mcp /usr/local/bin/codebase-memory-mcp \
 && rm -f /tmp/cbm.tar.gz /tmp/codebase-memory-mcp && codebase-memory-mcp --version

# rtk-oss: compresses shell output before the model reads it (wrappers: image/rtk-shims). The Apache-2.0 edition (same
# filters; the full `rtk` carries BUSL-1.1 code), one static binary pinned by version and checksum. Its x86_64 builds need
# AVX2 (rtk-ai/rtk#5526): on an older CPU it is left out, and the wrappers run every command untouched.
ARG RTK_VERSION
ARG RTK_SHA256
RUN test -n "${RTK_VERSION}" && test -n "${RTK_SHA256}" && curl -fsSL -o /tmp/rtk.tar.gz \
      "https://github.com/rtk-ai/rtk/releases/download/v${RTK_VERSION}/rtk-oss-x86_64-unknown-linux-musl.tar.gz" \
 && echo "${RTK_SHA256}  /tmp/rtk.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/rtk.tar.gz -C /tmp rtk \
 && install -m 755 /tmp/rtk /usr/local/bin/rtk \
 && rm -f /tmp/rtk.tar.gz /tmp/rtk \
 && { rtk --version || { echo "rtk cannot run on this CPU: left out" >&2; rm /usr/local/bin/rtk; }; }

# Per-agent Docker engine: root via sudo under Sysbox, rootless when unconfined (see agent-dockerd).
RUN curl -fsSL https://download.docker.com/linux/debian/gpg | gpg --dearmor -o /usr/share/keyrings/docker.gpg \
 && echo "deb [arch=amd64 signed-by=/usr/share/keyrings/docker.gpg] https://download.docker.com/linux/debian trixie stable" \
      > /etc/apt/sources.list.d/docker.list \
 && apt-get update && apt-get install -y --no-install-recommends \
      docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin docker-ce-rootless-extras \
      uidmap slirp4netns iptables iproute2 libcap2-bin sudo \
 && rm -rf /var/lib/apt/lists/* \
 # setuid newuidmap drops CAP_SETFCAP, which newer kernels need ("write to uid_map failed"): use file caps.
 && chmod u-s /usr/bin/newuidmap /usr/bin/newgidmap \
 && setcap cap_setuid,cap_setfcap+ep /usr/bin/newuidmap \
 && setcap cap_setgid,cap_setfcap+ep /usr/bin/newgidmap

# Distrust the compromised "emSign ECC Root CA - G3" ahead of Debian's fix (Node uses its own list, see FROM).
RUN apt-get update && apt-get -y upgrade && rm -rf /var/lib/apt/lists/* \
 && sed -i 's|^mozilla/emSign_ECC_Root_CA_-_G3.crt$|!mozilla/emSign_ECC_Root_CA_-_G3.crt|' /etc/ca-certificates.conf \
 && update-ca-certificates --fresh >/dev/null

# Agent user, rootless-Docker id ranges, docker group, sudo rule, runtime dir; interactive bash loads load-env.sh.
RUN usermod -l agent -d /home/agent -m node && groupmod -n agent node \
 && install -d -o agent -g agent /workspace /home/linuxbrew /home/agent/.local/share/x86sim /usr/local/lib/agent-shims \
 && chown agent:agent /home/agent/.local /home/agent/.local/share \
 && install -d -m 755 /etc/agent /etc/claude-code /etc/codex /etc/t3code /opt/android-sdk /opt/ios /usr/local/lib/agentlab \
 && install -d -o agent -g agent -m 700 /run/user/1000 /run/agent \
 && echo 'agent:100000:65536' > /etc/subuid && echo 'agent:100000:65536' > /etc/subgid \
 && usermod -aG docker agent \
 && echo 'agent ALL=(root) NOPASSWD: /usr/local/sbin/agent-dockerd-root ""' > /etc/sudoers.d/agent-dockerd \
 && chmod 440 /etc/sudoers.d/agent-dockerd && visudo -cqf /etc/sudoers.d/agent-dockerd \
 && echo '. /etc/agent/load-env.sh' >> /etc/bash.bashrc \
 # The edge serves noVNC under /_agentlab/browser/ (prefix stripped): its websocket path must say so.
 && printf '%s\n' '<!doctype html><meta http-equiv="refresh" content="0; url=vnc.html?autoconnect=1&resize=scale&path=_agentlab/browser/websockify">' \
      > /usr/share/novnc/index.html

# Our programs run on Bun of their own (root-owned; the agent's ~/.bun is for its CLIs); the agent's queue (Valkey,
# supervisord's `queue`). Their code is not in the image: it is the current release (apps/agentctl/src/features/stacks/utils/release.ts), which
# the agent's container mounts read-only (see the end of this file).
COPY --from=bun /usr/local/bin/bun /opt/agentlab/bun/bun
COPY --from=valkey /valkey-server /valkey-cli /usr/local/bin/
COPY --chmod=755 image/entrypoint.sh /usr/local/bin/agent-entrypoint
COPY --chmod=755 image/agent-terminal image/browser-idle-reaper image/chrome-on-demand image/qa-browser image/agent-dockerd \
     image/android-emulator image/adb image/ios-simulator image/agent-teamclaude image/agent-worktree-remove image/agent-t3-connect /usr/local/bin/
COPY --chmod=755 image/agent-dockerd-root /usr/local/sbin/
COPY --chmod=755 image/pgrep /usr/local/bin/
RUN ln -s pgrep /usr/local/bin/pkill
COPY --chmod=644 image/qa-shots.ts image/qa-plan.ts image/qa-page.ts image/qa-check.ts image/qa-clock.ts /usr/local/lib/agentlab/
# helpers go through T3 threads (tracked and shown in T3), not the built-in subagent tools of Claude Code and Codex
COPY --chmod=755 image/use-t3-threads /usr/local/bin/
# one RTK wrapper per command rtk filters, first on PATH in the agents' own tool shells only (image/load-env.sh)
COPY --chmod=755 image/rtk-shims/rtk-shim image/rtk-shims/commands /usr/local/lib/agent-rtk/
# Every launch of Chrome (the browser tool's, an agent's own Playwright script's) goes through image/chrome-gpu.
COPY --chmod=755 image/chrome-gpu /usr/local/lib/agent-chrome
RUN mv /opt/google/chrome/chrome /opt/google/chrome/chrome-bin && mv /usr/local/lib/agent-chrome /opt/google/chrome/chrome
RUN cd /usr/local/lib/agent-rtk && while read -r c; do ln -s rtk-shim "$c"; done < commands && rm commands
# The current git (built above) ahead of Debian's, linking worktrees by relative paths; its shim, first on PATH, sends
# `git worktree add` to agent-git-worktree, which clones the worktree on a disk that can (btrfs).
COPY --from=git /out/usr/local/ /usr/local/
RUN git config --system worktree.useRelativePaths true && git --version
COPY --chmod=755 image/agent-git /usr/local/lib/agent-shims/git
COPY --chmod=644 image/claude-managed-settings.json /etc/claude-code/managed-settings.json
COPY --chmod=644 image/codex-requirements.toml /etc/codex/requirements.toml
COPY --chmod=644 image/codex-config.toml /etc/codex/config.toml
# T3's managed policy (read at its start): T3 Connect, T3's cloud relay, is off. Root-owned and read-only to the agent user;
# every agent's container mounts the cluster's own policy over it (apps/agentctl/src/features/stacks/utils/render.ts, [t3] connect).
COPY --chmod=644 image/t3-policy.json /etc/t3code/policy.json
COPY --chmod=644 image/profile.sh /etc/profile.d/zz-agent.sh
COPY --chmod=644 image/playwright-mcp.json image/agent-instructions.md image/load-env.sh image/tools.sh /etc/agent/
COPY --chmod=644 image/supervisord.conf /etc/agent-supervisord.conf
COPY image/skills /etc/agent/skills
COPY --chmod=755 image/throttle/shim /usr/local/lib/agent-throttle/shim
COPY image/nodump.c /tmp/
RUN gcc -shared -fPIC -O2 -o /usr/local/lib/agent-nodump.so /tmp/nodump.c && rm /tmp/nodump.c
# The build context may be on a Windows drive (everything 777).
RUN chmod -R u=rwX,go=rX /opt/agentlab/bun /etc/agent/skills \
 && /opt/agentlab/bun/bun --version >/dev/null && valkey-server --version >/dev/null

# The release the container mounts at /opt/agentlab/releases: the Accounts app is /opt/agentlab/app (run from its source),
# and each agent command (COMMANDS, from apps/backend/src/entry/agent-tools) a bundle in its bin/, linked into /usr/local/bin where
# the agents' configs and the supervisor name them. The links dangle until the mount is there.
ARG COMMANDS
RUN test -n "${COMMANDS}" && ln -s /opt/agentlab/releases/current /opt/agentlab/app \
 && for c in ${COMMANDS}; do ln -s "/opt/agentlab/app/bin/${c}" "/usr/local/bin/${c}"; done

USER agent
ENV HOME=/home/agent \
    # rtk sends nothing anywhere and has no hook to nag about
    RTK_SUPPRESS_HOOK_WARNING=1 \
    RTK_TELEMETRY_DISABLED=1 \
    DISPLAY=:99 \
    BASH_ENV=/etc/agent/load-env.sh \
    EDITOR=nano \
    VISUAL=nano \
    XDG_RUNTIME_DIR=/run/user/1000 \
    DOCKER_HOST=unix:///run/user/1000/docker.sock \
    # Ryuk must mount the engine's own socket, not the on-demand proxy
    TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE=/run/user/1000/dockerd.sock \
    # the engine publishes container ports on this container's localhost
    TESTCONTAINERS_HOST_OVERRIDE=localhost \
    # our CLIs live in ~/.bun (tools.sh); ~/.npm-global is for the agents' own `npm i -g`
    BUN_INSTALL=/home/agent/.bun \
    NPM_CONFIG_PREFIX=/home/agent/.npm-global \
    # on the projects' own mount, so installs hardlink from the cache instead of copying into every worktree
    BUN_INSTALL_CACHE_DIR=/workspace/.cache/bun-install \
    NPM_CONFIG_STORE_DIR=/workspace/.cache/pnpm-store \
    # no GPU here: PyTorch's CPU build (~0.2 GB) instead of the CUDA one (~5 GB with its nvidia and triton wheels)
    PIP_EXTRA_INDEX_URL=https://download.pytorch.org/whl/cpu \
    UV_TORCH_BACKEND=cpu \
    ANDROID_SDK_ROOT=/opt/android-sdk \
    ANDROID_HOME=/opt/android-sdk \
    ANDROID_AVD_HOME=/home/agent/.android/avd \
    PATH=/usr/local/lib/agent-shims:/home/agent/.local/bin:/home/agent/.bun/bin:/home/agent/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/android-sdk/emulator
WORKDIR /workspace
# T3 can take minutes to install on a fresh home, hence the long start period.
HEALTHCHECK --interval=30s --timeout=10s --retries=3 --start-period=600s --start-interval=5s \
  CMD curl -fs http://localhost:8790/health >/dev/null && curl -fs -o /dev/null http://localhost:7681/_agentlab/terminal/ \
      && curl -fs -o /dev/null http://localhost:3773/ || exit 1
ENTRYPOINT ["/usr/local/bin/agent-entrypoint"]
