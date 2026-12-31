import { emailsQuerySchema, type EmailsQuery, type EmailsResponse } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { ZodValidationPipe } from '@dop/http';
import { Controller, Get, Inject, Query } from '@nestjs/common';
import { readEmails } from './reads';
import { POOL } from './tokens';

@Controller('emails')
export class EmailsController {
  constructor(@Inject(POOL) private readonly pool: Pool) {}

  @Get()
  async list(@Query(new ZodValidationPipe(emailsQuerySchema)) query: EmailsQuery): Promise<EmailsResponse> {
    return { emails: await readEmails(this.pool, query) };
  }
}
