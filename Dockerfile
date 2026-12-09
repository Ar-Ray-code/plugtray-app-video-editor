# Builds the static bundle without Node.js on the host:
#   docker build --output type=local,dest=dist [--build-arg VIDEO_EDITOR_API_URL=http://backend:8240] .
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json ./
COPY tools ./tools
COPY src ./src
ARG VIDEO_EDITOR_API_URL=""
RUN VIDEO_EDITOR_API_URL="$VIDEO_EDITOR_API_URL" npm run build

FROM scratch
COPY --from=build /app/dist/ /
