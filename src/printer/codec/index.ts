/**
 * The codec: how a fleet of Bambu printers speaks to Long Tail.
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
 * printer. The codec never sees an escalation, and workflows never see a
 * printer message. The gateway sits between them: it reads escalations, sends the
 * commands, and turns the events back into claims, items and resolutions.
 */

import { Machines, type FleetDef } from '@hotmeshio/long-tail';

import { BAMBU_CHANNEL, BRIDGE_UP } from './protocol';
import { PROGRESS_DETAIL, reportReader } from './reports';
import { encodeRequest } from './requests';
import { PrinterStates } from './state';

export { BAMBU_CHANNEL } from './protocol';
export { PRINT_ERROR_ALARM } from './reports';

type Inspection = Machines.Inspection;
type FleetCodec = Machines.FleetCodec;

/** How many recent messages the codec remembers, so a redelivered message decodes to the same events. */
const SEEN_LIMIT = 500;

export interface BambuCodecOptions {
  root: string;
  fleet: FleetDef;
}

export function bambuCodec({ root, fleet }: BambuCodecOptions): FleetCodec {
  const rootLevels = root.split('/').length;
  const stations = new Map(fleet.machines.map((m) => [m.address ?? m.machineId, m.machineId]));
  const printers = new PrinterStates();
  const reports = reportReader(root);
  const seen = new Map<string, Inspection[]>();

  /** `{root}/{site}/{fleet}/{serial}/{channel}`: which printer, and which of its channels. */
  function decodeFresh(topic: string, payload: string): Inspection[] {
    const levels = topic.split('/');
    if (levels.length !== rootLevels + 4 || levels.slice(0, rootLevels).join('/') !== root) return [];
    const [siteId, fleetId, serial, channel] = levels.slice(rootLevels);
    const machineId = stations.get(serial);
    if (!machineId || siteId !== fleet.siteId || fleetId !== fleet.fleetId) return [];
    const ident = Machines.identOf(fleet, machineId);
    if (channel === BAMBU_CHANNEL.BRIDGE) return reports.presence(ident, payload.trim() === BRIDGE_UP, payload.trim());
    if (channel === BAMBU_CHANNEL.REPORT) return reports.report(ident, printers.of(serial), payload);
    return [];
  }

  return {
    root,
    channels: { events: [BAMBU_CHANNEL.REPORT, BAMBU_CHANNEL.BRIDGE], telemetry: [], commands: [BAMBU_CHANNEL.REQUEST] },
    topicFor: (scope, channel) => `${root}/${scope.siteId ?? '+'}/${scope.lineId ?? '+'}/${scope.address ?? '+'}/${channel}`,
    // One print per dispatch: a print job moves one unit.
    unitsPerDispatch: 1,
    // A printer keeps no retained state on the broker: ask each for a full report on taking the fleet.
    snapshotOnStart: true,
    // The fields a watch may read beyond the line protocol's own.
    vocabulary: { progress: [...PROGRESS_DETAIL] },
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

/** For MACHINE_CODEC_MODULE: the codec for a fleet of Bambu printers. */
export function createCodec(fleet: FleetDef) {
  return bambuCodec({ root: process.env.MACHINE_TOPIC_ROOT || Machines.DEFAULT_TOPIC_ROOT, fleet });
}
