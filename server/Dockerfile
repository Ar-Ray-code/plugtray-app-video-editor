FROM node:24-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /srv
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
COPY public ./public
COPY app ./app
COPY skill ./skill
ENV NODE_ENV=production PORT=8240 DATA_DIR=/data APP_DIR=/srv/app
EXPOSE 8240
CMD ["node", "src/server.mjs"]
