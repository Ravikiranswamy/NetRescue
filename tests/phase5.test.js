'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SimEngine } = require('../js/sim-engine.js');
const { InterfaceQueue, TrafficShaper } = require('../js/queue-shaper.js');

test('Phase 1-4 regression: Link State & Distance Vector select R1->R2->R3->R6 and recover on R2-R3 failure', () => {
  for (const protocol of ['link-state', 'distance-vector']) {
    const sim = new SimEngine({ protocol, failureDetectionDelay: 25 });
    assert.deepEqual(sim.route, ['R1', 'R2', 'R3', 'R6']);

    sim.toggleTargetFailure('e:R2|R3');
    sim.advanceTo(300);

    assert.deepEqual(sim.route, ['R1', 'R4', 'R5', 'R6']);
    assert.ok(sim.stats.lastConvergenceMs !== null && sim.stats.lastConvergenceMs >= 25);

    sim.restoreAll();
    sim.advanceTo(600);
    assert.deepEqual(sim.route, ['R1', 'R2', 'R3', 'R6']);
  }
});

test('Phase 1-4 regression: Failed source yields unreachable route and NO_ROUTE / ROUTER_DOWN drops', () => {
  const sim = new SimEngine({ protocol: 'link-state' });
  sim.toggleTargetFailure('n:R1');
  sim.advanceTo(200);
  assert.deepEqual(sim.route, []);

  sim.startTraffic();
  sim.advanceTo(1200);
  assert.ok(sim.stats.sent > 0);
  assert.equal(sim.stats.delivered, 0);
  assert.equal(sim.stats.lost, sim.stats.sent);
  const acct = sim.getPacketAccounting();
  assert.equal(acct.consistent, true);
});

test('Phase 5.1: InterfaceQueue preserves FIFO order, tracks timestamps, and drops on BUFFER_OVERFLOW', () => {
  const q = new InterfaceQueue('R1', 'R2', 2);
  const p1 = { id: 'P1', size: 512 };
  const p2 = { id: 'P2', size: 512 };
  const p3 = { id: 'P3', size: 512 };

  q.beginTransmit({ id: 'P0', size: 512 }, 0, 50, true);
  assert.equal(q.isBusy, true);

  assert.deepEqual(q.enqueue(p1, 10), { accepted: true });
  assert.deepEqual(q.enqueue(p2, 20), { accepted: true });
  assert.deepEqual(q.enqueue(p3, 30), { accepted: false, reason: 'BUFFER_OVERFLOW' });

  assert.equal(q.occupancy, 2);
  assert.equal(q.utilization, 1);
  assert.equal(q.overflowCount, 1);

  q.finishTransmit();
  const d1 = q.dequeue(50);
  assert.equal(d1.packet.id, 'P1');
  assert.equal(d1.queueingDelay, 40);

  const d2 = q.dequeue(100);
  assert.equal(d2.packet.id, 'P2');
  assert.equal(d2.queueingDelay, 80);
  // Across P0 (0 ms), P1 (40 ms), P2 (80 ms): mean = 40 ms
  assert.equal(q.averageQueueingDelay, 40);
  assert.equal(q.arrivalTimestamps.length, 4);
  assert.equal(q.departureTimestamps.length, 3);
});

test('Phase 5.3: Simultaneous traffic flows and background traffic both traverse actual FIFO queues', () => {
  const sim = new SimEngine({ protocol: 'link-state', rate: 5, packetSize: 512 });
  sim.addFlow({ src: 'R4', dst: 'R6', rate: 5, packetSize: 512 });
  sim.setEdgeBackgroundRate('R2|R3', 25);
  sim.startTraffic();
  sim.advanceTo(3000);

  const q23 = sim.getQueue('R2', 'R3');
  assert.ok(q23.transmittedCount > 0, 'Background and flow packets must traverse R2->R3 queue');
  assert.ok(sim.bgStats.sent > 0 && sim.bgStats.delivered > 0);
  assert.ok(q23.overflowCount > 0 || q23.totalQueueingDelay > 0, 'Heavy BG load fills queue');
  assert.equal(sim.getPacketAccounting().consistent, true);
});

