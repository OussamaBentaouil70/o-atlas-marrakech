/**
 * POST /api/contact - O'Atlas Marrakech inquiry form mailer (Cloudflare Pages Function + Nodemailer).
 * Replaces the old Hostinger endpoint public/api/send-inquiry.php (PHPMailer); same fields,
 * validation, email designs and JSON answer: { ok, message, reference?, errors? }.
 *
 * Site texts are plain [vars] in wrangler.toml. The Gmail login is a secret: Cloudflare
 * dashboard > Pages project > Settings > Variables and Secrets (locally: .dev.vars).
 */
import { connect } from 'cloudflare:sockets';
import { Buffer } from 'node:buffer';
import { Duplex } from 'node:stream';
import nodemailer from 'nodemailer';

/**
 * A TLS connection opened with Cloudflare's own socket API, presented as the Node stream
 * Nodemailer expects (write, data/end/close/error events, setTimeout).
 */
class CloudflareSocketStream extends Duplex {
  readonly opened: Promise<unknown>;
  private readonly socket: ReturnType<typeof connect>;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private idleMs = 0;
  private reading = false;

  constructor(hostname: string, port: number) {
    super();
    this.socket = connect({ hostname, port }, { secureTransport: 'on', allowHalfOpen: false });
    this.writer = this.socket.writable.getWriter();
    this.opened = this.socket.opened;
    // Keep a failed connection from surfacing as an unhandled rejection; callers handle it.
    this.opened.catch(() => {});
  }

  setTimeout(ms: number) {
    this.idleMs = ms;
    this.resetIdle();
    return this;
  }

  private resetIdle() {
    clearTimeout(this.idleTimer);
    if (this.idleMs > 0 && !this.destroyed) {
      this.idleTimer = setTimeout(() => this.emit('timeout'), this.idleMs);
    }
  }

  _read() {
    if (this.reading) return;
    this.reading = true;
    const reader = this.socket.readable.getReader();
    const pump = async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          this.resetIdle();
          this.push(Buffer.from(value));
        }
        this.push(null);
      } catch (error) {
        this.destroy(error as Error);
      }
    };
    void pump();
  }

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.resetIdle();
    this.writer.write(new Uint8Array(chunk)).then(() => callback(), callback);
  }

  _final(callback: (error?: Error | null) => void) {
    this.writer.close().then(() => callback(), callback);
  }

  _destroy(error: Error | null, callback: (error?: Error | null) => void) {
    clearTimeout(this.idleTimer);
    this.socket.close().catch(() => {});
    callback(error);
  }
}

interface Env {
  /** Gmail address that sends the emails */
  GMAIL_USER?: string;
  /** Google App Password (not the normal Gmail password) */
  GMAIL_APP_PASSWORD?: string;
  /** Sender shown to clients. Must be a verified "Send mail as" address in that Gmail account. */
  FROM_EMAIL?: string;
  /** Inbox that receives the inquiries. Defaults to GMAIL_USER. */
  ADMIN_EMAIL?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  // Site texts, from [vars] in wrangler.toml
  SITE_NAME?: string;
  SITE_URL?: string;
  WHATSAPP_NUMBER?: string;
  TIMEZONE?: string;
}

interface Context {
  request: Request;
  env: Env;
  waitUntil: (promise: Promise<unknown>) => void;
}

interface ApiResponse {
  ok: boolean;
  message?: string;
  reference?: string;
  errors?: Record<string, string>;
}

/** Values the email templates read, like the old PHP $templateData. */
type Data = Record<string, string>;

/** Site-wide values computed once per request. */
interface SiteContext {
  brandName: string;
  siteUrl: string;
  whatsappNumber: string;
  timezone: string;
  submittedAt: string;
  today: string;
  ipAddress: string;
  year: string;
}

/** What the site-specific part (buildInquiry) returns. */
interface Built {
  errors: Record<string, string>;
  data: Data;
  adminSubject: string;
  clientSubject: string;
  adminText: string;
  clientText: string;
  successMessage: string;
  failureMessage: string;
  reference?: string;
}

type Field = (key: string) => string;

const respond = (status: number, body: ApiResponse) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

