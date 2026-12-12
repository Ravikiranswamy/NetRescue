# NetRescue — Self-Healing Network Simulator and Routing Performance Analysis Platform

> **Disclaimer:** NetRescue is an **educational packet-level discrete-event network simulator** designed for Computer Networks learning and experimentation. It is **not** a production network controller, real packet sniffer, or complete standards-compliant OSPF/RIP implementation.

---

## 1. Project Overview

NetRescue is a zero-dependency, browser-based interactive network simulation and benchmarking platform built with vanilla HTML5, CSS3, JavaScript (ES6+), and inline SVG. It models independent router routing tables, distributed routing protocol control planes (Link State and Distance Vector), discrete-event packet forwarding, finite FIFO interface queues, traffic shaping (Leaky Bucket and Token Bucket), fault injection with automatic convergence recovery, and reproducible side-by-side protocol/shaper comparisons.

## 2. Tech Stack

| Layer | Technology | Purpose |
| :--- | :--- | :--- |
| **Markup & Layout** | HTML5 | Three-page application shell (`Simulator`, `Routing Tables`, `Performance Analysis`) |
| **Styling & Theme** | CSS3 (Custom Properties, Grid, Flexbox) | Clean light-themed engineering dashboard with `tabular-nums` and responsive layout |
| **Visualization** | Inline SVG + DOM APIs | Interactive draggable topology canvas, animated packet/control flows, and bar charts |
| **Simulation & Logic** | Vanilla JavaScript (ES6+, UMD/CommonJS) | Discrete-event min-heap engine, routing protocols, FIFO queues, shapers, and benchmark runner |
| **Data Export** | Browser Blob API (JSON & CSV) | Client-side downloadable experiment, telemetry, packet-log, and comparison reports |
| **Automated Testing** | Node.js Built-in Test Runner (`node:test`) | 29 unit, integration, and DOM execution smoke tests (`node:assert/strict`) |
| **Dependencies** | **None (0 external runtime packages)** | Runs 100% offline directly in Chrome or Edge without frameworks, bundlers, or servers |

## 3. Project File Structure

```text
NetRescue/
├── index.html              # HTML5 + CSS3 3-page dashboard UI & SVG containers
├── app.js                  # Vanilla JS UI controller, SVG renderer, inspectors & event bindings
├── package.json            # Zero-dependency project metadata & `npm test` script
├── .gitignore              # Git ignore rules for OS/temp/report artifacts
├── README.md               # Complete documentation, architecture, metrics & team breakdown
├── js/                     # Core simulation, routing & benchmarking modules
│   ├── event-queue.js      # Deterministic min-heap priority queue ordered by (time, seq)
│   ├── routing-table.js    # Per-router routing tables, diff highlights & hop-by-hop forwarding
│   ├── protocols.js        # Link State (LSA flooding + Dijkstra) & Distance Vector (Bellman-Ford)
│   ├── queue-shaper.js     # Finite FIFO InterfaceQueue, Leaky Bucket & Token Bucket shapers
│   ├── sim-engine.js       # Discrete-event engine, link delay math, faults & recovery timeline
│   └── benchmark.js        # Seeded PRNG, isolated comparison runner (7 scenarios) & CSV/JSON export
└── tests/                  # Automated test suite (Node.js built-in test runner)
    ├── all.test.js         # Full suite covering routing, forwarding, queues, shapers, exports & UI
    └── phase5.test.js      # Queueing, congestion thresholds, shaping & Congestion Demo tests
```

## 4. Problem Statement

Static shortest-path visualizations fail to capture how real packet-switched networks behave during faults, congestion, and recovery:
- Routers do not share a single global routing table; each router maintains its own local table and learns topology changes asynchronously through control messages.
- Packet delay is not merely a static link number—it arises from **transmission delay**, **propagation delay**, **queueing delay**, and optional **traffic-shaping delay**.
- Fairly comparing Link State vs. Distance Vector routing or traffic-shaping strategies requires identical topologies, traffic schedules, fault timings, and random seeds.

## 5. Objectives

