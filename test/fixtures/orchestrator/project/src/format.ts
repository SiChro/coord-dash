// Amount in cents → label, e.g. 1234 → "12.34 €"
export function formatAmount(cents: number): string {
  const whole = Math.floor(cents / 100);
  const rest = cents % 100;
  return `${whole}.${rest} €`;
}
