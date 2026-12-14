FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY knowledge ./knowledge
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "src/server.js"]