1. Model per-router routing tables and hop-by-hop packet forwarding.
2. Implement distributed Link State (LSA flooding + local Dijkstra) and Distance Vector (Bellman-Ford with Split Horizon, Poison Reverse, and max-hop limit 15) protocols.
3. Build a deterministic discrete-event simulation engine (`EventQueue`) tracking individual packets, finite FIFO queues, and buffer overflows.
4. Simulate physical link bandwidth, propagation delay, routing cost separation, threshold-based congestion detection, and Leaky/Token Bucket traffic shaping.
5. Provide a fair, isolated, reproducible experiment comparison suite with CSV and JSON report exports.

## 6. Installation and Execution

No installation, build step, server, or external internet dependencies are required:

1. Open [index.html](index.html) directly in Microsoft Edge or Google Chrome (or serve the repository root over any local static HTTP server).
2. Navigate between the three workspace pages in the top bar:
   - **Simulator**: Interactive SVG topology, playback (`Start`, `Pause`, `Resume`, `Step`, `Reset`), queue inspector, traffic shaper, and topology editor.
   - **Routing Tables**: Per-router forwarding table, changed-route highlights, route selection explanation, protocol details, and control-plane logs.
   - **Performance Analysis**: Internal segmented views for **Network Performance**, **Routing Algorithm Comparison**, and **Traffic-Shaping Comparison**, plus **CSV** and **JSON** report export.

## 7. System Architecture

| Module | File | Responsibility |
| :--- | :--- | :--- |
| Event Queue | `js/event-queue.js` | Deterministic min-heap priority queue ordered by `(time, seq)` |
| Routing Tables | `js/routing-table.js` | Independent per-router Dijkstra tables, table-diff highlights, hop-by-hop forwarding |
| Routing Protocols | `js/protocols.js` | LSA flooding, LSDB management, local Dijkstra, Bellman-Ford, Split Horizon + Poison Reverse |
| Queues & Shapers | `js/queue-shaper.js` | Directed `InterfaceQueue` (finite FIFO) and `TrafficShaper` (Leaky Bucket & Token Bucket) |
| Simulation Engine | `js/sim-engine.js` | Discrete-event loop, delay math, multi-flow & background traffic, fault/recovery timeline, adaptive routing |
| Benchmark & Export | `js/benchmark.js` | Seeded PRNG, isolated comparison runner, 7 predefined scenarios, CSV & JSON exporters |
| Dashboard UI | `index.html`, `app.js` | Light-themed 3-page dashboard, SVG topology/charts, queue/packet inspectors |
| Automated Tests | `tests/all.test.js`, `tests/phase5.test.js` | Node.js unit and integration test suites |

## 8. Network Topology Model

- **Default Topology:** 6 routers (`R1`–`R6`) connected by 8 full-duplex links (`R1–R2`, `R2–R3`, `R3–R6`, `R1–R4`, `R4–R5`, `R5–R6`, `R2–R4`, `R3–R5`).
- **Topology Editor:** Supports adding/removing routers (up to 16), dragging router positions on the SVG canvas, and adding/updating/removing links.
- **Link Properties (Separated):**
  - `bandwidthMbps`: Physical transmission rate in Mbps.
  - `propagationDelay`: Physical signal propagation time in ms.
  - `routingCost`: Administrative metric used by routing algorithms (kept separate from physical delay).
  - `queueCapacity`: Finite FIFO buffer capacity per directed interface (in packets).
  - `bgRate`: Optional background packet rate (`pkt/s`) generating real competing packets through the link's queues.

## 9. Routing Algorithms

- **Link State (Dijkstra):** Each router maintains a Link State Database (LSDB). On local link/node changes, routers originate sequence-numbered LSAs and flood them to active neighbors. Each router independently runs `runLocalDijkstra` over its LSDB with bidirectional adjacency checks.
- **Distance Vector (Bellman-Ford):** Routers exchange distance vectors only with direct neighbors via triggered updates (with hold-off coalescing) and periodic updates (every `4000 ms`). Implements **Split Horizon with Poison Reverse** (`buildDvAdvertisement`) and `MAX_HOPS = 15` to prevent count-to-infinity loops.
- **Congestion-Aware Policy (Experimental):** An optional experimental policy (`adaptive`) that weights link cost using smoothed measured queue utilization (`cost = routingCost * (1 + 4 * utilFactor)`). Evaluated on a configurable interval (`500 ms`) with hysteresis (`15%` change threshold) to avoid continuous per-packet route oscillation. It is **not** a standardized dynamic routing protocol.

