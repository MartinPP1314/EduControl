FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY *.js database-schema*.sql ./
COPY views/ views/
COPY public/ public/
ENV NODE_ENV=production PORT=3000 EDUCONTROL_CLOUD_CONTAINER=true
USER node
EXPOSE 3000
CMD ["node", "server.js"]
