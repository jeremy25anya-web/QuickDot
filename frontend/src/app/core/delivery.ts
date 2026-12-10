import { ParticipantView } from './protocol';

/** What we know about who got a file we sent (ADR-0032). */
export interface Delivery {
  /** The transfer id this send used on the wire. */
  wireId: string;
  /** Our participant id when we sent it; it changes if we reconnect. */
  sentAs: string;
  /** Everyone this file is meant to reach. */
  expected: ParticipantView[];
  /** Ids that confirmed the whole file arrived. */
  confirmed: string[];
  /** Ids that reported a broken file, or left before confirming. */
  failed: string[];
  /** We have waited long enough that silence is worth flagging. */
  overdue: boolean;
}

export interface DeliveryView {
  label: string;
  tone: 'ok' | 'pending' | 'problem';
  canRetry: boolean;
}

function names(people: ParticipantView[]): string {
  return people.length <= 2 ? people.map((p) => p.name).join(' and ') : `${people.length} people`;
}

/** The one line shown under a sent file. {@code present} is everyone else in the room right now. */
export function describeDelivery(delivery: Delivery, present: ParticipantView[]): DeliveryView {
  const { expected, confirmed, failed, overdue } = delivery;
  const someoneToRetry = present.some((p) => !confirmed.includes(p.id));
  if (expected.length === 0) {
    return { label: 'No one else was here to receive it', tone: 'problem', canRetry: someoneToRetry };
  }
  const waiting = expected.filter((p) => !confirmed.includes(p.id));
  if (waiting.length === 0) {
    const label = expected.length === 1 ? `Delivered to ${expected[0].name}` : `Delivered to all ${expected.length}`;
    return { label, tone: 'ok', canRetry: false };
  }
  const missed = waiting.filter((p) => failed.includes(p.id));
  if (missed.length > 0) {
    return { label: `Didn't reach ${names(missed)}`, tone: 'problem', canRetry: someoneToRetry };
  }
  if (overdue) {
    return { label: `Not confirmed by ${names(waiting)}`, tone: 'problem', canRetry: someoneToRetry };
  }
  const got = expected.length - waiting.length;
  const label = got > 0 ? `Delivered to ${got} of ${expected.length}` : 'Sent, waiting for confirmation';
  return { label, tone: 'pending', canRetry: false };
}
