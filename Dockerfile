FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --ignore-scripts
COPY tsconfig.json vitest.config.ts ./
COPY src ./src
COPY tests ./tests
COPY simulator ./simulator
COPY scripts/public-health.mjs ./scripts/public-health.mjs
COPY migrations ./migrations
COPY docs/openapi.yaml ./docs/openapi.yaml
RUN npm run build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production HOST=0.0.0.0
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist/src ./dist/src
COPY --from=build /app/dist/simulator ./dist/simulator
COPY --from=build /app/scripts/public-health.mjs ./scripts/public-health.mjs
COPY --from=build /app/migrations ./migrations
COPY --from=build /app/src/db/audit.sql ./src/db/audit.sql
COPY --from=build /app/docs/openapi.yaml ./docs/openapi.yaml
USER node
EXPOSE 3000
CMD ["node", "dist/src/api.js"]
