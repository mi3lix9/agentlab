# The hub's runtime: Bun. Its code and its web app are not in the image: they are the current release, which the stack
# mounts read-only and starts the program from (built by apps/agentctl/src/features/stacks/release.service.ts). Built by
# agentctl: docker build -f apps/backend/docker/hub.Dockerfile .
ARG BUN_VERSION=1.4.5
FROM oven/bun:${BUN_VERSION}-slim
EXPOSE 8080 8081
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=1s CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:8080/health'); process.exit(r.ok ? 0 : 1)"]
