FROM node:24-alpine
WORKDIR /app
COPY server.mjs ./
ENV PORT=3000
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