const e = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const nl2br = (value: string) => value.replace(/\r?\n/g, '<br>\n');

const isEmail = (value: string) => /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(value);

/** Strict YYYY-MM-DD check; returns the date (UTC midnight) or null. */
function parseIsoDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const date = new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]));
  return date.getUTCFullYear() === +match[1] && date.getUTCMonth() === +match[2] - 1 && date.getUTCDate() === +match[3]
    ? date
    : null;
}

/** PHP date('j F Y'): "12 May 2027". */
const longDate = (date: Date) =>
  date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** PHP FILTER_VALIDATE_INT with a range. */
function intInRange(value: string, min: number, max: number): number | null {
  if (!/^[+-]?(0|[1-9]\d*)$/.test(value)) return null;
  const n = Number(value);
  return n >= min && n <= max ? n : null;
}

function makeReference(prefix: string) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return prefix + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

function siteContext(request: Request, env: Env): SiteContext {
  const timezone = env.TIMEZONE || 'Africa/Casablanca';
  const now = new Date();
  let submittedAt: string;
  let today: string;
  try {
    submittedAt = now.toLocaleString('en-GB', {
      timeZone: timezone,
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    today = now.toLocaleDateString('en-CA', { timeZone: timezone }); // YYYY-MM-DD
  } catch {
    submittedAt = now.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    today = now.toISOString().slice(0, 10);
  }
  return {
    brandName: env.SITE_NAME || 'Our team',
    siteUrl: (env.SITE_URL || new URL(request.url).origin).replace(/\/+$/, ''),
    whatsappNumber: (env.WHATSAPP_NUMBER || '').replace(/\D/g, ''),
    timezone,
    submittedAt,
    today,
    ipAddress: request.headers.get('CF-Connecting-IP') || 'Unknown',
    year: String(now.getUTCFullYear()),
  };
}

export const onRequestPost = async ({ request, env, waitUntil }: Context): Promise<Response> => {
  // Only accept submissions made from this site's own pages.
  const origin = request.headers.get('Origin');
  if (origin !== new URL(request.url).origin) {
    return respond(403, { ok: false, message: 'Forbidden' });
  }

  let payload: Record<string, unknown>;
  try {
    payload = await request.json();
  } catch {
    return respond(400, { ok: false, message: 'Invalid request body.' });
  }
  if (!payload || typeof payload !== 'object') return respond(400, { ok: false, message: 'Invalid request body.' });

  const field: Field = (key) => {
    const value = payload[key];
    return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  };

  // Honeypot: pretend success so bots do not learn the trap.
  if (field('website')) return respond(200, { ok: true });

  const ctx = siteContext(request, env);
  const built = buildInquiry(field, ctx);
  if (Object.keys(built.errors).length) {
    return respond(422, { ok: false, message: 'Please check the form and try again.', errors: built.errors });
  }

  const user = env.GMAIL_USER?.trim();
  // Google displays app passwords in groups of four; the spaces are not part of the password.
  const pass = env.GMAIL_APP_PASSWORD?.replace(/\s/g, '');
  if (!user || !pass) {
    console.error('GMAIL_USER or GMAIL_APP_PASSWORD is not set');
    return respond(500, { ok: false, message: 'Server mail configuration is incomplete' });
  }

  // Implicit TLS only (port 465): the connection is encrypted from the start by Cloudflare.
  const host = env.SMTP_HOST || 'smtp.gmail.com';
  const port = Number(env.SMTP_PORT || 465);
  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: true,
    auth: { user, pass },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000,
    // Nodemailer's own networking does not work on Cloudflare (its DNS lookup drops every
    // address, and node:tls never connects), so it gets a socket from Cloudflare's own API.
    getSocket: (_options: unknown, callback: (err: Error | null, socketOptions?: object) => void) => {
      let socket: CloudflareSocketStream;
      try {
        socket = new CloudflareSocketStream(host, port);
      } catch (error) {
        callback(error as Error);
        return;
      }
      socket.opened.then(
        () => callback(null, { connection: socket, secured: true }),
        (error: Error) => {
          socket.destroy();
          callback(error);
        },
      );
    },
  });

  const from = { name: ctx.brandName, address: env.FROM_EMAIL?.trim() || user };
  const admin = env.ADMIN_EMAIL?.trim() || user;
  const clientName = built.data.name.replace(/[\r\n]+/g, ' ');

  // 1. Notify the business inbox (awaited: this is the lead).
  try {
    await transporter.sendMail({
      from,
      to: { name: ctx.brandName, address: admin },
      replyTo: { name: clientName, address: built.data.email },
      subject: built.adminSubject.replace(/[\r\n]+/g, ' '),
      html: adminHtml(built.data),
      text: built.adminText,
    });
  } catch (error) {
    console.error('Admin email failed:', error);
    return respond(502, { ok: false, message: built.failureMessage });
  }

  // 2. Thank the client, after the response. The team already has the lead,
  //    so a failure here is only logged.
  waitUntil(
    transporter
      .sendMail({
        from,
        to: { name: clientName, address: built.data.email },
        replyTo: from,
        subject: built.clientSubject.replace(/[\r\n]+/g, ' '),
        html: clientHtml(built.data),
        text: built.clientText,
      })
      .catch((error: unknown) => console.error('Client email failed:', error)),
  );

  return respond(200, {
    ok: true,
    message: built.successMessage,
    ...(built.reference ? { reference: built.reference } : {}),
  });
};

