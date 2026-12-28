import 'reflect-metadata';

export { configureHttp, createHttpApp, type HttpOptions } from './configure';
export type { JsonBodyMode } from './body';
export { HttpErrorFilter, ReplyError } from './errors';
export { closeApp, closeOnSignals, HealthController, SERVICE_NAME, serviceModule, Shutdown, type RouteGroup, type ServiceModuleOptions, type ShutdownPlan, type ShutdownSteps } from './service';
export { ZodValidationPipe } from './validation';
