/**
 * What the printer's twin listens for, by the state the printer is in. Each
 * state is one watch: the events worth keeping as items, the values worth
 * keeping current, and the moment worth waking for. The gateway does the
 * listening; the twin wakes only when the printer's state changes.
 *
 *   idling     wakes when a print starts (its first stage or its start), an alarm, offline, or a day passes
 *   printing   keeps stages, every 25%, temperatures and alarms; wakes on the finish, an alarm or offline
 *   servicing  keeps the alarm; wakes when it clears
 *   offline    wakes when the printer is back
 */

import { Machines } from '@hotmeshio/long-tail';

type WatchSpec = Machines.WatchSpec;
type WatchResolution = Machines.WatchResolution;

export const PRINTER_STATE = { IDLING: 'idling', PRINTING: 'printing', SERVICING: 'servicing', OFFLINE: 'offline' } as const;
export type PrinterState = typeof PRINTER_STATE[keyof typeof PRINTER_STATE];

const { STARTED, PROGRESS, FINISHED, WITHDRAWN } = Machines.JOB_EVENT;

const OFFLINE = { is: { presence: 'offline' as const } };
const ALARM = { is: { alarm: 'raised' as const } };
const ALARM_ITEM = { key: 'alarm:{alarmId}:{state}:{raisedAt}', keep: ['code', 'level', 'text', 'state'] };

export const TWIN_WATCH: Record<PrinterState, WatchSpec> = {
  [PRINTER_STATE.IDLING]: {
    take: { started: { key: 'started:{jobId}', keep: ['jobId', 'orderRef', 'unitId'] } },
    aggregate: { orderRef: { from: 'stage.orderRef', reduce: 'latest' }, startedOrderRef: { from: 'started.orderRef', reduce: 'latest' } },
    until: { any: [{ on: STARTED }, { is: { lastEvent: [STARTED, PROGRESS] } }, ALARM, OFFLINE, { after: '1d' }] },
  },
  [PRINTER_STATE.PRINTING]: {
    take: {
      stage: { key: 'stage:{jobId}:{stage}', keep: ['jobId', 'stage'] },
      progress: { key: 'progress:{jobId}:{step}', step: 25, keep: ['percent', 'remainingSec', 'detail.layer', 'detail.bedC', 'detail.nozzleC'] },
      finished: { key: 'finished:{jobId}', keep: ['jobId', 'result'] },
      withdrawn: { key: 'withdrawn:{jobId}', keep: ['jobId', 'reason'] },
      alarm: ALARM_ITEM,
    },
    aggregate: {
      percent: { from: 'progress.percent', reduce: 'latest' },
      peakBedC: { from: 'progress.detail.bedC', reduce: 'max' },
      peakNozzleC: { from: 'progress.detail.nozzleC', reduce: 'max' },
    },
    until: { any: [{ on: [FINISHED, WITHDRAWN] }, { is: { lastEvent: [FINISHED, WITHDRAWN] } }, ALARM, OFFLINE] },
  },
  [PRINTER_STATE.SERVICING]: {
    take: { alarm: ALARM_ITEM },
    until: { any: [{ is: { alarm: 'none' } }, OFFLINE] },
  },
  [PRINTER_STATE.OFFLINE]: {
    take: { presence: { key: 'presence:{state}:{at}' } },
    until: { is: { presence: 'online' } },
  },
};

export interface TwinStep {
  state: PrinterState;
  /** The state to go back to once servicing or offline ends. */
  resume: PrinterState;
  orderRef: string | null;
  /** Ask the printer to pause: an alarm stopped a print. */
  pause: boolean;
}

/** Where the twin goes after a watch resolves with `matched`. */
export function nextStep(state: PrinterState, resume: PrinterState, orderRef: string | null, seen: Pick<WatchResolution, 'matched' | 'aggregate'>): TwinStep {
  const working = state === PRINTER_STATE.SERVICING || state === PRINTER_STATE.OFFLINE ? resume : state;
  const keep = { orderRef, pause: false };
  if (seen.matched === 'is:presence=offline') return { ...keep, state: PRINTER_STATE.OFFLINE, resume: working };
  if (seen.matched === 'is:alarm=raised') return { ...keep, state: PRINTER_STATE.SERVICING, resume: working, pause: working === PRINTER_STATE.PRINTING };
  if (state === PRINTER_STATE.SERVICING || state === PRINTER_STATE.OFFLINE) return { ...keep, state: resume, resume };
  if (seen.matched.startsWith('after:')) return { ...keep, state, resume: state };
  if (state === PRINTER_STATE.IDLING) {
    const order = seen.aggregate?.orderRef ?? seen.aggregate?.startedOrderRef;
    return { state: PRINTER_STATE.PRINTING, resume: PRINTER_STATE.PRINTING, orderRef: typeof order === 'string' ? order : null, pause: false };
  }
  return { state: PRINTER_STATE.IDLING, resume: PRINTER_STATE.IDLING, orderRef: null, pause: false };
}
