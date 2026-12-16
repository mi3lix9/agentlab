# A person's channels service, its runtime: Bun. Its code is not in the image: it is the current release, which the stack
# mounts read-only and starts the program from (built by apps/agentctl/src/features/stacks/release.service.ts). Built by
# agentctl: docker build -f apps/backend/docker/channels.Dockerfile .
ARG BUN_VERSION=1.4.5
FROM oven/bun:${BUN_VERSION}-slim
USER 10003:10003
EXPOSE 8794 8791
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=1s CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:8794/healthz'); process.exit(r.ok ? 0 : 1)"]
