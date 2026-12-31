import type { HealthResponse, StuckHealthResponse } from '@dop/contracts';
import { ReplyError, SERVICE_NAME } from '@dop/http';
import { Controller, Get, Inject } from '@nestjs/common';
import type { RunningNotifier } from './notifier';
import { NOTIFIER } from './tokens';

@Controller()
export class HealthController {
  constructor(
    @Inject(SERVICE_NAME) private readonly serviceName: string,
    @Inject(NOTIFIER) private readonly notifier: Pick<RunningNotifier, 'stuck'>,
  ) {}

  /** A consumer stuck on one event sends no emails for those behind it: the health check says so with 503. */
  @Get('health')
  health(): HealthResponse {
    const stuck = this.notifier.stuck();
    if (stuck) {
      const body: StuckHealthResponse = { status: 'stuck', service: this.serviceName, reason: `notifications: ${stuck}` };
      throw new ReplyError(503, body);
    }
    return { status: 'ok', service: this.serviceName };
  }
}
