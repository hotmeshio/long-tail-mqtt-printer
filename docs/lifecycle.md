# The life of a print row: claim, items, resolve

A person works an escalation with three verbs: they **claim** it, they may **add items** to it while they work, and they **resolve** it by submitting the form. A printer works its print row with the same three verbs, through the same API, under its own bot account. The gateway performs them; the codec decides which printer messages mean which verb.

| Verb | A person, on the dashboard | The printer, through the codec | The API both use |
|---|---|---|---|
| Claim | Presses **Claim** | Acknowledges the print request (`sequence_id`, `result: success`) | `POST /api/escalations/:id/claim` |
| Add an item | Adds one in the **Items** panel | Reports a stage, its start, its progress, a pause | `POST /api/escalations/:id/accumulate` |
| Resolve | Submits the form | Reports `FINISH`: the part has arrived | `POST /api/escalations/:id/resolve` |

One escalation, many messages. A printer reports about once a second for as long as it prints. The print row hears only what changes the work, in order:

```
9d71d36d created   handoff on line-print
9d71d36d claimed   by machine-site-1-printers-01P00A000000001
9d71d36d item      stage:U-Pmx6h9h7i:heatbed-preheating
9d71d36d item      stage:U-Pmx6h9h7i:auto-bed-leveling
9d71d36d item      stage:U-Pmx6h9h7i:heating-hotend
9d71d36d item      started:U-Pmx6h9h7i
9d71d36d item      progress:U-Pmx6h9h7i:25
9d71d36d item      progress:U-Pmx6h9h7i:50
9d71d36d item      progress:U-Pmx6h9h7i:75
9d71d36d item      arrived:U-Pmx6h9h7i
9d71d36d resolved  {"units":["U-Pmx6h9h7i"],"received":true,"receiver":"p1s-01"}
```

That is `npm run print`, which names every change by its verb.

## The exchange

```mermaid
sequenceDiagram
    autonumber
    participant W as printPart
    participant LT as Long Tail (the row)
    participant G as Gateway
    participant C as Codec
    participant P as Printer

    W->>LT: conditionalAccumulator(print row)
    LT-->>G: escalation created
    G->>C: encode(dispatch)
    C->>P: print.project_file (sequence_id, subtask_name, url)
    P-->>C: acknowledgement (sequence_id, success)
    C-->>G: reply accepted
    G->>LT: claim, as the printer
    loop while it prints
        P-->>C: push_status (stg_cur, gcode_state, mc_percent, print_error)
        C-->>G: job progress (stage or percent), job started, alarm
        G->>LT: accumulate item, as the printer
    end
    P-->>C: push_status (gcode_state FINISH)
    C-->>G: job arrived, job finished
    G->>LT: accumulate arrived:<unit>
    G->>LT: resolve { received: true }
    LT-->>W: the wait returns
```

The workflow parks the row and waits. It never sees MQTT, and the printer never sees the row.

## Claiming

A claim says the row is someone's. On the dashboard a person picks a duration and presses **Claim**; the footer then reads "Claimed by" them. A print row's footer reads "Claimed by machine-site-1-printers-01P00A000000001": the printer's bot account, which `start({ machines })` made for it on its role.

The gateway claims only once the printer has the job. It sends the print request, waits for the acknowledgement that carries the request's `sequence_id`, and claims then. So an unclaimed print row means the printer does not have the print yet:

- **Waiting for room.** The printer still holds the last part, or another print. The row waits on `line-print`, pending and unclaimed, until the unload row is resolved.
- **Refused.** The printer answers with an error code. The gateway resolves the row `dispatch-refused` instead of claiming it, and the workflow asks `print-servicing`.
- **Silent.** No acknowledgement after the gateway's attempts. It asks the printer for a full report (`pushall`); if the printer is running the print anyway, that counts as accepted and the row is claimed. Otherwise it resolves `no-reply`.

A gateway that restarts reads the claim back: a claimed print row is a print the printer already accepted, and nothing is sent again.

## Interim updates are items

The print row is parked as an accumulator: `conditionalAccumulator(..., { accumulate: {} })`. An accumulator holds keyed items in arrival order until it resolves. A person adds them in the Items panel; the gateway adds them for the printer. An item key is added once, so a report delivered twice adds nothing twice.

What becomes an item is decided in two places.

**The codec decides what the printer said.** [`reports.ts`](../src/printer/codec/reports.ts) reads the merged report and emits an event only when something worth saying changes:

