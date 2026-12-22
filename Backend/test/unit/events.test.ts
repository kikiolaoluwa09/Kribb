import { describe, expect, it } from 'vitest';
import { EVENTS, EVENT_TYPES, eventForViewer, type DomainEvent } from '../../src/contracts/events.js';

const id = '01900000-0000-7000-8000-000000000001';
const event = (type: DomainEvent['type'], payload: object) => ({ id: '1', type, aggregate: 'x', aggregateId: id, dealId: id, audience: [], payload, occurredAt: '' }) as unknown as DomainEvent;

describe('events', () => {
  it('[R9][R10] no event can carry a private minimum, phone number or exact address', () => {
    for (const type of EVENT_TYPES) {
      const fields = Object.keys(EVENTS[type].schema.shape);
      expect(fields.filter((f) => /phone|address|minimum|pin|lat|lng|account|email|name|note|text|body/.test(f)), type).toEqual([]);
      expect(EVENTS[type].schema.safeParse({ phone: '0803' }).error?.issues.some((i) => i.code === 'unrecognized_keys'), type).toBe(true);
    }
  });
  it('clients see only allow-listed fields, per role', () => {
    const refund = event('refund.requested', { deal_id: id, refund_id: id, payment_id: id, amount: 5, reason: 'case_decision' });
    expect(eventForViewer(refund, 'renter')).toEqual({ deal_id: id, refund_id: id, amount: 5 });
    expect(eventForViewer(refund, 'landlord')).toBeNull();
    expect(eventForViewer(event('config.changed', { key: 'fees.x' }), 'renter')).toBeNull();
    expect(eventForViewer(event('listing.status_changed', { listing_id: id, from: null, to: 'live', reason: 'report' }), 'agent')).toEqual({ listing_id: id, from: null, to: 'live' });
  });
});
