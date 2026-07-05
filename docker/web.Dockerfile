# syntax=docker/dockerfile:1
# Vaka web — build the Vite SPA, serve it from nginx.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/package.json
COPY apps/api/package.json apps/api/package.json
RUN --mount=type=cache,target=/root/.npm npm ci
COPY . .
# Same-origin API by default; nginx proxies /api -> api service.
# Must match the name the client reads (src/lib/api.ts → VITE_API_BASE_URL).
ARG VITE_API_BASE_URL=/api
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL
RUN npm run build -w web

FROM nginx:1.31-alpine AS runtime
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
