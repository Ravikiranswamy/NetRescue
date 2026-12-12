'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { EventQueue } = require('../js/event-queue.js');
const RT = require('../js/routing-table.js');
const Protocols = require('../js/protocols.js');
const { InterfaceQueue, TrafficShaper } = require('../js/queue-shaper.js');
const { SimEngine } = require('../js/sim-engine.js');
const Benchmark = require('../js/benchmark.js');
const PdfExport = require('../js/pdf-export.js');

test('1. Dijkstra shortest-path correctness', () => {
  const sim = new SimEngine({ protocol: 'link-state' });
  const r1 = sim.nodes.find((n) => n.id === 'R1');
  assert.equal(r1.routingTable.R6.nextHop, 'R2');
  assert.equal(r1.routingTable.R6.totalCost, 30);
  assert.equal(r1.routingTable.R6.hopCount, 3);
  assert.equal(r1.routingTable.R6.status, 'ACTIVE');
});

test('2. Distributed Bellman-Ford routing convergence', () => {
  const sim = new SimEngine({ protocol: 'distance-vector' });
  assert.equal(sim.isConvergedToSurvivingTopology(), true);
  assert.deepEqual(sim.route, ['R1', 'R2', 'R3', 'R6']);

  sim.toggleTargetFailure('e:R2|R3');
  sim.advanceTo(400);
  assert.equal(sim.isConvergedToSurvivingTopology(), true);
  assert.deepEqual(sim.route, ['R1', 'R4', 'R5', 'R6']);
});

test('3. Routing table correctness across all routers', () => {
  const sim = new SimEngine({ protocol: 'link-state' });
  for (const n of sim.nodes) {
    assert.equal(n.routingTable[n.id].status, 'LOCAL');
    assert.equal(n.routingTable[n.id].totalCost, 0);
    for (const d of sim.nodes) {
      assert.ok(n.routingTable[d.id], `Missing destination ${d.id} in ${n.id}`);
    }
  }
});

test('4. Link-state advertisement (LSA) propagation across neighbors', () => {
  const sim = new SimEngine({ protocol: 'link-state', failureDetectionDelay: 25 });
  const r6Before = sim.nodes.find((n) => n.id === 'R6').lsState.lsdb.R2.seq;
  sim.toggleTargetFailure('e:R2|R3');
  sim.advanceTo(200);
  const r6After = sim.nodes.find((n) => n.id === 'R6').lsState.lsdb.R2.seq;
  assert.ok(r6After > r6Before, 'LSA sequence number from R2 should propagate to R6');
  assert.ok(sim.stats.lsaMessages > 0);
});

test('5. Distance Vector route invalidation on partition', () => {
  const sim = new SimEngine({ protocol: 'distance-vector', failureDetectionDelay: 10 });
  sim.toggleTargetFailure('e:R3|R6');
  sim.toggleTargetFailure('e:R5|R6');
  sim.advanceTo(600);
  const r1 = sim.nodes.find((n) => n.id === 'R1');
  assert.equal(r1.routingTable.R6.status, 'UNREACHABLE');
  assert.equal(r1.routingTable.R6.nextHop, null);
});

test('6. Link failure recovery and restoration', () => {
  const sim = new SimEngine({ protocol: 'link-state', failureDetectionDelay: 25 });
  sim.toggleTargetFailure('e:R2|R3');
  sim.advanceTo(250);
  assert.deepEqual(sim.route, ['R1', 'R4', 'R5', 'R6']);

  sim.toggleTargetFailure('e:R2|R3');
  sim.advanceTo(500);
  assert.deepEqual(sim.route, ['R1', 'R2', 'R3', 'R6']);
});

test('7. Router failure recovery', () => {
  const sim = new SimEngine({ protocol: 'link-state', failureDetectionDelay: 25 });
  sim.toggleTargetFailure('n:R2');
  sim.advanceTo(300);
  assert.deepEqual(sim.route, ['R1', 'R4', 'R5', 'R6']);
  assert.equal(sim.nodes.find((n) => n.id === 'R2').routingTable.R6.status, 'ROUTER DOWN');
});

