import { spawn } from 'node:child_process';
import { Controller, Get, Inject, Module } from '@nestjs/common';
import { createTestApp, httpShape, jsonShape, routeNotFound } from '@dop/testing';
import { describe, expect, it, vi } from 'vitest';
import { closeApp, createHttpApp, SERVICE_NAME, serviceModule, type ShutdownPlan } from './index';

const WIDGETS = Symbol('WIDGETS');

@Controller('widgets')
class WidgetsController {
  constructor(@Inject(WIDGETS) private readonly widgets: string[]) {}

  @Get()
  list() {
    return { widgets: this.widgets };
  }
}

@Controller()
class CustomHealthController {
  constructor(@Inject(SERVICE_NAME) private readonly serviceName: string) {}

  @Get('health')
  health() {
    return { status: 'custom', service: this.serviceName };
  }
}

@Module({})
class TestModule {}

const build = (options: Parameters<typeof serviceModule>[1]) => createHttpApp(serviceModule(TestModule, options));

/** Builds an app with the shutdown plan, listens, records when HTTP closes, then closes it through `closeApp`. */
async function shutDown(plan: ShutdownPlan, steps: string[]) {
  const app = await build({ serviceName: 'test-service', shutdown: plan });
  await app.listen(0, '127.0.0.1');
  app.getHttpServer().on('close', () => steps.push('http closed'));
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const code = await closeApp(app);
    return { code, log: stderr.mock.calls.map(([chunk]) => String(chunk)).join('') };
  } finally {
    stderr.mockRestore();
  }
}

describe('serviceModule', () => {
  it('answers /health with the service name', async () => {
    const app = await createTestApp(build({ serviceName: 'test-service' }));
    expect(httpShape(await app.inject({ method: 'GET', url: '/health' }))).toEqual(jsonShape(200, { status: 'ok', service: 'test-service' }));
    await app.close();
  });

  it('takes a service-specific health controller instead', async () => {
    const app = await createTestApp(build({ serviceName: 'test-service', health: CustomHealthController }));
    expect(httpShape(await app.inject({ method: 'GET', url: '/health' }))).toEqual(jsonShape(200, { status: 'custom', service: 'test-service' }));
    await app.close();
  });

  it("registers a route group's controllers only with its dependency, as the services did under Fastify", async () => {
    const withWidgets = await createTestApp(build({ serviceName: 'test-service', routes: [{ provide: WIDGETS, useValue: ['a'], controllers: [WidgetsController] }] }));
    expect(httpShape(await withWidgets.inject({ method: 'GET', url: '/widgets' }))).toEqual(jsonShape(200, { widgets: ['a'] }));
    await withWidgets.close();

    const without = await createTestApp(build({ serviceName: 'test-service', routes: [{ provide: WIDGETS, useValue: undefined, controllers: [WidgetsController] }] }));
    expect(httpShape(await without.inject({ method: 'GET', url: '/widgets' }))).toEqual(routeNotFound('GET', '/widgets'));
    await without.close();
  });

  it('provides extra providers to every controller', async () => {
    const app = await createTestApp(build({ serviceName: 'test-service', providers: [{ provide: WIDGETS, useValue: ['b'] }], controllers: [WidgetsController] }));
    expect(httpShape(await app.inject({ method: 'GET', url: '/widgets' }))).toEqual(jsonShape(200, { widgets: ['b'] }));
    await app.close();
  });
});

describe('shutdown', () => {
  it('runs the before-HTTP steps, closes HTTP, then runs the after-HTTP steps, each in order, and exits 0', async () => {
    const steps: string[] = [];
    const { code } = await shutDown(
      {
        beforeHttp: { runtime: async () => void steps.push('runtime stopped'), worker: async () => void steps.push('worker closed') },
        afterHttp: { pool: async () => void steps.push('pool ended'), redis: () => void steps.push('redis disconnected') },
      },
      steps,
    );
    expect(steps).toEqual(['runtime stopped', 'worker closed', 'http closed', 'pool ended', 'redis disconnected']);
    expect(code).toBe(0);
  });

  it('runs every step even when one fails, prints the failure, and exits 1', async () => {
    const steps: string[] = [];
    const { code, log } = await shutDown(
      {
        beforeHttp: {
          runtime: async () => {
            throw new Error('runtime stop failed');
          },
        },
        afterHttp: {
          pool: async () => {
            throw new Error('pool end failed');
          },
          redis: () => void steps.push('redis disconnected'),
        },
      },
      steps,
    );
    expect(steps).toEqual(['http closed', 'redis disconnected']);
    expect(code).toBe(1);
    expect(log).toContain('Shutdown step "runtime" failed');
    expect(log).toContain('runtime stop failed');
    expect(log).toContain('Shutdown step "pool" failed');
  });

  it('exits 0 for an app with nothing to shut down, as the HTTP tests build it', async () => {
    const app = await build({ serviceName: 'test-service' });
    await app.init();
    expect(await closeApp(app)).toBe(0);
  });

  it('loads under tsx from a service directory, whose tsconfig does not cover packages/http', async () => {
    // tsx applies the working directory's tsconfig only to the files it includes, so packages/http is compiled
    // without `experimentalDecorators` when a service starts, as it is in fixtures/consumer.
    const { code, out } = await new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'load.ts'], { cwd: new URL('./fixtures/consumer/', import.meta.url).pathname });
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => (out += String(chunk)));
      child.stderr.on('data', (chunk: Buffer) => (out += String(chunk)));
      child.on('error', reject);
      child.on('exit', (code) => resolve({ code, out }));
    });
    expect(out).toContain('loaded');
    expect(code).toBe(0);
  }, 20_000);

  /** Runs fixtures/signal-app.ts, sends SIGTERM once it listens, and resolves to its exit code and output. */
  const signalApp = (env: Record<string, string>) =>
    new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      // From the package directory: tsx reads its tsconfig (experimentalDecorators) from the working directory.
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/fixtures/signal-app.ts'], { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, ...env } });
      let out = '';
      const collect = (chunk: Buffer) => {
        out += String(chunk);
        if (out.includes('listening\n') && !child.killed) child.kill('SIGTERM');
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      child.on('error', reject);
      child.on('exit', (code) => resolve({ code, out }));
    });

  it('closeOnSignals exits 0 on SIGTERM when every step succeeds', async () => {
    const { code, out } = await signalApp({});
    expect(out).toContain('redis disconnected');
    expect(code).toBe(0);
  }, 20_000);

  it('closeOnSignals exits 1 on SIGTERM when a step fails, after running the rest', async () => {
    const { code, out } = await signalApp({ FAIL_STEP: '1' });
    expect(out).toContain('Shutdown step "pool" failed');
    expect(out).toContain('redis disconnected');
    expect(code).toBe(1);
  }, 20_000);
});
