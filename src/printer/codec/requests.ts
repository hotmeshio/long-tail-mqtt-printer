/**
 * What the printer is asked.
 *
 * A role's form decides how an escalation reaches a person: which fields they
 * see and must fill in. This table decides how it reaches the printer. The
 * gateway reads the row and sends a generic command; each entry turns one
 * command into the printer's own request.
 *
 *   gateway command      printer request
 *   dispatch         →   print.project_file   print the file already on the printer
 *   pause            →   print.pause
 *   resume           →   print.resume
 *   cancel           →   print.stop           only for the print it names
 *   snapshot         →   pushing.pushall      report every field
 *
 * A command with no entry has no request: the gateway sends nothing, and a
 * command row asking for it resolves `unsupported`. Every request is a few
 * hundred bytes of JSON. The print file itself never travels over MQTT: it is
 * pushed onto the printer over FTPS before the print row exists, and the
 * request names it by path.
 */

import { Machines, type MachineIdent } from '@hotmeshio/long-tail';

import { BAMBU_CHANNEL, BED_TYPE_AUTO, DEFAULT_PLATE, PHASE, PRINTER_COMMAND, jobOf, subtaskName } from './protocol';
import type { PrinterState } from './state';

const { OP } = Machines;
type MachineCommand = Machines.MachineCommand;
type WireMessage = Machines.WireMessage;

type RequestBody = Record<string, unknown>;
type RequestFor = (command: MachineCommand, printer: PrinterState) => RequestBody | null;

export const REQUESTS: Partial<Record<string, RequestFor>> = {
  [OP.DISPATCH]: (command) => printFile(command),
  [OP.PAUSE]: (command) => ({ print: { sequence_id: command.cmdId, command: PRINTER_COMMAND.PAUSE, param: '' } }),
  [OP.RESUME]: (command) => ({ print: { sequence_id: command.cmdId, command: PRINTER_COMMAND.RESUME, param: '' } }),
  [OP.CANCEL]: (command, printer) => (printing(printer, command.args.jobId)
    ? { print: { sequence_id: command.cmdId, command: PRINTER_COMMAND.STOP, param: '' } }
    : null),
  [OP.SNAPSHOT]: (command, printer) => {
    // The full report that answers it also answers this command (reports.ts).
    printer.asked = command.cmdId;
    return { pushing: { sequence_id: command.cmdId, command: PRINTER_COMMAND.PUSH_ALL } };
  },
};

/**
 * The print request, from the dispatch the gateway built out of the print
 * row: its job, its one unit, and the file the row names. Null when the
 * dispatch carries no unit or no file.
 */
function printFile(command: MachineCommand): RequestBody | null {
  const args = command.args as Record<string, any>;
  const unit = Array.isArray(args.units) ? args.units[0] : null;
  const url = unit?.artifact?.url ?? args.artifact?.url;
  if (!unit?.unitId || typeof url !== 'string' || !url) return null;
  const parameters = { ...(args.parameters ?? {}), ...(unit.parameters ?? {}) };
  return {
    print: {
      sequence_id: command.cmdId, // the printer's acknowledgement carries it back
      command: PRINTER_COMMAND.PROJECT_FILE,
      param: parameters.plate ?? DEFAULT_PLATE, // the plate inside the .3mf
      project_id: '0', profile_id: '0', task_id: '0', subtask_id: '0',
      subtask_name: subtaskName(String(args.jobId), unit.unitId), // every later report names it
      url, // the file, already on the printer's storage
      md5: '',
      timelapse: false,
      bed_type: BED_TYPE_AUTO,
      bed_levelling: parameters.bedLevelling !== false,
      flow_cali: false,
      vibration_cali: false,
      layer_inspect: false,
      use_ams: parameters.useAms === true,
      ams_mapping: [],
    },
  };
}

/** Whether the printer is still working on the print started for `jobId`. */
function printing(printer: PrinterState, jobId: unknown): boolean {
  const running = jobOf(printer.report.subtask_name);
  const live = printer.phase !== PHASE.FINISHED && printer.phase !== PHASE.FAILED && printer.phase !== PHASE.IDLE;
  return !!running && live && running.jobId === jobId;
}

/** The printer's request for `command`, on its request topic; none when the printer has no such request. */
export function encodeRequest(root: string, ident: MachineIdent, command: MachineCommand, printer: PrinterState): WireMessage[] {
  const body = REQUESTS[command.op]?.(command, printer);
  if (!body) return [];
  const serial = ident.address ?? ident.machineId;
  return [{ topic: `${root}/${ident.siteId}/${ident.lineId}/${serial}/${BAMBU_CHANNEL.REQUEST}`, payload: JSON.stringify(body) }];
}