test('8. Unreachable destinations drop packets with NO_ROUTE / ROUTER_DOWN', () => {
  const sim = new SimEngine({ protocol: 'link-state' });
  sim.toggleTargetFailure('e:R3|R6');
  sim.toggleTargetFailure('e:R5|R6');
  sim.advanceTo(300);
  assert.deepEqual(sim.route, []);

  sim.startTraffic();
  sim.advanceTo(1300);
  assert.ok(sim.stats.sent > 0);
  assert.equal(sim.stats.delivered, 0);
  assert.equal(sim.stats.lost, sim.stats.sent);
  assert.ok(sim.packets.some((p) => p.dropReason === 'NO_ROUTE'));
});

test('9. Packet forwarding follows hop-by-hop router routing tables', () => {
  const sim = new SimEngine({ protocol: 'link-state', rate: 2, packetSize: 512 });
  sim.startTraffic();
  sim.advanceTo(700);
  const delivered = sim.packets.find((p) => p.status === 'DELIVERED');
  assert.ok(delivered);
  assert.deepEqual(delivered.path, ['R1', 'R2', 'R3', 'R6']);
});

test('10. TTL expiration drops packet with TTL_EXPIRED', () => {
  const sim = new SimEngine({ protocol: 'link-state', rate: 1, defaultTtl: 2 });
  sim.startTraffic();
  sim.advanceTo(500);
  const dropped = sim.packets.find((p) => p.dropReason === 'TTL_EXPIRED');
  assert.ok(dropped, '3-hop path with TTL=2 must trigger TTL_EXPIRED');
});

test('11 & 12. FIFO queue ordering, arrival/departure timestamps, and BUFFER_OVERFLOW', () => {
  const q = new InterfaceQueue('R1', 'R2', 2);
  q.beginTransmit({ id: 'P0', size: 512 }, 0, 50, true);
  assert.equal(q.enqueue({ id: 'P1', size: 512 }, 10).accepted, true);
  assert.equal(q.enqueue({ id: 'P2', size: 512 }, 20).accepted, true);
  const ov = q.enqueue({ id: 'P3', size: 512 }, 30);
  assert.equal(ov.accepted, false);
  assert.equal(ov.reason, 'BUFFER_OVERFLOW');
  assert.equal(q.overflowCount, 1);

  q.finishTransmit();
  const d1 = q.dequeue(50);
  const d2 = q.dequeue(100);
  assert.equal(d1.packet.id, 'P1');
  assert.equal(d2.packet.id, 'P2');
  assert.equal(q.arrivalTimestamps.length, 4);
  assert.equal(q.departureTimestamps.length, 3);
});

test('13, 14 & 15. Transmission, propagation, and queueing delay calculations', () => {
  const sim = new SimEngine({ protocol: 'link-state', rate: 20, packetSize: 1000 });
  sim.upsertEdge('R1', 'R2', { routingCost: 10, propagationDelay: 10, bandwidthMbps: 0.1, queueCapacity: 10 });
  sim.upsertEdge('R2', 'R3', { routingCost: 10, propagationDelay: 10, bandwidthMbps: 1.0, queueCapacity: 10 });
  sim.upsertEdge('R3', 'R6', { routingCost: 10, propagationDelay: 10, bandwidthMbps: 1.0, queueCapacity: 10 });

  assert.equal(sim.calcTransmissionDelay(1000, 0.1), 80); // 8000 / 100 = 80 ms
  sim.startTraffic();
  sim.advanceTo(1000);

  const delivered = sim.packets.filter((p) => p.status === 'DELIVERED');
  assert.ok(delivered.length >= 2);
  // 1st packet: 0 queueing; later packets wait behind 80 ms serialization => queueingDelay > 0
  const first = delivered[delivered.length - 1];
  const second = delivered[delivered.length - 2];
  assert.ok(Math.abs(first.txDelay - 96) < 1e-6);
  assert.ok(Math.abs(first.propDelay - 30) < 1e-6);
  assert.equal(first.queueingDelay, 0);
  assert.ok(second.queueingDelay > 0, 'Queued packet must accumulate queueing delay');
  assert.ok(Math.abs(second.delay - (second.txDelay + second.propDelay + second.queueingDelay)) < 1e-6);
});

test('16. Leaky Bucket smooths bursts and enforces bounded capacity', () => {
  const shaper = new TrafficShaper({ mode: 'leaky-bucket', bucketCapacity: 2, rate: 10 });
  assert.equal(shaper.submit({ id: '1' }, 0).action, 'QUEUED');
  assert.equal(shaper.submit({ id: '2' }, 0).action, 'QUEUED');
  assert.equal(shaper.submit({ id: '3' }, 0).reason, 'SHAPER_OVERFLOW');
  const rel = shaper.release(0);
  assert.equal(rel.released.length, 1);
  assert.equal(rel.nextScheduleAt, 100);
});

