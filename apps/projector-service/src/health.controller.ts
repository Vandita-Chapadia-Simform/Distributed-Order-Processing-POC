import type { haltedHealthResponseSchema, HealthResponse } from '@dop/contracts';
import { ReplyError } from '@dop/http';
import { Controller, Get, Inject } from '@nestjs/common';
import type { z } from 'zod';
import type { RunningProjector } from './projection';
import { PROJECTORS, SERVICE_NAME } from './tokens';

@Controller()
export class HealthController {
  constructor(
    @Inject(SERVICE_NAME) private readonly serviceName: string,
    @Inject(PROJECTORS) private readonly projectors: RunningProjector[],
  ) {}

  /** A halted read model (a gap in a stream) stops quietly serving stale reads: the health check says so with 503. */
  @Get('health')
  health(): HealthResponse {
    for (const p of this.projectors) {
      const halted = p.halted();
      if (halted) {
        const body: z.output<typeof haltedHealthResponseSchema> = { status: 'halted', service: this.serviceName, reason: `${p.name}: ${halted.message}` };
        throw new ReplyError(503, body);
      }
    }
    return { status: 'ok', service: this.serviceName };
  }
}
