(function (global) {
  'use strict';

  const { SimEngine } = global.NetRescue?.SimEngine
    ? { SimEngine: global.NetRescue.SimEngine }
    : require('./sim-engine.js');

  function mulberry32(seed) {
    let a = (Number(seed) || 42) >>> 0;
    return function () {
      let t = (a += 0x6d2b79f5);
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const SCENARIOS = {
    normal: {
      id: 'normal',
      name: 'Normal network operation',
      description: 'Steady baseline traffic (10 pkt/s, 512 B) with no faults or congestion.',
      durationMs: 6000,
      rate: 10,
      packetSize: 512,
      actions: []
    },
    'single-link-failure': {
      id: 'single-link-failure',
      name: 'Single link failure',
      description: 'Link R2–R3 fails at t = 2000 ms; traffic reroutes onto R1–R4–R5–R6.',
      durationMs: 7000,
      rate: 10,
      packetSize: 512,
      actions: [{ time: 2000, type: 'fail', target: 'e:R2|R3' }]
    },
    'single-router-failure': {
      id: 'single-router-failure',
      name: 'Single router failure',
      description: 'Router R2 fails at t = 2000 ms; adjacent routers detect and converge around R2.',
      durationMs: 7000,
      rate: 10,
      packetSize: 512,
      actions: [{ time: 2000, type: 'fail', target: 'n:R2' }]
    },
    'multiple-link-failures': {
      id: 'multiple-link-failures',
      name: 'Multiple link failures',
      description: 'Links R2–R3 (t = 1500 ms) and R1–R2 (t = 3200 ms) fail sequentially.',
      durationMs: 8000,
      rate: 10,
      packetSize: 512,
      actions: [
        { time: 1500, type: 'fail', target: 'e:R2|R3' },
        { time: 3200, type: 'fail', target: 'e:R1|R2' }
      ]
    },
    'network-congestion': {
      id: 'network-congestion',
      name: 'Network congestion',
      description: 'Bottleneck path R1–R2–R3–R6 (0.1 Mbps, Q=6) starts at 6 pkt/s and ramps to 24 pkt/s at t = 2000 ms.',
      durationMs: 7000,
      rate: 6,
      packetSize: 1000,
      bottleneckCongestion: true,
      actions: [{ time: 2000, type: 'rate', rate: 24 }]
    },
    'network-partition': {
      id: 'network-partition',
      name: 'Network partition & unreachable destination',
      description: 'Links R3–R6 and R5–R6 fail at t = 2000 ms, isolating destination R6.',
      durationMs: 6000,
      rate: 10,
      packetSize: 512,
      actions: [
        { time: 2000, type: 'fail', target: 'e:R3|R6' },
        { time: 2000, type: 'fail', target: 'e:R5|R6' }
      ]
    },
    'link-restoration': {
      id: 'link-restoration',
      name: 'Link restoration',
      description: 'Link R2–R3 fails at t = 1500 ms and restores at t = 4000 ms (fail-over & fail-back).',
      durationMs: 8000,
      rate: 10,
      packetSize: 512,
      actions: [
        { time: 1500, type: 'fail', target: 'e:R2|R3' },
        { time: 4000, type: 'restore', target: 'e:R2|R3' }
      ]
    }
  };

  function snapshotEngineConfig(engine) {
    if (!engine) return null;
    return {
      src: engine.src,
      dst: engine.dst,
      rate: engine.rate,
      packetSize: engine.packetSize,
      policy: engine.policy,
      failureDetectionDelay: engine.failureDetectionDelay,
      highUtilThreshold: engine.highUtilThreshold,
      congestedThreshold: engine.congestedThreshold,
      nodes: engine.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })),
      edges: engine.edges.map((e) => ({
        a: e.a,
        b: e.b,
        routingCost: e.routingCost,
        propagationDelay: e.propagationDelay,
        bandwidthMbps: e.bandwidthMbps,
        queueCapacity: e.queueCapacity
      }))
    };
  }

  function buildIsolatedEngine(baseSnapshot, options = {}) {
    const scenario = SCENARIOS[options.scenarioId] || SCENARIOS['single-link-failure'];
    const sim = new SimEngine({
      protocol: options.protocol || 'link-state',
      policy: options.policy || baseSnapshot?.policy || 'latency',
      src: options.src || baseSnapshot?.src || 'R1',
      dst: options.dst || baseSnapshot?.dst || 'R6',
      rate: options.rate ?? scenario.rate ?? baseSnapshot?.rate ?? 10,
      packetSize: options.packetSize ?? scenario.packetSize ?? baseSnapshot?.packetSize ?? 512,
      failureDetectionDelay:
        options.failureDetectionDelay ?? baseSnapshot?.failureDetectionDelay ?? 25,
      shaperMode: options.shaperMode || 'none',
      shaperBucketCapacity: options.shaperBucketCapacity || 8,
      shaperRate: options.shaperRate || 11,
      shaperQueueCapacity: options.shaperQueueCapacity || 16
    });

    // Apply custom topology snapshot if provided and scenario isn't forcing default congestion demo
    if (baseSnapshot?.nodes?.length && !scenario.bottleneckCongestion) {
      sim.nodes = baseSnapshot.nodes.map((n) => ({
        id: n.id,
        x: n.x,
        y: n.y,
        up: true,
        routingTable: {}
      }));
      sim.edges = [];
      sim.interfaceQueues.clear();
      for (const e of baseSnapshot.edges || []) {
        const edge = sim._makeEdge(e.a, e.b, {
          routingCost: e.routingCost,
          propagationDelay: e.propagationDelay,
          bandwidthMbps: e.bandwidthMbps,
          queueCapacity: e.queueCapacity,
          bgRate: 0
        });
        sim.edges.push(edge);
        sim._ensureEdgeQueues(edge);
      }
      sim._triggerGlobalRecompute = sim._triggerGlobalRecompute; // keep prototype
      sim.reset = sim.reset; // keep prototype
      // Re-init protocol state cleanly on cloned topology
      const Protocols = global.NetRescue?.Protocols || require('./protocols.js');
      Protocols.initializeProtocolState(
        sim.nodes,
        sim.edges,
        (e) => sim.cost(e),
        (e) => sim.usable(e),
        sim.protocol,
        false
      );
      sim.route = sim.computeActiveForwardingPath();
    }

    if (scenario.bottleneckCongestion) {
      const updates = [
        ['R1', 'R2', { bandwidthMbps: 0.1, propagationDelay: 10, routingCost: 10, queueCapacity: 6 }],
        ['R2', 'R3', { bandwidthMbps: 0.1, propagationDelay: 10, routingCost: 10, queueCapacity: 6 }],
        ['R3', 'R6', { bandwidthMbps: 0.1, propagationDelay: 10, routingCost: 10, queueCapacity: 6 }],
        ['R1', 'R4', { bandwidthMbps: 0.25, propagationDelay: 15, routingCost: 15, queueCapacity: 12 }],
        ['R4', 'R5', { bandwidthMbps: 0.25, propagationDelay: 15, routingCost: 15, queueCapacity: 12 }],
        ['R5', 'R6', { bandwidthMbps: 0.25, propagationDelay: 15, routingCost: 15, queueCapacity: 12 }]
      ];
      for (const [a, b, cfg] of updates) {
        const edge = sim.findEdge(a, b);
        if (edge) {
          Object.assign(edge, cfg, { w: cfg.routingCost, cap: cfg.queueCapacity });
          sim._ensureEdgeQueues(edge);
        }
      }
      const Protocols = global.NetRescue?.Protocols || require('./protocols.js');
      Protocols.initializeProtocolState(
        sim.nodes,
        sim.edges,
        (e) => sim.cost(e),
        (e) => sim.usable(e),
        sim.protocol,
        false
      );
      sim.route = sim.computeActiveForwardingPath();
    }

    return { sim, scenario };
  }

  /**
   * Run a single isolated deterministic experiment and return full measured metrics.
   */
  function runSingleExperiment(baseSnapshot, options = {}) {
    const seed = Number(options.seed ?? 42);
    const rng = mulberry32(seed);
    const { sim, scenario } = buildIsolatedEngine(baseSnapshot, options);
    const durationMs = Math.max(1000, Number(options.durationMs ?? scenario.durationMs ?? 7000));

    // Seeded jitter offset (0..1 ms) applied symmetrically across compared runs
    const startJitterMs = Number((rng() * 0.01).toFixed(4));
    const actions = [...(scenario.actions || [])].sort((a, b) => a.time - b.time);

    sim.startTraffic();
    let cursor = startJitterMs;

    for (const act of actions) {
      if (act.time > durationMs) break;
      if (act.time > cursor) {
        sim.advanceTo(act.time);
        cursor = act.time;
      }
      if (act.type === 'fail') {
        // Only fail if currently up
        if (act.target.startsWith('n:')) {
          const n = sim.nodes.find((x) => x.id === act.target.slice(2));
          if (n && n.up) sim.toggleTargetFailure(act.target);
        } else {
          const e = sim.findEdge(...act.target.slice(2).split('|'));
          if (e && e.up) sim.toggleTargetFailure(act.target);
        }
      } else if (act.type === 'restore') {
        if (act.target.startsWith('n:')) {
          const n = sim.nodes.find((x) => x.id === act.target.slice(2));
          if (n && !n.up) sim.toggleTargetFailure(act.target);
        } else {
          const e = sim.findEdge(...act.target.slice(2).split('|'));
          if (e && !e.up) sim.toggleTargetFailure(act.target);
        }
      } else if (act.type === 'rate') {
        sim.setPrimaryFlow(sim.src, sim.dst, act.rate, act.packetSize ?? sim.packetSize);
      }
    }

    sim.advanceTo(durationMs);

    const acct = sim.getPacketAccounting();
    const deliveryRatioPct = acct.generated ? (100 * acct.delivered) / acct.generated : 0;
    const lossPct = acct.generated ? (100 * acct.dropped) / acct.generated : 0;
    const avgDelayMs = acct.delivered ? sim.stats.totalDelay / acct.delivered : 0;
    const avgQueueingDelayMs = acct.delivered ? sim.stats.totalQueueingDelay / acct.delivered : 0;
    // Throughput in Mbps = (deliveredBits) / (durationMs * 1000)
    const throughputMbps = (sim.stats.deliveredBytes * 8) / (durationMs * 1000);

    const latestRecovery = sim.recoveryHistory[0] || null;
    const hasPendingConv = Boolean(sim.activeConvergence || sim.inFlightTriggered > 0);
    const tablesMatched = sim.isConvergedToSurvivingTopology();
    const converged = !hasPendingConv && tablesMatched;

    let convergenceTimeMs = null;
    let failureDetectionTimeMs = null;
    let routingPropagationTimeMs = null;
    let serviceRecoveryTimeMs = null;

    if (converged && latestRecovery) {
      convergenceTimeMs = latestRecovery.convergenceTimeMs;
      failureDetectionTimeMs = latestRecovery.detectionTimeMs;
      routingPropagationTimeMs = latestRecovery.propagationTimeMs;
      serviceRecoveryTimeMs =
        sim.stats.lastOutageMs !== null
          ? sim.stats.lastOutageMs
          : latestRecovery.serviceRecoveredAt !== null
            ? Math.max(0, latestRecovery.serviceRecoveredAt - latestRecovery.startTime)
            : latestRecovery.convergenceTimeMs;
    } else if (converged && !actions.some((a) => a.type === 'fail' || a.type === 'restore')) {
      convergenceTimeMs = 0;
      failureDetectionTimeMs = 0;
      routingPropagationTimeMs = 0;
      serviceRecoveryTimeMs = 0;
    }

    return {
      scenarioId: scenario.id,
      scenarioName: scenario.name,
      protocol: sim.protocol,
      protocolLabel: sim._protocolLabel(),
      shaperMode: sim.shaper.mode,
      seed,
      durationMs,
      packetSizeBytes: sim.packetSize,
      failureDetectionDelayMs: sim.failureDetectionDelay,
      generated: acct.generated,
      delivered: acct.delivered,
      dropped: acct.dropped,
      outstanding: acct.outstanding,
      accountingConsistent: acct.consistent,
      deliveryRatioPct: Number(deliveryRatioPct.toFixed(2)),
      lossPct: Number(lossPct.toFixed(2)),
      avgDelayMs: Number(avgDelayMs.toFixed(2)),
      avgQueueingDelayMs: Number(avgQueueingDelayMs.toFixed(2)),
      throughputMbps: Number(throughputMbps.toFixed(4)),
      converged,
      failureDetectionTimeMs:
        failureDetectionTimeMs !== null ? Number(failureDetectionTimeMs.toFixed(2)) : null,
      routingPropagationTimeMs:
        routingPropagationTimeMs !== null ? Number(routingPropagationTimeMs.toFixed(2)) : null,
      convergenceTimeMs:
        convergenceTimeMs !== null ? Number(convergenceTimeMs.toFixed(2)) : null,
      serviceRecoveryTimeMs:
        serviceRecoveryTimeMs !== null ? Number(serviceRecoveryTimeMs.toFixed(2)) : null,
      algoExecMs: Number(sim.stats.totalAlgoExecMs.toFixed(3)),
      controlMessages: sim.stats.controlMessages,
      lsaMessages: sim.stats.lsaMessages,
      dvMessages: sim.stats.dvMessages,
      controlBytes: sim.stats.controlBytes,
      maxQueueUtilPct: Number(sim.getMaxQueueUtilization().toFixed(1)),
      bufferOverflows: sim.stats.bufferOverflows,
      shaperDrops: sim.stats.shaperDrops,
      finalRoute: sim.route,
      recoveryTimeline: sim.lastRecoveryTimeline,
      recoveryHistory: sim.recoveryHistory,
      events: sim.events
    };
  }

  function interpretRoutingComparison(ls, dv) {
    const notes = [];
    if (ls.converged && dv.converged && ls.convergenceTimeMs !== null && dv.convergenceTimeMs !== null) {
      if (ls.convergenceTimeMs < dv.convergenceTimeMs) {
        notes.push(
          `Link State converged faster (${ls.convergenceTimeMs.toFixed(1)} ms vs ${dv.convergenceTimeMs.toFixed(1)} ms) in simulated network time.`
        );
      } else if (dv.convergenceTimeMs < ls.convergenceTimeMs) {
        notes.push(
          `Distance Vector converged faster (${dv.convergenceTimeMs.toFixed(1)} ms vs ${ls.convergenceTimeMs.toFixed(1)} ms) in simulated network time.`
        );
      } else {
        notes.push(`Both protocols converged in ${ls.convergenceTimeMs.toFixed(1)} ms.`);
      }
    } else if (!ls.converged || !dv.converged) {
      notes.push(
        `Convergence status: Link State ${ls.converged ? 'converged' : 'did not converge'}; Distance Vector ${dv.converged ? 'converged' : 'did not converge'}.`
      );
    }

    if (ls.controlMessages !== dv.controlMessages) {
      const lower = ls.controlMessages < dv.controlMessages ? 'Link State' : 'Distance Vector';
      notes.push(
        `${lower} generated fewer routing control messages (${ls.controlMessages} LS vs ${dv.controlMessages} DV; ${ls.controlBytes} B vs ${dv.controlBytes} B).`
      );
    }

    if (Math.abs(ls.deliveryRatioPct - dv.deliveryRatioPct) >= 0.1) {
      const better = ls.deliveryRatioPct > dv.deliveryRatioPct ? 'Link State' : 'Distance Vector';
      notes.push(
        `${better} achieved a higher packet delivery ratio (${ls.deliveryRatioPct.toFixed(1)}% vs ${dv.deliveryRatioPct.toFixed(1)}%).`
      );
    } else {
      notes.push(
        `Both protocols achieved nearly identical packet delivery (${ls.deliveryRatioPct.toFixed(1)}% vs ${dv.deliveryRatioPct.toFixed(1)}%).`
      );
    }

    return notes.join(' ');
  }

  function compareRoutingAlgorithms(baseEngineOrSnapshot, options = {}) {
    const snap =
      baseEngineOrSnapshot && typeof baseEngineOrSnapshot.getPacketAccounting === 'function'
        ? snapshotEngineConfig(baseEngineOrSnapshot)
        : baseEngineOrSnapshot;

    const common = {
      scenarioId: options.scenarioId || 'single-link-failure',
      seed: Number(options.seed ?? 42),
      durationMs: options.durationMs,
      policy: options.policy || snap?.policy || 'latency',
      failureDetectionDelay: options.failureDetectionDelay ?? snap?.failureDetectionDelay ?? 25
    };

    const linkState = runSingleExperiment(snap, { ...common, protocol: 'link-state' });
    const distanceVector = runSingleExperiment(snap, { ...common, protocol: 'distance-vector' });

    return {
      scenarioId: linkState.scenarioId,
      scenarioName: linkState.scenarioName,
      seed: common.seed,
      durationMs: linkState.durationMs,
      linkState,
      distanceVector,
      interpretation: interpretRoutingComparison(linkState, distanceVector)
    };
  }

  function interpretShapingComparison(noneRun, leakyRun, tokenRun) {
    const notes = [];
    notes.push(
      `Under the same offered workload (${noneRun.generated} packets), unshaped traffic had ${noneRun.bufferOverflows} link buffer overflows (delivery ${noneRun.deliveryRatioPct.toFixed(1)}%, avg delay ${noneRun.avgDelayMs.toFixed(1)} ms).`
    );
    notes.push(
      `Leaky Bucket produced ${leakyRun.bufferOverflows} link buffer overflows and ${leakyRun.shaperDrops} shaper drops (delivery ${leakyRun.deliveryRatioPct.toFixed(1)}%, avg delay ${leakyRun.avgDelayMs.toFixed(1)} ms).`
    );
    notes.push(
      `Token Bucket produced ${tokenRun.bufferOverflows} link buffer overflows and ${tokenRun.shaperDrops} shaper drops (delivery ${tokenRun.deliveryRatioPct.toFixed(1)}%, avg delay ${tokenRun.avgDelayMs.toFixed(1)} ms).`
    );
    return notes.join(' ');
  }

  function compareTrafficShapers(baseEngineOrSnapshot, options = {}) {
    const snap =
      baseEngineOrSnapshot && typeof baseEngineOrSnapshot.getPacketAccounting === 'function'
        ? snapshotEngineConfig(baseEngineOrSnapshot)
        : baseEngineOrSnapshot;

    const common = {
      scenarioId: options.scenarioId || 'network-congestion',
      protocol: options.protocol || 'link-state',
      policy: options.policy || 'latency',
      seed: Number(options.seed ?? 42),
      durationMs: options.durationMs || 7000,
      shaperBucketCapacity: Number(options.bucketCapacity ?? 8),
      shaperRate: Number(options.shaperRate ?? 11),
      shaperQueueCapacity: Number(options.queueCapacity ?? 16)
    };

    const noneRun = runSingleExperiment(snap, { ...common, shaperMode: 'none' });
    const leakyRun = runSingleExperiment(snap, { ...common, shaperMode: 'leaky-bucket' });
    const tokenRun = runSingleExperiment(snap, { ...common, shaperMode: 'token-bucket' });

    return {
      scenarioId: noneRun.scenarioId,
      scenarioName: noneRun.scenarioName,
      seed: common.seed,
      bucketCapacity: common.shaperBucketCapacity,
      shaperRate: common.shaperRate,
      none: noneRun,
      leakyBucket: leakyRun,
      tokenBucket: tokenRun,
      interpretation: interpretShapingComparison(noneRun, leakyRun, tokenRun)
    };
  }

  function buildJsonReport({ engine, routingComparison, shapingComparison }) {
    return {
      exportedAt: new Date().toISOString(),
      simulator: 'NetRescue — Educational Discrete-Event Network Simulator',
      units: {
        delay: 'ms',
        throughput: 'Mbps',
        bandwidth: 'Mbps',
        packetSize: 'bytes',
        rate: 'packets/second',
        utilization: 'percent'
      },
      activeSimulation: engine
        ? {
            protocol: engine.protocol,
            policy: engine.policy,
            simTimeMs: engine.simTime,
            failureDetectionDelayMs: engine.failureDetectionDelay,
            shaper: engine.shaper.getSummary(engine.simTime),
            accounting: engine.getPacketAccounting(),
            stats: engine.stats,
            route: engine.route,
            nodes: engine.nodes,
            edges: engine.edges.map((e) => ({
              ...e,
              queues: engine.getEdgeQueues(e).map((q) => ({
                id: q.id,
                occupancy: q.occupancy,
                maxCapacity: q.maxCapacity,
                overflowCount: q.overflowCount,
                averageQueueingDelayMs: q.averageQueueingDelay
              }))
            })),
            failureRecoveryTimeline: engine.lastRecoveryTimeline,
            recoveryHistory: engine.recoveryHistory,
            throughputHistory: engine.getThroughputHistory(30),
            packetLogs: engine.packets.slice(0, 100),
            events: engine.events.slice(0, 200)
          }
        : null,
      routingComparison: routingComparison || null,
      trafficShapingComparison: shapingComparison || null
    };
  }

  function csvEscape(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') {
      return Number.isFinite(v) ? String(v) : '';
    }
    if (typeof v === 'boolean') {
      return String(v);
    }
    let s = String(v);
    if (!s) return '';
    if (/^[=+\-@\t\r]/.test(s) || /^[\s\x00-\x1f]*[=+\-@]/.test(s)) {
      s = "'" + s;
    }
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function buildCsvReport({ engine, routingComparison, shapingComparison }) {
    const lines = [];
    lines.push('SECTION,KEY_OR_METRIC,VALUE_1,VALUE_2,VALUE_3,UNIT_OR_NOTES');

    if (engine) {
      const acct = engine.getPacketAccounting();
      const meanLat = acct.delivered ? engine.stats.totalDelay / acct.delivered : 0;
      const meanQ = acct.delivered ? engine.stats.totalQueueingDelay / acct.delivered : 0;
      const meanTx = acct.delivered ? engine.stats.totalTxDelay / acct.delivered : 0;
      const meanProp = acct.delivered ? engine.stats.totalPropDelay / acct.delivered : 0;
      const meanShaper = acct.delivered ? engine.stats.totalShaperDelay / acct.delivered : 0;
      const pdrPct = acct.generated ? (100 * acct.delivered) / acct.generated : 0;
      const lossPct = acct.generated ? (100 * acct.dropped) / acct.generated : 0;
      const throughputMbps =
        engine.simTime > 0 ? (engine.stats.deliveredBytes * 8) / (engine.simTime * 1000) : 0;

      lines.push(
        ['ACTIVE_CONFIG', 'Exported At', new Date().toISOString(), '', '', 'UTC timestamp'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_CONFIG', 'Protocol', engine.protocol, '', '', 'link-state or distance-vector'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_CONFIG', 'Policy', engine.policy, '', '', 'latency or adaptive'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_CONFIG', 'Shaper Mode', engine.shaper.mode, engine.shaper.bucketCapacity, engine.shaper.rate, 'mode, cap(pkt), rate(pkt/s)'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_CONFIG', 'Primary Flow', `${engine.src} -> ${engine.dst}`, engine.rate, engine.packetSize, 'src->dst, rate(pkt/s), size(bytes)'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_CONFIG', 'Active Route', engine.route.length ? engine.route.join(' -> ') : 'UNREACHABLE', engine.nodes.length, engine.edges.length, 'path, routers, links'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_CONFIG', 'Simulation Clock', engine.simTime.toFixed(1), engine.failureDetectionDelay, engine.scenarioName || 'Custom', 'simTime(ms), detectDelay(ms), scenario'].map(csvEscape).join(',')
      );

      lines.push(
        ['ACTIVE_STATS', 'Packets Generated', acct.generated, '', '', 'packets'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Packets Delivered', acct.delivered, '', '', 'packets'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Packets Dropped', acct.dropped, '', '', 'packets'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Packets Outstanding', acct.outstanding, '', '', 'packets'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Packet Delivery Ratio', pdrPct.toFixed(2), '', '', '%'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Packet Loss', lossPct.toFixed(2), '', '', '%'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Average End-to-End Delay', meanLat.toFixed(2), '', '', 'ms'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Average Queueing Delay', meanQ.toFixed(2), '', '', 'ms'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Average Transmission Delay', meanTx.toFixed(2), '', '', 'ms'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Average Propagation Delay', meanProp.toFixed(2), '', '', 'ms'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Average Shaper Delay', meanShaper.toFixed(2), '', '', 'ms'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Throughput', throughputMbps.toFixed(4), engine.stats.deliveredBytes, '', 'Mbps, deliveredBytes'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Last Convergence Time', engine.stats.lastConvergenceMs !== null ? engine.stats.lastConvergenceMs.toFixed(1) : 'N/A', '', '', 'ms (sim time)'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Last Outage Duration', engine.stats.lastOutageMs !== null ? engine.stats.lastOutageMs.toFixed(1) : 'N/A', '', '', 'ms (sim time)'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Algorithm CPU Time', engine.stats.totalAlgoExecMs.toFixed(3), '', '', 'ms (CPU)'].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Control Overhead', engine.stats.controlMessages, engine.stats.lsaMessages, engine.stats.dvMessages, `${engine.stats.controlBytes} bytes (total, LSA, DV)`].map(csvEscape).join(',')
      );
      lines.push(
        ['ACTIVE_STATS', 'Buffer Overflows / Shaper Drops', engine.stats.bufferOverflows, engine.stats.shaperDrops, engine.getMaxQueueUtilization().toFixed(1), 'overflows, shaperDrops, maxQueueUtil(%)'].map(csvEscape).join(',')
      );

      if (engine.edges?.length) {
        lines.push('');
        lines.push('LINK_TELEMETRY,INTERFACE,STATE,BANDWIDTH_MBPS,OCCUPANCY_PEAK_CAP,TX_AND_DROPS,AVG_Q_DELAY_MS');
        for (const e of engine.edges) {
          const cState = engine.getEdgeCongestionState(e);
          for (const q of engine.getEdgeQueues(e)) {
            lines.push(
              [
                'LINK_TELEMETRY',
                q.id,
                cState,
                e.bandwidthMbps,
                `${q.occupancy}/${q.maxCapacity} (peak ${q.peakOccupancy})`,
                `tx ${q.transmittedCount} / drop ${q.overflowCount}`,
                q.averageQueueingDelay.toFixed(2)
              ]
                .map(csvEscape)
                .join(',')
            );
          }
        }
      }

      if (engine.recoveryHistory?.length) {
        lines.push('');
        lines.push('RECOVERY_HISTORY,EVENT,PROTOCOL,START_MS,CONVERGE_MS,DETECT_PROP_MS,ALGO_CPU_MS');
        for (const r of engine.recoveryHistory) {
          lines.push(
            [
              'RECOVERY_HISTORY',
              r.reason,
              r.protocol,
              r.startTime.toFixed(1),
              r.convergenceTimeMs.toFixed(1),
              `${r.detectionTimeMs.toFixed(1)} / ${r.propagationTimeMs.toFixed(1)}`,
              r.algoExecMs.toFixed(3)
            ]
              .map(csvEscape)
              .join(',')
          );
        }
      }
    }

    if (routingComparison) {
      const ls = routingComparison.linkState;
      const dv = routingComparison.distanceVector;
      lines.push('');
      lines.push(
        ['ROUTING_COMPARISON', 'Scenario / Seed', routingComparison.scenarioName, 'Seed ' + routingComparison.seed, 'Duration ' + routingComparison.durationMs + ' ms', 'columns: Link State | Distance Vector'].map(csvEscape).join(',')
      );
      const rows = [
        ['Packets Generated', ls.generated, dv.generated, 'packets'],
        ['Packets Delivered', ls.delivered, dv.delivered, 'packets'],
        ['Packets Dropped', ls.dropped, dv.dropped, 'packets'],
        ['Packets Outstanding', ls.outstanding, dv.outstanding, 'packets'],
        ['Packet Delivery Ratio', ls.deliveryRatioPct, dv.deliveryRatioPct, '%'],
        ['Packet Loss', ls.lossPct, dv.lossPct, '%'],
        ['Average End-to-End Delay', ls.avgDelayMs, dv.avgDelayMs, 'ms'],
        ['Average Queueing Delay', ls.avgQueueingDelayMs, dv.avgQueueingDelayMs, 'ms'],
        ['Throughput', ls.throughputMbps, dv.throughputMbps, 'Mbps'],
        ['Failure Detection Time', ls.failureDetectionTimeMs ?? 'N/A', dv.failureDetectionTimeMs ?? 'N/A', 'ms (sim time)'],
        ['Routing Propagation Time', ls.routingPropagationTimeMs ?? 'N/A', dv.routingPropagationTimeMs ?? 'N/A', 'ms (sim time)'],
        ['Convergence Time', ls.converged ? ls.convergenceTimeMs : 'Not converged', dv.converged ? dv.convergenceTimeMs : 'Not converged', 'ms (sim time)'],
        ['Service Recovery Time', ls.serviceRecoveryTimeMs ?? 'N/A', dv.serviceRecoveryTimeMs ?? 'N/A', 'ms (sim time)'],
        ['Algorithm CPU Time', ls.algoExecMs, dv.algoExecMs, 'ms (CPU)'],
        ['Control Messages', ls.controlMessages, dv.controlMessages, 'messages'],
        ['Control Overhead', ls.controlBytes, dv.controlBytes, 'bytes'],
        ['Max Queue Utilization', ls.maxQueueUtilPct, dv.maxQueueUtilPct, '%']
      ];
      for (const [m, v1, v2, u] of rows) {
        lines.push(['ROUTING_COMPARISON', m, v1, v2, '', u].map(csvEscape).join(','));
      }
    }

    if (shapingComparison) {
      const n = shapingComparison.none;
      const l = shapingComparison.leakyBucket;
      const t = shapingComparison.tokenBucket;
      lines.push('');
      lines.push(
        ['SHAPING_COMPARISON', 'Scenario / Seed', shapingComparison.scenarioName, 'Seed ' + shapingComparison.seed, '', 'columns: None | Leaky Bucket | Token Bucket'].map(csvEscape).join(',')
      );
      const sRows = [
        ['Packets Generated', n.generated, l.generated, t.generated, 'packets'],
        ['Packets Delivered', n.delivered, l.delivered, t.delivered, 'packets'],
        ['Packet Delivery Ratio', n.deliveryRatioPct, l.deliveryRatioPct, t.deliveryRatioPct, '%'],
        ['Link Buffer Overflows', n.bufferOverflows, l.bufferOverflows, t.bufferOverflows, 'packets'],
        ['Shaper Drops', n.shaperDrops, l.shaperDrops, t.shaperDrops, 'packets'],
        ['Average End-to-End Delay', n.avgDelayMs, l.avgDelayMs, t.avgDelayMs, 'ms'],
        ['Average Queueing Delay', n.avgQueueingDelayMs, l.avgQueueingDelayMs, t.avgQueueingDelayMs, 'ms'],
        ['Throughput', n.throughputMbps, l.throughputMbps, t.throughputMbps, 'Mbps'],
        ['Max Queue Utilization', n.maxQueueUtilPct, l.maxQueueUtilPct, t.maxQueueUtilPct, '%']
      ];
      for (const [m, v1, v2, v3, u] of sRows) {
        lines.push(['SHAPING_COMPARISON', m, v1, v2, v3, u].map(csvEscape).join(','));
      }
    }

    if (engine?.packets?.length) {
      lines.push('');
      lines.push('PACKET_LOG,ID,SRC_DST,SIZE_BYTES,CREATED_MS,DELAY_MS,STATUS_OR_REASON,TX_MS,PROP_MS,QUEUE_MS,SHAPER_MS,PATH');
      for (const p of engine.packets) {
        lines.push(
          [
            'PACKET_LOG',
            p.id,
            p.source + '->' + p.destination,
            p.size,
            p.createdAt.toFixed(1),
            p.status === 'DELIVERED' ? p.delay.toFixed(2) : '',
            p.status === 'DROPPED' ? 'DROPPED:' + p.dropReason : p.status,
            p.txDelay.toFixed(2),
            p.propDelay.toFixed(2),
            p.queueingDelay.toFixed(2),
            p.shaperDelay.toFixed(2),
            p.path.join(' -> ')
          ]
            .map(csvEscape)
            .join(',')
        );
      }
    }

    return lines.join('\r\n');
  }

  const api = {
    SCENARIOS,
    mulberry32,
    snapshotEngineConfig,
    runSingleExperiment,
    compareRoutingAlgorithms,
    compareTrafficShapers,
    buildJsonReport,
    buildCsvReport,
    csvEscape
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.NetRescue = global.NetRescue || {};
  global.NetRescue.Benchmark = api;
})(typeof window !== 'undefined' ? window : globalThis);
