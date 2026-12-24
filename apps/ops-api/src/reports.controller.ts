import type { AuditEntry, StatsResponse } from '@dop/contracts';
import { ZodValidationPipe } from '@dop/http';
import { Controller, Get, Inject, Query } from '@nestjs/common';
import { z } from 'zod';
import type { Ops } from './ops';
import { OPS } from './tokens';

const limitQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) });

/** What an Operator reads: queue and job counts, and the record of what Operators did. */
@Controller()
export class ReportsController {
  constructor(@Inject(OPS) private readonly ops: Ops) {}

  @Get('stats')
  stats(): Promise<StatsResponse> {
    return this.ops.stats();
  }

  @Get('audit')
  async audit(@Query(new ZodValidationPipe(limitQuery, () => ({ error: 'invalid_query' }))) { limit }: z.output<typeof limitQuery>): Promise<{ entries: AuditEntry[] }> {
    return { entries: await this.ops.audit(limit) };
  }
}
