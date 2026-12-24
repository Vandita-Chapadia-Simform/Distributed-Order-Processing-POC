import { OPERATOR_HEADER, type Actor } from '@dop/contracts';
import { ReplyError } from '@dop/http';

/** The operator who asked: every change is recorded against them, so a request without one is refused. */
export function operatorOf(header: unknown): Actor {
  const id = typeof header === 'string' ? header.trim() : '';
  if (id === '') throw new ReplyError(400, { error: 'operator_required', message: `Send the operator as the ${OPERATOR_HEADER} header` });
  return { kind: 'operator', id };
}
