FROM node:26-alpine

RUN apk add --no-cache bash ca-certificates git openssh-client-default openssh-keygen python3

WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts --no-audit --no-fund --prefer-offline
COPY src ./src

ENV HIGGS_HOME=/home/node/.pi PATH="/app/node_modules/.bin:${PATH}"
USER node
CMD ["node", "src/main.ts"]
