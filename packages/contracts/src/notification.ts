import { z } from 'zod';
import { missingLineSchema } from './inventory';

/** The BullMQ queue the notification service sends mail from. */
export const SEND_EMAIL_QUEUE = 'send-email';

/** One template per order event that deserves an email. */
export const emailTemplateSchema = z.enum(['order-confirmed', 'order-rejected', 'payment-failed', 'order-expired', 'order-cancelled']);
export type EmailTemplate = z.infer<typeof emailTemplateSchema>;

/** The facts a template fills in; which ones it uses depends on the template. */
export const emailParamsSchema = z.object({
  totalCents: z.number().int().nonnegative().optional(),
  reason: z.string().min(1).optional(),
  missingLines: z.array(missingLineSchema).optional(),
});
export type EmailParams = z.infer<typeof emailParamsSchema>;

/** A send-email job. Its job id is the id of the event that caused it, so one event is one job. */
export const sendEmailJobSchema = z.object({
  to: z.string().min(1),
  template: emailTemplateSchema,
  orderId: z.uuid(),
  params: emailParamsSchema,
});
export type SendEmailJob = z.infer<typeof sendEmailJobSchema>;
