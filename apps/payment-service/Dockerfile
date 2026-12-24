FROM node:22-alpine
RUN corepack enable
WORKDIR /repo
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY apps/payment-service/package.json apps/payment-service/
COPY packages/contracts/package.json packages/contracts/
COPY packages/docs/package.json packages/docs/
COPY packages/http/package.json packages/http/
COPY packages/config/package.json packages/config/
COPY packages/db/package.json packages/db/
COPY packages/outbox/package.json packages/outbox/
COPY packages/messaging/package.json packages/messaging/
COPY packages/streams/package.json packages/streams/
COPY packages/testing/package.json packages/testing/
RUN pnpm install --frozen-lockfile --filter @dop/payment-service...
COPY packages packages
COPY apps/payment-service apps/payment-service
WORKDIR /repo/apps/payment-service
CMD ["pnpm", "start"]