test('17. Token Bucket allows burst up to capacity then limits long-term rate', () => {
  const shaper = new TrafficShaper({ mode: 'token-bucket', bucketCapacity: 2, rate: 10, queueCapacity: 2 });
  assert.equal(shaper.submit({ id: '1' }, 0).action, 'FORWARD_NOW');
  assert.equal(shaper.submit({ id: '2' }, 0).action, 'FORWARD_NOW');
  const q3 = shaper.submit({ id: '3' }, 0);
  assert.equal(q3.action, 'QUEUED');
  assert.equal(q3.scheduleAt, 100);
});

test('18 & 19. Packet accounting invariant and Mbps throughput calculation', () => {
  const res = Benchmark.runSingleExperiment(null, {
    scenarioId: 'network-congestion',
    protocol: 'link-state',
    seed: 42,
    durationMs: 6000
  });
  assert.equal(res.accountingConsistent, true);
  assert.equal(res.generated, res.delivered + res.dropped + res.outstanding);
  assert.ok(res.throughputMbps > 0);
});

test('20. Convergence measurement distinguishes detection/propagation/convergence and reports Not converged on short runs', () => {
  const convergedRun = Benchmark.runSingleExperiment(null, {
    scenarioId: 'single-link-failure',
    protocol: 'link-state',
    seed: 42,
    durationMs: 5000,
    failureDetectionDelay: 25
  });
  assert.equal(convergedRun.converged, true);
  assert.ok(convergedRun.failureDetectionTimeMs >= 25);
  assert.ok(convergedRun.convergenceTimeMs >= convergedRun.failureDetectionTimeMs);

  // Stop immediately 5 ms after failure (before 25 ms detection delay!) => Not converged
  const shortRun = Benchmark.runSingleExperiment(null, {
    scenarioId: 'single-link-failure',
    protocol: 'link-state',
    seed: 42,
    durationMs: 2005,
    failureDetectionDelay: 25
  });
  assert.equal(shortRun.converged, false);
  assert.equal(shortRun.convergenceTimeMs, null);
});

test('21 & 22. Deterministic replay, all 7 scenarios, fair algorithm & shaper comparisons, and CSV/JSON exports', () => {
  const active = new SimEngine();
  const snapBefore = JSON.stringify(active.stats);

  for (const scenId of Object.keys(Benchmark.SCENARIOS)) {
    const cmp1 = Benchmark.compareRoutingAlgorithms(active, { scenarioId: scenId, seed: 123 });
    const cmp2 = Benchmark.compareRoutingAlgorithms(active, { scenarioId: scenId, seed: 123 });
    assert.equal(cmp1.linkState.delivered, cmp2.linkState.delivered);
    assert.equal(cmp1.distanceVector.delivered, cmp2.distanceVector.delivered);
    assert.equal(cmp1.linkState.accountingConsistent, true);
    assert.equal(cmp1.distanceVector.accountingConsistent, true);
  }

  // Active interactive simulation must remain untouched
  assert.equal(JSON.stringify(active.stats), snapBefore);
  assert.equal(active.simTime, 0);

  const shapingCmp = Benchmark.compareTrafficShapers(active, {
    scenarioId: 'network-congestion',
    bucketCapacity: 8,
    shaperRate: 11,
    seed: 42
  });
  assert.equal(shapingCmp.none.generated, shapingCmp.leakyBucket.generated);
  assert.equal(shapingCmp.none.generated, shapingCmp.tokenBucket.generated);
  assert.ok(shapingCmp.leakyBucket.bufferOverflows < shapingCmp.none.bufferOverflows);

  const lastRoutingCmp = Benchmark.compareRoutingAlgorithms(active, { scenarioId: 'single-link-failure', seed: 42 });
  const jsonReport = Benchmark.buildJsonReport({
    engine: active,
    routingComparison: lastRoutingCmp,
    shapingComparison: shapingCmp
  });
  assert.ok(jsonReport.units && jsonReport.routingComparison && jsonReport.trafficShapingComparison);

  const csvReport = Benchmark.buildCsvReport({
    engine: active,
    routingComparison: lastRoutingCmp,
    shapingComparison: shapingCmp
  });
  assert.ok(csvReport.includes('ROUTING_COMPARISON'));
  assert.ok(csvReport.includes('SHAPING_COMPARISON'));
});

