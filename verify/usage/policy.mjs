// Sandbox offer. Changing price requires a new version and explicit enrollment.
export const policy = Object.freeze({
  version: 'pilot-1',
  currency: 'USD',
  cents: Object.freeze({ pro: 0, metered: 50, direct: 200 }),
  maxCall: 200,
  dailyAgent: 1000,
  monthlyAccount: 2500,
  directPilot: 1000,
  reservationSeconds: 300,
  refundHours: 24,
});
export function reject(code) {
  throw new Error(code);
}
export function quote(route) {
  if (!Object.hasOwn(policy.cents, route)) reject('BILLING_UNAVAILABLE');
  return { route, cents: policy.cents[route], version: policy.version, currency: policy.currency };
}