test('Phase 5.2: Transmission, propagation, and queueing delays sum accurately and stay separate from routing cost', () => {
  const sim = new SimEngine({ protocol: 'link-state', rate: 1, packetSize: 1000 });
  // Configure R1-R2: routingCost=10, propagationDelay=12 ms, bandwidthMbps=0.1 => txDelay = 8000 / (0.1*1000) = 80 ms
  sim.upsertEdge('R1', 'R2', {
    routingCost: 10,
    propagationDelay: 12,
    bandwidthMbps: 0.1,
    queueCapacity: 10
  });
  sim.upsertEdge('R2', 'R3', {
    routingCost: 10,
    propagationDelay: 10,
    bandwidthMbps: 1.0, // txDelay = 8 ms
    queueCapacity: 10
  });
  sim.upsertEdge('R3', 'R6', {
    routingCost: 10,
    propagationDelay: 10,
    bandwidthMbps: 1.0, // txDelay = 8 ms
    queueCapacity: 10
  });

  const e12 = sim.findEdge('R1', 'R2');
  assert.equal(sim.cost(e12), 10);
  assert.equal(sim.calcTransmissionDelay(1000, 0.1), 80);

  sim.startTraffic();
  sim.advanceTo(300);

  const delivered = sim.packets.find((p) => p.status === 'DELIVERED');
  assert.ok(delivered, 'First packet should be delivered by t=300 ms');
  // Expected: tx = 80 + 8 + 8 = 96 ms, prop = 12 + 10 + 10 = 32 ms, total = 128 ms
  assert.ok(Math.abs(delivered.txDelay - 96) < 1e-6);
  assert.ok(Math.abs(delivered.propDelay - 32) < 1e-6);
  assert.ok(Math.abs(delivered.delay - 128) < 1e-6);
});

test('Phase 5.4: Congestion detection thresholds classify Normal (<70%), High (70-89%), Congested (>=90%) without failing links', () => {
  const sim = new SimEngine();
  const edge = sim.findEdge('R1', 'R2');
  const q = sim.getQueue('R1', 'R2');
  q.setCapacity(10);

  assert.equal(sim.getEdgeCongestionState(edge), 'NORMAL');
  for (let i = 0; i < 7; i++) q.enqueue({ id: 'X' + i, size: 512 }, i);
  assert.equal(sim.getEdgeCongestionState(edge), 'HIGH');
  for (let i = 7; i < 9; i++) q.enqueue({ id: 'X' + i, size: 512 }, i);
  assert.equal(sim.getEdgeCongestionState(edge), 'CONGESTED');
  assert.equal(sim.usable(edge), true, 'Congestion must not mark physical link as failed');
});

test('Phase 5.5: Leaky Bucket smooths burst arrivals and enforces bounded queue', () => {
  const shaper = new TrafficShaper({
    mode: 'leaky-bucket',
    bucketCapacity: 3,
    rate: 10 // 100 ms per packet
  });

  const r1 = shaper.submit({ id: '1' }, 0);
  const r2 = shaper.submit({ id: '2' }, 0);
  const r3 = shaper.submit({ id: '3' }, 0);
  const r4 = shaper.submit({ id: '4' }, 0);

  assert.equal(r1.action, 'QUEUED');
  assert.equal(r2.action, 'QUEUED');
  assert.equal(r3.action, 'QUEUED');
  assert.equal(r4.action, 'DROP');
  assert.equal(r4.reason, 'SHAPER_OVERFLOW');

  const out1 = shaper.release(0);
  assert.equal(out1.released.length, 1);
  assert.equal(out1.nextScheduleAt, 100);

  const out2 = shaper.release(100);
  assert.equal(out2.released.length, 1);
  assert.equal(out2.released[0].shaperDelay, 100);
  assert.equal(out2.nextScheduleAt, 200);
});

