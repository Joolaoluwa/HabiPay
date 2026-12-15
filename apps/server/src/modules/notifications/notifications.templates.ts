// Every message HabiPay sends, in one place, so the wording can be reviewed
// and changed without touching any logic.
//
// Rules for anything added here:
//  - never include risk data (levels, ratios, reasons), full account numbers,
//    BVN/NIN, or document contents
//  - amounts arrive as decimal strings and are formatted here
//  - plain text first; the HTML version is built from it, with escaping

import type { NotificationType } from "../../db/schema/notifications";

export type TemplateVars = Record<string, string | undefined>;
type Message = { subject: string; text: string };

// "1200000.00" → "₦1,200,000.00" (display only; never used for arithmetic)
export function naira(amount: string | undefined): string {
  if (!amount) return "₦0.00";
  const [whole = "0", frac = "00"] = amount.split(".");
  return `₦${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${(frac + "00").slice(0, 2)}`;
}

// "2027-02-28" or a Date → "28 Feb 2027"
export function day(value: string | Date | undefined): string {
  if (!value) return "";
  const d = typeof value === "string" ? new Date(`${value.slice(0, 10)}T12:00:00Z`) : value;
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Lagos" });
}

const sign = "\n\nThe HabiPay Team";

export const TEMPLATES: Record<NotificationType, (v: TemplateVars) => Message> = {
  application_submitted: (v) => ({
    subject: "We've received your application",
    text: `Hi ${v.name},\n\nYour application for ${v.property} has been submitted. We'll review it and let you know the outcome.${sign}`,
  }),
  application_declined: (v) => ({
    subject: "Update on your application",
    text: `Hi ${v.name},\n\nWe're unable to approve your application for ${v.property}.\n\nReason: ${v.reason}\n\nYou're welcome to apply again.${sign}`,
  }),
  offer_issued: (v) => ({
    subject: "You have an offer from HabiPay",
    text: `Hi ${v.name},\n\nYour application for ${v.property} has been approved. Your offer, the landlord's tenancy agreement and HabiPay's conditions are waiting in the app.\n\nUpfront payment: ${naira(v.upfront)}\n\nPlease review and respond by ${day(v.expires_at)}.${sign}`,
  }),
  offer_expiring: (v) => ({
    subject: "Your HabiPay offer expires soon",
    text: `Hi ${v.name},\n\nYour offer for ${v.property} expires on ${day(v.expires_at)}. Open the app to review and respond before then.${sign}`,
  }),
  approval: (v) => ({
    subject: "Your application was approved",
    text: `Hi ${v.name},\n\nYour application has been approved. Open the app for the next steps.${sign}`,
  }),
  document_rejected: (v) => ({
    subject: "A document needs your attention",
    text: `Hi ${v.name},\n\nYour ${v.document} wasn't accepted.\n\nReason: ${v.reason}\n\nPlease upload a new one in the app.${sign}`,
  }),
  verification_updated: (v) => ({
    subject: "Your verification status has changed",
    text: `Hi ${v.name},\n\nYour profile verification is now: ${v.status}.${v.reason ? `\n\nNote: ${v.reason}` : ""}${sign}`,
  }),
  payment_success: (v) => ({
    subject: "Payment received",
    text: `Hi ${v.name},\n\nWe've received your payment of ${naira(v.amount)} (${v.purpose}). Thank you.\n\nReference: ${v.reference}${sign}`,
  }),
  payment_failed: (v) => ({
    subject: "Your payment didn't go through",
    text: `Hi ${v.name},\n\nYour payment of ${naira(v.amount)} (${v.purpose}) wasn't completed. No money was taken by HabiPay. Please try again in the app.${sign}`,
  }),
  payout_paid: (v) => ({
    subject: "Rent payment sent",
    text: `Hi ${v.name},\n\nHabiPay has paid ${naira(v.amount)} rent for ${v.property} to your bank account. It may take a short while to appear.${sign}`,
  }),
  repayment_reminder: (v) => ({
    subject: `Installment due ${v.days === "1" ? "tomorrow" : `in ${v.days} days`}`,
    text: `Hi ${v.name},\n\nYour installment ${v.number} of ${naira(v.amount)} is due on ${day(v.due_date)}. You can pay it in the app.${sign}`,
  }),
  installment_late: (v) => ({
    subject: "Your installment is overdue",
    text: `Hi ${v.name},\n\nYour installment ${v.number} of ${naira(v.amount)} was due on ${day(v.due_date)} and hasn't been fully paid. Please pay it in the app as soon as you can.${sign}`,
  }),
  referral_update: (v) => ({
    subject: "Update on your landlord referral",
    text: `Hi ${v.name},\n\nYour referral for ${v.address} is now: ${v.status}.${sign}`,
  }),
};

// ─── HTML version of a message ────────────────────────────────────────────────

// Values like a user's name are written into HTML, so they must be escaped:
// a name like <img src=x onerror=…> must arrive as text, not markup
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function toHtml(m: Message): string {
  const paragraphs = escapeHtml(m.text)
    .split("\n\n")
    .map((p) => `<p style="margin: 0 0 16px;">${p.replace(/\n/g, "<br />")}</p>`)
    .join("");
  return `<div style="font-family: sans-serif; max-width: 480px; margin: auto; color: #1a1a2e;">
  <h2 style="color: #1a1a2e;">${escapeHtml(m.subject)}</h2>
  ${paragraphs}
</div>`;
}
