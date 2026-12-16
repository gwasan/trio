import { readFileSync } from "node:fs";

import { listPayments, type Payment } from "../../../apis/payments/src/index.ts";

export const team = "payments" as const;

export function renderScreen(): string {
  const seed = JSON.parse(
    readFileSync(new URL("../../../apis/payments/seed/payments.json", import.meta.url), "utf8"),
  ) as unknown;
  return renderPaymentsMain(listPayments(seed));
}

export function renderPaymentsMain(payments: readonly Payment[]): string {
  const rows = payments
    .map(
      (payment) =>
        `<tr><td>${escapeHtml(payment.id)}</td><td>${escapeHtml(payment.description)}</td><td>${escapeHtml(formatMoney(payment.amount_cents, payment.currency))}</td><td>${escapeHtml(payment.status)}</td></tr>`,
    )
    .join("");
  return `<h1>Payments</h1><table><thead><tr><th>Id</th><th>Description</th><th>Amount</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function formatMoney(cents: number, currency: string): string {
  const sign = cents < 0 ? "-" : "";
  const absolute = Math.abs(cents);
  const whole = Math.trunc(absolute / 100);
  const fraction = String(absolute % 100).padStart(2, "0");
  return `${sign}${currency} ${whole}.${fraction}`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
