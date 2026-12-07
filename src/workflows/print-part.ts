/**
 * printPart: push a file onto a printer, print it, clear it, and have a
 * person unload the part.
 *
 *   1. Push    an activity uploads the file over FTPS       the bytes, once
 *   2. Print   a job escalation on the printer's role       a path, over MQTT
 *   3. Clear   an activity deletes the file over FTPS       the bytes, gone
 *   4. Unload  a job escalation on the unload role          a person
 *
 * The workflow never speaks MQTT or FTPS. Steps 1 and 3 are activities;
 * steps 2 and 4 are escalations it waits on, as it would wait on a person.
 * Long Tail's gateway sees the print job, sends the printer a print request
 * through the codec, claims the escalation for the printer, adds what the
 * job's watch takes as the print runs, and resolves it when the printer
 * reports FINISH.
 *
 * A push that keeps failing, or a print that ends any other way, parks a
 * decision on the servicing role. The activities return their failure as a
 * value once their retries run out (`throwOnError: false`), so every
 * outcome is a branch, never a catch.
 */

import { Durable } from '@hotmeshio/hotmesh';
import { Machines, conditional, conditionalAccumulator, type LTEnvelope } from '@hotmeshio/long-tail';

import { printWatch } from '../printer/env';
import * as activities from './activities';
import type { PushedFile } from './activities';

export const PRINT_PART_WORKFLOW = 'printPart';

const { DECISION, HANDOFF_ERROR, ROW_TYPE, handoffDecisions, signalKeys } = Machines;
type Decision = Machines.Decision;
type OperatorResolution = Machines.OperatorResolution;

const { pushFile, clearFile } = Durable.workflow.proxyActivities<typeof activities>({
  activities,
  retry: { maximumAttempts: 3, initialInterval: '2s', backoffCoefficient: 2, maximumInterval: '30s', throwOnError: false },
});

/** What an activity returns, instead of throwing, once its retries run out. */
interface ActivityFailure {
  message: string;
  code: number;
}

const failed = (result: unknown): result is ActivityFailure =>
  !!result && typeof result === 'object' && typeof (result as ActivityFailure).code === 'number' && typeof (result as ActivityFailure).message === 'string';

/** The steps that wait on an escalation, numbered for their signal keys. */
const STEP = { PRINT: 0, UNLOAD: 1, MANUAL: 2, PUSH: 3 } as const;
const PUSH_FAILED = 'push-failed';
const PUSH_DECISIONS: Decision[] = [DECISION.RETRY, DECISION.SCRAP];
const PRIORITY = 2;
const DECISION_PRIORITY = 1;
const DEFAULT_PRINT_TIMEOUT = '6h';
const DECISION_TIMEOUT = '7d';

export interface PrintPartInput {
  /** The fleet the printer is in; its gateway acts only on escalations that name it. */
  siteId: string;
  fleetId: string;
  /** The printer's station id in the fleet, e.g. p1s-01. */
  printer: string;
  /** The role the fleet declares for the printer; a print job is parked here. */
  printerRole: string;
  /** People who take the part off the plate. */
  unloadRole: string;
  /** People who decide a push or a print that did not finish. */
  servicingRole: string;
  /** Names this print in every job id, signal key and file name. */
  printKey: string;
  /** The print file, as a path the worker can read. */
  source: string;
  recipe: { id: string; version: string };
  /** How long the print job waits for the printer before a person is asked. */
  printTimeout?: string;
  /** How far progress moves between kept items, in percent. 25 when left out. */
  progressStep?: number;
}

interface Outcome {
  received: boolean;
  errorCode?: string;
  detail?: string;
}

const unitOf = (input: PrintPartInput) => ({ unitId: `U-${input.printKey}`, carrierId: `PLATE-${input.printKey}` });
const printJobId = (input: PrintPartInput, attempt: number) => `${input.printKey}-${input.printer}${attempt > 1 ? `-a${attempt}` : ''}`;
const fileName = (input: PrintPartInput) => `${input.printKey}.gcode.3mf`;

