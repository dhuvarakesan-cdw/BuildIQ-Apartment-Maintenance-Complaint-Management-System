# syntax=docker/dockerfile:1
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
RUN npm run build

FROM nginxinc/nginx-unprivileged:stable-alpine
COPY --from=build /app/dist /usr/share/nginx/html
USER root
RUN <<'SETUP'
cat > /etc/nginx/conf.d/default.conf <<'NGINX'
server {
    listen 8080;
    server_name _;
    root /usr/share/nginx/html;
    access_log off;
    error_log /dev/null;

    location ~ ^/api(?:/|$) {
        resolver 127.0.0.11 valid=10s ipv6=off;
        set $upstream http://api:8000;
        client_max_body_size 33m;
        proxy_http_version 1.1;
        proxy_request_buffering off;
        proxy_pass $upstream;
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
NGINX
SETUP
USER 101
EXPOSE 8080
