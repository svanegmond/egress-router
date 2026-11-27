# Shared egress router image. Build: docker build -t egress-router:local egress
# Host wiring (Compose, unit, state directory) stays in infra.
FROM node:22-bookworm-slim
WORKDIR /opt/egress
COPY . ./
USER node
EXPOSE 8888
CMD ["node", "server.mjs"]
