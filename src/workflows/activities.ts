/**
 * The print file, before and after the print.
 *
 * A Bambu printer prints only files on its own storage, so the bytes are
 * pushed onto it before the print job exists, and cleared once the print is
 * done. The MQTT exchange in between stays a few hundred bytes of JSON that
 * names the file by path. These run as activities: printPart calls them
 * through proxyActivities, so each is retried on its own and recorded in the
 * workflow's history.
 */

import { createHash } from 'crypto';
import { readFileSync } from 'fs';

import { printersFromEnv, type BambuPrinter } from '../printer/env';
import { deleteFile, uploadFile } from '../printer/files';

export interface PushedFile {
  /** Where the printer finds it: `file:///sdcard/cache/<name>`. */
  url: string;
  sha256: string;
  name: string;
  bytes: number;
}

/** The printer's address and access code, from the worker's environment; a workflow names only the station. */
function printerFor(station: string): BambuPrinter {
  const printer = printersFromEnv().find((p) => p.station === station);
  if (!printer) throw new Error(`${station} is not a printer in BAMBU_PRINTERS`);
  return printer;
}

export interface PushArgs {
  /** The printer's station, e.g. p1s-01. */
  printer: string;
  /** The print file, as a path the worker can read. */
  source: string;
  /** Its name on the printer. */
  name: string;
}

/**
 * Push `source` onto the printer's storage as `name`, over FTPS.
 * A retry overwrites the same file.
 */
export async function pushFile(args: PushArgs): Promise<PushedFile> {
  const bytes = readFileSync(args.source);
  const printer = printerFor(args.printer);
  const url = await uploadFile(printer, args.source, args.name);
  return {
    url,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    name: args.name,
    bytes: bytes.length,
  };
}

/** Clear `name` from the printer's storage, over FTPS. A file already gone counts as cleared. */
export async function clearFile(args: { printer: string; name: string }): Promise<{ cleared: true }> {
  await deleteFile(printerFor(args.printer), args.name);
  return { cleared: true };
}
