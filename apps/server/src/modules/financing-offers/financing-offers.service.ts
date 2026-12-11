import { and, eq, lte } from "drizzle-orm";
import { db } from "../../config/db";
import { FINANCING } from "../../config/financing";
import { applications } from "../../db/schema/applications";
import {
  financing_offers,
  FinancingOffer,
} from "../../db/schema/financing-offers";
import { properties } from "../../db/schema/properties";
import { Tx, canGoLive } from "../properties/properties.service";

// ─── Terms shown before acceptance ────────────────────────────────────────────

// Everything the tenant must see before agreeing, beyond the amounts.
// Stored with the offer so it can never change after they accept
export const offerTermsSnapshot = () => ({
  offer_validity_days: FINANCING.OFFER_VALIDITY_DAYS,
  late_fee_daily_rate: FINANCING.LATE_FEE_DAILY_RATE,
  // TODO (founder): add late_fee_base and late_fee_cap once confirmed.
  // An uncapped late fee shouldn't reach real users
  reminder_days_before_due: FINANCING.REMINDER_DAYS_BEFORE_DUE,
});

export const offerExpiryFrom = (now: Date) =>
  new Date(now.getTime() + FINANCING.OFFER_VALIDITY_DAYS * 24 * 60 * 60 * 1000);

// ─── Releasing a reserved property ────────────────────────────────────────────

// When an offer ends without being accepted, the property opens up again for the
// next applicant in the queue. It goes back to available only if it could still
// go live (landlord verified, cover photo); otherwise to pending
export async function releaseProperty(tx: Tx, propertyId: string) {
  const [property] = await tx
    .select()
    .from(properties)
    .where(eq(properties.id, propertyId))
    .limit(1);
  if (!property || property.status !== "reserved") return;

  const live = await canGoLive(property);
  await tx
    .update(properties)
    .set({ status: live.ok ? "available" : "pending" })
    .where(
      and(eq(properties.id, propertyId), eq(properties.status, "reserved")),
    );
}

// ─── Ending an offer that wasn't accepted ─────────────────────────────────────

// Rejected by the tenant, or expired: the offer closes, the application ends as
// cancelled, and the property is released. All in one transaction
export async function closeOffer(
  offer: FinancingOffer,
  outcome: "rejected" | "expired",
) {
  return db.transaction(async (tx) => {
    const now = new Date();

    const [closed] = await tx
      .update(financing_offers)
      .set({
        offer_status: outcome,
        responded_at: outcome === "rejected" ? now : undefined,
      })
      .where(
        and(
          eq(financing_offers.id, offer.id),
          eq(financing_offers.offer_status, "pending"),
        ),
      )
      .returning();

    // Someone else already closed or accepted it
    if (!closed) return null;

    const [app] = await tx
      .update(applications)
      .set({ application_status: "cancelled", cancelled_at: now })
      .where(
        and(
          eq(applications.id, offer.application_id),
          eq(applications.application_status, "approved"),
        ),
      )
      .returning({ property_id: applications.property_id });

    if (app) await releaseProperty(tx, app.property_id);
    return closed;
  });
}

// ─── Expiry ───────────────────────────────────────────────────────────────────

// Closes every pending offer whose time is up. Called at the start of each offer
// request, so expiry works without a scheduled job. When the scheduler arrives
// (payments phase), it can call this every hour as well
export async function expireDueOffers() {
  const due = await db
    .select()
    .from(financing_offers)
    .where(
      and(
        eq(financing_offers.offer_status, "pending"),
        lte(financing_offers.expires_at, new Date()),
      ),
    );

  for (const offer of due) {
    await closeOffer(offer, "expired");
  }
  return due.length;
}
