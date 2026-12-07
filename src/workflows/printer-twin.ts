/**
 * printerTwin: the printer's digital twin, alive as long as the printer is.
 *
 * The twin never talks to MQTT. The fleet's gateway hears every report the
 * printer sends; the twin parks a watch saying what it cares about in the
 * state the printer is in, and sleeps. When that state changes, the gateway
 * resolves the watch and the twin wakes once, with the items and values it
 * asked for. It parks the next watch, and the loop goes on.
 *
 * Every watch is an escalation on the printer's role, tagged with the
 * printer's serial number, its state and the order it is printing. Search by
 * the serial number and the printer's whole history is there, one escalation
 * per state it was in, each with what happened while it was in it.
 *
 * The twin also asks: when an alarm stops a print, it parks a pause command,
 * so the printer holds the part until someone has seen to it. Every 50 states
 * it hands on to a fresh run, carrying its state, so its history stays short.
 */

import { Durable } from '@hotmeshio/hotmesh';
import { Machines, conditional, conditionalAccumulator, type LTEnvelope } from '@hotmeshio/long-tail';

import { PRINTER_STATE, TWIN_WATCH, nextStep, type PrinterState } from './twin-watch';

export const PRINTER_TWIN_WORKFLOW = 'printerTwin';

type WatchItem = Machines.WatchItem;
type WatchResolution = Machines.WatchResolution;
type CommandResolution = Machines.CommandResolution;

export interface PrinterTwinInput {
  /** The printer, as escalations address it: `Machines.commandTarget(fleet, station)`. */
  printer: Machines.CommandTarget;
  /** The facet the twin's escalations are found by. */
  serialNumber: string;
  /** The task queue the twin runs on, for the run it hands on to. */
  taskQueue: string;
  state?: PrinterState;
  resume?: PrinterState;
  orderRef?: string | null;
  /** Which run of the twin this is: 0, then 1, 2, ... */
  link?: number;
}

/** States per run before the twin hands on to a fresh one. */
const STATES_PER_LINK = Number(process.env.TWIN_STATES_PER_LINK ?? 50);
/** A watch resolves itself before this; it bounds a watch the gateway never serves. */
const WATCH_TIMEOUT = '2d';
const COMMAND_TIMEOUT = '5m';

export const twinWorkflowId = (serialNumber: string, link = 0) => (link ? `twin-${serialNumber}-l${link}` : `twin-${serialNumber}`);

/** The escalation for one state: the watch, tagged so the printer's history can be found. */
export function twinWatch(input: PrinterTwinInput, state: PrinterState, orderRef: string | null) {
  const watch = Machines.machineWatch(input.printer, TWIN_WATCH[state], `${input.printer.machineId} ${state}${orderRef ? ` ${orderRef}` : ''}`);
  return {
    ...watch,
    subtype: state,
    metadata: { ...watch.metadata, serialNumber: input.serialNumber, printerState: state, ...(orderRef ? { orderRef } : {}) },
  };
}

export async function printerTwin(envelope: LTEnvelope): Promise<any> {
  const input = envelope.data as PrinterTwinInput;
  const link = input.link ?? 0;
  let state = input.state ?? PRINTER_STATE.IDLING;
  let resume = input.resume ?? state;
  let orderRef = input.orderRef ?? null;

  for (let n = 0; n < STATES_PER_LINK; n++) {
    // 1. Watch: the gateway listens, and resolves this watch when the state changes
    const seen = await conditionalAccumulator<WatchItem, WatchResolution>(`twin-${input.serialNumber}-l${link}-${n}`, {
      ...twinWatch(input, state, orderRef),
      workflowType: PRINTER_TWIN_WORKFLOW,
      accumulate: {},
      timeout: WATCH_TIMEOUT,
    });
    if (!seen) return { type: 'return' as const, data: { serialNumber: input.serialNumber, state, stopped: 'cancelled' } };
    if (seen.refused) throw new Error(`the gateway refused the ${state} watch: ${seen.reason}`);
    if (!seen.matched) continue;

    // 2. Decide: the next state, and whether to ask the printer for anything
    const step = nextStep(state, resume, orderRef, { matched: seen.matched, aggregate: seen.aggregate ?? {} });
    ({ state, resume, orderRef } = step);

    // 3. Ask: an alarm stopped a print, so the printer pauses until someone has seen to it
    if (step.pause) {
      await conditional<CommandResolution>(`twin-${input.serialNumber}-l${link}-${n}-pause`, {
        ...Machines.commandRow(input.printer, Machines.OP.PAUSE),
        workflowType: PRINTER_TWIN_WORKFLOW,
        timeout: COMMAND_TIMEOUT,
      });
    }
  }

  // 4. Hand on: a fresh run, from the state this one ended in
  const next = { ...input, state, resume, orderRef, link: link + 1 };
  await Durable.workflow.startChild({
    taskQueue: input.taskQueue,
    workflowName: PRINTER_TWIN_WORKFLOW,
    workflowId: twinWorkflowId(input.serialNumber, next.link),
    args: [{ data: next, metadata: envelope.metadata ?? {} }],
  });
  return { type: 'return' as const, data: { serialNumber: input.serialNumber, state, next: twinWorkflowId(input.serialNumber, next.link) } };
}
