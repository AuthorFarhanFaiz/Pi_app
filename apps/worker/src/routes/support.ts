import { Hono } from 'hono';
import { z } from 'zod';
import { sendTransactionalEmail } from '../email.ts';
import type { WorkerEnv, WorkerVariables } from '../types.ts';

const SubmitSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(254),
  topic: z.enum([
    'WooCommerce Integration',
    'API & SDK Credentials',
    'Merchant KYB & Mainnet Readiness',
    'Order / Payment Issue',
    'Order Dispute Escalation',
    'Account & Security',
    'Refunds & Transactions',
    'General Support',
  ]),
  message: z.string().trim().min(10).max(5000),
  orderReference: z.string().trim().max(120).optional().default(''),
  environment: z.string().trim().max(40).optional().default('Unknown'),
  website: z.string().max(300).optional().default(''),
});

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char] || char);
}

export function createSupportRoutes() {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: WorkerVariables }>();

  app.post('/submit', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = SubmitSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'VALIDATION_ERROR', message: 'Check the form fields and try again.' }, 400);
    }

    // Quiet honeypot response: do not reveal anti-spam controls to bots.
    if (parsed.data.website.trim()) {
      return c.json({ ticketId: 'received', status: 'OPEN' });
    }

    const { name, email, topic, message, orderReference, environment } = parsed.data;
    const ticketId = `TCP-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const supportEmail = c.env.SUPPORT_EMAIL?.trim() || 'support@pi-trade-connect.site';
    const createdAt = new Date().toISOString();

    try {
      await c.env.DB.prepare(
        `INSERT INTO support_tickets
          (id, customer_name, customer_email, topic, message, order_reference, environment, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`
      ).bind(ticketId, name, email.toLowerCase(), topic, message, orderReference, environment, createdAt, createdAt).run();

      const safeName = escapeHtml(name);
      const safeEmail = escapeHtml(email);
      const safeTopic = escapeHtml(topic);
      const safeMessage = escapeHtml(message).replace(/\n/g, '<br>');
      const safeOrder = escapeHtml(orderReference || 'Not provided');
      const safeEnvironment = escapeHtml(environment);

      const supportDelivered = await sendTransactionalEmail(c.env, {
        to: supportEmail,
        replyTo: email,
        subject: `[${ticketId}] [${topic}] New customer support request`,
        html: `<h2>New TRADE CONNECT PI support request</h2><p><strong>Ticket:</strong> ${ticketId}</p><p><strong>Customer:</strong> ${safeName} (${safeEmail})</p><p><strong>Topic:</strong> ${safeTopic}</p><p><strong>Order / transaction reference:</strong> ${safeOrder}</p><p><strong>Environment:</strong> ${safeEnvironment}</p><hr><p>${safeMessage}</p><hr><p>Reply directly to this email to respond to the customer. Keep the ticket ID in the subject.</p>`,
        text: `New TRADE CONNECT PI support request\nTicket: ${ticketId}\nCustomer: ${name} <${email}>\nTopic: ${topic}\nOrder / transaction reference: ${orderReference || 'Not provided'}\nEnvironment: ${environment}\n\nMessage:\n${message}\n\nReply directly to this email to respond to the customer.`,
      });

      if (!supportDelivered) throw new Error('SUPPORT_EMAIL_NOT_CONFIGURED');

      let acknowledgementSent = false;
      try {
        acknowledgementSent = await sendTransactionalEmail(c.env, {
          to: email,
          replyTo: supportEmail,
          subject: `We received your support request — ${ticketId}`,
          html: `<h2>Thank you for contacting TRADE CONNECT PI</h2><p>Hello ${safeName},</p><p>We have received your support request and created a ticket for it.</p><p><strong>Ticket ID:</strong> ${ticketId}<br><strong>Topic:</strong> ${safeTopic}<br><strong>Status:</strong> Open</p><p>Our support team will review your message. To add information, reply to this email and keep the ticket ID in the subject.</p><p>For your security, never send passwords, wallet passphrases, private keys, recovery codes, or one-time verification codes.</p><p>Regards,<br>TRADE CONNECT PI Support<br><a href="mailto:${escapeHtml(supportEmail)}">${escapeHtml(supportEmail)}</a></p>`,
          text: `Hello ${name},\n\nThank you for contacting TRADE CONNECT PI. We have received your support request.\n\nTicket ID: ${ticketId}\nTopic: ${topic}\nStatus: Open\n\nOur support team will review your message. Reply to this email and keep the ticket ID in the subject to add information.\n\nNever send passwords, wallet passphrases, private keys, recovery codes, or one-time verification codes.\n\nTRADE CONNECT PI Support\n${supportEmail}`,
        });
      } catch {
        // The ticket and support notification already exist; never encourage a retry that creates duplicates.
        acknowledgementSent = false;
      }

      return c.json({ ticketId, status: 'OPEN', acknowledgementSent }, 201);
    } catch (error) {
      const safeError = error instanceof Error && error.message.startsWith('RESEND_DELIVERY_FAILED:')
        ? error.message
        : 'SUPPORT_SUBMISSION_FAILED';
      return c.json({
        error: safeError,
        message: 'We could not complete email delivery. Please retry shortly or contact support@pi-trade-connect.site.',
      }, 502);
    }
  });

  return app;
}
