// Paystack client: every call HabiPay makes to Paystack goes through here.
// .env: PAYSTACK_SECRET_KEY (sk_test_… in test mode)
//       PAYSTACK_WEBHOOK_SECRET (whsec_…, only if your dashboard offers one)
//       PAYSTACK_CALLBACK_URL (optional until the frontend page exists)
//
// When HabiPay moves to Squad, a squad.ts with the same functions replaces this
// file, and the payments module changes very little.

import { createHmac, timingSafeEqual } from "crypto";
import { IncomingHttpHeaders } from "http";
import { AppError } from "./appresponse";

const BASE_URL = "https://api.paystack.co";

// definitive = Paystack answered and refused (e.g. insufficient balance), so we
// know nothing happened. Not definitive = we never got a clear answer (network,
// timeout, 5xx), so the outcome is unknown and must be checked later
export class PaystackError extends AppError {
  constructor(
    statusCode: number,
    message: string,
    public definitive: boolean,
  ) {
    super(statusCode, message);
  }
}

export async function paystackRequest<T>(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${process.env.PAYSTACK_SK}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new PaystackError(
      502,
      "Could not reach the payment provider. Please try again",
      false,
    );
  }

  const json = (await res.json().catch(() => null)) as {
    status?: boolean;
    message?: string;
    data?: T;
  } | null;

  if (res.ok && json?.status && json.data !== undefined) return json.data;

  if (res.status === 401) {
    // Our key is wrong or missing: our problem, not the user's
    console.error("Paystack rejected the secret key");
    throw new PaystackError(502, "Payments are unavailable right now", true);
  }

  const definitive = res.status >= 400 && res.status < 500;
  // Paystack's own message, e.g. "Insufficient balance". Never includes keys
  throw new PaystackError(
    definitive ? 400 : 502,
    json?.message ?? "Payment provider error",
    definitive,
  );
}

// ─── Types for the fields we read ─────────────────────────────────────────────

export type PaystackCheckout = {
  authorization_url: string;
  access_code: string;
  reference: string;
};

export type PaystackTransaction = {
  status:
    | "success"
    | "failed"
    | "abandoned"
    | "ongoing"
    | "pending"
    | "processing"
    | "queued"
    | "reversed";
  reference: string;
  amount: number; // kobo
  currency: string;
  paid_at: string | null;
  gateway_response: string | null;
};

export type PaystackTransfer = {
  status:
    | "success"
    | "failed"
    | "reversed"
    | "pending"
    | "otp"
    | "processing"
    | "queued"
    | "abandoned";
  reference: string;
  amount: number; // kobo
  reason?: string | null;
};

// ─── Calls ────────────────────────────────────────────────────────────────────

export function initializeCheckout(input: {
  email: string;
  amountKobo: number;
  reference: string;
  metadata: Record<string, string>;
}) {
  const callback = process.env.PAYSTACK_SK;
  return paystackRequest<PaystackCheckout>("POST", "/transaction/initialize", {
    email: input.email,
    amount: input.amountKobo,
    reference: input.reference,
    currency: "NGN",
    metadata: input.metadata,
    ...(callback && { callback_url: callback }),
  });
}

export const verifyTransaction = (reference: string) =>
  paystackRequest<PaystackTransaction>(
    "GET",
    `/transaction/verify/${encodeURIComponent(reference)}`,
  );

export const createTransferRecipient = (input: {
  name: string;
  accountNumber: string;
  bankCode: string;
}) =>
  paystackRequest<{ recipient_code: string }>("POST", "/transferrecipient", {
    type: "nuban",
    name: input.name,
    account_number: input.accountNumber,
    bank_code: input.bankCode,
    currency: "NGN",
  });

export const initiateTransfer = (input: {
  amountKobo: number;
  recipient: string;
  reference: string;
  reason: string;
}) =>
  paystackRequest<PaystackTransfer>("POST", "/transfer", {
    source: "balance",
    amount: input.amountKobo,
    recipient: input.recipient,
    reference: input.reference,
    reason: input.reason,
  });

export const verifyTransfer = (reference: string) =>
  paystackRequest<PaystackTransfer>(
    "GET",
    `/transfer/verify/${encodeURIComponent(reference)}`,
  );

// ─── Webhook signatures ───────────────────────────────────────────────────────

const safeEqualHex = (a: string, b: string) => {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
};

const header = (headers: IncomingHttpHeaders, name: string) => {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
};

const MAX_SIGNATURE_AGE_SECONDS = 300;

// Accepts both of Paystack's schemes:
//  - Paystack-Signature: t=<unix seconds>,v1=<key id>:<hex>  (current; needs a whsec_ secret)
//    HMAC-SHA512 over "<t>.<raw body>", and t must be within 5 minutes (blocks replays)
//  - X-Paystack-Signature: <hex>  (older; keyed with the secret key, no timestamp)
// rawBody must be the exact bytes received, before any JSON parsing
export function verifyPaystackSignature(
  rawBody: Buffer,
  headers: IncomingHttpHeaders,
  now = Date.now(),
): boolean {
  const modern = header(headers, "paystack-signature");
  const signingSecret = process.env.PAYSTACK_WEBHOOK_SECRET;

  if (modern && signingSecret) {
    let t: number | null = null;
    const signatures: string[] = [];
    for (const part of modern.split(",")) {
      const [k, ...rest] = part.trim().split("=");
      const v = rest.join("=");
      if (k === "t") t = Number(v);
      if (k === "v1")
        signatures.push(v.includes(":") ? v.slice(v.indexOf(":") + 1) : v);
    }
    if (t === null || !Number.isFinite(t)) return false;
    if (Math.abs(now / 1000 - t) > MAX_SIGNATURE_AGE_SECONDS) return false;

    const expected = createHmac("sha512", signingSecret)
      .update(Buffer.concat([Buffer.from(`${t}.`), rawBody]))
      .digest("hex");
    return signatures.some((s) => safeEqualHex(s, expected));
  }

  const legacy = header(headers, "x-paystack-signature");
  const secretKey = process.env.PAYSTACK_Sk;
  if (legacy && secretKey) {
    const expected = createHmac("sha512", secretKey)
      .update(rawBody)
      .digest("hex");
    return safeEqualHex(legacy, expected);
  }

  return false;
}
