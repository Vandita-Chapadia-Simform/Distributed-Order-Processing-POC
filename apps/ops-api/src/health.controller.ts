import type { HealthResponse } from '@dop/contracts';
import { Controller, Get, Inject } from '@nestjs/common';
import { SERVICE_NAME } from './tokens';

@Controller()
export class HealthController {
  constructor(@Inject(SERVICE_NAME) private readonly serviceName: string) {}

  @Get('health')
  health(): HealthResponse {
    return { status: 'ok', service: this.serviceName };
  }
}
