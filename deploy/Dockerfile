FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY public ./public
COPY scripts ./scripts
COPY server.js database.js rules.js schema.sql ./
USER node
CMD ["node","server.js"]