| Printer report | Event the codec emits | Item the gateway adds |
|---|---|---|
| `stg_cur` names a stage: heating, leveling, homing, … | `progress` with `stage` | `stage:<unit>:<stage>` |
| `gcode_state` RUNNING or PAUSE, the first time | `started` | `started:<unit>` |
| `mc_percent` changes | `progress` with `percent` | `progress:<unit>:<step>` |
| `print_error` set, then cleared | `alarm` raised, cleared | `paused:<alarm>:<at>`, `resumed:<alarm>:<at>` |

The stage names are a table in [`protocol.ts`](../src/printer/codec/protocol.ts) (`STAGE`), from the `stg_cur` codes as the community documents them. Add a code there and it becomes an item; leave it out and it stays in the stream.

**The row decides how much of it lands there.** By default, two settings in `docker-compose.yml` apply to every handoff:

| Setting | Here | Effect |
|---|---|---|
| `MACHINE_LIFECYCLE` | `on` | Stages, start, progress and pauses become items. Off, the row holds only the arrival. |
| `MACHINE_PROGRESS_STEP` | `25` | One progress item each time the print crosses another step: 25, 50, 75. Set `10` for nine. |

Each named stage lands once per print, whatever order the printer reports it in. Every report, item or not, is kept in the site NATS stream and shown on the fleet's wire (`npm run wire`). The row carries a handful of milestones; the stream keeps the full record.

A row can name its own items instead, with a watch's `take` in its metadata: `metadata: { ...facets, watch: { take: Machines.lifecycleTake(10) } }` gives that print a progress item every 10 percent, and the settings no longer apply to it. The printer's twin reads the same events through watches of its own, a row per state the printer is in ([README](../README.md#3-watch-the-twin)).

The latest progress also lands on the row's metadata as `progress` (percent, minutes left, layer), so a list of print rows can show and filter where each print stands.

## Resolution

A handoff row resolves when every unit it names has arrived. The codec reports an arrival when the printer reports `FINISH`: a printed part exists only once the print ends. The gateway adds `arrived:<unit>`, sees the row now holds an arrival for every unit, and resolves it as the printer with `{ received: true, receiver: 'p1s-01', units }`. The workflow's wait returns that payload, with the items in `$accumulated` and `$trigger: 'resolve'`.

The other ways a print row ends:

| What happened | How the row ends | What `printPart` does |
|---|---|---|
| The print failed, was stopped, or went back to idle | Resolved `{ received: false, errorCode: 'withdrawn' }` | Asks `print-servicing`: retry, manual or scrap |
| The printer refused the request | Resolved `dispatch-refused` | The same |
| No acknowledgement, and the printer does not hold the print | Resolved `no-reply` | The same |
| Nothing before `printTimeout` | The accumulator delivers with `$trigger: 'timeout'` | The same |
| Someone cancelled the row | Cancelled; the gateway sends `print.stop` for that print only | The same |

## One row, several parts

A plate can hold more than one part, and a row can name more than one unit (`units: [...]`). The row resolves on the last arrival, so a plate of four parts would be one print row that collects four `arrived:` items before it resolves.

How the units reach the printer is the codec's call. This codec declares `unitsPerDispatch: 1`: every unit becomes a print of its own, and the gateway splits a row of four units into four jobs (`<jobId>#1` to `#4`). That fits one part per plate, as here. For a plate of several parts, a codec declares `unitsPerDispatch: null` so the units travel as one job in one request, and reports an arrival for every unit when the plate finishes. Its reports then have to name every unit on the plate, so `subtask_name` would carry the plate's units instead of one.

The same accumulator works above the printer, too. A person's row that collects the parts of an order from several printers, `conditionalAccumulator(..., { accumulate: { max: 4 } })`, resolves when the fourth part is added, by a person scanning it or by a workflow.

## For your own machine

1. **Claim:** answer every command with a reply under its command id. Accepted means the machine has the job.
2. **Items:** report `started`, and `progress` with a `percent` or a named `stage`, as the job moves. Report alarms with a raise and a clear.
3. **Resolve:** report an `arrived` event for each unit when it exists at the machine.
4. **End early:** report `withdrawn` when a job ends without its units.
5. **Tune:** turn on `MACHINE_LIFECYCLE` and choose a `MACHINE_PROGRESS_STEP` for every handoff, or give a row its own `metadata.watch`.

The form for the same row, "Receive units", resolves it the way a person would. [codec.md](codec.md) reads the codec beside that form.