// ---------------------------------------------------------------------------------------------
// O'Atlas Marrakech: fields and rules ported from the old send-inquiry.php.
// Body: { name, email, phone, eventType, eventDate, guestCount, message, website }
// ---------------------------------------------------------------------------------------------
function buildInquiry(field: Field, ctx: SiteContext): Built {
  const errors: Record<string, string> = {};
  const name = field('name');
  const email = field('email');
  const phone = field('phone');
  const eventType = field('eventType');
  const eventDate = field('eventDate');
  const guestCount = field('guestCount');
  const message = field('message');

  if (name.length < 2 || name.length > 120) errors.name = 'Please enter your full name.';
  if (!isEmail(email) || email.length > 190) errors.email = 'Please enter a valid email address.';
  if (phone.length > 40) errors.phone = 'Please enter a valid phone number.';
  if (!eventType || eventType.length > 80) errors.eventType = 'Please choose the type of event.';
  const parsedDate = eventDate ? parseIsoDate(eventDate) : null;
  if (eventDate !== '') {
    if (!parsedDate) errors.eventDate = 'Please enter a valid event date.';
    else if (eventDate < ctx.today) errors.eventDate = 'Please choose today or a future date.';
  }
  const guests = intInRange(guestCount, 1, 2000);
  if (guests === null) errors.guestCount = 'Enter an estimated guest count between 1 and 2,000.';
  if (message.length > 3000) errors.message = 'Please shorten your message.';

  const whatsappNumber = ctx.whatsappNumber || '212728585823';
  const whatsappLink =
    `https://wa.me/${whatsappNumber}?text=` +
    encodeURIComponent("Hello, I would like information about a wedding or event at O'Atlas Marrakech.");
  const firstName = name.split(/\s+/)[0] || name;
  const data: Data = {
    name,
    firstName,
    email,
    phone: phone || 'Not provided',
    eventType,
    eventDate: parsedDate ? longDate(parsedDate) : 'To be confirmed',
    guestCount: String(guests ?? ''),
    message: message || 'No additional details provided.',
    submittedAt: ctx.submittedAt,
    ipAddress: ctx.ipAddress,
    siteUrl: ctx.siteUrl,
    whatsappLink,
    year: ctx.year,
    brandName: ctx.brandName,
    replyLink: `mailto:${email}?subject=${encodeURIComponent("Re: Your O'Atlas Marrakech inquiry")}`,
  };

  const clientText =
    `Thank you, ${data.firstName}.\n\n` +
    `We have received your inquiry and our team will be in touch within 24-48 hours.\n\n` +
    `Event: ${data.eventType}\n` +
    `Date: ${data.eventDate}\n` +
    `Guests: ${data.guestCount}\n\n` +
    `WhatsApp: ${data.whatsappLink}\n` +
    (data.siteUrl ? `Website: ${data.siteUrl}\n` : '');

  const adminText =
    `New event inquiry\n\n` +
    `Name: ${data.name}\n` +
    `Email: ${data.email}\n` +
    `Phone: ${data.phone}\n` +
    `Event: ${data.eventType}\n` +
    `Date: ${data.eventDate}\n` +
    `Guests: ${data.guestCount}\n` +
    `Submitted: ${data.submittedAt}\n\n` +
    `Message:\n${data.message}\n`;

  return {
    errors,
    data,
    adminSubject: `New event inquiry: ${eventType} - ${name}`,
    clientSubject: 'Thank you for your inquiry',
    adminText,
    clientText,
    successMessage: 'Thank you. Your inquiry has been sent.',
    failureMessage: 'We could not send your inquiry. Please try again or contact us on WhatsApp.',
  };
}

