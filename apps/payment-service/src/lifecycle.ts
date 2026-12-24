import type { Pool } from '@dop/db';
import { Inject, Injectable, type OnApplicationShutdown, type OnModuleDestroy } from '@nestjs/common';
import type { RunningPayment } from './payment';
import { PAYMENT, POOL } from './tokens';

/**
 * Keeps today's shutdown order (docs/design/nestjs-migration.md, section 2.4): the runtime stops before the HTTP
 * server closes (`onModuleDestroy`), the pool ends after it (`onApplicationShutdown`).
 */
@Injectable()
export class PaymentLifecycle implements OnModuleDestroy, OnApplicationShutdown {
  constructor(
    @Inject(PAYMENT) private readonly payment: RunningPayment,
    @Inject(POOL) private readonly pool: Pool,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.payment.stop();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
