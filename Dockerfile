# Stage 1: build React frontend
FROM node:20-alpine AS frontend
WORKDIR /app
COPY package*.json ./
# better-sqlite3 is a server dependency but npm ci installs it here too.
# There is no musl prebuild, so the frontend stage needs a compiler.
RUN apk add --no-cache python3 make g++ && npm ci && apk del python3 make g++
COPY . .
RUN npm run build

# Stage 2: production runtime
FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN apk add --no-cache python3 make g++ && \
    npm ci --only=production && \
    apk del python3 make g++
COPY --from=frontend /app/dist ./dist
COPY server ./server
EXPOSE 3003
CMD ["node", "server/index.js"]