// ---------------------------------------------------------------------------------------------
// Email templates, converted 1:1 from public/api/templates/*.php (table layout + inline CSS on
// purpose: Gmail/Outlook strip <style> blocks).
// Admin template reads: name, eventType, eventDate, brandName, email, phone, guestCount, submittedAt, ipAddress, message, replyLink, firstName, siteUrl, year
// Client template reads: brandName, firstName, eventType, eventDate, guestCount, message, whatsappLink, siteUrl, year
// ---------------------------------------------------------------------------------------------

function adminHtml(d: Data): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>New event inquiry</title>
  <style>
    @media only screen and (max-width: 620px) {
      .wrapper { width: 100% !important; }
      .px { padding-left: 22px !important; padding-right: 22px !important; }
      .h1 { font-size: 24px !important; }
      .stack { display: block !important; width: 100% !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#eeeeee;font-family:Arial,Helvetica,sans-serif;color:#333333;">
  <div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;color:#eeeeee;font-size:1px;line-height:1px;">
    New inquiry from ${e(d.name)} — ${e(d.eventType)} on ${e(d.eventDate)}.
  </div>

  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#eeeeee;">
    <tr>
      <td align="center" style="padding:28px 12px;">
        <table role="presentation" class="wrapper" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;background-color:#ffffff;border-radius:6px;overflow:hidden;border:1px solid #dddddd;">

          <tr>
            <td style="background-color:#000000;padding:28px 32px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td class="stack" valign="middle">
                    <div style="font-family:Georgia,'Times New Roman',serif;font-size:20px;letter-spacing:0.14em;color:#ffffff;text-transform:uppercase;">
                      ${e(d.brandName)}
                    </div>
                    <div style="margin-top:6px;font-size:10px;letter-spacing:0.26em;color:#bbbbbb;text-transform:uppercase;">
                      New event inquiry
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <tr>
            <td class="px" style="padding:34px 42px 6px;">
              <h1 class="h1" style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:27px;line-height:1.3;font-weight:normal;color:#292929;">
                New inquiry from ${e(d.name)}
              </h1>
              <p style="margin:14px 0 0;font-size:14px;line-height:1.7;color:#555555;">
                A new event inquiry has been submitted through the website. Reply directly to
                this email to contact the client.
              </p>
            </td>
          </tr>

          <tr>
            <td class="px" style="padding:24px 42px 0;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #dddddd;border-radius:4px;">
                <tr>
                  <td style="padding:11px 16px;font-size:12px;color:#777777;border-bottom:1px solid #eeeeee;width:34%;">Name</td>
                  <td style="padding:11px 16px;font-size:13px;font-weight:bold;color:#333333;border-bottom:1px solid #eeeeee;">${e(d.name)}</td>
                </tr>
                <tr>
                  <td style="padding:11px 16px;font-size:12px;color:#777777;border-bottom:1px solid #eeeeee;">Email</td>
                  <td style="padding:11px 16px;font-size:13px;font-weight:bold;border-bottom:1px solid #eeeeee;">
                    <a href="mailto:${e(d.email)}" style="color:#000000;text-decoration:underline;">${e(d.email)}</a>
                  </td>
                </tr>
                <tr>
                  <td style="padding:11px 16px;font-size:12px;color:#777777;border-bottom:1px solid #eeeeee;">Phone</td>
                  <td style="padding:11px 16px;font-size:13px;font-weight:bold;color:#333333;border-bottom:1px solid #eeeeee;">${e(d.phone)}</td>
                </tr>
                <tr>
                  <td style="padding:11px 16px;font-size:12px;color:#777777;border-bottom:1px solid #eeeeee;">Event type</td>
                  <td style="padding:11px 16px;font-size:13px;font-weight:bold;color:#333333;border-bottom:1px solid #eeeeee;">${e(d.eventType)}</td>
                </tr>
                <tr>
                  <td style="padding:11px 16px;font-size:12px;color:#777777;border-bottom:1px solid #eeeeee;">Event date</td>
                  <td style="padding:11px 16px;font-size:13px;font-weight:bold;color:#333333;border-bottom:1px solid #eeeeee;">${e(d.eventDate)}</td>
                </tr>
                <tr>
                  <td style="padding:11px 16px;font-size:12px;color:#777777;border-bottom:1px solid #eeeeee;">Guests</td>
                  <td style="padding:11px 16px;font-size:13px;font-weight:bold;color:#333333;border-bottom:1px solid #eeeeee;">${e(d.guestCount)}</td>
                </tr>
                <tr>
                  <td style="padding:11px 16px;font-size:12px;color:#777777;border-bottom:1px solid #eeeeee;">Submitted</td>
                  <td style="padding:11px 16px;font-size:13px;font-weight:bold;color:#333333;border-bottom:1px solid #eeeeee;">${e(d.submittedAt)}</td>
                </tr>
                <tr>
                  <td style="padding:11px 16px;font-size:12px;color:#777777;">IP address</td>
                  <td style="padding:11px 16px;font-size:13px;color:#555555;">${e(d.ipAddress)}</td>
                </tr>
              </table>
            </td>
          </tr>

          <tr>
            <td class="px" style="padding:20px 42px 0;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f7f7f7;border-left:3px solid #000000;">
                <tr>
                  <td style="padding:16px 18px;">
                    <span style="display:block;margin-bottom:7px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#777777;">
                      Message from the client
                    </span>
                    <span style="font-size:13px;line-height:1.7;color:#444444;">${nl2br(e(d.message))}</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <tr>
            <td align="center" class="px" style="padding:28px 42px 8px;">
              <a href="${e(d.replyLink)}" style="display:inline-block;background-color:#000000;color:#ffffff;text-decoration:none;padding:14px 28px;border-radius:4px;font-size:12px;font-weight:bold;letter-spacing:0.1em;text-transform:uppercase;">
                Reply to ${e(d.firstName)}
              </a>
            </td>
          </tr>

          <tr>
            <td style="padding:24px 42px 30px;">
              <div style="border-top:1px solid #dddddd;padding-top:18px;text-align:center;">
                <p style="margin:0;font-size:11px;line-height:1.6;color:#999999;">
                  Sent from the ${e(d.brandName)} website${d.siteUrl !== '' ? ` · <a href="${e(d.siteUrl)}" style="color:#777777;text-decoration:underline;">${e(d.siteUrl)}</a>` : ''}
                  <br />© ${e(d.year)} ${e(d.brandName)}
                </p>
              </div>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;
}

function clientHtml(d: Data): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Thank you for your inquiry</title>
  <style>
    @media only screen and (max-width: 620px) {
      .wrapper { width: 100% !important; }
      .px { padding-left: 22px !important; padding-right: 22px !important; }
      .stack { display: block !important; width: 100% !important; }
      .h1 { font-size: 25px !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:#eeeeee;font-family:Arial,Helvetica,sans-serif;color:#333333;">
  <div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;color:#eeeeee;font-size:1px;line-height:1px;">
    Thank you for your inquiry — our team will be in touch shortly.
  </div>

  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#eeeeee;">
    <tr>
      <td align="center" style="padding:28px 12px;">
        <table role="presentation" class="wrapper" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;background-color:#ffffff;border-radius:6px;overflow:hidden;border:1px solid #dddddd;">

          <tr>
            <td style="background-color:#000000;padding:30px 32px;text-align:center;">
              <div style="font-family:Georgia,'Times New Roman',serif;font-size:22px;letter-spacing:0.16em;color:#ffffff;text-transform:uppercase;">
                ${e(d.brandName)}
              </div>
              <div style="margin-top:7px;font-size:10px;letter-spacing:0.28em;color:#bbbbbb;text-transform:uppercase;">
                Luxury Weddings &amp; Events
              </div>
            </td>
          </tr>

          <tr>
            <td class="px" style="padding:38px 42px 8px;">
              <p style="margin:0 0 8px;font-size:11px;font-weight:bold;letter-spacing:0.24em;text-transform:uppercase;color:#777777;">
                Thank you
              </p>
              <h1 class="h1" style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:29px;line-height:1.25;font-weight:normal;color:#292929;">
                Thank you, ${e(d.firstName)}.
              </h1>
              <p style="margin:16px 0 0;font-size:15px;line-height:1.7;color:#555555;">
                We have received your inquiry and our team will be in touch within
                <strong style="color:#292929;">24–48 hours</strong> to discuss your celebration.
              </p>
            </td>
          </tr>

          <tr>
            <td class="px" style="padding:24px 42px 0;">
              <p style="margin:0 0 12px;font-size:11px;font-weight:bold;letter-spacing:0.18em;text-transform:uppercase;color:#777777;">
                Your inquiry
              </p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #dddddd;border-radius:4px;">
                <tr>
                  <td style="padding:11px 16px;font-size:13px;color:#777777;border-bottom:1px solid #eeeeee;width:38%;">Event</td>
                  <td style="padding:11px 16px;font-size:13px;font-weight:bold;color:#333333;border-bottom:1px solid #eeeeee;">${e(d.eventType)}</td>
                </tr>
                <tr>
                  <td style="padding:11px 16px;font-size:13px;color:#777777;border-bottom:1px solid #eeeeee;">Date</td>
                  <td style="padding:11px 16px;font-size:13px;font-weight:bold;color:#333333;border-bottom:1px solid #eeeeee;">${e(d.eventDate)}</td>
                </tr>
                <tr>
                  <td style="padding:11px 16px;font-size:13px;color:#777777;">Guests</td>
                  <td style="padding:11px 16px;font-size:13px;font-weight:bold;color:#333333;">${e(d.guestCount)}</td>
                </tr>
              </table>
            </td>
          </tr>

          <tr>
            <td class="px" style="padding:20px 42px 0;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f7f7f7;border:1px solid #eeeeee;">
                <tr>
                  <td style="padding:16px 18px;">
                    <span style="display:block;margin-bottom:6px;font-size:10px;letter-spacing:0.18em;text-transform:uppercase;color:#777777;">
                      Your message
                    </span>
                    <span style="font-size:13px;line-height:1.7;color:#555555;">${nl2br(e(d.message))}</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <tr>
            <td align="center" class="px" style="padding:30px 42px 10px;">
              <a href="${e(d.whatsappLink)}" style="display:inline-block;background-color:#000000;color:#ffffff;text-decoration:none;padding:14px 28px;border-radius:4px;font-size:12px;font-weight:bold;letter-spacing:0.1em;text-transform:uppercase;">
                Chat with us on WhatsApp
              </a>
              <p style="margin:14px 0 0;font-size:12px;line-height:1.6;color:#777777;">
                Prefer email? Simply reply to this message.
              </p>
            </td>
          </tr>

          <tr>
            <td style="padding:26px 42px 30px;">
              <div style="border-top:1px solid #dddddd;padding-top:20px;text-align:center;">
                ${d.siteUrl !== '' ? `
                  <p style="margin:0 0 8px;font-size:12px;color:#777777;">
                    <a href="${e(d.siteUrl)}" style="color:#000000;text-decoration:underline;">${e(d.siteUrl)}</a>
                  </p>
                ` : ''}
                <p style="margin:0;font-size:11px;line-height:1.6;color:#999999;">
                  © ${e(d.year)} ${e(d.brandName)} · Marrakech, Morocco
                </p>
              </div>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;
}
