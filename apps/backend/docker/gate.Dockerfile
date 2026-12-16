# The gate's runtime (Traefik's forwardAuth): Bun and the gate's user. Its code is not in the image: it is the current
# release, which the stack mounts read-only and starts the program from (built by
# apps/agentctl/src/features/stacks/release.service.ts). Built by agentctl: docker build -f apps/backend/docker/gate.Dockerfile .
ARG BUN_VERSION=1.4.5
FROM oven/bun:${BUN_VERSION}-slim
# its secrets on the host are this uid's and group's (agentctl's GATE_UID)
RUN groupadd --system --gid 10001 gate && useradd --system --no-create-home --uid 10001 --gid 10001 gate
USER gate
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=1s CMD ["bun", "-e", "const r = await fetch('http://127.0.0.1:8080/health'); process.exit(r.ok ? 0 : 1)"]
