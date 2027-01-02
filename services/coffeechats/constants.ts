// Pending requests a person can have waiting on them at once.
export const INBOUND_CAP = 5;
// Unanswered requests expire after this, or at slot start if sooner.
export const EXPIRY_MINUTES = 120;
export const NOTE_MAX_WORDS = 20;

// Registration statuses that count as attending the event.
export const REGISTRANT_STATUSES = new Set([
  "registered",
  "checkedIn",
  "accepted",
  "acceptedComplete"
]);
