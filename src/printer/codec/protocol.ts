/**
 * The Bambu printer's own vocabulary, in one place: the topics it reads and
 * writes, the commands it takes, the report fields it sends, and the states a
 * print moves through. Nothing here knows about Long Tail; requests.ts and
 * reports.ts translate between this and the line protocol.
 *
 * A printer on the LAN hosts its own MQTT broker:
 *
 *   device/<serial>/request   commands in   (`print.project_file`, `print.pause`, `pushing.pushall`, ...)
 *   device/<serial>/report    reports out   (`print.push_status`, and each command's acknowledgement)
 *
 * The site broker bridges both under `{root}/{site}/{fleet}/<serial>/`, and adds
 * `.../bridge` (1 or 0): whether the printer is reachable.
 */

/** The channels under each printer's level of the fleet's topics. */
export const BAMBU_CHANNEL = { REPORT: 'report', REQUEST: 'request', BRIDGE: 'bridge' } as const;

/** What the bridge publishes on `.../bridge` while the printer is reachable. */
export const BRIDGE_UP = '1';

/** The commands a printer reads on its request topic, and the status it writes on its report topic. */
export const PRINTER_COMMAND = {
  PUSH_STATUS: 'push_status',
  PUSH_ALL: 'pushall',
  PROJECT_FILE: 'project_file',
  PAUSE: 'pause',
  RESUME: 'resume',
  STOP: 'stop',
} as const;

/** The `result` of a request the printer ran. */
export const ACK_SUCCESS = 'success';

/** The plate a single-plate project prints, inside its .3mf. */
export const DEFAULT_PLATE = 'Metadata/plate_1.gcode';

/** The bed type a print request leaves to the printer. */
export const BED_TYPE_AUTO = 'auto';

/** `gcode_state`, as the printer reports it. */
export const PRINT_STATE = {
  IDLE: 'IDLE',
  PREPARE: 'PREPARE',
  RUNNING: 'RUNNING',
  PAUSE: 'PAUSE',
  FINISH: 'FINISH',
  FAILED: 'FAILED',
} as const;

/** Where a print stands, read from the merged report. */
export const PHASE = {
  IDLE: 'idle',
  PREPARING: 'preparing',
  PRINTING: 'printing',
  PAUSED: 'paused',
  FINISHED: 'finished',
  FAILED: 'failed',
} as const;
export type Phase = typeof PHASE[keyof typeof PHASE];

/** `stg_cur` while the printer lays down material; other values are heating, leveling and the like. */
const STAGE_PRINTING = 0;

/**
 * The stages a print passes through before and between layers, by `stg_cur`,
 * as the community documents them. Codes not listed are not reported.
 */
export const STAGE: Record<number, string> = {
  1: 'auto-bed-leveling',
  2: 'heatbed-preheating',
  3: 'vibration-compensation',
  4: 'changing-filament',
  7: 'heating-hotend',
  8: 'calibrating-extrusion',
  9: 'scanning-bed-surface',
  10: 'inspecting-first-layer',
  11: 'identifying-build-plate',
  13: 'homing-toolhead',
  14: 'cleaning-nozzle-tip',
  15: 'checking-extruder-temperature',
};

/** The named stage the merged report is in; null while printing, idle, or in a stage not listed. */
export function stageOf(r: PrinterReport): string | null {
  return typeof r.stg_cur === 'number' ? STAGE[r.stg_cur] ?? null : null;
}

/** Fields a full report always carries and a partial one carries only when they change. */
const FULL_REPORT_FIELDS = ['gcode_state', 'subtask_name', 'mc_percent', 'print_error'];

/** The report fields the codec reads. A printer sends many more. */
export interface PrinterReport {
  command?: string;
  sequence_id?: string;
  /** IDLE, PREPARE, RUNNING, PAUSE, FINISH, FAILED. */
  gcode_state?: string;
  /** The stage within RUNNING: 0 while printing. */
  stg_cur?: number;
  mc_percent?: number;
  /** Minutes left. */
  mc_remaining_time?: number;
  layer_num?: number;
  total_layer_num?: number;
  /** Degrees Celsius, as measured. */
  bed_temper?: number;
  nozzle_temper?: number;
  /** The name the print runs under: `<jobId>~<unitId>` for a print Long Tail sent. */
  subtask_name?: string;
  /** 0, or an error code such as 134184977 (07FF-8011, out of filament). */
  print_error?: number;
  [field: string]: unknown;
}

/** Fields that describe one print's progress; a new print starts without the last one's. */
export const PROGRESS_FIELDS = ['mc_percent', 'mc_remaining_time', 'layer_num', 'total_layer_num'] as const;

export function isFullReport(print: PrinterReport): boolean {
  return FULL_REPORT_FIELDS.every((f) => f in print);
}

export function phaseOf(r: PrinterReport): Phase {
  switch (r.gcode_state) {
    case PRINT_STATE.PREPARE:
      return PHASE.PREPARING;
    case PRINT_STATE.RUNNING: {
      // The stage says so when the printer reports one; otherwise a layer under way does.
      const laying = typeof r.stg_cur === 'number' ? r.stg_cur === STAGE_PRINTING : typeof r.layer_num === 'number' && r.layer_num >= 1;
      return laying ? PHASE.PRINTING : PHASE.PREPARING;
    }
    case PRINT_STATE.PAUSE:
      return PHASE.PAUSED;
    case PRINT_STATE.FINISH:
      return PHASE.FINISHED;
    case PRINT_STATE.FAILED:
      return PHASE.FAILED;
    default:
      return PHASE.IDLE;
  }
}

const JOB_SEPARATOR = '~';

/** The name a print runs under: its job and unit, so both read back from any report. */
export function subtaskName(jobId: string, unitId: string): string {
  return `${jobId}${JOB_SEPARATOR}${unitId}`;
}

/** The job and unit a print was started for; null for a print started elsewhere. */
export function jobOf(subtask: unknown): { jobId: string; unitId: string } | null {
  if (typeof subtask !== 'string') return null;
  const at = subtask.lastIndexOf(JOB_SEPARATOR);
  if (at <= 0 || at === subtask.length - 1) return null;
  return { jobId: subtask.slice(0, at), unitId: subtask.slice(at + 1) };
}

/** A `print_error` as Bambu writes it, e.g. 134184977 → `07FF-8011`. */
export function errorCode(n: number): string {
  const hex = (n >>> 0).toString(16).toUpperCase().padStart(8, '0');
  return `${hex.slice(0, 4)}-${hex.slice(4)}`;
}
