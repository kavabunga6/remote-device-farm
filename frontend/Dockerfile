ARG NODE_IMAGE=node:22-alpine
ARG NGINX_IMAGE=nginx:stable-alpine
FROM ${NODE_IMAGE} AS devtools
WORKDIR /app
# Pinned upstream bytes and licenses are verified before becoming public assets.
# This layer is independent of normal UI edits; no CDN is contacted at runtime.
COPY devtools ./devtools
RUN node devtools/prepare.mjs --out /devtools

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts bundle-budget.ts ./
COPY src ./src
COPY --from=rdf_ui_messages / /shared/
COPY dev ./dev
COPY public ./public
RUN umask 077 && npm run build

FROM ${NGINX_IMAGE}
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
COPY --from=devtools /devtools /usr/share/nginx/devtools

# Release archives can be extracted with umask 077. Only public static files
# are made readable by the Nginx worker; TLS keys are mounted separately.
RUN chmod -R a+rX /usr/share/nginx/html /usr/share/nginx/devtools
USER nginx
RUN test -r /usr/share/nginx/html/index.html \
    && test -r /usr/share/nginx/devtools/open.html \
    && test -r /usr/share/nginx/devtools/entrypoints/inspector/inspector.js \
    && test -x /usr/share/nginx/html/assets \
    && for asset in /usr/share/nginx/html/assets/*.js /usr/share/nginx/html/assets/*.css; do \
         test -r "$asset" || exit 1; \
       done
USER root
EXPOSE 80 443 8444
