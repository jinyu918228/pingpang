FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY features ./features
ENV NODE_ENV=production
COPY scripts ./scripts
COPY guard.js target.json server.js database.js rules.js schema.sql ./
USER node
CMD ["node","server.js"]
