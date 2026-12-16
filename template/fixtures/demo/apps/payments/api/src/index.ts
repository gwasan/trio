export const team = "payments" as const;

export type PaymentStatus = "captured" | "refunded";

export type Payment = {
  readonly id: string;
  readonly amount_cents: number;
  readonly currency: "AUD";
  readonly status: PaymentStatus;
  readonly description: string;
};

export type PaymentList = {
  readonly payments: readonly Payment[];
};

const paymentId = /^pay_test_[0-9]{4}$/;

export function health(): { readonly status: "ok" } {
  return { status: "ok" };
}

export function listPayments(seed: unknown): readonly Payment[] {
  if (!isPaymentList(seed)) {
    throw new Error(
      "Payments seed is invalid. Fix: edit apps/payments/api/seed/payments.json so each item has id, amount_cents, currency AUD, status, and description.",
    );
  }
  return seed.payments;
}

function isPaymentList(value: unknown): value is PaymentList {
  if (typeof value !== "object" || value === null || !("payments" in value)) return false;
  const { payments } = value;
  return Array.isArray(payments) && payments.every(isPayment);
}

function isPayment(value: unknown): value is Payment {
  if (typeof value !== "object" || value === null) return false;
  if (
    !("id" in value) ||
    !("amount_cents" in value) ||
    !("currency" in value) ||
    !("status" in value) ||
    !("description" in value)
  ) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    paymentId.test(value.id) &&
    typeof value.amount_cents === "number" &&
    Number.isInteger(value.amount_cents) &&
    value.amount_cents >= 0 &&
    value.currency === "AUD" &&
    (value.status === "captured" || value.status === "refunded") &&
    typeof value.description === "string" &&
    value.description.length > 0 &&
    value.description.length <= 80
  );
}
