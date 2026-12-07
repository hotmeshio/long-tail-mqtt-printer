/**
 * What the printer says.
 *
 * A person answers an escalation by submitting a form. A printer answers by
 * reporting its state. This table reads those reports into the line
 * protocol's events, and the gateway turns each event into a claim, an item
 * or the resolution on the print job:
 *
 *   printer report                              line event                  on the print job
 *   acknowledgement (sequence_id, result)   →   reply accepted / refused    claimed / dispatch-refused
 *   stg_cur names a stage (heating, ...)    →   job progress, stage         item stage:<unit>:<stage>
 *   gcode_state RUNNING or PAUSE, at first  →   job started                 item started:<unit>
 *   mc_percent changes                      →   job progress, percent       items at each step the watch takes
 *     with layer_num, bed_temper and nozzle_temper as detail.layer, detail.bedC and detail.nozzleC
 *   gcode_state FINISH                      →   job arrived, job finished   resolved: received
 *   gcode_state FAILED                      →   job withdrawn               resolved: withdrawn
 *   back to IDLE before FINISH              →   job withdrawn               resolved: withdrawn
 *   print_error set, then back to 0         →   alarm raised, cleared       paused / resumed items
 *   a full report (answers pushall)         →   snapshot                    (the gateway's view of the printer)
 *
 * Every report names its print in `subtask_name` (`<jobId>~<unitId>`, set by
 * the print request), and every acknowledgement carries the command's
 * `sequence_id`, so each event finds its escalation without the codec knowing escalations.
 */

import { createHash } from 'crypto';

import { Machines, type MachineIdent } from '@hotmeshio/long-tail';

import { CANCEL_CODES, describeError } from './catalog';
import {
  ACK_SUCCESS, PHASE, PRINTER_COMMAND, PROGRESS_FIELDS, errorCode, isFullReport, jobOf, phaseOf, stageOf, subtaskName,
  type Phase, type PrinterReport,
} from './protocol';
import type { PrinterState } from './state';

const { CHANNEL, JOB_EVENT, JOB_RESULT, LEVEL, MESSAGE_KIND, MODE, REPLY_STATUS, buildEnvelope, inspectMessage, machineTopic } = Machines;
type Inspection = Machines.Inspection;

/** The alarm a printer's `print_error` raises; one at a time, as the printer reports one. */
export const PRINT_ERROR_ALARM = 'print-error';

const WORKING: readonly Phase[] = [PHASE.PREPARING, PHASE.PRINTING, PHASE.PAUSED];
const DID_NOT_PRINT = 'did-not-print';
const CANCELLED = 'cancelled';
const SOFTWARE = 'bambu';
/** Which edge of an alarm a message is, for its envelope id. */
const ALARM_EDGE = { RAISE: 'raise', CLEAR: 'clear' } as const;

/** Why a print ended without finishing: cancelled when the printer said so, else its error, else failed. */
function endReason(s: PrinterState): string {
  if (s.cancelled) return CANCELLED;
  return s.error?.code ?? PHASE.FAILED;
}

