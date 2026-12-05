FROM node:22-alpine AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/desktop/package.json apps/desktop/package.json
RUN npm ci --workspace @mailer-hub/api --include-workspace-root=false

FROM dependencies AS build
COPY tsconfig.base.json ./
COPY apps/api apps/api
RUN DATABASE_URL=postgresql://mailer:mailer_dev@postgres:5432/mailer_hub?schema=public \
    npm run db:generate --workspace @mailer-hub/api
RUN npm run build --workspace @mailer-hub/api

FROM build AS migrate
CMD ["npm", "run", "db:deploy", "--workspace", "@mailer-hub/api"]

FROM build AS production-dependencies
RUN npm prune --omit=dev --workspace @mailer-hub/api --include-workspace-root=false

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=build /app/apps/api/package.json ./apps/api/package.json
COPY --from=build /app/apps/api/dist ./apps/api/dist
USER node
EXPOSE 3000
CMD ["node", "apps/api/dist/src/server.js"]
