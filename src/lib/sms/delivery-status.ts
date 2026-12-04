// Twilio can deliver status callbacks out of order. Only move forward.
const STATUS_RANK: Record<string, number> = {
  accepted: 0,
  scheduled: 0,
  queued: 1,
  sending: 2,
  sent: 3,
  // Final states.
  delivered: 4,
  undelivered: 4,
  failed: 4,
  canceled: 4,
  read: 5,
};

/** Should a stored message status be replaced by an incoming one? */
export function shouldUpdateDeliveryStatus(current: string | null, incoming: string): boolean {
  const incomingRank = STATUS_RANK[incoming];
  if (incomingRank === undefined) {
    return false;
  }
  const currentRank = current ? STATUS_RANK[current] : undefined;
  // Unknown current status: take the new one. Otherwise only move forward,
  // so a late "sent" never overwrites "delivered".
  return currentRank === undefined || incomingRank > currentRank;
}
