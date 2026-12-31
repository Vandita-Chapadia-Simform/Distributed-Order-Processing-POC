import type { HaltedHealthResponse, HealthResponse, StuckHealthResponse } from '@dop/contracts';
import { ReplyError, SERVICE_NAME } from '@dop/http';
import { Controller, Get, Inject } from '@nestjs/common';
import type { RunningProjector } from './projection';
import { PROJECTORS } from './tokens';

@Controller()
export class HealthController {
  constructor(
    @Inject(SERVICE_NAME) private readonly serviceName: string,
    @Inject(PROJECTORS) private readonly projectors: RunningProjector[],
  ) {}

  /**
   * A halted read model (a gap in a stream), or one stuck on an entry, must not quietly serve stale reads: the health
   * check says so with 503. Halted comes first, because only an Operator can end it.
   */
  @Get('health')
  health(): HealthResponse {
    for (const p of this.projectors) {
      const halted = p.halted();
      if (halted) {
        const body: HaltedHealthResponse = { status: 'halted', service: this.serviceName, reason: `${p.name}: ${halted.message}` };
        throw new ReplyError(503, body);
      }
    }
    for (const p of this.projectors) {
      const stuck = p.stuck();
      if (stuck) {
        const body: StuckHealthResponse = { status: 'stuck', service: this.serviceName, reason: `${p.name}: ${stuck}` };
        throw new ReplyError(503, body);
      }
    }
    return { status: 'ok', service: this.serviceName };
  }
}
