FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates tzdata \
  && rm -rf /var/lib/apt/lists/*

ENV TZ=Europe/Moscow
ENV NODE_ENV=production
ENV CAPTURE_AUTO_START=true

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY . .
RUN npm run build

RUN mkdir -p /app/captures

EXPOSE 3000

CMD ["node", "server.ts"]
