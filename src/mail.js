'use strict';

const nodemailer = require('nodemailer');

/**
 * Resolve SMTP settings for email verification.
 * Priority: explicit createApp option -> environment variables -> null
 * (verification disabled; signup behaves exactly as before).
 *
 * Works with any SMTP service (Resend, SendGrid, Gmail app password, ...):
 *   SMTP_HOST=smtp.resend.com SMTP_PORT=587 SMTP_USER=resend SMTP_PASS=... MAIL_FROM=...
 */
function resolveSmtpConfig(options = {}) {
  if (options.smtp) return options.smtp;
  if (process.env.SMTP_HOST) {
    const port = Number(process.env.SMTP_PORT || 587);
    return {
      host: process.env.SMTP_HOST,
      port,
      secure: process.env.SMTP_SECURE === 'true' || port === 465,
      auth: process.env.SMTP_USER
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' }
        : undefined,
      from: process.env.MAIL_FROM || 'PulsedM <no-reply@pulsedm-messenger.onrender.com>'
    };
  }
  return null;
}

function createMailer(smtp) {
  return nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: smtp.auth,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 15000
  });
}

async function sendVerificationEmail({ mailer, from, to, displayName, code, ttlMinutes }) {
  await mailer.sendMail({
    from,
    to,
    subject: 'Your PulsedM verification code',
    text: [
      `Hi ${displayName},`,
      '',
      `Your PulsedM verification code is: ${code}`,
      '',
      `It expires in ${ttlMinutes} minute(s). If you did not sign up for PulsedM,`,
      'you can safely ignore this email — no account will be created.',
      '',
      '— PulsedM'
    ].join('\n')
  });
}

module.exports = { resolveSmtpConfig, createMailer, sendVerificationEmail };
