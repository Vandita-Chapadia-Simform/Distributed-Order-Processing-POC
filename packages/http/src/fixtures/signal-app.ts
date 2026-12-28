// A process for service.test.ts: an app whose shutdown plan fails when FAIL_STEP is set, closed by closeOnSignals.
import { Module } from '@nestjs/common';
import { closeOnSignals, createHttpApp, serviceModule } from '../index';

@Module({})
class SignalModule {}

const app = await createHttpApp(
  serviceModule(SignalModule, {
    serviceName: 'signal-app',
    shutdown: {
      afterHttp: {
        pool: () => {
          if (process.env.FAIL_STEP) throw new Error('pool end failed');
        },
        redis: () => process.stdout.write('redis disconnected\n'),
      },
    },
  }),
);
closeOnSignals(app);
await app.listen(0, '127.0.0.1');
process.stdout.write('listening\n');
