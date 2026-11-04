# syntax=docker/dockerfile:1
#
# lizner.pl na Google Cloud Run (projekt GCP „lizner”).
# Budowany przez .github/workflows/gcp-deploy.yml.
#
# Strona już przy buildzie pyta MongoDB o listę podstron (generateStaticParams),
# więc build dostaje MONGODB_URI i PAYLOAD_SECRET jako sekrety BuildKit — są
# dostępne tylko w tym jednym kroku i nie zostają w żadnej warstwie obrazu.

FROM node:18-bullseye-slim AS build
WORKDIR /app

COPY package.json yarn.lock .npmrc ./
RUN yarn install --frozen-lockfile --network-timeout 600000

COPY . .

ARG NEXT_PUBLIC_APP_URL
ARG NEXT_PUBLIC_SERVER_URL
ARG NEXT_PUBLIC_S3_ENDPOINT
ARG NEXT_PUBLIC_S3_BUCKET
ARG PAYLOAD_PUBLIC_SERVER_URL
ARG PAYLOAD_CONFIG_PATH
ENV NEXT_TELEMETRY_DISABLED=1 \
    NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL \
    NEXT_PUBLIC_SERVER_URL=$NEXT_PUBLIC_SERVER_URL \
    NEXT_PUBLIC_S3_ENDPOINT=$NEXT_PUBLIC_S3_ENDPOINT \
    NEXT_PUBLIC_S3_BUCKET=$NEXT_PUBLIC_S3_BUCKET \
    PAYLOAD_PUBLIC_SERVER_URL=$PAYLOAD_PUBLIC_SERVER_URL \
    PAYLOAD_CONFIG_PATH=$PAYLOAD_CONFIG_PATH

RUN --mount=type=secret,id=mongodb_uri --mount=type=secret,id=payload_secret \
    MONGODB_URI="$(cat /run/secrets/mongodb_uri)" \
    MONGO_URL="$(cat /run/secrets/mongodb_uri)" \
    PAYLOAD_SECRET="$(cat /run/secrets/payload_secret)" \
    yarn build

FROM node:18-bullseye-slim AS run
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=8080
COPY --from=build --chown=node:node /app ./
USER node
EXPOSE 8080
CMD ["sh", "-c", "exec node_modules/.bin/next start -p ${PORT:-8080}"]
