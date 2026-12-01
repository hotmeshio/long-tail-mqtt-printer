# Long Tail MQTT printer

A Bambu 3D printer resolves a [Long Tail](https://hotmesh.io) escalation row over MQTT, the same row a person would resolve on the dashboard. The workflow parks a row and waits; the printer prints a #3DBenchy, and the row resolves when the print finishes. A simulated P1S runs the whole thing without a printer.

The point of this repo is to make one translation visible: **how an escalation row becomes MQTT messages, and how MQTT messages become claims, items and a resolution on that row.**

## Run it

You need Docker. Nothing else.

```bash
cp .env.example .env
docker compose up -d --build
docker compose exec app npm run print
```

`npm run print` copies the boat to the simulated printer, starts the `printPart` workflow and prints each row as it changes. A simulated print takes a minute:

```
[00:39:58] copying benchy-p1s-0.8-tpu.gcode.3mf to p1s-01 over FTPS
[00:39:59] started print-Pmx3yzpgt: a print row on line-print for p1s-01
[00:40:01] c20dc53b handoff on line-print: pending claimed by machine-site-1-print-1-01P00A000000001 [started:U-Pmx3yzpgt]
[00:40:15] c20dc53b handoff on line-print: pending claimed by machine-site-1-print-1-01P00A000000001 [started:U-Pmx3yzpgt, progress:U-Pmx3yzpgt:25]
  ...
[00:40:59] c20dc53b handoff on line-print: resolved claimed by machine-site-1-print-1-01P00A000000001 [..., arrived:U-Pmx3yzpgt]
[00:41:02] 29f54a49 handoff on print-unload: pending [released:U-Pmx3yzpgt]
```

The print row was claimed and resolved by `machine-site-1-print-1-01P00A000000001`: the printer's own bot account. Now play the person who takes the part off the plate. Open the dashboard at http://localhost:3000, sign in as `superadmin` / `l0ngt@1l`, and resolve the row on **print-unload**. The script prints `done: {"status":"complete", ...}`.

To see the MQTT side of the same print:

```bash
docker compose exec app npm run wire
```

```
00:39:59 OUT line/v1/site-1/print-1/01P00A000000001/request
         {"print":{"sequence_id":"c20dc53b-...:dispatch","command":"project_file","param":"Metadata/plate_1.gcode",
          "subtask_name":"Pmx3yzpgt-p1s-01~U-Pmx3yzpgt","url":"file:///sdcard/cache/Pmx3yzpgt.gcode.3mf", ...}}
00:39:59 IN  reply accepted c20dc53b-...:dispatch
00:40:00 IN  job started U-Pmx3yzpgt (Pmx3yzpgt-p1s-01)  →  accumulate started:U-Pmx3yzpgt on row c20dc53b
         … 14 more messages, nothing to do
00:40:14 IN  job progress U-Pmx3yzpgt (Pmx3yzpgt-p1s-01)  →  accumulate progress:U-Pmx3yzpgt:25 on row c20dc53b
  ...
00:40:59 IN  job arrived U-Pmx3yzpgt (Pmx3yzpgt-p1s-01)  →  accumulate arrived:U-Pmx3yzpgt on row c20dc53b; resolve on row c20dc53b
00:40:59 IN  job finished U-Pmx3yzpgt (Pmx3yzpgt-p1s-01) ok  →  accumulate released:U-Pmx3yzpgt on row 29f54a49
```

The dashboard's **Lines** view shows the same tape live: open the line `site-1 / print-1`.

## How a row becomes MQTT

The workflow ([src/workflows/print-part.ts](src/workflows/print-part.ts)) never imports MQTT. It parks this row and waits on it, exactly as it would wait on a person:

```ts
await conditionalAccumulator(signalKeys.handoff(printKey, 0, attempt), {
  role: 'line-print',                 // the role the line declares for the printer
  type: 'handoff',
  metadata: {
    siteId: 'site-1', lineId: 'print-1',
    toMachine: 'p1s-01', fromMachine: null,
    jobId: 'Pmx3yzpgt-p1s-01',
    units: [{ unitId: 'U-Pmx3yzpgt', carrierId: 'PLATE-Pmx3yzpgt' }],
    artifactUrl: 'file:///sdcard/cache/Pmx3yzpgt.gcode.3mf', artifactSha256: '…',
    recipeId: 'print-file', recipeVersion: '1', process: 'print', attempt: 1,
  },
  accumulate: {},
  timeout: '6h',
});
```

From there, every step belongs to Long Tail's gateway for the line, and only one step belongs to the codec:

| # | What happens | Who |
|---|---|---|
| 1 | The row is created. Long Tail publishes an escalation event in process. | Long Tail |
| 2 | The gateway leading `site-1/print-1` sees the event, reads the row back, and checks it is a handoff into `p1s-01` on `p1s-01`'s role. | Gateway |
| 3 | The printer has room (`queueDepth: 1`) and the row names a file (`requireArtifact`), so the gateway builds a generic `dispatch` command: job, units, artifact. | Gateway |
| 4 | `codec.encode(printer, dispatch)` turns it into a Bambu `project_file` request on `line/v1/site-1/print-1/<serial>/request`. | **Codec** |
| 5 | The gateway publishes the request to the machine broker at QoS 1. A Mosquitto bridge carries it to the printer's own broker as `device/<serial>/request`. | Gateway, broker |
| 6 | The printer acknowledges and starts printing. Its reports come back over the bridge on `.../report`, into the site NATS, where JetStream keeps every one. | Printer, broker, NATS |
| 7 | `codec.decode(topic, payload)` turns each report into generic events: `reply accepted`, `started`, `progress`, `arrived` and `finished`, alarms, presence. | **Codec** |
| 8 | The gateway acts on the events as the printer's bot account: it claims the row on `accepted`, notes `started` and each 25% step as items, and resolves the row on `arrived` with `{ received: true, receiver: 'p1s-01' }`. | Gateway |
| 9 | The workflow wakes with that result and parks the unload row for a person. | Workflow |

The codec is two pure translations, nothing more ([src/printer/codec.ts](src/printer/codec.ts)). It never sees an escalation, and the workflow never sees the Bambu protocol. Pacing, retries, claiming, resolving and recovery after a restart are all the gateway's, and they are the same for every machine on every protocol.

## Why the codec handles this row

There is no special role type. `line-print` is an ordinary role. Three things together make a row the printer's to resolve:

1. **It is a handoff.** Its type is `handoff` and its metadata carries the handoff facets: `siteId`, `lineId`, `jobId`, `units`, and `toMachine`. A row without them is no handoff, and the gateway leaves it alone.
2. **It is on the machine's role.** The line declares which role each machine resolves (`machines[].role`, by default `line-<process>`, so `line-print` here). A handoff into `p1s-01` on any other role does nothing.
3. **It names a line the gateway leads.** `siteId` and `lineId` must match. Each line has one gateway, led by one replica that holds a Postgres advisory lock; the others wait to take over.

The line is declared once, in [src/index.ts](src/index.ts), with the codec its printers speak:

```ts
await start({
  // ...database, auth, workers
  machines: {
    lines: [bambuLine(printersFromEnv())],   // one print station per printer in .env
    codec: bambuCodec({ root, line }),       // Bambu's protocol, behind the LineCodec seam
  },
});
```

`start({ machines })` makes the line's roles (`line-print`, `print-unload`, `print-servicing`, each with its form), a bot account for each printer that joins the printer's role, and a controller account for the gateway. That is why the dashboard shows the printer as the row's holder: the row was claimed and resolved by an account, like any other.

Access follows from this. Sending a printer a job means parking a row on its role, so Long Tail's role permissions decide who can.

## The components

| Component | Where | What it does |
|---|---|---|
| Workflow | [src/workflows/print-part.ts](src/workflows/print-part.ts) | Parks the print row, then the unload row; asks `print-servicing` when a print stops |
| Line | [src/printer/env.ts](src/printer/env.ts) | The printers from `.env`: station, serial (its address on the wire), role, `queueDepth: 1`, `requireArtifact` |
| Codec | [src/printer/codec.ts](src/printer/codec.ts), [report.ts](src/printer/report.ts), [catalog.ts](src/printer/catalog.ts) | Bambu reports to line events, line commands to Bambu requests; error codes to text a person can act on |
| Gateway | inside Long Tail (`app`) | Watches the line's rows and the printers' reports, and connects them |
| Machine broker | `machine-broker` (Mosquitto) | TLS with client certificates and an ACL; one bridge per printer to the printer's own broker |
| Site NATS | `site-nats` (JetStream) | Keeps every report in a durable stream, so nothing is lost while the gateway restarts |
| Site setup | [src/site/setup.ts](src/site/setup.ts), [bridge.ts](src/site/bridge.ts) | Renders the certificates, the broker and NATS configuration, and the bridges, before either starts |
| File transfer | [src/printer/files.ts](src/printer/files.ts) | A printer on the LAN prints only files on its own storage: FTPS to port 990 |
| Simulated printer | [src/sim/](src/sim) | A P1S on the network: its own broker on 8883, FTPS on 990, real report shapes, and drills |

## When a print goes wrong

The simulated printer takes drills on port 8092: what someone standing at a real printer would do.

```bash
curl localhost:8092/                    # the printer's state and the files on its storage
curl -X POST localhost:8092/runout      # the spool runs out mid-print
curl -X POST localhost:8092/resume      # filament loaded, resumed at the printer
curl -X POST localhost:8092/occupy      # a print started elsewhere takes the printer
curl -X POST localhost:8092/vacate      # that print ends; the printer is idle
```

- **Runout:** the printer pauses with error `07FF-8011`. A `line-alarm` row goes to `print-servicing`: "The external spool ran out of filament. Load filament and resume the print." The print row gets a `paused:print-error:…` item and stays open. After `resume`, the alarm row resolves itself, the print row gets `resumed:…`, and the print finishes.
- **Busy printer:** after `occupy`, the printer refuses the next print. The gateway resolves the print row `dispatch-refused`, and the workflow parks a `handoff-error` row on `print-servicing`: retry, manual or scrap. `vacate`, then resolve it with `retry`, and the print runs as a new job.
- **A second print:** the printer is held until its part is unloaded. Start a second print before resolving the unload row, and its print row waits on `line-print`, unclaimed, until the unload is resolved.
- **Printer offline:** `docker compose stop printer-sim printer-sim-broker`, and after 15 seconds a `machine-offline` row goes to `print-servicing`. `docker compose start printer-sim printer-sim-broker`, and it resolves itself. A print row open meanwhile stays open; when the printer is back, the gateway asks for its full report, and a print that finished meanwhile resolves its row.

## Print on a real printer

1. On the printer: **Settings → Network**, turn on **LAN Only**, then **Developer Mode**. The same screen shows the IP address and the **Access Code**. Without Developer Mode the printer reports its status but refuses prints from anything but Bambu's own software.
2. In `.env`, clear `COMPOSE_PROFILES`, and set the printer's serial, IP address and access code in the `BAMBU_P1S_01_*` block (`.env.example` shows both).
3. Delete `deploy/` so the site setup reads the printer's CA, and start again: `docker compose up -d --build`.
4. Clear the bed. The boat is sliced for a P1S with a **0.8 nozzle and TPU** ([boat/README.md](boat/README.md)). For any other nozzle or filament, slice your own `.gcode.3mf`, put it in `files/`, and run `docker compose exec app npm run print -- files/<name>.gcode.3mf`.

In Developer Mode a printer may not pause on its own filament runout sensor. Watch prints in this mode, and turn Developer Mode and LAN Only off when you are done.

## Layout

| Path | Holds |
|---|---|
| `src/index.ts` | `start()`: the database, the worker, the line and its codec |
| `src/workflows/` | `printPart` |
| `src/printer/` | The line from `.env`, the codec, the report reader, the error catalog, FTPS upload |
| `src/site/` | The site setup and the printer bridges |
| `src/sim/` | The simulated printer: its broker's files, FTPS storage, the printer, the drills |
| `scripts/print.ts` | Copy a file to the printer, start `printPart`, follow its rows |
| `scripts/wire.ts` | The line's wire record: what went out, what came in, what the gateway did |
| `boat/` | The boat and the presets it was sliced with |
| `tests/` | The codec against reports taken from a real P1S, the rows as the gateway reads them, the simulator |

```bash
npm install
npm test
```

## Further reading

- [Machines](https://hotmesh.io/docs/build/machines) on hotmesh.io: the full contract for lines, rows, commands, the codec seam and the topology.
- The [Bambu printer use case](https://hotmesh.io/use-cases/bambu-printer): the same printer, told as a story.

#3DBenchy by Creative Tools is in the public domain ([CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/)).