/** A deterministic envelope id, so a replayed report yields the same messages. */
function stableId(...parts: string[]): string {
  const h = createHash('sha1').update(parts.join('|')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** What a progress event's `detail` carries, by dot path: a watch may read these and no others. */
export const PROGRESS_DETAIL = ['detail.layer', 'detail.layers', 'detail.bedC', 'detail.nozzleC'] as const;

/** Reads one printer's reports into line events. */
export function reportReader(root: string) {
  /** A line-protocol message from `ident` on `channel`, checked as the generic contract would. */
  const message = (ident: MachineIdent, channel: string, body: Record<string, unknown>, ...idParts: string[]): Inspection => {
    const env = buildEnvelope(ident, body, { id: stableId(ident.machineId, channel, ...idParts) });
    const inspected = inspectMessage(root, machineTopic(root, ident, channel), JSON.stringify(env));
    return { ...inspected, parsed: inspected.parsed && { ...inspected.parsed, ident } };
  };

  const jobEvent = (ident: MachineIdent, job: { jobId: string; unitId: string }, event: string, extra: Record<string, unknown> = {}) =>
    message(ident, CHANNEL.JOB, { event, jobId: job.jobId, unitId: job.unitId, orderRef: job.jobId, recipe: null, carrierId: null, ...extra }, job.jobId, event, JSON.stringify(extra));

  /** The printer acknowledged a request: the reply under the request's sequence id. */
  function reply(ident: MachineIdent, ack: Record<string, any>): Inspection[] {
    if (typeof ack.sequence_id !== 'string' || !ack.sequence_id) return [];
    // Older firmware answers with `result`, newer with `errno: 0` alone.
    const ok = ack.result === ACK_SUCCESS || (ack.result === undefined && ack.errno === 0);
    const reason = ok ? '' : typeof ack.err_code === 'number' ? errorCode(ack.err_code) : String(ack.reason ?? ack.result ?? REPLY_STATUS.REFUSED);
    return [message(ident, CHANNEL.REPLY, { cmdId: ack.sequence_id, status: ok ? REPLY_STATUS.ACCEPTED : REPLY_STATUS.REFUSED, reason }, ack.sequence_id)];
  }

  /** A full report: the printer's whole state, and the reply to the snapshot command that asked for it. */
  function snapshot(ident: MachineIdent, s: PrinterState): Inspection[] {
    const job = jobOf(s.report.subtask_name);
    const out = [message(ident, CHANNEL.SNAPSHOT, {
      bootId: ident.address ?? ident.machineId, software: SOFTWARE, mode: s.phase === PHASE.IDLE ? MODE.IDLE : MODE.RUNNING, enabled: true, recipe: null,
      jobs: job ? [{ jobId: job.jobId, units: [job.unitId], status: s.phase ?? PHASE.IDLE }] : [], alarms: s.error ? [PRINT_ERROR_ALARM] : [], cycles: 0,
    }, MESSAGE_KIND.SNAPSHOT, String(s.report.sequence_id ?? ''))];
    if (s.asked) out.push(message(ident, CHANNEL.REPLY, { cmdId: s.asked, status: REPLY_STATUS.ACCEPTED, reason: '' }, s.asked));
    s.asked = undefined;
    return out;
  }

  /** `print_error` raised, or back to 0: the alarm and its clear. A cancel code is an end, not a fault. */
  function alarm(ident: MachineIdent, s: PrinterState): Inspection[] {
    const n = s.report.print_error;
    if (typeof n !== 'number') return [];
    const code = n === 0 ? null : errorCode(n);
    if (code && CANCEL_CODES.includes(code)) {
      s.cancelled = true;
      return [];
    }
    if (code === (s.error?.code ?? null)) return [];
    const job = jobOf(s.report.subtask_name);
    const now = new Date().toISOString();
    const channel = `${CHANNEL.ALARM}/${PRINT_ERROR_ALARM}`;
    const base = { alarmId: PRINT_ERROR_ALARM, level: LEVEL.CRITICAL, zone: null, autoClears: false, action: null, jobId: job?.jobId ?? null, ackedBy: null, ackedAt: null };
    const out: Inspection[] = [];
    if (s.error) {
      out.push(message(ident, channel, { ...base, code: s.error.code, text: describeError(s.error.code), active: false, raisedAt: s.error.raisedAt, clearedAt: now, clearedBy: null }, ALARM_EDGE.CLEAR, s.error.raisedAt));
    }
    s.error = code ? { code, raisedAt: now } : undefined;
    if (code) out.push(message(ident, channel, { ...base, code, text: describeError(code), active: true, raisedAt: now, clearedAt: null, clearedBy: null }, ALARM_EDGE.RAISE, now));
    return out;
  }

  /** Our print's phase changes and progress, from the merged report and the message just merged. */
  function job(ident: MachineIdent, s: PrinterState, print: PrinterReport): Inspection[] {
    const current = jobOf(s.report.subtask_name);
    if (!current) return [];
    const key = subtaskName(current.jobId, current.unitId);
    if (key !== s.job) {
      // The last print's progress stays in the merged report until the printer reports this one's.
      if (s.job !== undefined) for (const f of PROGRESS_FIELDS) if (!(f in print)) delete s.report[f];
      Object.assign(s, { fresh: s.job === undefined ? undefined : key, job: key, phase: undefined, percent: undefined, stage: undefined, cancelled: false });
    }
    const phase = phaseOf(s.report);
    const working = WORKING.includes(phase);
    if (working) s.fresh = undefined;
    if (s.fresh === key) return [];
    const out: Inspection[] = [];
    if (phase !== s.phase) {
      if ((phase === PHASE.PRINTING || phase === PHASE.PAUSED) && s.started !== key) {
        s.started = key;
        out.push(jobEvent(ident, current, JOB_EVENT.STARTED));
      }
      if (phase === PHASE.FINISHED) {
        // A printed part exists only once the print ends: its arrival and its finish are one moment.
        const at = new Date().toISOString();
        out.push(jobEvent(ident, current, JOB_EVENT.ARRIVED), jobEvent(ident, current, JOB_EVENT.FINISHED, {
          result: JOB_RESULT.OK, reason: null, measurements: [], materials: [], startedAt: at, endedAt: at,
        }));
      }
      if (phase === PHASE.FAILED) out.push(jobEvent(ident, current, JOB_EVENT.WITHDRAWN, { reason: endReason(s) }));
      // Back to idle with no finish: the print never ran to its end (a failed bed leveling, say).
      if (phase === PHASE.IDLE && s.phase && WORKING.includes(s.phase)) out.push(jobEvent(ident, current, JOB_EVENT.WITHDRAWN, { reason: s.error?.code ?? DID_NOT_PRINT }));
      s.phase = phase;
    }
    const stage = stageOf(s.report);
    if (working && stage && stage !== s.stage) {
      s.stage = stage;
      out.push(jobEvent(ident, current, JOB_EVENT.PROGRESS, { stage }));
    }
    const percent = s.report.mc_percent;
    if ((phase === PHASE.PRINTING || phase === PHASE.PAUSED) && typeof percent === 'number' && percent !== s.percent) {
      s.percent = percent;
      const minutes = s.report.mc_remaining_time;
      out.push(jobEvent(ident, current, JOB_EVENT.PROGRESS, {
        percent, ...(typeof minutes === 'number' ? { remainingSec: minutes * 60 } : {}),
        detail: {
          layer: s.report.layer_num ?? null, layers: s.report.total_layer_num ?? null,
          bedC: s.report.bed_temper ?? null, nozzleC: s.report.nozzle_temper ?? null,
        },
      }));
    }
    return out;
  }

  return {
    /** One message on the printer's report topic. */
    report(ident: MachineIdent, s: PrinterState, raw: string): Inspection[] {
      let msg: Record<string, any>;
      try { msg = JSON.parse(raw); } catch { return []; }
      if (msg?.system) return reply(ident, msg.system);
      const print: PrinterReport | undefined = msg?.print;
      if (!print || typeof print !== 'object') return [];
      if (print.command !== PRINTER_COMMAND.PUSH_STATUS) return reply(ident, print);
      Object.assign(s.report, print);
      const events = [...alarm(ident, s), ...job(ident, s, print)];
      return isFullReport(print) ? [...events, ...snapshot(ident, s)] : events;
    },

    /** The bridge's state: whether the printer is reachable. */
    presence(ident: MachineIdent, online: boolean, payload: string): Inspection[] {
      return [message(ident, CHANNEL.PRESENCE, { online }, payload)];
    },
  };
}