test('23. Pause, resume, and reset restore clean initial state', () => {
  const sim = new SimEngine({ protocol: 'link-state', rate: 10 });
  sim.startTraffic();
  sim.advanceTo(1000);
  assert.ok(sim.stats.sent > 0);

  sim.pause();
  assert.equal(sim.running, false);
  assert.equal(sim.paused, true);

  sim.resume();
  assert.equal(sim.running, true);
  assert.equal(sim.paused, false);

  sim.reset();
  assert.equal(sim.simTime, 0);
  assert.equal(sim.stats.sent, 0);
  assert.equal(sim.stats.delivered, 0);
  assert.equal(sim.queue.size, 0);
});

test('24. UI DOM execution smoke test: app.js renders topology, inspector, routing, and analysis views with zero runtime errors', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');

  const rootDir = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');

  class MockElement {
    constructor(tag, id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.children = [];
      this.attributes = {};
      this.style = {};
      this.dataset = {};
      this.value = '';
      this.disabled = false;
      this.textContent = '';
      this._innerHTML = '';
      this._className = '';
      this.classList = {
        toggle: (cls, force) => {
          const set = new Set(this._className.split(/\s+/).filter(Boolean));
          if (force === undefined) force = !set.has(cls);
          if (force) set.add(cls);
          else set.delete(cls);
          this._className = [...set].join(' ');
        },
        contains: (cls) => this._className.split(/\s+/).includes(cls)
      };
    }
    set className(v) { this._className = String(v || ''); }
    get className() { return this._className; }
    set innerHTML(v) { this._innerHTML = String(v || ''); this.children = []; }
    get innerHTML() { return this._innerHTML; }
    get options() { return this.children; }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
    querySelector() { return null; }
    remove() {}
    click() {
      if (typeof this.onclick === 'function') this.onclick();
    }
    insertRow() {
      const tr = new MockElement('tr');
      this.children.push(tr);
      return tr;
    }
    insertCell() {
      const td = new MockElement('td');
      this.children.push(td);
      return td;
    }
  }

  const byId = new Map();
  for (const m of html.matchAll(/<([a-zA-Z0-9-]+)[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const el = new MockElement(m[1], m[2]);
    // Seed default input/select values from HTML
    const valMatch = m[0].match(/\bvalue="([^"]+)"/);
    if (valMatch) el.value = valMatch[1];
    if (m[2] === 'protocol') el.value = 'link-state';
    if (m[2] === 'policy') el.value = 'latency';
    if (m[2] === 'speed') el.value = '0.5';
    if (m[2] === 'shaper-mode') el.value = 'none';
    if (m[2] === 'cmp-scenario') el.value = 'single-link-failure';
    byId.set(m[2], el);
  }

  const navTabs = ['simulator', 'routing', 'analysis'].map((p) => {
    const b = new MockElement('button');
    b.dataset.page = p;
    return b;
  });
  const pages = ['simulator', 'routing', 'analysis'].map((p) => byId.get('page-' + p));
  const segTabs = ['perf', 'routing-cmp', 'shaping-cmp'].map((sp) => {
    const b = new MockElement('button');
    b.dataset.subpage = sp;
    return b;
  });
  const subPages = ['perf', 'routing-cmp', 'shaping-cmp'].map((sp) => byId.get('subpage-' + sp));

  const downloadedBlobs = [];
  const sandbox = {
    console,
    performance,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    JSON,
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
    Blob: class {
      constructor(parts, opts) {
        this.parts = parts;
        this.type = opts?.type || '';
        downloadedBlobs.push({ parts, type: this.type });
      }
    },
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    alert: (msg) => { throw new Error('Unexpected alert: ' + msg); },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
    addEventListener: () => {},
    document: {
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => new MockElement(tag),
      createElementNS: (_ns, tag) => new MockElement(tag),
      querySelectorAll: (sel) => {
        if (sel === '.nav-tab') return navTabs;
        if (sel === '.page') return pages;
        if (sel === '.seg-tab') return segTabs;
        if (sel === '.sub-page') return subPages;
        return [];
      }
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const scripts = [
    'js/event-queue.js',
    'js/routing-table.js',
    'js/protocols.js',
    'js/queue-shaper.js',
    'js/sim-engine.js',
    'js/benchmark.js',
    'js/pdf-export.js',
    'app.js'
  ];
  const ctx = vm.createContext(sandbox);
  for (const file of scripts) {
    vm.runInContext(fs.readFileSync(path.join(rootDir, file), 'utf8'), ctx, { filename: file });
  }

  // Topology SVG & Selected Element must both render on initial load!
  assert.ok(byId.get('graph').children.length > 10, 'SVG topology must contain links and routers on load');
  assert.ok(byId.get('selected-details').children.length > 0, 'Inspector must render router details on load');

  // Exercise Congestion Demo -> Start -> Advance -> Switch all 3 pages & comparison sub-tabs
  byId.get('demo-congestion').onclick();
  byId.get('start').onclick();
  vm.runInContext('engine.advanceTo(3500); render();', ctx);

  navTabs[1].onclick(); // Routing Tables
  assert.ok(byId.get('routing-table').children.length > 0);
  assert.ok(byId.get('route-explain').innerHTML.includes('Why this route was selected'));

  navTabs[2].onclick(); // Performance Analysis -> Network Performance
  assert.ok(byId.get('links').children.length > 0);

  segTabs[1].onclick(); // Routing Algorithm Comparison
  byId.get('run-routing-cmp').onclick();
  assert.ok(byId.get('routing-cmp-table').children.length > 0);

  segTabs[2].onclick(); // Traffic-Shaping Comparison
  byId.get('run-shaping-cmp').onclick();
  assert.ok(byId.get('shaping-cmp-table').children.length > 0);

  // Exercise Export CSV, Export PDF, and Export JSON buttons
  byId.get('export-csv').onclick();
  byId.get('export-pdf').onclick();
  byId.get('export').onclick();
  assert.equal(downloadedBlobs.length, 3);
  assert.ok(downloadedBlobs[0].type.includes('text/csv'));
  assert.ok(downloadedBlobs[0].parts[0].startsWith('\uFEFF'));
  assert.equal(downloadedBlobs[1].type, 'application/pdf');
  assert.ok(ArrayBuffer.isView(downloadedBlobs[1].parts[0]));
  assert.ok(downloadedBlobs[1].parts[0].byteLength > 1000);
  assert.equal(downloadedBlobs[1].parts[0][0], 0x25); // '%' in %PDF-1.4
  assert.equal(downloadedBlobs[2].type, 'application/json');
});

test('25. Insert router in between an existing link splits path cleanly at midpoint and updates routing tables', () => {
  const sim = new SimEngine({ protocol: 'link-state' });
  const r2 = sim.nodes.find((n) => n.id === 'R2');
  const r3 = sim.nodes.find((n) => n.id === 'R3');

  const res = sim.insertRouterBetween('R2', 'R3', 'R7');
  assert.ok(res);
  assert.equal(res.node.id, 'R7');
  assert.equal(res.node.x, Math.round((r2.x + r3.x) / 2));
  assert.equal(res.node.y, Math.round((r2.y + r3.y) / 2));
  assert.equal(sim.findEdge('R2', 'R3'), null);
  assert.ok(sim.findEdge('R2', 'R7'));
  assert.ok(sim.findEdge('R7', 'R3'));
  assert.deepEqual(sim.route, ['R1', 'R2', 'R7', 'R3', 'R6']);

  sim.startTraffic();
  sim.advanceTo(1000);
  const delivered = sim.packets.find((p) => p.status === 'DELIVERED');
  assert.ok(delivered);
  assert.deepEqual(delivered.path, ['R1', 'R2', 'R7', 'R3', 'R6']);
  assert.equal(sim.getPacketAccounting().consistent, true);
});

test('26. Improved CSV export sanitizes formulas, escapes RFC 4180 fields, and includes telemetry & recovery sections', () => {
  assert.equal(Benchmark.csvEscape('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(Benchmark.csvEscape('+cmd'), "'+cmd");
  assert.equal(Benchmark.csvEscape('-1+1'), "'-1+1");
  assert.equal(Benchmark.csvEscape('@calc'), "'@calc");
  assert.equal(Benchmark.csvEscape(-42.5), '-42.5');
  assert.equal(Benchmark.csvEscape('a, "b"\r\nc'), '"a, ""b""\r\nc"');

  const sim = new SimEngine({ protocol: 'link-state', rate: 10, packetSize: 512 });
  sim.startTraffic();
  sim.advanceTo(1200);
  sim.toggleTargetFailure('e:R2|R3');
  sim.advanceTo(2200);

  const routingCmp = Benchmark.compareRoutingAlgorithms(sim, { scenarioId: 'single-link-failure', seed: 42 });
  const shapingCmp = Benchmark.compareTrafficShapers(sim, { scenarioId: 'network-congestion', seed: 42 });

  const csv = Benchmark.buildCsvReport({
    engine: sim,
    routingComparison: routingCmp,
    shapingComparison: shapingCmp
  });

  assert.ok(csv.includes('\r\n'), 'CSV should use CRLF line endings for spreadsheet compatibility');
  assert.ok(csv.includes('ACTIVE_CONFIG,Protocol,link-state'));
  assert.ok(csv.includes('ACTIVE_STATS,Packet Delivery Ratio,'));
  assert.ok(csv.includes('ACTIVE_STATS,Throughput,'));
  assert.ok(csv.includes('LINK_TELEMETRY,INTERFACE,STATE,BANDWIDTH_MBPS'));
  assert.ok(csv.includes('RECOVERY_HISTORY,EVENT,PROTOCOL'));
  assert.ok(csv.includes('ROUTING_COMPARISON,Failure Detection Time'));
  assert.ok(csv.includes('SHAPING_COMPARISON,Average Queueing Delay'));
  assert.ok(csv.includes('PACKET_LOG,ID,SRC_DST,SIZE_BYTES,CREATED_MS,DELAY_MS,STATUS_OR_REASON,TX_MS,PROP_MS,QUEUE_MS,SHAPER_MS,PATH'));
});

test('27. PDF export generates valid multi-page PDF 1.4 bytes with simulation, telemetry, recovery, and comparisons', () => {
  const sim = new SimEngine({ protocol: 'distance-vector', rate: 12, packetSize: 512 });
  sim.startTraffic();
  sim.advanceTo(1500);
  sim.toggleTargetFailure('e:R2|R3');
  sim.advanceTo(2800);

  const routingCmp = Benchmark.compareRoutingAlgorithms(sim, { scenarioId: 'single-link-failure', seed: 42 });
  const shapingCmp = Benchmark.compareTrafficShapers(sim, { scenarioId: 'network-congestion', seed: 42 });

  const pdfBytes = PdfExport.buildPdfReport({
    engine: sim,
    routingComparison: routingCmp,
    shapingComparison: shapingCmp
  });

  assert.ok(pdfBytes instanceof Uint8Array);
  assert.ok(pdfBytes.length > 2000);

  let pdfText = '';
  for (let i = 0; i < pdfBytes.length; i++) {
    pdfText += String.fromCharCode(pdfBytes[i]);
  }

  assert.ok(pdfText.startsWith('%PDF-1.4\n'), 'Must start with %PDF-1.4 header');
  assert.ok(pdfText.trimEnd().endsWith('%%EOF'), 'Must end with %%EOF trailer');
  assert.ok(pdfText.includes('NetRescue Simulation & Performance Report'));
  assert.ok(pdfText.includes('1. Active Simulation Overview & Configuration'));
  assert.ok(pdfText.includes('3. Packet Accounting & QoS Performance Summary'));
  assert.ok(pdfText.includes('4. Link Configuration & Directional Queue Telemetry'));
  assert.ok(pdfText.includes('5. Failure Recovery & Convergence History'));
  assert.ok(pdfText.includes('6. Recent Packet Trace'));
  assert.ok(pdfText.includes('7. Routing Algorithm Comparison'));
  assert.ok(pdfText.includes('8. Traffic-Shaping Comparison'));
  assert.ok(pdfText.includes('Page 1 of '), 'Must include numbered page footers');

  // Verify xref byte offsets actually point to 'N 0 obj'
  const startXrefMatch = pdfText.match(/startxref\n(\d+)\n%%EOF/);
  assert.ok(startXrefMatch, 'Must contain startxref');
  const xrefPos = Number(startXrefMatch[1]);
  assert.equal(pdfText.slice(xrefPos, xrefPos + 5), 'xref\n');

  // Verify ASCII normalization handles arrows/dashes/infinity cleanly
  assert.equal(PdfExport.normalizePdfText('R1 → R2 – ∞ ≥ 0'), 'R1 -> R2 - Inf >= 0');
});
