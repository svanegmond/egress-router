# Build: docker build -t egress-router:local .
FROM node:22-bookworm-slim
WORKDIR /opt/egress
COPY . ./
USER node
EXPOSE 8888
CMD ["node", "server.mjs"]