## 10. Discrete-Event Simulation

`SimEngine` processes events in strict `(time, seq)` order via `EventQueue`:
- `PACKET_GENERATE` / `BG_PACKET_GENERATE` / `TRAFFIC_STAGE`
- `SHAPER_RELEASE`
- `PACKET_FORWARD` / `INTERFACE_TX_DONE` / `PACKET_ARRIVE` / `PACKET_DELIVER`
- `CONGESTION_MONITOR`
- `FAILURE_DETECT` / `LINK_RESTORE` / `ROUTING_UPDATE` (`LSA`, `DV`, `DV_PERIODIC`, `DV_TRIGGERED_FLUSH`, `LOCAL_RECOMPUTE`)

Each packet carries creation, shaper, queueing, transmission, and propagation timestamps as well as `TTL` (dropped with `TTL_EXPIRED` when exhausted).

## 11. Packet Forwarding and Queue Management

- Packets are forwarded hop-by-hop using each router's current `routingTable` (`NO_ROUTE` / `ROUTER_DOWN` / `LINK_DOWN` if unavailable).
- Each undirected link maintains two directed **finite FIFO `InterfaceQueue`** instances (`A->B` and `B->A`) tracking waiting packets, `arrivalTimestamps`, `departureTimestamps`, `overflowCount`, and `averageQueueingDelay`.
- When an interface is idle, serialization begins immediately (`0 ms` queueing delay). When busy, incoming packets wait in FIFO order; if `waiting.length >= maxCapacity`, the packet is dropped with reason **`BUFFER_OVERFLOW`**.
- **Delay Equations:**
  - `Transmission Delay (ms) = Packet Size (bits) / (Bandwidth (Mbps) × 1000)`
  - `End-to-End Delay (ms) = Shaper Delay + Σ (Queueing Delay + Transmission Delay + Propagation Delay)`

## 12. Congestion Detection

Link queue utilization is classified using configurable thresholds (defaults):
- **Below 70%:** Normal
- **70% to below 90%:** High utilization (amber highlight)
- **90% and above:** Congested (amber highlight)

Congestion never marks a physical link as failed (`DOWN` links remain red and dashed).

## 13. Traffic Shaping Algorithms

1. **Disabled (`none`):** Baseline pass-through into router queues.
2. **Leaky Bucket (`leaky-bucket`):** Enforces a smooth constant output rate (`1000 / rate` ms per packet) from a bounded FIFO bucket (`bucketCapacity`); bursts exceeding capacity are dropped with `SHAPER_OVERFLOW`.
3. **Token Bucket (`token-bucket`):** Regenerates tokens continuously at `rate` tokens/s up to `bucketCapacity`. Permits immediate bursts when tokens are available, buffers excess packets in a bounded waiting queue until tokens replenish, and drops overflow with `SHAPER_OVERFLOW`.

## 14. Failure Detection and Recovery

- Failing a link or router drains affected queues and schedules `FAILURE_DETECT` events at adjacent operational routers after `failureDetectionDelay` ms.
- Triggered `LSA` or `DV` control messages propagate across the surviving topology, updating local tables and active forwarding paths.
- Convergence is confirmed only when `inFlightTriggered === 0` **and** `isConvergedToSurvivingTopology()` verifies all operational routers match steady-state tables for the surviving graph (unaffected by periodic DV refreshes).
- The **Failure Recovery Timeline** displays only stages that actually occurred: *Failure occurred → Failure detected → Routing updates exchanged → Routes updated → Service recovered → Network converged*.

## 15. Performance Metric Definitions

- **Packet Accounting Invariant:** `Generated = Delivered + Dropped + Outstanding (in-transit / queued / shaped)`
- **Packet Delivery Ratio (PDR):** `(Delivered / Generated) × 100%`
- **Packet Loss (%):** `(Dropped / Generated) × 100%`
- **Throughput (Mbps):** `(Delivered Bits) / (Duration ms × 1000)`
- **Average End-to-End Delay (ms):** Mean `(deliveredAt - createdAt)` across delivered packets
- **Average Queueing Delay (ms):** Mean time spent waiting in router interface FIFO queues
- **Convergence Time (ms):** Simulated network time from topology event to stable expected tables (`Not converged` if incomplete within duration)
- **Service Recovery Time (ms):** Simulated outage duration until an active surviving path is restored
- **Algorithm CPU Time (ms):** JavaScript execution time measured separately from simulated network time
- **Control Overhead:** Total control messages (`LSA` + `DV`) and modeled control bytes

