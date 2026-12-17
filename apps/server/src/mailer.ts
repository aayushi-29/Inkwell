import type { Config } from './config.js';
import type { Logger } from './logger.js';

export interface Mailer {
  /** Returns whether an email was actually sent. False means: show the link in the response instead. */
  sendPasswordReset(to: string, resetUrl: string): Promise<{ sent: boolean }>;
  sendVerification(to: string, verifyUrl: string): Promise<{ sent: boolean }>;
}

/**
 * Sends through Resend when RESEND_API_KEY is set; otherwise does nothing and
 * reports `sent: false`, so the caller can fall back to handing the link back
 * directly. That keeps "forgot password" and "verify your email" working out
 * of the box, with real email delivery a single environment variable away.
 */
export function createMailer(cfg: Config, log: Logger): Mailer {
  if (!cfg.RESEND_API_KEY) {
    return {
      async sendPasswordReset() {
        return { sent: false };
      },
      async sendVerification() {
        return { sent: false };
      },
    };
  }
  const apiKey = cfg.RESEND_API_KEY;

  async function send(to: string, subject: string, html: string): Promise<{ sent: boolean }> {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: cfg.MAIL_FROM, to, subject, html }),
      });
      if (!res.ok) {
        log.error({ status: res.status, body: await res.text().catch(() => '') }, 'resend send failed');
        return { sent: false };
      }
      return { sent: true };
    } catch (e) {
      log.error({ err: e }, 'resend send threw');
      return { sent: false };
    }
  }

  return {
    sendPasswordReset: (to, resetUrl) =>
      send(
        to,
        'Reset your Inkwell password',
        `<p>Someone asked to reset the password for this Inkwell account.</p>` +
          `<p><a href="${resetUrl}">Choose a new password</a></p>` +
          `<p style="color:#767063;font-size:13px">This link expires in an hour. If you didn't request it, you can ignore this email.</p>`,
      ),
    sendVerification: (to, verifyUrl) =>
      send(
        to,
        'Verify your email for Inkwell',
        `<p>Welcome to Inkwell! Confirm this is your email address to finish creating your account.</p>` +
          `<p><a href="${verifyUrl}">Verify my email</a></p>` +
          `<p style="color:#767063;font-size:13px">This link expires in 24 hours. If you didn't sign up, you can ignore this email.</p>`,
      ),
  };
}