/**
 * The print job. Three things make it the printer's to resolve: its type is
 * `handoff` with these facets, it is parked on the role the fleet declares for
 * `toMachine`, and `siteId`/`fleetId` name the fleet whose gateway hears that
 * printer. Its `watch` names what the escalation keeps while the print runs.
 */
export function printJob(input: PrintPartInput, file: Pick<PushedFile, 'url' | 'sha256'>, attempt: number) {
  const unit = unitOf(input);
  return {
    role: input.printerRole,
    type: ROW_TYPE.HANDOFF,
    subtype: 'print',
    description: `${unit.unitId}: print on ${input.printer}`,
    metadata: {
      siteId: input.siteId,
      fleetId: input.fleetId,
      units: [unit],
      jobId: printJobId(input, attempt),
      senderJobId: null,
      orderRef: input.printKey,
      fromMachine: null,
      toMachine: input.printer,
      recipeId: input.recipe.id,
      recipeVersion: input.recipe.version,
      process: 'print',
      artifactUrl: file.url,
      artifactSha256: file.sha256,
      attempt,
      watch: printWatch(input.progressStep),
    },
  };
}

/** The unload job: the printer hands the part to a person. `fromMachine` is the printer when the print finished. */
export function unloadJob(input: PrintPartInput, fromPrinter: boolean, printAttempt: number) {
  const unit = unitOf(input);
  return {
    role: input.unloadRole,
    type: ROW_TYPE.HANDOFF,
    subtype: 'exit',
    description: `Take ${unit.unitId} off ${input.printer}`,
    metadata: {
      siteId: input.siteId,
      fleetId: input.fleetId,
      units: [unit],
      jobId: `${input.printKey}-exit`,
      senderJobId: fromPrinter ? printJobId(input, printAttempt) : null,
      orderRef: input.printKey,
      fromMachine: fromPrinter ? input.printer : null,
      toMachine: null,
      recipeId: null,
      recipeVersion: null,
      process: null,
      artifactUrl: null,
      artifactSha256: null,
      attempt: 1,
    },
  };
}

/** Read a finished job: the gateway's receipt, its error, a timeout, or a cancel. */
function readOutcome(result: Record<string, any> | null): Outcome {
  if (result === null) return { received: false, errorCode: HANDOFF_ERROR.CANCELLED, detail: 'the job was cancelled' };
  if (result.received === true) return { received: true };
  if (result.$trigger === 'timeout') return { received: false, errorCode: HANDOFF_ERROR.HANDOFF_TIMEOUT, detail: 'the printer did not finish before the timeout' };
  return { received: false, errorCode: result.errorCode, detail: result.detail ?? result.reason ?? undefined };
}

async function handoff(signalKey: string, job: ReturnType<typeof printJob> | ReturnType<typeof unloadJob>, timeout?: string): Promise<Outcome> {
  const result = await conditionalAccumulator(signalKey, {
    ...job,
    metadata: job.metadata as Record<string, unknown>,
    priority: PRIORITY,
    workflowType: PRINT_PART_WORKFLOW,
    accumulate: {},
    ...(timeout ? { timeout } : {}),
  });
  return readOutcome(result as Record<string, any> | null);
}

