// Sends the server's email through the SMTP server the `email` config names. Loaded only when there is one.

import { createTransport } from "nodemailer";
import type { OutgoingEmail } from "@draftmesh/server/auth/provider";
import type { EmailConfig } from "./types.js";

export interface SmtpMailer {
  /** Resolves once the SMTP server has taken the message. */
  send(email: OutgoingEmail): Promise<void>;
  /** Connects and signs in without sending: null when that works, else what went wrong. Never rejects. */
  problem(): Promise<string | null>;
}

export function createSmtpMailer(config: EmailConfig): SmtpMailer {
  const transport = createTransport({
    host: config.host,
    port: config.port,
    secure: config.security === "tls",
    requireTLS: config.security === "starttls",
    ignoreTLS: config.security === "none",
    ...(config.username !== null && config.password !== null ? { auth: { user: config.username, pass: config.password } } : {}),
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return {
    async send({ to, subject, text }) {
      await transport.sendMail({
        from: config.from,
        // As an object, so an odd address is never split into several recipients.
        to: { name: "", address: to },
        subject,
        text,
        // Keeps out-of-office replies away.
        headers: { "Auto-Submitted": "auto-generated" },
      });
    },
    async problem() {
      try {
        await transport.verify();
        return null;
      } catch (err) {
        return `${config.host}:${config.port}: ${err instanceof Error ? err.message.split("\n")[0] : "error"}`;
      }
    },
  };
}
