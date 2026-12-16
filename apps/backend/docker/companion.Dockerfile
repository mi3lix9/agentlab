# Base image for companions: Bun, the launcher and the template's installed dependencies. The code is NOT in the image:
# it is the owner's agent's checkout, mounted read-only at /app (companion-launcher.ts). Built by agentctl with the
# release as context, after it made dist/companion-template (the template with its bun.lock):
#   docker build -f apps/backend/docker/companion.Dockerfile .
ARG BUN_VERSION=1.4.5
FROM oven/bun:${BUN_VERSION}-slim AS build
WORKDIR /opt/companion
COPY dist/companion-template/package.json dist/companion-template/bun.lock dist/companion-template/bunfig.toml ./
COPY dist/companion-template/apps/backend/package.json apps/backend/package.json
COPY dist/companion-template/packages/ packages/
RUN bun install --frozen-lockfile --production --silent \
 && sha256sum bun.lock | cut -d' ' -f1 > bun.lock.sha256
COPY apps/backend/docker/companion-launcher.ts ./launcher.ts
RUN bun build ./launcher.ts --target=bun --outfile /opt/companion/launcher.js

FROM oven/bun:${BUN_VERSION}-slim
COPY --from=build /opt/companion/node_modules/ /opt/companion/node_modules/
COPY --from=build /opt/companion/launcher.js /opt/companion/launcher.js
COPY --from=build /opt/companion/bun.lock.sha256 /etc/companion/bun.lock.sha256
USER 1000:1000
WORKDIR /app
CMD ["bun", "/opt/companion/launcher.js"]
