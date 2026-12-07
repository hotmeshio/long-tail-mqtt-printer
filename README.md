# Long Tail MQTT printer

A Bambu 3D printer resolves a [Long Tail](https://hotmesh.io) escalation over MQTT, the same kind of escalation a person resolves on the dashboard. A simulated P1S runs the whole thing without a printer.

Long Tail parks work as escalations, and every actor needs a translation between the escalation and what it understands. For a person, that translation is a **form**: JSON that renders the escalation as fields and turns the submission into its resolution. For a machine, it is a **codec**: code that renders the escalation as the machine's own request and turns the machine's reports into its resolution. This repo makes that second translation visible, one file at a time.

| | Form, for a person | Codec, for a printer |
|---|---|---|
| Shows the escalation as | Fields on the dashboard | `print.project_file` on MQTT |
| The actor answers with | A submission | Reports: `gcode_state`, `mc_percent`, `print_error` |
| The answer becomes | The resolver payload | `started`, `progress`, `arrived` → items and `{ received: true }` |
| Works the escalation with | Claim, items, submit | Claim, items, resolve |
| Explains problems with | Field help | The error catalog: "The external spool ran out of filament." |

Read [docs/codec.md](docs/codec.md) for the whole codec, field by field, and [docs/lifecycle.md](docs/lifecycle.md) for one print job from claim to resolution.

The repo is four steps, and only the first one knows MQTT exists:

| Step | Who | What it is here |
|---|---|---|
| **Hear** | The fleet's gateway | The printers and the codec they speak, declared once. One gateway hears every report |
| **Assign** | `printPart` | A print is a job escalation on the printer's role. It declares a watch: what to keep while it prints. The printer's reports claim it, fill it and resolve it |
| **Watch** | `printerTwin` | The printer's digital twin parks a watch per state and sleeps; the gateway wakes it when the state changes |
| **Ask** | `printerTwin` | When an alarm stops a print, the twin parks a pause command; the printer's reply resolves it |

## Run it

You need Docker. Nothing else.

```bash
cp .env.example .env
docker compose up -d --build
docker compose exec app npm run twin     # bring the printer's twin to life, once
docker compose exec app npm run print
```

`npm run print` starts the `printPart` workflow with the boat, a half-size #3DBenchy, and prints each escalation as it changes. A simulated print takes a minute:

```
[07:06:17] started print-Pmxcxfm5y: push benchy-p1s-0.8-tpu.gcode.3mf to p1s-01 over FTPS, then a print job on line-print
[07:06:19] 1cdb973b created   handoff on line-print
[07:06:19] 1cdb973b claimed   by line-controller-site-1-printers
[07:06:19] 1cdb973b item      stage:U-Pmxcxfm5y:heatbed-preheating
[07:06:19] 1cdb973b item      stage:U-Pmxcxfm5y:auto-bed-leveling
[07:06:21] 1cdb973b item      stage:U-Pmxcxfm5y:heating-hotend
[07:06:21] 1cdb973b item      started:U-Pmxcxfm5y
[07:06:35] 1cdb973b item      progress:U-Pmxcxfm5y:25
[07:06:49] 1cdb973b item      progress:U-Pmxcxfm5y:50
[07:07:06] 1cdb973b item      progress:U-Pmxcxfm5y:75
[07:07:20] 1cdb973b item      arrived:U-Pmxcxfm5y
[07:07:20] 1cdb973b resolved  {"units":["U-Pmxcxfm5y"],"received":true,"receiver":"p1s-01"}
[07:07:20] 1cdb973b kept      {"percent":75,"peakBedC":31.625,"peakNozzleC":249.96875,"remainingSec":60}
[07:07:20] 9dca00ab created   handoff on print-unload
[07:07:22] 9dca00ab item      released:U-Pmxcxfm5y
```

Each line is one verb on one escalation: created, claimed, an item added, resolved. The print job was claimed, given its items and resolved by `line-controller-site-1-printers`: the fleet's bot account, working the escalation for the printer with the verbs a person uses. The items between `claimed` and `arrived` are the job's own watch at work: the job says what to keep, and the gateway keeps it. `kept` is the watch's running values, stored on the escalation as `metadata.aggregate`. Now play the person who takes the part off the plate. Open the dashboard at http://localhost:3000, sign in as `superadmin` with the password in `.env`, and resolve the escalation on **print-unload**. Its form is "Receive units", the person's half of the same handoff. The script then prints the workflow's steps:

```
[07:07:45] done: complete
[07:07:45]   push     {"attempt":1,"url":"file:///sdcard/cache/Pmxcxfm5y.gcode.3mf","bytes":2650821}
[07:07:45]   print    {"attempt":1,"received":true}
[07:07:45]   clear    {"cleared":true}
[07:07:45]   unload   {"received":true}
```

To see the MQTT side of the same print:

```bash
docker compose exec app npm run wire
```

```
00:39:59 OUT line/v1/site-1/printers/01P00A000000001/request
         {"print":{"sequence_id":"c20dc53b-...:dispatch","command":"project_file","param":"Metadata/plate_1.gcode",
          "subtask_name":"Pmx3yzpgt-p1s-01~U-Pmx3yzpgt","url":"file:///sdcard/cache/Pmx3yzpgt.gcode.3mf", ...}}
00:39:59 IN  reply accepted c20dc53b-...:dispatch
00:40:00 IN  job started U-Pmx3yzpgt (Pmx3yzpgt-p1s-01)  →  accumulate started:U-Pmx3yzpgt on c20dc53b
         … 14 more messages, nothing to do
00:40:14 IN  job progress U-Pmx3yzpgt (Pmx3yzpgt-p1s-01)  →  accumulate progress:U-Pmx3yzpgt:25 on c20dc53b
  ...
00:40:59 IN  job arrived U-Pmx3yzpgt (Pmx3yzpgt-p1s-01)  →  accumulate arrived:U-Pmx3yzpgt on c20dc53b; resolve on c20dc53b
00:40:59 IN  job finished U-Pmx3yzpgt (Pmx3yzpgt-p1s-01) ok  →  accumulate released:U-Pmx3yzpgt on 29f54a49
```

Each `OUT` line is a request exactly as the codec wrote it. Each `IN` line is the event the codec read, and what the gateway did with it. The dashboard's **Fleets** page shows the same tape live: open `site-1 · printers`. **Machines** opens the printer's console: its twin's state, its history as escalations, and its definition.

And the printer's own story, by its serial number:

```bash
docker compose exec app npm run history
```

```
01P00A000000001: 5 escalations
12-07 07:07:19  idling                             until 12-07 07:07:57 is:lastEvent=started|progress
                   aggregate  {"orderRef":"Pmxcxhqzm-p1s-01"}
12-07 07:07:57  printing   Pmxcxhqzm-p1s-01        until 12-07 07:08:19 is:alarm=raised
                   items      stage:Pmxcxhqzm-p1s-01:auto-bed-leveling, stage:Pmxcxhqzm-p1s-01:heating-hotend, progress:Pmxcxhqzm-p1s-01:25, alarm:print-error:raised:2026-12-07T07:08:19.325Z
                   aggregate  {"percent":33,"peakBedC":31.625,"peakNozzleC":249.96875}
12-07 07:08:19  servicing  Pmxcxhqzm-p1s-01        until 12-07 07:08:31 is:alarm=none
                   items      alarm:print-error:cleared:2026-12-07T07:08:19.325Z
12-07 07:08:31  printing   Pmxcxhqzm-p1s-01        until 12-07 07:09:11 on:finished
                   items      progress:Pmxcxhqzm-p1s-01:25, progress:Pmxcxhqzm-p1s-01:50, progress:Pmxcxhqzm-p1s-01:75, finished:Pmxcxhqzm-p1s-01
                   aggregate  {"percent":98,"peakBedC":31.625,"peakNozzleC":249.96875}
12-07 07:09:11  idling                             now
```

That is a second print, with a filament runout at 33% (`curl -X POST localhost:8092/runout`, then `/resume`). Each line is one escalation the twin parked: the state the printer was in, the print it was on, what woke the twin, and what the gateway kept while it slept. [Watch: the twin](#3-watch-the-twin) explains it.

## 1. Hear: the fleet

The printers and the codec they speak are declared once, in [src/index.ts](src/index.ts):

```ts
const printers = bambuFleet(printersFromEnv()); // one print station per printer in .env

await start({
  // ...database, auth, workers
  machines: { fleets: [{ ...printers, codec: bambuCodec({ root, fleet: printers }) }] },
});
```

A fleet is the machines one gateway hears. One replica leads it (a Postgres advisory lock) and runs its gateway, the single listener for every printer in it: every report passes through the codec into the line protocol's events, and every request the gateway sends passes back through it. Other replicas stand by and take over. Nothing else in the repo opens an MQTT connection, and no workflow imports one.

`start({ machines })` makes the fleet's roles (`line-print`, `print-unload`, `print-servicing`, each with its form) and one bot account for the fleet, `line-controller-site-1-printers`, which holds those roles and acts for every printer in it. Sending a printer anything means parking an escalation on its role, so Long Tail's role permissions decide who can.

## 2. Assign: push, print, clear, unload

[`src/workflows/print-part.ts`](src/workflows/print-part.ts) never imports MQTT or FTP:

| Step | What | Carries |
|---|---|---|
| 1. Push | An activity uploads the file to the printer over FTPS | The bytes, once |
| 2. Print | A job escalation on the printer's role, resolved by the printer | A path, over MQTT |
| 3. Clear | An activity deletes the file over FTPS | Nothing left behind |
| 4. Unload | A job escalation on the unload role, resolved by a person | |

A Bambu printer on the LAN prints only files on its own storage, so the file is pushed before the print job exists. The MQTT exchange stays a few hundred bytes that name the file by path. Machines that fetch their own files from a network share work the other way round: the job names a network path and the machine pulls it after the message. Both shapes keep the bytes out of the message and the codec identical in shape; [docs/codec.md](docs/codec.md#where-the-bytes-go-pushed-before-or-pulled-after) compares them.

The activities retry on their own (three retries, backing off), then return their failure as a value. A push that keeps failing asks `print-servicing` to retry or scrap. A print that is retried reuses the file already on the printer.

## How an escalation becomes MQTT

The print job the workflow parks:

```ts
await conditionalAccumulator(signalKeys.handoff(printKey, 0, attempt), {
  role: 'line-print',                 // the role the fleet declares for the printer
  type: 'handoff',
  metadata: {
    siteId: 'site-1', fleetId: 'printers',
    toMachine: 'p1s-01', fromMachine: null,
    jobId: 'Pmx4azg3g-p1s-01',
    units: [{ unitId: 'U-Pmx4azg3g', carrierId: 'PLATE-Pmx4azg3g' }],
    artifactUrl: 'file:///sdcard/cache/Pmx4azg3g.gcode.3mf', artifactSha256: '…',  // from step 1
    recipeId: 'print-file', recipeVersion: '1', process: 'print', attempt: 1,
    watch: printWatch(25),            // what to keep while it prints (below)
  },
  accumulate: {},
  timeout: '6h',
});
```

From there, every step belongs to the fleet's gateway, except two that belong to the codec:

| # | What happens | Who |
|---|---|---|
| 1 | The escalation is created. Long Tail publishes an escalation event in process. | Long Tail |
| 2 | The gateway leading `site-1/printers` reads it back and checks it is a handoff into `p1s-01` on `p1s-01`'s role. | Gateway |
| 3 | The printer has room (`queueDepth: 1`) and the job names a file (`requireArtifact`), so the gateway builds a generic `dispatch` command. | Gateway |
| 4 | `encode` turns it into `print.project_file` on `line/v1/site-1/printers/<serial>/request`. | **Codec** ([requests.ts](src/printer/codec/requests.ts)) |
| 5 | The gateway publishes it to the machine broker at QoS 1; a Mosquitto bridge carries it to the printer's own broker as `device/<serial>/request`. | Gateway, broker |
| 6 | The printer acknowledges and prints. Its reports come back over the bridge into the site NATS, where JetStream keeps every one. | Printer, broker, NATS |
| 7 | `decode` turns each report into generic events: `reply accepted`, `started`, `progress`, `arrived`, alarms, presence. | **Codec** ([reports.ts](src/printer/codec/reports.ts)) |
| 8 | The gateway acts on the events under the fleet's account: it claims the escalation, adds the items the job's watch takes, and resolves it with `{ received: true, receiver: 'p1s-01' }`. | Gateway |
| 9 | The workflow wakes with that result and moves on. | Workflow |

## Claim, items, resolve

A person works an escalation with three verbs, and the printer works its print job with the same three, through the same API:

| Verb | A person, on the dashboard | The printer, through the codec |
|---|---|---|
| Claim | Presses **Claim** | Acknowledges the print request |
| Add an item | Adds one in the **Items** panel | Reports a stage, its start, its progress, an alarm |
| Resolve | Submits the form | Reports `FINISH`: the part has arrived |

Open the print job on the dashboard while it prints: the footer reads "Claimed by" the fleet's account, and the **Items** panel fills as it goes.

## The job declares its watch

What a print keeps is part of the job. `printWatch` in [src/printer/env.ts](src/printer/env.ts) is the whole declaration:

```ts
export function printWatch(step = 25) {
  return {
    take: Machines.lifecycleTake(step),
    aggregate: {
      percent:      { from: 'progress.percent', reduce: 'latest' },
      remainingSec: { from: 'progress.remainingSec', reduce: 'latest' },
      peakBedC:     { from: 'progress.detail.bedC', reduce: 'max' },
      peakNozzleC:  { from: 'progress.detail.nozzleC', reduce: 'max' },
    },
  };
}
```

| Part | Says | Here |
|---|---|---|
| `take` | Which of the printer's events become items on the job, under what key | `Machines.lifecycleTake(step)`: the start, each named stage, each progress step, each alarm raised and cleared |
| `aggregate` | Values kept current as items land, stored on the escalation as `metadata.aggregate` | The latest percent and time left, the hottest bed and nozzle |

`printPart` puts it on the job as `metadata.watch`, and `progressStep` on the workflow's input chooses the step for one print: `10` keeps nine progress items where `25` keeps three. A list of print jobs can show and filter on the kept values, and the job still ends the way every job ends, when its part arrives. [docs/lifecycle.md](docs/lifecycle.md) has the sequence diagram, what claiming means, and every way a print job ends.

## Why the gateway serves this escalation

There is no special role type. `line-print` is an ordinary role. Three things together make an escalation the printer's to resolve:

1. **It is a handoff.** Its type is `handoff` and its metadata carries the handoff facets: `siteId`, `fleetId`, `jobId`, `units`, `toMachine`.
2. **It is on the machine's role.** The fleet declares which role each machine resolves (`machines[].role`, by default `line-<process>`, so `line-print` here).
3. **It names the fleet.** `siteId` and `fleetId` name the fleet whose gateway hears `toMachine`.

## 3. Watch: the twin

A durable workflow cannot hold a socket open, and it does not need to. [`src/workflows/printer-twin.ts`](src/workflows/printer-twin.ts) is the printer's digital twin, and it never touches MQTT. It parks a watch for the state the printer is in and sleeps. The gateway, which hears every report anyway, keeps the items and values the watch asks for, and resolves it the moment the state changes. The twin wakes once, decides the next state, and parks the next watch. Each watch is declared in [`twin-watch.ts`](src/workflows/twin-watch.ts):

```ts
[PRINTER_STATE.PRINTING]: {
  take: {
    stage:    { key: 'stage:{jobId}:{stage}', keep: ['jobId', 'stage'] },
    progress: { key: 'progress:{jobId}:{step}', step: 25, keep: ['percent', 'remainingSec', 'detail.layer', 'detail.bedC', 'detail.nozzleC'] },
    finished: { key: 'finished:{jobId}', keep: ['jobId', 'result'] },
    alarm:    { key: 'alarm:{alarmId}:{state}:{raisedAt}', keep: ['code', 'level', 'text', 'state'] },
  },
  aggregate: {
    percent:     { from: 'progress.percent', reduce: 'latest' },
    peakBedC:    { from: 'progress.detail.bedC', reduce: 'max' },
    peakNozzleC: { from: 'progress.detail.nozzleC', reduce: 'max' },
  },
  until: { any: [{ on: ['finished', 'withdrawn'] }, { is: { lastEvent: ['finished', 'withdrawn'] } }, { is: { alarm: 'raised' } }, { is: { presence: 'offline' } }] },
},
```

| Part | Says | Here |
|---|---|---|
| `take` | Which events become items on the escalation, under what key, keeping which fields | Each stage, every 25%, the finish, each alarm |
| `aggregate` | Values kept current as events arrive, written beside each item and returned on wake | The last percent and the hottest bed and nozzle |
| `until` | What wakes the twin: an event after the watch opened (`on`), a state true now (`is`), a value, or a time | The print ends, an alarm, the printer drops off |

`detail.bedC` and `detail.nozzleC` are the printer's `bed_temper` and `nozzle_temper`; the codec puts them in each progress event and declares them in its `vocabulary`, so a misspelled field is refused when the watch is parked rather than read as empty.

Every watch is an escalation on the printer's role, tagged with `serialNumber`, `printerState` (`idling`, `printing`, `servicing`, `offline`) and the `orderRef` it is printing. That is why `npm run history` works: it is one search, `GET /api/escalations?facets={"serialNumber":"01P00A000000001"}`, and the same search works on the dashboard and for an agent. The printer's history is the escalations its twin parked over time.

The twin lives as long as the printer does. Every 50 states it hands on to a fresh run carrying its state, so its own history stays short. `npm run twin` starts it once; running it again leaves a living twin as it is.

## 4. Ask: the pause

When a watch wakes on an alarm during a print, the twin asks the printer to pause, so the part waits until someone has seen to it:

```ts
await conditional(`twin-${serialNumber}-l${link}-${n}-pause`, {
  ...Machines.commandRow(printer, Machines.OP.PAUSE),
  timeout: '5m',
});
```

A command is an escalation too. The gateway sends `print.pause` through the codec and resolves it with the printer's reply, `{ accepted: true, status: 'accepted' }`. The twin then watches `servicing` until the alarm clears, and goes back to `printing`.

## The components

| Component | Where | What it does |
|---|---|---|
| Workflow | [src/workflows/print-part.ts](src/workflows/print-part.ts) | Push, print, clear, unload; asks `print-servicing` when a step stops |
| Activities | [src/workflows/activities.ts](src/workflows/activities.ts) | `pushFile` and `clearFile`: the bytes, over FTPS |
| Codec | [src/printer/codec/](src/printer/codec) | The printer's form: [requests.ts](src/printer/codec/requests.ts) (what it is asked), [reports.ts](src/printer/codec/reports.ts) (what it says), [protocol.ts](src/printer/codec/protocol.ts) (its vocabulary), [catalog.ts](src/printer/codec/catalog.ts) (its errors, in sentences) |
| Printer storage | [src/printer/files.ts](src/printer/files.ts) | Upload and delete over implicit FTPS on port 990 |
| Twin | [src/workflows/printer-twin.ts](src/workflows/printer-twin.ts), [twin-watch.ts](src/workflows/twin-watch.ts) | One watch per state, one escalation each; a pause when an alarm stops a print |
| Fleet | [src/printer/env.ts](src/printer/env.ts) | The printers from `.env`: station, serial, role, `queueDepth: 1`, `requireArtifact`; and `printWatch`, what a print keeps |
| Gateway | inside Long Tail (`app`) | The fleet's single listener: reads every report through the codec, serves the escalations on the printers' roles |
| Machine broker | `machine-broker` (Mosquitto) | TLS with client certificates and an ACL; one bridge per printer to the printer's own broker |
| Site NATS | `site-nats` (JetStream) | Keeps every report in a durable stream |
| Site setup | [src/site/](src/site) | Renders the certificates, the broker and NATS configuration, and the bridges |
| Simulated printer | [src/sim/](src/sim) | A P1S on the network: its own broker on 8883, FTPS on 990, real report shapes, and drills |

## When something goes wrong

The simulated printer takes drills on port 8092: what someone standing at a real printer would do.

```bash
curl localhost:8092/                    # the printer's state and the files on its storage
curl -X POST localhost:8092/runout      # the spool runs out mid-print
curl -X POST localhost:8092/resume      # filament loaded, resumed at the printer
curl -X POST localhost:8092/occupy      # a print started elsewhere takes the printer
curl -X POST localhost:8092/vacate      # that print ends; the printer is idle
```

- **Runout:** the printer pauses with error `07FF-8011`. A `line-alarm` escalation goes to `print-servicing` with the catalog's sentence. The print job gets an `alarm:print-error:raised:…` item and stays open. The twin wakes on the alarm, asks for a pause, and watches `servicing`. After `resume`, the alarm escalation resolves itself, the print job gets `alarm:print-error:cleared:…`, the twin goes back to `printing`, and the print finishes.
- **Busy printer:** after `occupy`, the printer refuses the next print. The print job resolves `dispatch-refused` and the workflow asks `print-servicing`: retry, manual or scrap. `vacate`, then answer `retry`: the print runs again from the file already on the printer.
- **Unreachable printer before the push:** `docker compose stop printer-sim-broker printer-sim`, then print. The push fails four times over about 30 seconds, and the workflow asks `print-servicing` to retry or scrap. Start the printer again (`docker compose start printer-sim`, then `printer-sim-broker`) and answer `retry`.
- **Printer offline mid-print:** a `machine-offline` escalation goes to `print-servicing` after 15 seconds and resolves itself when the printer is heard again.
- **A second print:** the printer is held until its part is unloaded. A second print's job waits on `line-print`, unclaimed, until the unload is resolved.

`curl localhost:8092/` lists the files on the printer's storage: the boat appears when the push finishes and disappears when the print does.

## Print on a real printer

1. On the printer: **Settings → Network**, turn on **LAN Only**, then **Developer Mode**. The same screen shows the IP address and the **Access Code**. Without Developer Mode the printer reports its status but refuses prints from anything but Bambu's own software.
2. In `.env`, clear `COMPOSE_PROFILES`, and set the printer's serial, IP address and access code in the `BAMBU_P1S_01_*` block (`.env.example` shows both).
3. Delete `deploy/` so the site setup reads the printer's CA, and start again: `docker compose up -d --build`.
4. Clear the bed. The boat is sliced for a P1S with a **0.8 nozzle and TPU** ([boat/README.md](boat/README.md)). For any other nozzle or filament, slice your own `.gcode.3mf`, put it in `files/`, and run `docker compose exec app npm run print -- files/<name>.gcode.3mf`.

In Developer Mode a printer may not pause on its own filament runout sensor. Watch prints in this mode, and turn Developer Mode and LAN Only off when you are done.

## Layout

| Path | Holds |
|---|---|
| `src/index.ts` | `start()`: the database, the workers, the fleet and its codec |
| `src/workflows/` | `printPart` and its activities; `printerTwin` and its watches |
| `src/printer/codec/` | The codec: what the printer is asked, what it says, its vocabulary and its errors |
| `src/printer/` | The fleet from `.env`, and the printer's storage over FTPS |
| `src/site/` | The site setup and the printer bridges |
| `src/sim/` | The simulated printer: its broker's files, FTPS storage, the printer, the drills |
| `scripts/print.ts` | Start `printPart` with a file and follow its escalations |
| `scripts/twin.ts` | Bring each printer's twin to life, once |
| `scripts/history.ts` | A printer's history by serial number: each state its twin saw |
| `scripts/wire.ts` | The fleet's wire record: what went out, what came in, what the gateway did |
| `docs/codec.md` | The codec, read like a form |
| `docs/lifecycle.md` | One print job: claimed, given its items, resolved |
| `boat/` | The boat and the presets it was sliced with |
| `tests/` | The codec against reports taken from a real P1S, the escalations as the gateway reads them, the twin's watches served by the real gateway, the simulator and its storage |

```bash
npm install
npm test
```

## Further reading

- [Machines](https://hotmesh.io/docs/build/machines) on hotmesh.io: the full contract for fleets, jobs, commands, watches, the codec seam and the topology.
- [A row becomes a print job](https://hotmesh.io/blog/a-row-becomes-a-print-job): this repo, told as a story.
- [The codec is the form](https://hotmesh.io/blog/the-codec-is-the-form): the lifecycle a person and a printer share, claim, items, resolve, and the watch that reads it back.
- [It's alive: introducing digital twins](https://hotmesh.io/blog/its-alive-introducing-digital-twins): the twin in this repo, and the printer's history as escalations.

#3DBenchy by Creative Tools is in the public domain ([CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/)).