## 16. Experiment Comparison Methodology

`js/benchmark.js` clones the topology/settings into **isolated `SimEngine` instances** using a deterministic seeded PRNG (`mulberry32`) so active interactive simulations are never altered.

Predefined scenarios:
1. Normal network operation
2. Single link failure
3. Single router failure
4. Multiple link failures
5. Network congestion
6. Network partition & unreachable destination
7. Link restoration

Traffic-shaping comparisons benchmark **No Shaping**, **Leaky Bucket**, and **Token Bucket** over the identical offered congestion workload.

## 17. Automated Testing

Run all automated tests from the repository root using Node.js (`v18+` / `v24` tested):

```bash
npm test
# or directly:
node --test tests/all.test.js tests/phase5.test.js
```

## 18. Demonstration Scenarios

1. **Self-Healing Recovery Demo:** Click **Start** (`R1 → R6` uses `R1–R2–R3–R6`), then fail `Link R2–R3`. Observe `Detect Delay`, control message propagation, automatic rerouting to `R1–R4–R5–R6`, and inspect highlighted changes in **Routing Tables**.
2. **One-Click Congestion Demo:** Click **Congestion Demo** in Configuration, then **Start**. Watch normal baseline delivery (`0–2000 ms`) ramp to `24 pkt/s`, filling queues and triggering `BUFFER_OVERFLOW`. Re-run with **Leaky Bucket** (`11 pkt/s`) or **Congestion-aware (Exp.)** to mitigate drops.
3. **Fair Protocol Comparison:** Open **Performance Analysis → Routing Algorithm Comparison**, pick a scenario, and click **Run Fair Comparison**, then export **CSV** or **JSON**.

## 19. Known Limitations

- Educational simulation; does not send real OS sockets/packets or implement full OSPF areas, Hello/Dead state machines, or RIP timers beyond simplified periodic/triggered updates.
- Control-plane packets travel with link propagation delay and are not dropped by data-plane FIFO overflow.
- All state is stored in memory; export CSV/JSON reports before closing the browser tab.

## 20. Future Enhancements

- Hello/Dead keepalive heartbeat timers for protocol-driven failure detection.
- Equal-Cost Multi-Path (ECMP) load balancing across tied shortest paths.
- Topology JSON import/save alongside report export.

---

## 21. Team Module Responsibilities

- **Member 1 — Link State and Distance Vector Routing (`js/protocols.js`, `js/routing-table.js`):** Per-router LSDB/LSA flooding, local Dijkstra SPF, distributed Bellman-Ford, Split Horizon with Poison Reverse, and route-table diff tracking.
- **Member 2 — Discrete-Event Simulation and Packet Forwarding (`js/event-queue.js`, `js/sim-engine.js`):** Deterministic `(time, seq)` min-heap scheduler, event dispatcher, hop-by-hop table forwarding, TTL handling, and packet lifecycle accounting.
- **Member 3 — Failure Detection, Automatic Recovery, and Convergence (`js/sim-engine.js`):** Configurable detection delays, link/router fault & restoration handling, queue draining on failures, surviving-topology convergence verification, and recovery timeline tracking.
- **Member 4 — Congestion Control, Traffic Shaping, and Performance Benchmarking (`js/queue-shaper.js`, `js/benchmark.js`):** Finite FIFO interface queues, transmission/propagation/queueing delay modeling, threshold congestion detection, Leaky/Token Bucket shapers, isolated comparison runner, and CSV/JSON exports.
- **Member 5 — Interactive Topology, UI Integration, Reporting, and Testing (`index.html`, `app.js`, `tests/`, `README.md`):** Light-themed 3-page dashboard, interactive/draggable SVG topology, queue & packet inspectors, segmented analysis charts, automated test suite, and documentation.