/** Ask the servicing role until it picks one of `decisions`. */
async function askServicing(input: PrintPartInput, step: number, attempt: number, outcome: Outcome, decisions: Decision[], what: string): Promise<OperatorResolution> {
  let refused = '';
  for (let round = 1; ; round++) {
    const answer = await conditional<OperatorResolution>(signalKeys.handoffError(input.printKey, step, attempt, round), {
      role: input.servicingRole,
      type: ROW_TYPE.HANDOFF_ERROR,
      subtype: outcome.errorCode,
      description: `${refused}${what} on ${input.printer} stopped: ${outcome.errorCode}. ${outcome.detail ?? ''} Choose ${decisions.join(', ')}.`.replace(/\s+/g, ' ').trim(),
      priority: DECISION_PRIORITY,
      workflowType: PRINT_PART_WORKFLOW,
      metadata: {
        siteId: input.siteId, fleetId: input.fleetId, printer: input.printer, orderRef: input.printKey,
        errorCode: outcome.errorCode, detail: outcome.detail ?? null, decisions, round,
      },
      timeout: DECISION_TIMEOUT,
    });
    if (!answer) return { decision: DECISION.SCRAP, note: 'no decision before the timeout' };
    if (decisions.includes(answer.decision)) return answer;
    refused = `${answer.decision} is not available here. `;
  }
}

/** Push the file onto the printer; when the activity's own retries run out, servicing decides. Null on scrap. */
async function push(input: PrintPartInput, history: Record<string, unknown>[]): Promise<PushedFile | null> {
  for (let attempt = 1; ; attempt++) {
    const file = await pushFile({ printer: input.printer, source: input.source, name: fileName(input) });
    if (!failed(file)) {
      history.push({ step: 'push', attempt, url: file.url, bytes: file.bytes });
      return file;
    }
    const outcome = { received: false, errorCode: PUSH_FAILED, detail: file.message };
    history.push({ step: 'push', attempt, ...outcome });
    const { decision } = await askServicing(input, STEP.PUSH, attempt, outcome, PUSH_DECISIONS, 'Pushing the file');
    if (decision !== DECISION.RETRY) return null;
  }
}

/** Clear the file from the printer. The part is unaffected either way, so a failure is recorded, not raised. */
async function clear(input: PrintPartInput, history: Record<string, unknown>[]): Promise<void> {
  const cleared = await clearFile({ printer: input.printer, name: fileName(input) });
  history.push(failed(cleared) ? { step: 'clear', cleared: false, detail: cleared.message } : { step: 'clear', cleared: true });
}

export async function printPart(envelope: LTEnvelope): Promise<any> {
  const input = envelope.data as PrintPartInput;
  const history: Record<string, unknown>[] = [];
  const end = (status: string, extra: Record<string, unknown> = {}) =>
    ({ type: 'return' as const, data: { status, printer: input.printer, ...extra, history } });

  // 1. Push: the file onto the printer, over FTPS, before the print job exists
  const file = await push(input, history);
  if (!file) return end('scrapped');

  for (let attempt = 1; ; attempt++) {
    // 2. Print: a job on the printer's role, resolved by the printer over MQTT
    const printed = await handoff(signalKeys.handoff(input.printKey, STEP.PRINT, attempt), printJob(input, file, attempt), input.printTimeout ?? DEFAULT_PRINT_TIMEOUT);
    history.push({ step: 'print', attempt, ...printed });

    if (printed.received) {
      // 3. Clear: the printer is done with the file
      await clear(input, history);
      // 4. Unload: a job on the unload role, resolved by a person
      const unloaded = await handoff(signalKeys.handoff(input.printKey, STEP.UNLOAD, 1), unloadJob(input, true, attempt));
      history.push({ step: 'unload', ...unloaded });
      return end('complete');
    }

    // The print did not finish: a person decides
    const { decision, note } = await askServicing(input, STEP.PRINT, attempt, printed, handoffDecisions(printed.errorCode as Machines.HandoffErrorCode), 'The print');
    history.push({ step: 'decision', attempt, decision, note: note ?? null });
    if (decision === DECISION.RETRY) continue;
    await clear(input, history);
    if (decision === DECISION.MANUAL) {
      const manual = await handoff(signalKeys.handoff(input.printKey, STEP.MANUAL, 1), unloadJob(input, false, attempt));
      return end('manual', { received: manual.received, note });
    }
    return end('scrapped', { note });
  }
}
