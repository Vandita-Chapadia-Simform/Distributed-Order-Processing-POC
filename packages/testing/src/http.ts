/**
 * Helpers for the HTTP characterization tests (`http-parity.test.ts` in each app). They pin what a client sees,
 * status, `Content-Type` and the raw body (so key order counts too), and work with any `inject`-style response. They
 * pinned Fastify's responses before the NestJS migration and now hold the Nest apps to them
 * (docs/design/nestjs-migration.md, section 3.3).
 */

/** The parts of an `inject` response that a characterization test pins. */
export interface InjectedResponse {
  statusCode: number;
  headers: Record<string, unknown>;
  body: string;
}

export interface HttpShape {
  status: number;
  contentType: unknown;
  /** The raw body text, so key order and formatting are part of the comparison. */
  body: string;
}

export const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/** What a client sees in a response: compare it with `toEqual` against `jsonShape(...)` or a literal. */
export const httpShape = (res: InjectedResponse): HttpShape => ({
  status: res.statusCode,
  contentType: res.headers['content-type'],
  body: res.body,
});

/** A JSON response with `body` serialized as given, keys in the order written. */
export const jsonShape = (status: number, body: unknown): HttpShape => ({
  status,
  contentType: JSON_CONTENT_TYPE,
  body: JSON.stringify(body),
});

/** The 404 an unmatched method and path get: Fastify's default body, kept by `HttpErrorFilter`. */
export const routeNotFound = (method: string, url: string): HttpShape =>
  jsonShape(404, { message: `Route ${method}:${url} not found`, error: 'Not Found', statusCode: 404 });

/** The 500 a handler that throws `message` gets. */
export const internalError = (message: string): HttpShape =>
  jsonShape(500, { statusCode: 500, error: 'Internal Server Error', message });
