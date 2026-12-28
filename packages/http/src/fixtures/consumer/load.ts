// A process for service.test.ts: builds a service module from @dop/http, as a service's main.ts does under tsx.
import { Module } from '@nestjs/common';
import { createHttpApp, serviceModule } from '../../index';

@Module({})
class ConsumerModule {}

const app = await createHttpApp(serviceModule(ConsumerModule, { serviceName: 'consumer' }));
await app.close();
console.log('loaded');