test('Phase 5.5: Token Bucket permits initial burst up to bucketCapacity then rate-limits', () => {
  const shaper = new TrafficShaper({
    mode: 'token-bucket',
    bucketCapacity: 2,
    rate: 10, // 1 token per 100 ms
    queueCapacity: 2
  });

  // Burst of 2 packets passes immediately at t=0
  assert.equal(shaper.submit({ id: '1' }, 0).action, 'FORWARD_NOW');
  assert.equal(shaper.submit({ id: '2' }, 0).action, 'FORWARD_NOW');
  // 3rd and 4th enter bounded shaper queue
  const q3 = shaper.submit({ id: '3' }, 0);
  assert.equal(q3.action, 'QUEUED');
  assert.equal(q3.scheduleAt, 100);
  assert.equal(shaper.submit({ id: '4' }, 0).action, 'QUEUED');
  // 5th overflows bounded queue
  assert.equal(shaper.submit({ id: '5' }, 0).action, 'DROP');

  const rel = shaper.release(100);
  assert.equal(rel.released.length, 1);
  assert.equal(rel.released[0].packet.id, '3');
  assert.equal(rel.nextScheduleAt, 200);
});

test('Phase 5.3 & 5.8: Congestion Demo ramps cleanly from normal to overflow, and adaptive policy or shaping mitigates loss', () => {
  // 1. Baseline Congestion Demo (no shaping, shortest-cost)
  const baseSim = new SimEngine();
  baseSim.loadCongestionDemo({ policy: 'latency', shaperMode: 'none' });
  baseSim.startTraffic();
  // Baseline window t=0..1900 ms (6 pkt/s < 12.5 pkt/s bottleneck)
  baseSim.advanceTo(1900);
  assert.equal(baseSim.stats.bufferOverflows, 0, 'Baseline stage should have zero overflows');

  // Ramp window t=2000..6000 ms (24 pkt/s > 12.5 pkt/s bottleneck)
  baseSim.advanceTo(6000);
  assert.ok(baseSim.stats.bufferOverflows > 0, 'Post-ramp should experience BUFFER_OVERFLOW drops');
  assert.ok(baseSim.stats.totalQueueingDelay > 0, 'Queueing delay should increase under congestion');
  assert.equal(baseSim.getPacketAccounting().consistent, true);

  // 2. Adaptive Congestion-Aware Routing on the same Congestion Demo
  const adaptiveSim = new SimEngine();
  adaptiveSim.loadCongestionDemo({ policy: 'adaptive', shaperMode: 'none' });
  adaptiveSim.startTraffic();
  adaptiveSim.advanceTo(6000);
  assert.deepEqual(
    adaptiveSim.route,
    ['R1', 'R4', 'R5', 'R6'],
    'Adaptive policy should reroute onto higher-capacity R1-R4-R5-R6 when R1-R2-R3 saturates'
  );
  assert.ok(
    adaptiveSim.stats.delivered > baseSim.stats.delivered,
    'Adaptive routing should deliver more packets than congested baseline'
  );
  assert.equal(adaptiveSim.getPacketAccounting().consistent, true);

  // 3. Leaky Bucket shaping on the same Congestion Demo (reduces link buffer overflows)
  const shapedSim = new SimEngine();
  shapedSim.loadCongestionDemo({
    policy: 'latency',
    shaperMode: 'leaky-bucket',
    shaperBucketCapacity: 8,
    shaperRate: 11
  });
  shapedSim.startTraffic();
  shapedSim.advanceTo(6000);
  assert.equal(
    shapedSim.stats.bufferOverflows,
    0,
    'Leaky Bucket at 11 pkt/s keeps bottleneck link (12.5 pkt/s) free of BUFFER_OVERFLOW'
  );
  assert.equal(shapedSim.getPacketAccounting().consistent, true);
});
