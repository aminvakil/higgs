FROM node:26

WORKDIR /app
COPY package.json package-lock.json ./
COPY plugins/telegram/package.json ./plugins/telegram/
RUN npm ci --omit=dev --no-audit --no-fund

COPY pi.json /etc/pi/pi.json
COPY plugins/ ./plugins/

ENV PATH="/app/node_modules/.bin:${PATH}"

USER node
CMD ["pi-roam", "server"]
