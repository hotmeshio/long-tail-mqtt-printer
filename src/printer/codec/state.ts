/**
 * What the codec remembers about each printer between messages. A printer
 * sends a full report when asked (`pushall`) and only the fields that changed
 * after that, so the codec keeps one merged report per printer and reads each
 * print's phase from it.
 */

import type { Phase, PrinterReport } from './protocol';

export interface PrinterState {
  /** Every field the printer has reported, merged. */
  report: PrinterReport;
  /** The print the merged report describes, as `<jobId>~<unitId>`. */
  job?: string;
  /** A job named after another, not yet seen working: its first reports may still carry the last job's end. */
  fresh?: string;
  phase?: Phase;
  started?: string;
  percent?: number;
  /** The last named stage reported for this print. */
  stage?: string;
  error?: { code: string; raisedAt: string };
  /** The snapshot command a full report answers. */
  asked?: string;
  /** The printer flashed a cancel code during this print; it shows only briefly, so it is held until the next print. */
  cancelled?: boolean;
}

/** One state per printer, by serial. */
export class PrinterStates {
  private readonly bySerial = new Map<string, PrinterState>();

  of(serial: string): PrinterState {
    let state = this.bySerial.get(serial);
    if (!state) this.bySerial.set(serial, (state = { report: {} }));
    return state;
  }
}
