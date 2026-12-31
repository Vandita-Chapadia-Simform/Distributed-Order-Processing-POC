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

// ---- HTTP reads ----

/** `skipped`: the Order's customer was not known, so there was nobody to send it to. */
export const emailStatusSchema = z.enum(['queued', 'retrying', 'sent', 'failed', 'skipped']);
export type EmailStatus = z.infer<typeof emailStatusSchema>;

/** One email and how sending it went. `eventId` is the Domain event that caused it, and its job id in BullMQ. */
export const emailRecordSchema = z.object({
  eventId: z.uuid(),
  orderId: z.uuid(),
  template: emailTemplateSchema,
  recipient: z.string().nullable(),
  status: emailStatusSchema,
  attempts: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  createdAt: z.iso.datetime(),
  sentAt: z.iso.datetime().nullable(),
});
export type EmailRecord = z.infer<typeof emailRecordSchema>;

/** Query of `GET /emails`: optionally one status, and how many, 1 to 500, 100 by default. */
export const emailsQuerySchema = z.object({ status: emailStatusSchema.optional(), limit: z.coerce.number().int().min(1).max(500).default(100) });
export type EmailsQuery = z.infer<typeof emailsQuerySchema>;

export const emailsResponseSchema = z.object({ emails: z.array(emailRecordSchema) });
export type EmailsResponse = z.infer<typeof emailsResponseSchema>;

export const orderEmailsResponseSchema = z.object({ orderId: z.uuid(), emails: z.array(emailRecordSchema) });
export type OrderEmailsResponse = z.infer<typeof orderEmailsResponseSchema>;
