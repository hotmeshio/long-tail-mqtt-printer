import { describe, expect, it } from 'vitest';
import { Machines } from '@hotmeshio/long-tail';

import { PRINTER_STATE, TWIN_WATCH, nextStep } from '../src/workflows/twin-watch';

const { IDLING, PRINTING, SERVICING, OFFLINE } = PRINTER_STATE;
const woke = (matched: string, aggregate: Record<string, unknown> = {}) => ({ matched, aggregate });

describe('what the twin watches', () => {
  it('is a well-formed watch in every state', () => {
    for (const spec of Object.values(TWIN_WATCH)) expect(Machines.watchShapeRefusal(spec)).toBeNull();
  });

  it('keeps temperatures and progress only while printing', () => {
    expect(TWIN_WATCH[PRINTING].take?.progress?.keep).toEqual(['percent', 'remainingSec', 'detail.layer', 'detail.bedC', 'detail.nozzleC']);
    expect(TWIN_WATCH[IDLING].take?.progress).toBeUndefined();
  });
});

describe('where the twin goes when it wakes', () => {
  it('starts printing when a print begins, with its order', () => {
    expect(nextStep(IDLING, IDLING, null, woke('on:started', { startedOrderRef: 'J1' }))).toEqual({ state: PRINTING, resume: PRINTING, orderRef: 'J1', pause: false });
    expect(nextStep(IDLING, IDLING, null, woke('is:lastEvent=started|progress', { orderRef: 'J2' }))).toMatchObject({ state: PRINTING, orderRef: 'J2' });
  });

  it('goes idle when the print ends, and forgets the order', () => {
    expect(nextStep(PRINTING, PRINTING, 'J1', woke('on:finished'))).toEqual({ state: IDLING, resume: IDLING, orderRef: null, pause: false });
    expect(nextStep(PRINTING, PRINTING, 'J1', woke('is:lastEvent=finished|withdrawn'))).toMatchObject({ state: IDLING });
  });

  it('services an alarm, asking for a pause only when it stopped a print', () => {
    expect(nextStep(PRINTING, PRINTING, 'J1', woke('is:alarm=raised'))).toEqual({ state: SERVICING, resume: PRINTING, orderRef: 'J1', pause: true });
    expect(nextStep(IDLING, IDLING, null, woke('is:alarm=raised'))).toMatchObject({ state: SERVICING, resume: IDLING, pause: false });
  });

  it('goes back to what it was doing once the alarm clears or the printer is back', () => {
    expect(nextStep(SERVICING, PRINTING, 'J1', woke('is:alarm=none'))).toEqual({ state: PRINTING, resume: PRINTING, orderRef: 'J1', pause: false });
    expect(nextStep(OFFLINE, IDLING, null, woke('is:presence=online'))).toMatchObject({ state: IDLING });
  });

  it('marks offline from any state, remembering what to resume', () => {
    expect(nextStep(PRINTING, PRINTING, 'J1', woke('is:presence=offline'))).toMatchObject({ state: OFFLINE, resume: PRINTING, orderRef: 'J1' });
    expect(nextStep(SERVICING, PRINTING, 'J1', woke('is:presence=offline'))).toMatchObject({ state: OFFLINE, resume: PRINTING });
  });

  it('opens a fresh idling escalation each day the printer stays idle', () => {
    expect(nextStep(IDLING, IDLING, null, woke('after:1d'))).toEqual({ state: IDLING, resume: IDLING, orderRef: null, pause: false });
  });
});
