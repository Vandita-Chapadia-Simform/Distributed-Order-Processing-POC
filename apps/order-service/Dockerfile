FROM node:22-alpine
RUN corepack enable
WORKDIR /repo
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY apps/order-service/package.json apps/order-service/
COPY packages/contracts/package.json packages/contracts/
COPY packages/config/package.json packages/config/
RUN pnpm install --frozen-lockfile --filter @dop/order-service...
COPY packages packages
COPY apps/order-service apps/order-service
WORKDIR /repo/apps/order-service
CMD ["pnpm", "start"]
