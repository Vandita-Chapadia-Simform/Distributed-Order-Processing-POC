import type { HealthResponse } from '@dop/contracts';
import {
  Controller,
  Get,
  Inject,
  Injectable,
  Logger,
  type DynamicModule,
  type INestApplication,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type Provider,
  type Type,
} from '@nestjs/common';

/** The service's name, as `/health` reports it. Every service module provides it. */
export const SERVICE_NAME = Symbol('SERVICE_NAME');
const SHUTDOWN_PLAN = Symbol('SHUTDOWN_PLAN');

/** `GET /health` for a service with nothing more to report than that it is up. */
@Controller()
export class HealthController {
  constructor(@Inject(SERVICE_NAME) private readonly serviceName: string) {}

  @Get('health')
  health(): HealthResponse {
    return { status: 'ok', service: this.serviceName };
  }
}

/** Named shutdown steps, run in the order they are written. A step may return a promise. */
export type ShutdownSteps = Record<string, () => unknown>;

/**
 * What a service stops, and when (docs/design/nestjs-migration.md, section 2.4): work that must stop before the HTTP
 * server closes (consumers, relays, workers), then resources that close after it (the pool, Redis connections).
 */
export interface ShutdownPlan {
  beforeHttp?: ShutdownSteps;
  afterHttp?: ShutdownSteps;
}

/**
 * Runs a service's `ShutdownPlan` from Nest's lifecycle hooks. Every step runs even when an earlier one fails, so a
 * failed `pool.end()` still disconnects Redis; each failure is logged and remembered, and `closeApp` exits 1 for it.
 */
@Injectable()
export class Shutdown implements OnModuleDestroy, OnApplicationShutdown {
  readonly failed: string[] = [];

  constructor(@Inject(SHUTDOWN_PLAN) private readonly plan: ShutdownPlan) {}

  async onModuleDestroy(): Promise<void> {
    await this.run(this.plan.beforeHttp);
  }

  async onApplicationShutdown(): Promise<void> {
    await this.run(this.plan.afterHttp);
  }

  private async run(steps: ShutdownSteps = {}): Promise<void> {
    for (const [name, step] of Object.entries(steps)) {
      try {
        await step();
      } catch (err) {
        this.failed.push(name);
        Logger.error(`Shutdown step "${name}" failed: ${err instanceof Error ? err.message : String(err)}`, err instanceof Error ? err.stack : undefined, 'Shutdown');
      }
    }
  }
}

/** Controllers that exist only with their dependency: with `useValue` undefined, the group is left out (404s). */
export interface RouteGroup {
  provide: symbol;
  useValue: unknown;
  controllers: Type[];
}

export interface ServiceModuleOptions {
  serviceName: string;
  /** The controller for `GET /health`; `HealthController` unless the service reports more. */
  health?: Type;
  /** Controllers registered whatever the options. */
  controllers?: Type[];
  /** Providers registered whatever the options. */
  providers?: Provider[];
  routes?: RouteGroup[];
  /** What to stop on shutdown. Only `main.ts` has anything to stop; tests of the HTTP surface leave it out. */
  shutdown?: ShutdownPlan;
}

/**
 * A service's root module: its name, its health route, its controllers (each route group only with its dependency),
 * and its shutdown plan, run by `Shutdown`.
 */
export function serviceModule(module: Type, { serviceName, health = HealthController, controllers = [], providers = [], routes = [], shutdown = {} }: ServiceModuleOptions): DynamicModule {
  const present = routes.filter((group) => group.useValue !== undefined);
  return {
    module,
    controllers: [health, ...controllers, ...present.flatMap((group) => group.controllers)],
    providers: [
      { provide: SERVICE_NAME, useValue: serviceName },
      { provide: SHUTDOWN_PLAN, useValue: shutdown },
      Shutdown,
      ...providers,
      ...present.map(({ provide, useValue }) => ({ provide, useValue })),
    ],
  };
}

/** Closes the app, running its shutdown plan; resolves to the exit code: 1 if a step or the close failed, else 0. */
export async function closeApp(app: INestApplication): Promise<number> {
  const shutdown = app.get(Shutdown, { strict: false });
  try {
    await app.close();
  } catch (err) {
    Logger.error(`Closing the app failed: ${err instanceof Error ? err.message : String(err)}`, err instanceof Error ? err.stack : undefined, 'Shutdown');
    return 1;
  }
  return shutdown.failed.length > 0 ? 1 : 0;
}

/**
 * On SIGTERM or SIGINT, close the app (`closeApp`) and exit with its code. Replaces Nest's `enableShutdownHooks`,
 * which exits 0 even when a lifecycle hook failed. A second signal while closing is ignored.
 */
export function closeOnSignals(app: INestApplication, signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT']): void {
  let closing = false;
  const onSignal = () => {
    if (closing) return;
    closing = true;
    void closeApp(app).then((code) => process.exit(code));
  };
  for (const signal of signals) process.on(signal, onSignal);
}
