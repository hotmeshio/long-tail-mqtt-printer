/**
 * The codec: how a line of Bambu printers speaks to Long Tail.
 *
 * A role's form is the translation between an escalation and a person. This
 * is the translation between an escalation and a printer, and it is just as
 * small. It has two halves:
 *
 *   requests.ts   what the printer is asked: a gateway command → a printer request
 *   reports.ts    what the printer says: a printer report → line events
 *
 * protocol.ts holds the printer's own vocabulary, catalog.ts what its error
 * codes mean to a person, and state.ts the one merged report kept per
 * printer. The codec never sees an escalation row, and workflows never see a
 * printer message. The gateway sits between them: it reads rows, sends the
 * commands, and turns the events back into claims, items and resolutions.
 */

import { Machines, type LineDef, type MachineIdent } from '@hotmeshio/long-tail';

import { BAMBU_CHANNEL, BRIDGE_UP } from './protocol';
import { reportReader } from './reports';
import { encodeRequest } from './requests';
import { PrinterStates } from './state';

export { BAMBU_CHANNEL } from './protocol';
export { PRINT_ERROR_ALARM } from './reports';

type Inspection = Machines.Inspection;
type LineCodec = Machines.LineCodec;

/** How many recent messages the codec remembers, so a redelivered message decodes to the same events. */
const SEEN_LIMIT = 500;

export interface BambuCodecOptions {
  root: string;
  line: LineDef;
}

export function bambuCodec({ root, line }: BambuCodecOptions): LineCodec {
  const rootLevels = root.split('/').length;
  const stations = new Map(line.machines.map((m) => [m.address ?? m.machineId, m.machineId]));
  const printers = new PrinterStates();
  const reports = reportReader(root);
  const seen = new Map<string, Inspection[]>();

  /** `{root}/{site}/{line}/{serial}/{channel}`: which printer, and which of its channels. */
  function decodeFresh(topic: string, payload: string): Inspection[] {
    const levels = topic.split('/');
    if (levels.length !== rootLevels + 4 || levels.slice(0, rootLevels).join('/') !== root) return [];
    const [siteId, lineId, serial, channel] = levels.slice(rootLevels);
    const machineId = stations.get(serial);
    if (!machineId || siteId !== line.siteId || lineId !== line.lineId) return [];
    const ident: MachineIdent = { siteId, lineId, machineId, address: serial };
    if (channel === BAMBU_CHANNEL.BRIDGE) return reports.presence(ident, payload.trim() === BRIDGE_UP, payload.trim());
    if (channel === BAMBU_CHANNEL.REPORT) return reports.report(ident, printers.of(serial), payload);
    return [];
  }

  return {
    root,
    channels: { events: [BAMBU_CHANNEL.REPORT, BAMBU_CHANNEL.BRIDGE], telemetry: [], commands: [BAMBU_CHANNEL.REQUEST] },
    topicFor: (scope, channel) => `${root}/${scope.siteId ?? '+'}/${scope.lineId ?? '+'}/${scope.address ?? '+'}/${channel}`,
    // One print per dispatch: a print row moves one unit.
    unitsPerDispatch: 1,
    // A printer keeps no retained state on the broker: ask each for a full report on taking the line.
    snapshotOnStart: true,
    decode(topic, payload) {
      const key = `${topic}\n${payload}`;
      const known = seen.get(key);
      if (known) return known;
      const out = decodeFresh(topic, payload);
      seen.set(key, out);
      if (seen.size > SEEN_LIMIT) seen.delete(seen.keys().next().value!);
      return out;
    },
    encode(ident, command) {
      return encodeRequest(root, ident, command, printers.of(ident.address ?? ident.machineId));
    },
  };
}

/** For MACHINE_CODEC_MODULE: the codec for a line of Bambu printers. */
export function createCodec(line: LineDef) {
  return bambuCodec({ root: process.env.MACHINE_TOPIC_ROOT || Machines.DEFAULT_TOPIC_ROOT, line });
}
