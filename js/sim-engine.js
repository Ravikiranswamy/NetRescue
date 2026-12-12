(function (global) {
  'use strict';

  const EventQueue = global.NetRescue?.EventQueue || require('./event-queue.js').EventQueue;
  const RT = global.NetRescue?.RoutingTable || require('./routing-table.js');
  const Protocols = global.NetRescue?.Protocols || require('./protocols.js');
  const { InterfaceQueue, TrafficShaper } =
    global.NetRescue?.QueueShaper || require('./queue-shaper.js');

  const key = (a, b) => [a, b].sort().join('|');

  class SimEngine {
    constructor(options = {}) {
      this.queue = new EventQueue();
      this.shaper = new TrafficShaper();
      this.onLog = options.onLog || (() => {});
      this.dvPeriodicIntervalMs = options.dvPeriodicIntervalMs || 4000;
      this.reset(options);
    }

    reset(config = {}) {
      this.queue.clear();
      this.simTime = 0;
      this.seq = 0;
      this.packetSeq = 0;
      this.bgPacketSeq = 0;
      this.controlSeq = 0;
      this.convSeq = 0;
      this.flowSeq = 1;

      this.running = false;
      this.paused = false;
      this.trafficActive = false;

      this.protocol = config.protocol || this.protocol || 'link-state';
      this.policy = config.policy || this.policy || 'latency';
      this.src = config.src || 'R1';
      this.dst = config.dst || 'R6';
      this.rate = config.rate !== undefined ? Number(config.rate) : 5;
      this.packetSize = config.packetSize !== undefined ? Number(config.packetSize) : 512;
      this.defaultTtl = config.defaultTtl || 16;
      this.failureDetectionDelay =
        config.failureDetectionDelay !== undefined ? config.failureDetectionDelay : 25;

      // Congestion detection & adaptive routing thresholds
      this.highUtilThreshold =
        config.highUtilThreshold !== undefined ? Number(config.highUtilThreshold) : 70;
      this.congestedThreshold =
        config.congestedThreshold !== undefined ? Number(config.congestedThreshold) : 90;
      this.adaptiveIntervalMs =
        config.adaptiveIntervalMs !== undefined ? Number(config.adaptiveIntervalMs) : 500;
      this.adaptiveThreshold =
        config.adaptiveThreshold !== undefined ? Number(config.adaptiveThreshold) : 0.15;

      this.shaper.reset({
        mode: config.shaperMode || 'none',
        bucketCapacity: config.shaperBucketCapacity || 8,
        rate: config.shaperRate || 10,
        queueCapacity: config.shaperQueueCapacity || 20
      });

      this.nodes = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'].map((id, i) => ({
        id,
        x: [85, 290, 510, 290, 510, 715][i],
        y: [200, 85, 85, 315, 315, 200][i],
        up: true,
        routingTable: {}
      }));

      const defaultEdges = [
        [0, 1, 10, 0.1, 10],
        [1, 2, 10, 0.1, 10],
        [2, 5, 10, 0.1, 10],
        [0, 3, 15, 0.1, 10],
        [3, 4, 15, 0.1, 10],
        [4, 5, 15, 0.1, 10],
        [1, 3, 20, 0.1, 10],
        [2, 4, 20, 0.1, 10]
      ];

      this.edges = defaultEdges.map(([a, b, cost, bw, qCap]) =>
        this._makeEdge(this.nodes[a].id, this.nodes[b].id, {
          routingCost: cost,
          propagationDelay: cost,
          bandwidthMbps: bw,
          queueCapacity: qCap,
          bgRate: 0
        })
      );

      this.interfaceQueues = new Map();
      for (const e of this.edges) {
        this._ensureEdgeQueues(e);
      }

      // Primary flow + optional extra simultaneous flows
      this.flows = [
        {
          id: 'FLOW-1',
          src: this.src,
          dst: this.dst,
          rate: this.rate,
          packetSize: this.packetSize,
          enabled: true,
          scheduled: false
        }
      ];

      this.stats = {
        sent: 0,
        delivered: 0,
        lost: 0,
        totalDelay: 0,
        totalQueueingDelay: 0,
        totalTxDelay: 0,
        totalPropDelay: 0,
        totalShaperDelay: 0,
        deliveredBytes: 0,
        bufferOverflows: 0,
        shaperDrops: 0,
        controlMessages: 0,
        controlBytes: 0,
        lsaMessages: 0,
        dvMessages: 0,
        lastAlgoExecMs: null,
        totalAlgoExecMs: 0,
        lastConvergenceMs: null,
        lastOutageMs: null
      };

      this.bgStats = {
        sent: 0,
        delivered: 0,
        lost: 0,
        inFlight: new Map()
      };

      this.events = [];
      this.routingLogs = [];
      this.packets = [];
      this.inFlightPackets = new Map();
      this.controlVisuals = [];
      this.throughputBuckets = new Map();
      this.throughputByteBuckets = new Map();
      this.recoveryHistory = [];
      this.activeConvergence = null;
      this.lastRecoveryTimeline = null;
      this.preConvergenceTables = null;
      this.inFlightTriggered = 0;
      this.outageStartTime = null;
      this.periodicDvScheduled = false;
      this.adaptiveMonitorScheduled = false;
      this.bgScheduledEdges = new Set();
      this.trafficStages = [];
      this.scenarioName = null;

      const initRes = Protocols.initializeProtocolState(
        this.nodes,
        this.edges,
        (e) => this.cost(e),
        (e) => this.usable(e),
        this.protocol,
        false
      );
      this.stats.lastAlgoExecMs = initRes.execMs;
      this.stats.totalAlgoExecMs += initRes.execMs;
      this.route = this.computeActiveForwardingPath();
      this._logEvent('Topology initialized (' + this._protocolLabel() + ')');
      if (this.route.length) {
        this._logEvent('Route selected: ' + this.route.join(' → '));
      }
    }

    _makeEdge(a, b, opts = {}) {
      const routingCost = Math.max(1, Number(opts.routingCost ?? opts.w ?? 10));
      const propagationDelay = Math.max(0.1, Number(opts.propagationDelay ?? opts.w ?? routingCost));
      const bandwidthMbps = Math.max(0.01, Number(opts.bandwidthMbps ?? 0.1));
      const queueCapacity = Math.max(1, Math.floor(opts.queueCapacity ?? opts.cap ?? 10));
      const bgRate = Math.max(0, Number(opts.bgRate ?? opts.bg ?? 0));
      return {
        a,
        b,
        w: routingCost,
        routingCost,
        propagationDelay,
        bandwidthMbps,
        queueCapacity,
        cap: queueCapacity,
        bgRate,
        bg: bgRate,
        up: opts.up !== undefined ? Boolean(opts.up) : true,
        _lastAdaptiveUtil: 0
      };
    }

    _ensureEdgeQueues(edge) {
      const idAB = edge.a + '->' + edge.b;
      const idBA = edge.b + '->' + edge.a;
      if (!this.interfaceQueues.has(idAB)) {
        this.interfaceQueues.set(idAB, new InterfaceQueue(edge.a, edge.b, edge.queueCapacity));
      } else {
        this.interfaceQueues.get(idAB).setCapacity(edge.queueCapacity);
      }
      if (!this.interfaceQueues.has(idBA)) {
        this.interfaceQueues.set(idBA, new InterfaceQueue(edge.b, edge.a, edge.queueCapacity));
      } else {
        this.interfaceQueues.get(idBA).setCapacity(edge.queueCapacity);
      }
    }

    getQueue(from, to) {
      return this.interfaceQueues.get(from + '->' + to) || null;
    }

    getEdgeQueues(edge) {
      return [this.getQueue(edge.a, edge.b), this.getQueue(edge.b, edge.a)].filter(Boolean);
    }

    getRouterOutgoingQueues(routerId) {
      const out = [];
      for (const e of this.edges) {
        if (e.a === routerId) {
          const q = this.getQueue(e.a, e.b);
          if (q) out.push({ edge: e, queue: q, neighbor: e.b });
        } else if (e.b === routerId) {
          const q = this.getQueue(e.b, e.a);
          if (q) out.push({ edge: e, queue: q, neighbor: e.a });
        }
      }
      return out;
    }

    /**
     * Transmission delay in ms = Packet size in bits / (Bandwidth in Mbps * 1000)
     */
    calcTransmissionDelay(packetSizeBytes, bandwidthMbps) {
      const bits = Math.max(1, Number(packetSizeBytes) || 512) * 8;
      const bw = Math.max(0.001, Number(bandwidthMbps) || 0.1);
      return bits / (bw * 1000);
    }

    /**
     * Approximate max packet rate (pkt/s) on a link for the given packet size.
     */
    getLinkPacketRateCapacity(edge, packetSizeBytes = this.packetSize) {
      const txMs = this.calcTransmissionDelay(packetSizeBytes, edge.bandwidthMbps);
      return 1000 / txMs;
    }

    getEdgeUtilization(edge) {
      const qs = this.getEdgeQueues(edge);
      if (!qs.length) return 0;
      return Math.max(...qs.map((q) => q.utilization));
    }

    getEdgeCongestionState(edge) {
      if (!this.usable(edge)) return 'DOWN';
      const pct = this.getEdgeUtilization(edge) * 100;
      if (pct >= this.congestedThreshold) return 'CONGESTED';
      if (pct >= this.highUtilThreshold) return 'HIGH';
      return 'NORMAL';
    }

    _protocolLabel() {
      return this.protocol === 'link-state'
        ? 'Link State (Dijkstra)'
        : 'Distance Vector (Bellman-Ford)';
    }

    _logEvent(message, category = 'system') {
      const entry = {
        simTime: Number(this.simTime.toFixed(2)),
        wallTime: new Date().toISOString(),
        category,
        message
      };
      this.events.unshift(entry);
      if (this.events.length > 400) this.events.length = 400;
      if (category === 'routing') {
        this.routingLogs.unshift(entry);
        if (this.routingLogs.length > 250) this.routingLogs.length = 250;
      }
      this.onLog(entry);
    }

    usable(e) {
      return (
        e.up &&
        Boolean(this.nodes.find((n) => n.id === e.a)?.up) &&
        Boolean(this.nodes.find((n) => n.id === e.b)?.up)
      );
    }

    /**
     * Routing cost metric:
     * - 'latency' (default): uses configured routingCost independently of physical delay
     * - 'adaptive' (experimental): adds smoothed queue utilization / background load penalty
     */
    cost(e) {
      const baseCost = e.routingCost;
      if (this.policy !== 'adaptive') return baseCost;

      const qs = this.getEdgeQueues(e);
      const smoothedUtil = qs.length
        ? Math.max(...qs.map((q) => Math.max(q.smoothedUtilization, q.utilization)))
        : 0;
      const rateCap = this.getLinkPacketRateCapacity(e, this.packetSize);
      const bgFactor = e.bgRate > 0 ? Math.min(1, e.bgRate / Math.max(1, rateCap)) : 0;
      const penaltyFactor = Math.max(smoothedUtil, bgFactor);
      return Number((baseCost * (1 + 4 * penaltyFactor)).toFixed(3));
    }

    findEdge(a, b) {
      const k = key(a, b);
      return this.edges.find((e) => key(e.a, e.b) === k) || null;
    }

    computeActiveForwardingPath(srcId = this.src, dstId = this.dst) {
      return RT.forwardUsingRoutingTables(
        this.nodes,
        this.edges,
        srcId,
        dstId,
        (e) => this.usable(e)
      );
    }

    _schedule(time, type, payload = {}) {
      const t = Math.max(this.simTime, time);
      const evt = {
        time: t,
        seq: ++this.seq,
        type,
        payload
      };
      this.queue.push(evt);
      return evt;
    }

    _cloneTable(table) {
      const copy = {};
      for (const [k, v] of Object.entries(table || {})) {
        copy[k] = { ...v };
      }
      return copy;
    }

    _beginConvergence(reason) {
      this.convSeq += 1;
      this.preConvergenceTables = new Map(
        this.nodes.map((n) => [n.id, this._cloneTable(n.routingTable)])
      );
      this.activeConvergence = {
        id: this.convSeq,
        reason,
        startTime: this.simTime,
        detectedAt: null,
        updatesExchangedAt: null,
        routesUpdatedAt: null,
        serviceRecoveredAt: null,
        lastChangeTime: this.simTime,
        totalExecMs: 0,
        anyTableChanged: false
      };
      this.lastRecoveryTimeline = {
        reason,
        protocol: this.protocol,
        failureOccurredAt: this.simTime,
        failureDetectedAt: null,
        updatesExchangedAt: null,
        routesUpdatedAt: null,
        serviceRecoveredAt: null,
        convergedAt: null
      };
    }

    _emitControlMessage(msg) {
      const edge = this.findEdge(msg.from, msg.to);
      if (!edge || !this.usable(edge)) return;

      // Coalesce rapid Distance Vector triggered-update bursts (RIP hold-off)
      if (msg.type === 'DV' && !msg.isPeriodic && !msg.fromCoalesceFlush) {
        const fromNode = this.nodes.find((n) => n.id === msg.from);
        if (fromNode) {
          const cooldown = 5;
          const lastSent = fromNode._lastDvTriggeredAt ?? -Infinity;
          const delta = this.simTime - lastSent;
          if (delta > 0 && delta < cooldown) {
            if (!fromNode._dvFlushPending) {
              fromNode._dvFlushPending = true;
              if (this.activeConvergence) this.inFlightTriggered += 1;
              this._schedule(lastSent + cooldown, 'ROUTING_UPDATE', {
                subtype: 'DV_TRIGGERED_FLUSH',
                routerId: fromNode.id,
                isTriggered: true
              });
            }
            return;
          }
          fromNode._lastDvTriggeredAt = this.simTime;
        }
      }

      const transitDelay = Math.max(0.5, edge.propagationDelay);
      const arriveAt = this.simTime + transitDelay;
      const msgBytes =
        msg.type === 'LSA'
          ? 24 + Object.keys(msg.lsa?.links || {}).length * 12
          : 16 + Object.keys(msg.vector || {}).length * 8;

      this.stats.controlMessages += 1;
      this.stats.controlBytes += msgBytes;
      if (msg.type === 'LSA') this.stats.lsaMessages += 1;
      if (msg.type === 'DV') this.stats.dvMessages += 1;

      const isTriggered = !msg.isPeriodic;
      if (isTriggered && this.activeConvergence) {
        this.inFlightTriggered += 1;
        if (this.activeConvergence.updatesExchangedAt === null) {
          this.activeConvergence.updatesExchangedAt = this.simTime;
        }
        if (this.lastRecoveryTimeline && this.lastRecoveryTimeline.updatesExchangedAt === null) {
          this.lastRecoveryTimeline.updatesExchangedAt = this.simTime;
        }
      }

      const visual = {
        id: ++this.controlSeq,
        type: msg.type,
        from: msg.from,
        to: msg.to,
        sentAt: this.simTime,
        arriveAt,
        isPeriodic: Boolean(msg.isPeriodic)
      };
      this.controlVisuals.push(visual);
      if (this.controlVisuals.length > 80) {
        this.controlVisuals.shift();
      }

      this._schedule(arriveAt, 'ROUTING_UPDATE', {
        subtype: msg.type,
        from: msg.from,
        to: msg.to,
        lsa: msg.lsa,
        vector: msg.vector,
        isPeriodic: Boolean(msg.isPeriodic),
        isTriggered
      });
    }

    /**
     * Verify whether every operational router's routing table matches the
     * steady-state expected routing table for the surviving topology.
     */
    isConvergedToSurvivingTopology() {
      const shadowNodes = this.nodes.map((n) => ({
        id: n.id,
        up: n.up,
        routingTable: {}
      }));
      Protocols.initializeProtocolState(
        shadowNodes,
        this.edges,
        (e) => this.cost(e),
        (e) => this.usable(e),
        this.protocol,
        false
      );

      for (const n of this.nodes) {
        if (!n.up) continue;
        const expected = shadowNodes.find((s) => s.id === n.id)?.routingTable || {};
        const actual = n.routingTable || {};
        for (const destNode of this.nodes) {
          const eEntry = expected[destNode.id];
          const aEntry = actual[destNode.id];
          if (!eEntry || !aEntry) return false;
          if (eEntry.status !== aEntry.status) return false;
          if (eEntry.status === 'ACTIVE') {
            if (eEntry.nextHop !== aEntry.nextHop) return false;
            if (eEntry.hopCount !== aEntry.hopCount) return false;
            if (Math.abs((eEntry.totalCost ?? 0) - (aEntry.totalCost ?? 0)) > 1e-4) {
              return false;
            }
          }
        }
      }
      return true;
    }

    _checkConvergenceComplete() {
      if (!this.activeConvergence || this.inFlightTriggered > 0) return;
      if (!this.isConvergedToSurvivingTopology()) return;

      if (this.preConvergenceTables) {
        for (const n of this.nodes) {
          const pre = this.preConvergenceTables.get(n.id);
          if (pre && n.routingTable) {
            RT.markTableChanges(pre, n.routingTable);
          }
        }
        this.preConvergenceTables = null;
      }

      const conv = this.activeConvergence;
      const convDuration = Math.max(0, conv.lastChangeTime - conv.startTime);
      const detectionTime =
        conv.detectedAt !== null ? Math.max(0, conv.detectedAt - conv.startTime) : 0;
      const propagationTime = Math.max(
        0,
        conv.lastChangeTime - (conv.detectedAt !== null ? conv.detectedAt : conv.startTime)
      );
      this.stats.lastConvergenceMs = convDuration;
      this.stats.lastAlgoExecMs = conv.totalExecMs;

      if (this.lastRecoveryTimeline) {
        this.lastRecoveryTimeline.convergedAt = conv.lastChangeTime;
        if (this.route.length && this.lastRecoveryTimeline.serviceRecoveredAt === null) {
          this.lastRecoveryTimeline.serviceRecoveredAt = conv.lastChangeTime;
        }
      }

      this.recoveryHistory.unshift({
        id: conv.id,
        reason: conv.reason,
        protocol: this.protocol,
        startTime: conv.startTime,
        detectedAt: conv.detectedAt,
        updatesExchangedAt: conv.updatesExchangedAt,
        routesUpdatedAt: conv.routesUpdatedAt,
        serviceRecoveredAt: this.lastRecoveryTimeline?.serviceRecoveredAt ?? null,
        convergedAt: conv.lastChangeTime,
        detectionTimeMs: detectionTime,
        propagationTimeMs: propagationTime,
        convergenceTimeMs: convDuration,
        algoExecMs: conv.totalExecMs
      });
      if (this.recoveryHistory.length > 50) this.recoveryHistory.length = 50;

      this._logEvent(
        'Converged (' +
          this._protocolLabel() +
          ') in ' +
          convDuration.toFixed(1) +
          ' ms sim time (algo CPU ' +
          conv.totalExecMs.toFixed(2) +
          ' ms)',
        'routing'
      );
      this.activeConvergence = null;
    }

    _refreshRouteState() {
      const before = this.route.join('>');
      this.route = this.computeActiveForwardingPath();
      const after = this.route.join('>');

      if (before !== after) {
        this._logEvent(
          this.route.length
            ? 'Route selected: ' + this.route.join(' → ')
            : 'No reachable route',
          'routing'
        );
        if (
          this.route.length &&
          this.activeConvergence &&
          this.lastRecoveryTimeline &&
          this.lastRecoveryTimeline.serviceRecoveredAt === null
        ) {
          this.lastRecoveryTimeline.serviceRecoveredAt = this.simTime;
        }
      }

      if (!this.route.length && this.outageStartTime === null) {
        this.outageStartTime = this.simTime;
      } else if (this.route.length && this.outageStartTime !== null) {
        this.stats.lastOutageMs = this.simTime - this.outageStartTime;
        this.outageStartTime = null;
        if (this.lastRecoveryTimeline) {
          this.lastRecoveryTimeline.serviceRecoveredAt = this.simTime;
        }
        this._logEvent(
          'Connectivity restored after ' + this.stats.lastOutageMs.toFixed(1) + ' ms outage',
          'routing'
        );
      }
    }

    /**
     * Update primary flow (FLOW-1) settings cleanly.
     */
    setPrimaryFlow(src, dst, rate, packetSize) {
      if (src !== undefined) this.src = src;
      if (dst !== undefined) this.dst = dst;
      if (rate !== undefined) this.rate = Math.max(0.5, Number(rate) || 5);
      if (packetSize !== undefined) this.packetSize = Math.max(64, Number(packetSize) || 512);
      const primary = this.flows[0];
      if (primary) {
        primary.src = this.src;
        primary.dst = this.dst;
        primary.rate = this.rate;
        primary.packetSize = this.packetSize;
      }
      this._refreshRouteState();
    }

    addFlow(flowCfg = {}) {
      const id = 'FLOW-' + ++this.flowSeq;
      const flow = {
        id,
        src: flowCfg.src || this.src,
        dst: flowCfg.dst || this.dst,
        rate: Math.max(0.5, Number(flowCfg.rate) || 5),
        packetSize: Math.max(64, Number(flowCfg.packetSize) || this.packetSize),
        enabled: true,
        scheduled: false
      };
      this.flows.push(flow);
      if (this.trafficActive) {
        flow.scheduled = true;
        this._schedule(this.simTime, 'PACKET_GENERATE', { flowId: flow.id });
      }
      this._logEvent(
        'Added traffic flow ' +
          flow.id +
          ' (' +
          flow.src +
          ' → ' +
          flow.dst +
          ', ' +
          flow.rate +
          ' pkt/s, ' +
          flow.packetSize +
          ' B)'
      );
      return flow;
    }

    removeFlow(flowId) {
      if (this.flows.length <= 1 || flowId === 'FLOW-1') return false;
      const before = this.flows.length;
      this.flows = this.flows.filter((f) => f.id !== flowId);
      if (this.flows.length !== before) {
        this._logEvent('Removed traffic flow ' + flowId);
        return true;
      }
      return false;
    }

    setShaper(config = {}) {
      const prevMode = this.shaper.mode;
      this.shaper.configure(config, this.simTime);
      // If switched to 'none', flush any packets currently waiting in shaper
      if (prevMode !== 'none' && this.shaper.mode === 'none' && this.shaper.waiting.length) {
        const { released } = this.shaper.release(this.simTime);
        for (const item of released) {
          item.packet.shaperDelay += item.shaperDelay;
          item.packet.status = 'IN_FLIGHT';
          this._schedule(this.simTime, 'PACKET_FORWARD', { packet: item.packet });
        }
      }
      this._logEvent(
        'Traffic shaper: ' +
          this.shaper.mode +
          (this.shaper.mode !== 'none'
            ? ' (cap ' + this.shaper.bucketCapacity + ' pkt, rate ' + this.shaper.rate + ' pkt/s)'
            : '')
      );
    }

    setCongestionThresholds(highPct, congestedPct) {
      this.highUtilThreshold = Math.max(10, Math.min(95, Number(highPct) || 70));
      this.congestedThreshold = Math.max(
        this.highUtilThreshold + 5,
        Math.min(100, Number(congestedPct) || 90)
      );
    }

    startTraffic() {
      this.trafficActive = true;
      this.running = true;
      this.paused = false;

      // Sync FLOW-1 with current primary properties
      if (this.flows[0]) {
        this.flows[0].src = this.src;
        this.flows[0].dst = this.dst;
        this.flows[0].rate = this.rate;
        this.flows[0].packetSize = this.packetSize;
      }

      for (const flow of this.flows) {
        if (flow.enabled && !flow.scheduled) {
          flow.scheduled = true;
          this._schedule(this.simTime, 'PACKET_GENERATE', { flowId: flow.id });
        }
      }

      for (const e of this.edges) {
        if (e.bgRate > 0) {
          this._ensureBgScheduled(e);
        }
      }

      if (this.protocol === 'distance-vector' && !this.periodicDvScheduled) {
        this.periodicDvScheduled = true;
        this._schedule(this.simTime + this.dvPeriodicIntervalMs, 'ROUTING_UPDATE', {
          subtype: 'DV_PERIODIC'
        });
      }

      if (!this.adaptiveMonitorScheduled) {
        this.adaptiveMonitorScheduled = true;
        this._schedule(this.simTime + this.adaptiveIntervalMs, 'CONGESTION_MONITOR', {});
      }

      this._logEvent('Transmission started (' + this.rate + ' pkt/s, ' + this.packetSize + ' B)');
    }

    _ensureBgScheduled(edge) {
      const k = key(edge.a, edge.b);
      if (this.bgScheduledEdges.has(k) || !this.trafficActive || edge.bgRate <= 0) return;
      this.bgScheduledEdges.add(k);
      this._schedule(this.simTime, 'BG_PACKET_GENERATE', { edgeKey: k });
    }

    pause() {
      this.running = false;
      this.paused = true;
      this._logEvent('Simulation paused at t=' + this.simTime.toFixed(1) + ' ms');
    }

    resume() {
      if (!this.trafficActive) {
        this.startTraffic();
        return;
      }
      this.running = true;
      this.paused = false;
      this._logEvent('Simulation resumed at t=' + this.simTime.toFixed(1) + ' ms');
    }

    setProtocol(protocol) {
      if (this.protocol === protocol) return;
      this.protocol = protocol;
      const res = Protocols.initializeProtocolState(
        this.nodes,
        this.edges,
        (e) => this.cost(e),
        (e) => this.usable(e),
        this.protocol,
        true
      );
      this.stats.lastAlgoExecMs = res.execMs;
      this.stats.totalAlgoExecMs += res.execMs;
      if (this.protocol === 'distance-vector' && this.trafficActive && !this.periodicDvScheduled) {
        this.periodicDvScheduled = true;
        this._schedule(this.simTime + this.dvPeriodicIntervalMs, 'ROUTING_UPDATE', {
          subtype: 'DV_PERIODIC'
        });
      }
      this._logEvent('Switched routing protocol to ' + this._protocolLabel(), 'routing');
      this._refreshRouteState();
    }

    setPolicy(policy) {
      if (this.policy === policy) return;
      this.policy = policy;
      this._triggerGlobalRecompute('Routing policy -> ' + policy);
      this._logEvent('Routing policy changed to ' + policy, 'routing');
    }

    _triggerGlobalRecompute(reason) {
      this._beginConvergence(reason);
      for (const e of this.edges) {
        e._lastAdaptiveUtil = this.getEdgeUtilization(e);
      }
      for (const n of this.nodes) {
        if (!n.up) continue;
        this.inFlightTriggered += 1;
        this._schedule(this.simTime, 'ROUTING_UPDATE', {
          subtype: 'LOCAL_RECOMPUTE',
          routerId: n.id,
          reason,
          isTriggered: true
        });
      }
      if (!this.running && !this.paused) this.flushControlEvents();
    }

    _drainEdgePackets(edge, reason) {
      for (const q of this.getEdgeQueues(edge)) {
        const drained = q.drainAll();
        for (const pkt of drained) {
          if (pkt.status === 'IN_FLIGHT') {
            this._dropPacket(pkt, reason);
          }
        }
      }
    }

    _drainNodePackets(nodeId, reason) {
      for (const e of this.edges) {
        if (e.a === nodeId || e.b === nodeId) {
          this._drainEdgePackets(e, reason);
        }
      }
    }

    toggleTargetFailure(targetValue) {
      if (!targetValue) return null;
      const isNode = targetValue.startsWith('n:');
      const id = targetValue.slice(2);

      if (isNode) {
        const node = this.nodes.find((n) => n.id === id);
        if (!node) return null;
        node.up = !node.up;

        if (!node.up) {
          this._drainNodePackets(id, 'ROUTER_DOWN');
          const downTable = RT.createDownTable(this.nodes);
          RT.markTableChanges(node.routingTable, downTable);
          node.routingTable = downTable;
          this._logEvent(
            'Router ' + id + ' failed (detection delay ' + this.failureDetectionDelay + ' ms)',
            'routing'
          );
          this._beginConvergence('Router ' + id + ' failure');

          const neighbors = this.edges
            .filter((e) => e.up && (e.a === id || e.b === id))
            .map((e) => (e.a === id ? e.b : e.a))
            .filter((nbrId) => this.nodes.find((n) => n.id === nbrId)?.up);

          for (const nbrId of neighbors) {
            this.inFlightTriggered += 1;
            this._schedule(this.simTime + this.failureDetectionDelay, 'FAILURE_DETECT', {
              routerId: nbrId,
              failedTarget: id,
              isTriggered: true
            });
          }
          if (neighbors.length === 0) {
            this._checkConvergenceComplete();
          }
        } else {
          this._logEvent('Router ' + id + ' restored', 'routing');
          this._beginConvergence('Router ' + id + ' restore');

          const neighbors = this.edges
            .filter((e) => e.up && (e.a === id || e.b === id))
            .map((e) => (e.a === id ? e.b : e.a))
            .filter((nbrId) => this.nodes.find((n) => n.id === nbrId)?.up);

          this.inFlightTriggered += 1;
          this._schedule(this.simTime, 'LINK_RESTORE', {
            routerId: id,
            syncTargets: neighbors,
            isTriggered: true
          });
          for (const nbrId of neighbors) {
            this.inFlightTriggered += 1;
            this._schedule(this.simTime, 'LINK_RESTORE', {
              routerId: nbrId,
              syncTargets: [id],
              isTriggered: true
            });
          }
        }

        this._refreshRouteState();
        return node;
      }

      const edge = this.edges.find((e) => key(e.a, e.b) === id);
      if (!edge) return null;
      edge.up = !edge.up;

      if (!edge.up) {
        this._drainEdgePackets(edge, 'LINK_DOWN');
        this._logEvent(
          'Link ' + edge.a + '–' + edge.b + ' failed (detection delay ' + this.failureDetectionDelay + ' ms)',
          'routing'
        );
        this._beginConvergence('Link ' + edge.a + '–' + edge.b + ' failure');

        const endpoints = [edge.a, edge.b].filter(
          (rid) => this.nodes.find((n) => n.id === rid)?.up
        );
        for (const rid of endpoints) {
          this.inFlightTriggered += 1;
          this._schedule(this.simTime + this.failureDetectionDelay, 'FAILURE_DETECT', {
            routerId: rid,
            failedTarget: edge.a + '–' + edge.b,
            isTriggered: true
          });
        }
        if (endpoints.length === 0) {
          this._checkConvergenceComplete();
        }
      } else {
        this._logEvent('Link ' + edge.a + '–' + edge.b + ' restored', 'routing');
        this._beginConvergence('Link ' + edge.a + '–' + edge.b + ' restore');

        const endpoints = [edge.a, edge.b].filter(
          (rid) => this.nodes.find((n) => n.id === rid)?.up
        );
        if (endpoints.length === 2) {
          this.inFlightTriggered += 2;
          this._schedule(this.simTime, 'LINK_RESTORE', {
            routerId: edge.a,
            syncTargets: [edge.b],
            isTriggered: true
          });
          this._schedule(this.simTime, 'LINK_RESTORE', {
            routerId: edge.b,
            syncTargets: [edge.a],
            isTriggered: true
          });
        } else {
          this._checkConvergenceComplete();
        }
      }

      this._refreshRouteState();
      return edge;
    }

    restoreAll() {
      const previouslyDownNodes = this.nodes.filter((n) => !n.up).map((n) => n.id);
      const previouslyDownEdges = this.edges.filter((e) => !e.up);
      const hadBg = this.edges.some((e) => e.bgRate > 0);

      this.nodes.forEach((n) => (n.up = true));
      this.edges.forEach((e) => {
        e.up = true;
        e.bgRate = 0;
        e.bg = 0;
      });
      this._logEvent('All network components restored', 'routing');

      if (!previouslyDownNodes.length && !previouslyDownEdges.length && !hadBg) {
        return;
      }

      this._beginConvergence('Restore all components');
      const notifySet = new Set(previouslyDownNodes);
      for (const e of previouslyDownEdges) {
        notifySet.add(e.a);
        notifySet.add(e.b);
      }
      if (hadBg) {
        for (const n of this.nodes) notifySet.add(n.id);
      }

      for (const rid of notifySet) {
        const syncTargets = this.edges
          .filter((e) => e.up && (e.a === rid || e.b === rid))
          .map((e) => (e.a === rid ? e.b : e.a));
        this.inFlightTriggered += 1;
        this._schedule(this.simTime, 'LINK_RESTORE', {
          routerId: rid,
          syncTargets,
          isTriggered: true
        });
      }
      this._refreshRouteState();
    }

    setEdgeBackgroundRate(edgeKey, bgRate) {
      const e = this.edges.find((edge) => key(edge.a, edge.b) === edgeKey);
      if (!e) return null;
      e.bgRate = Math.max(0, Number(bgRate) || 0);
      e.bg = e.bgRate;
      if (e.bgRate > 0 && this.trafficActive) {
        this._ensureBgScheduled(e);
      }
      this._logEvent('Background rate ' + e.a + '–' + e.b + ': ' + e.bgRate + ' pkt/s', 'routing');

      if (this.policy === 'adaptive') {
        this._beginConvergence('Background load change on ' + e.a + '–' + e.b);
        const endpoints = [e.a, e.b].filter((rid) => this.nodes.find((n) => n.id === rid)?.up);
        for (const rid of endpoints) {
          this.inFlightTriggered += 1;
          this._schedule(this.simTime, 'ROUTING_UPDATE', {
            subtype: 'LOCAL_RECOMPUTE',
            routerId: rid,
            reason: 'congestion-change',
            isTriggered: true
          });
        }
        if (endpoints.length === 0) this._checkConvergenceComplete();
        if (!this.running && !this.paused) this.flushControlEvents();
      }
      return e;
    }

    toggleCongestion(edgeKey) {
      const e = this.edges.find((edge) => key(edge.a, edge.b) === edgeKey);
      if (!e) return null;
      const targetRate = e.bgRate > 0 ? 0 : Math.max(10, Math.ceil(this.getLinkPacketRateCapacity(e) * 1.1));
      return this.setEdgeBackgroundRate(edgeKey, targetRate);
    }

    addNode(id) {
      const node = {
        id,
        x: 100 + ((this.nodes.length * 137) % 600),
        y: 65 + ((this.nodes.length * 73) % 270),
        up: true,
        routingTable: {}
      };
      this.nodes.push(node);
      const res = Protocols.initializeProtocolState(
        this.nodes,
        this.edges,
        (e) => this.cost(e),
        (e) => this.usable(e),
        this.protocol,
        true
      );
      this.stats.lastAlgoExecMs = res.execMs;
      this.stats.totalAlgoExecMs += res.execMs;
      this._logEvent('Added router ' + id, 'routing');
      this._refreshRouteState();
      return node;
    }

    removeNode(id) {
      this._drainNodePackets(id, 'ROUTER_DOWN');
      this.nodes = this.nodes.filter((n) => n.id !== id);
      const removed = this.edges.filter((e) => e.a === id || e.b === id);
      for (const e of removed) {
        this.interfaceQueues.delete(e.a + '->' + e.b);
        this.interfaceQueues.delete(e.b + '->' + e.a);
      }
      this.edges = this.edges.filter((e) => e.a !== id && e.b !== id);
      const res = Protocols.initializeProtocolState(
        this.nodes,
        this.edges,
        (e) => this.cost(e),
        (e) => this.usable(e),
        this.protocol,
        true
      );
      this.stats.lastAlgoExecMs = res.execMs;
      this.stats.totalAlgoExecMs += res.execMs;
      this._logEvent('Removed router ' + id, 'routing');
      this._refreshRouteState();
    }

    /**
     * Suggest the next available router ID (e.g. R7, R8, ...).
     */
    suggestNextRouterId() {
      let idx = this.nodes.length + 1;
      while (this.nodes.some((n) => n.id === 'R' + idx)) {
        idx++;
      }
      return 'R' + idx;
    }

    /**
     * Insert a new router directly in between two connected routers `a` and `b`.
     * Replaces link (a, b) with (a, newId) and (newId, b) at the midpoint position.
     */
    insertRouterBetween(a, b, newId) {
      const nodeA = this.nodes.find((n) => n.id === a);
      const nodeB = this.nodes.find((n) => n.id === b);
      const oldEdge = this.findEdge(a, b);
      if (!nodeA || !nodeB || !oldEdge) return null;
      if (
        !newId ||
        !/^[A-Za-z0-9_-]{1,12}$/.test(newId) ||
        this.nodes.some((n) => n.id === newId) ||
        this.nodes.length >= 16
      ) {
        return null;
      }

      const oldConfig = {
        bandwidthMbps: oldEdge.bandwidthMbps,
        propagationDelay: oldEdge.propagationDelay,
        routingCost: oldEdge.routingCost,
        queueCapacity: oldEdge.queueCapacity,
        bgRate: oldEdge.bgRate,
        up: oldEdge.up
      };

      // Drain any packets currently in flight/queued on the split link
      this._drainEdgePackets(oldEdge, 'LINK_DOWN');
      this.interfaceQueues.delete(oldEdge.a + '->' + oldEdge.b);
      this.interfaceQueues.delete(oldEdge.b + '->' + oldEdge.a);
      const k = key(a, b);
      this.edges = this.edges.filter((e) => key(e.a, e.b) !== k);

      const midX = Math.max(45, Math.min(755, Math.round((nodeA.x + nodeB.x) / 2)));
      const midY = Math.max(40, Math.min(360, Math.round((nodeA.y + nodeB.y) / 2)));
      const newNode = {
        id: newId,
        x: midX,
        y: midY,
        up: true,
        routingTable: {}
      };
      this.nodes.push(newNode);

      const splitProp = Math.max(1, Number((oldConfig.propagationDelay / 2).toFixed(1)));
      const splitCost = Math.max(1, Math.round(oldConfig.routingCost / 2));

      const e1 = this._makeEdge(a, newId, {
        bandwidthMbps: oldConfig.bandwidthMbps,
        propagationDelay: splitProp,
        routingCost: splitCost,
        queueCapacity: oldConfig.queueCapacity,
        bgRate: 0,
        up: oldConfig.up
      });
      const e2 = this._makeEdge(newId, b, {
        bandwidthMbps: oldConfig.bandwidthMbps,
        propagationDelay: splitProp,
        routingCost: splitCost,
        queueCapacity: oldConfig.queueCapacity,
        bgRate: 0,
        up: oldConfig.up
      });
      this.edges.push(e1, e2);
      this._ensureEdgeQueues(e1);
      this._ensureEdgeQueues(e2);

      const res = Protocols.initializeProtocolState(
        this.nodes,
        this.edges,
        (e) => this.cost(e),
        (e) => this.usable(e),
        this.protocol,
        true
      );
      this.stats.lastAlgoExecMs = res.execMs;
      this.stats.totalAlgoExecMs += res.execMs;
      this._logEvent('Inserted router ' + newId + ' between ' + a + ' and ' + b, 'routing');
      this._refreshRouteState();
      return { node: newNode, edges: [e1, e2] };
    }

    upsertEdge(a, b, optsOrCost, legacyCap) {
      const k = key(a, b);
      const existing = this.findEdge(a, b);
      const opts =
        typeof optsOrCost === 'object' && optsOrCost !== null
          ? optsOrCost
          : {
              routingCost: optsOrCost,
              propagationDelay: optsOrCost,
              queueCapacity: legacyCap !== undefined ? legacyCap : existing?.queueCapacity ?? 10,
              bandwidthMbps: existing?.bandwidthMbps ?? 0.1,
              bgRate: existing?.bgRate ?? 0
            };

      let edge;
      if (existing) {
        existing.routingCost = Math.max(1, Number(opts.routingCost ?? existing.routingCost));
        existing.w = existing.routingCost;
        existing.propagationDelay = Math.max(
          0.1,
          Number(opts.propagationDelay ?? existing.propagationDelay)
        );
        existing.bandwidthMbps = Math.max(
          0.01,
          Number(opts.bandwidthMbps ?? existing.bandwidthMbps)
        );
        existing.queueCapacity = Math.max(
          1,
          Math.floor(opts.queueCapacity ?? existing.queueCapacity)
        );
        existing.cap = existing.queueCapacity;
        if (opts.bgRate !== undefined) {
          existing.bgRate = Math.max(0, Number(opts.bgRate));
          existing.bg = existing.bgRate;
        }
        existing.up = true;
        this._ensureEdgeQueues(existing);
        edge = existing;
      } else {
        edge = this._makeEdge(a, b, opts);
        this.edges.push(edge);
        this._ensureEdgeQueues(edge);
      }

      if (edge.bgRate > 0 && this.trafficActive) {
        this._ensureBgScheduled(edge);
      }

      this._beginConvergence('Link configured ' + a + '–' + b);
      for (const rid of [a, b]) {
        if (this.nodes.find((n) => n.id === rid)?.up) {
          this.inFlightTriggered += 1;
          this._schedule(this.simTime, 'LINK_RESTORE', {
            routerId: rid,
            syncTargets: [rid === a ? b : a],
            isTriggered: true
          });
        }
      }
      if (!this.running && !this.paused) this.flushControlEvents();
      this._logEvent(
        'Link configured ' +
          a +
          '–' +
          b +
          ' (' +
          edge.bandwidthMbps +
          ' Mbps, prop ' +
          edge.propagationDelay +
          ' ms, cost ' +
          edge.routingCost +
          ', queue ' +
          edge.queueCapacity +
          ' pkt)',
        'routing'
      );
      this._refreshRouteState();
      return edge;
    }

    removeEdge(a, b) {
      const existing = this.findEdge(a, b);
      if (existing) {
        this._drainEdgePackets(existing, 'LINK_DOWN');
        this.interfaceQueues.delete(existing.a + '->' + existing.b);
        this.interfaceQueues.delete(existing.b + '->' + existing.a);
      }
      const k = key(a, b);
      this.edges = this.edges.filter((e) => key(e.a, e.b) !== k);
      this._beginConvergence('Link removed ' + a + '–' + b);
      for (const rid of [a, b]) {
        if (this.nodes.find((n) => n.id === rid)?.up) {
          this.inFlightTriggered += 1;
          this._schedule(this.simTime, 'FAILURE_DETECT', {
            routerId: rid,
            failedTarget: a + '–' + b,
            isTriggered: true
          });
        }
      }
      if (!this.running && !this.paused) this.flushControlEvents();
      this._logEvent('Link removed ' + a + '–' + b, 'routing');
      this._refreshRouteState();
    }

    /**
     * Load the predefined educational congestion scenario (does not auto-start).
     */
    loadCongestionDemo(options = {}) {
      this.reset({
        protocol: options.protocol || this.protocol || 'link-state',
        policy: options.policy || 'latency',
        src: 'R1',
        dst: 'R6',
        rate: 6,
        packetSize: 1000,
        shaperMode: options.shaperMode || 'none',
        shaperBucketCapacity: options.shaperBucketCapacity || 8,
        shaperRate: options.shaperRate || 11,
        shaperQueueCapacity: options.shaperQueueCapacity || 16
      });

      this.scenarioName = 'Congestion Demo';

      // Top path R1-R2-R3-R6: low routing cost (10 each = 30), 0.1 Mbps (~12.5 pkt/s @ 1000B), small buffer (6 pkt)
      // Bottom path R1-R4-R5-R6: higher routing cost (15 each = 45), higher bandwidth (0.25 Mbps), larger buffer (12 pkt)
      const updates = [
        ['R1', 'R2', { bandwidthMbps: 0.1, propagationDelay: 10, routingCost: 10, queueCapacity: 6 }],
        ['R2', 'R3', { bandwidthMbps: 0.1, propagationDelay: 10, routingCost: 10, queueCapacity: 6 }],
        ['R3', 'R6', { bandwidthMbps: 0.1, propagationDelay: 10, routingCost: 10, queueCapacity: 6 }],
        ['R1', 'R4', { bandwidthMbps: 0.25, propagationDelay: 15, routingCost: 15, queueCapacity: 12 }],
        ['R4', 'R5', { bandwidthMbps: 0.25, propagationDelay: 15, routingCost: 15, queueCapacity: 12 }],
        ['R5', 'R6', { bandwidthMbps: 0.25, propagationDelay: 15, routingCost: 15, queueCapacity: 12 }]
      ];
      for (const [a, b, cfg] of updates) {
        const edge = this.findEdge(a, b);
        if (edge) {
          Object.assign(edge, cfg, { w: cfg.routingCost, cap: cfg.queueCapacity });
          this._ensureEdgeQueues(edge);
        }
      }

      // Stage 1: t=0..2000 ms -> 6 pkt/s (normal operation)
      // Stage 2: t=2000 ms -> 24 pkt/s (queues fill, queueing delay rises, buffer overflows occur)
      this.trafficStages = [
        {
          time: 2000,
          rate: 24,
          note: 'Traffic burst increased from 6 to 24 pkt/s (exceeds 0.1 Mbps bottleneck)'
        }
      ];
      for (const st of this.trafficStages) {
        this._schedule(st.time, 'TRAFFIC_STAGE', st);
      }

      Protocols.initializeProtocolState(
        this.nodes,
        this.edges,
        (e) => this.cost(e),
        (e) => this.usable(e),
        this.protocol,
        false
      );
      this.route = this.computeActiveForwardingPath();
      this._logEvent(
        'Loaded Congestion Demo: 6 pkt/s baseline on R1→R2→R3→R6 (0.1 Mbps, Q=6), ramping to 24 pkt/s at t=2000 ms'
      );
    }

    /**
     * Advance simulation by at most one event (Single-Step control).
     */
    stepOnce() {
      if (!this.queue.size) {
        if (!this.trafficActive) {
          this.trafficActive = true;
          this.paused = true;
          this.running = false;
          for (const flow of this.flows) {
            if (flow.enabled && !flow.scheduled) {
              flow.scheduled = true;
              this._schedule(this.simTime, 'PACKET_GENERATE', { flowId: flow.id });
            }
          }
        } else {
          return null;
        }
      }
      const evt = this.queue.pop();
      if (!evt) return null;
      this.simTime = evt.time;
      this._processEvent(evt);
      this._pruneVisuals();
      return evt;
    }

    /**
     * Advance simulation clock up to `targetTime`, processing all events <= targetTime.
     */
    advanceTo(targetTime, maxEvents = 40000) {
      let processed = 0;

      while (this.queue.size && processed < maxEvents) {
        const next = this.queue.peek();
        if (next.time > targetTime) break;
        this.queue.pop();
        this.simTime = next.time;
        this._processEvent(next);
        processed++;
      }

      if (processed < maxEvents && targetTime > this.simTime) {
        this.simTime = targetTime;
      }
      this._pruneVisuals();
      return processed;
    }

    flushControlEvents(maxEvents = 5000) {
      let count = 0;
      while (this.queue.size && count < maxEvents) {
        const next = this.queue.peek();
        if (
          next.type !== 'FAILURE_DETECT' &&
          next.type !== 'LINK_RESTORE' &&
          !(next.type === 'ROUTING_UPDATE' && next.payload.subtype !== 'DV_PERIODIC')
        ) {
          break;
        }
        this.queue.pop();
        this.simTime = next.time;
        this._processEvent(next);
        count++;
      }
      this._pruneVisuals();
      return count;
    }

    _pruneVisuals() {
      this.controlVisuals = this.controlVisuals.filter(
        (v) => this.simTime <= v.arriveAt + 220
      );
    }

    _enqueueOrTransmitOnInterface(pkt, curNode, nextNode, edge) {
      const q = this.getQueue(curNode.id, nextNode.id);
      if (!q) {
        this._dropPacket(pkt, 'LINK_DOWN');
        return;
      }

      const txDelay = this.calcTransmissionDelay(pkt.size, edge.bandwidthMbps);
      const propDelay = edge.propagationDelay;

      if (q.isBusy) {
        const res = q.enqueue(pkt, this.simTime);
        if (!res.accepted) {
          if (!pkt.isBackground) {
            this.stats.bufferOverflows += 1;
          }
          this._dropPacket(pkt, 'BUFFER_OVERFLOW');
          return;
        }
        pkt.status = pkt.isBackground ? 'BG_QUEUED' : 'IN_FLIGHT';
        pkt.queuedAtInterface = q.id;
        pkt.inFlight = null;
        return;
      }

      // Interface is idle: begin serialization immediately (0 queueing delay)
      q.beginTransmit(pkt, this.simTime, txDelay, true);
      this._startPacketHopTransit(pkt, curNode.id, nextNode.id, q, txDelay, propDelay);
    }

    _startPacketHopTransit(pkt, fromId, toId, queueObj, txDelay, propDelay) {
      pkt.ttl -= 1;
      pkt.txDelay += txDelay;
      pkt.propDelay += propDelay;
      pkt.queuedAtInterface = null;

      const txEnd = this.simTime + txDelay;
      const arriveAt = txEnd + propDelay;

      pkt.inFlight = {
        from: fromId,
        to: toId,
        departAt: this.simTime,
        arriveAt
      };

      this._schedule(txEnd, 'INTERFACE_TX_DONE', {
        queueId: queueObj.id,
        from: fromId,
        to: toId
      });

      this._schedule(arriveAt, 'PACKET_ARRIVE', {
        packet: pkt,
        from: fromId,
        to: toId
      });
    }

    _processEvent(evt) {
      const p = evt.payload || {};

      switch (evt.type) {
        case 'TRAFFIC_STAGE': {
          if (p.rate !== undefined) {
            this.setPrimaryFlow(this.src, this.dst, p.rate, p.packetSize);
          }
          if (p.note) {
            this._logEvent(p.note);
          }
          break;
        }

        case 'PACKET_GENERATE': {
          const flow = this.flows.find((f) => f.id === p.flowId) || this.flows[0];
          if (!flow) return;
          flow.scheduled = false;
          if (!this.trafficActive || !flow.enabled) return;

          const pkt = {
            id: 'PKT-' + String(++this.packetSeq).padStart(4, '0'),
            flowId: flow.id,
            isBackground: false,
            source: flow.src,
            destination: flow.dst,
            size: flow.packetSize,
            ttl: this.defaultTtl,
            createdAt: this.simTime,
            path: [flow.src],
            currentRouter: flow.src,
            status: 'IN_FLIGHT',
            dropReason: null,
            deliveredAt: null,
            delay: 0,
            queueingDelay: 0,
            txDelay: 0,
            propDelay: 0,
            shaperDelay: 0,
            queuedAtInterface: null,
            inFlight: null
          };

          this.packets.unshift(pkt);
          if (this.packets.length > 200) this.packets.length = 200;
          this.stats.sent += 1;

          flow.scheduled = true;
          this._schedule(this.simTime + 1000 / Math.max(0.5, flow.rate), 'PACKET_GENERATE', {
            flowId: flow.id
          });

          const srcNode = this.nodes.find((n) => n.id === flow.src);
          if (!srcNode || !srcNode.up) {
            this._dropPacket(pkt, 'ROUTER_DOWN');
            return;
          }

          // Pass primary flow through traffic shaper (or bypass if disabled)
          const shaperRes =
            flow.id === 'FLOW-1'
              ? this.shaper.submit(pkt, this.simTime)
              : { action: 'FORWARD_NOW', shaperDelay: 0 };

          if (shaperRes.action === 'DROP') {
            this.stats.shaperDrops += 1;
            this._dropPacket(pkt, shaperRes.reason);
            return;
          }

          this.inFlightPackets.set(pkt.id, pkt);

          if (shaperRes.action === 'QUEUED') {
            pkt.status = 'SHAPED';
            if (shaperRes.scheduleAt !== null) {
              this._schedule(shaperRes.scheduleAt, 'SHAPER_RELEASE', {});
            }
          } else {
            this._schedule(this.simTime, 'PACKET_FORWARD', { packet: pkt });
          }
          break;
        }

        case 'SHAPER_RELEASE': {
          const { released, nextScheduleAt } = this.shaper.release(this.simTime);
          for (const item of released) {
            const pkt = item.packet;
            if (!pkt || pkt.status === 'DROPPED') continue;
            pkt.shaperDelay += item.shaperDelay;
            pkt.status = 'IN_FLIGHT';
            this._schedule(this.simTime, 'PACKET_FORWARD', { packet: pkt });
          }
          if (nextScheduleAt !== null && this.trafficActive) {
            this._schedule(nextScheduleAt, 'SHAPER_RELEASE', {});
          }
          break;
        }

        case 'BG_PACKET_GENERATE': {
          const edge = this.edges.find((e) => key(e.a, e.b) === p.edgeKey);
          this.bgScheduledEdges.delete(p.edgeKey);
          if (!this.trafficActive || !edge || edge.bgRate <= 0) return;

          const nextDelay = 1000 / Math.max(0.5, edge.bgRate);
          this.bgScheduledEdges.add(p.edgeKey);
          this._schedule(this.simTime + nextDelay, 'BG_PACKET_GENERATE', {
            edgeKey: p.edgeKey
          });

          if (!this.usable(edge)) return;

          // Inject 1-hop background packet on both directions of the congested link
          for (const [fromId, toId] of [
            [edge.a, edge.b],
            [edge.b, edge.a]
          ]) {
            const fromNode = this.nodes.find((n) => n.id === fromId);
            const toNode = this.nodes.find((n) => n.id === toId);
            if (!fromNode || !toNode || !fromNode.up || !toNode.up) continue;

            const bgPkt = {
              id: 'BG-' + String(++this.bgPacketSeq).padStart(4, '0'),
              flowId: 'BG-' + p.edgeKey,
              isBackground: true,
              source: fromId,
              destination: toId,
              size: this.packetSize,
              ttl: 2,
              createdAt: this.simTime,
              path: [fromId],
              currentRouter: fromId,
              status: 'IN_FLIGHT',
              dropReason: null,
              deliveredAt: null,
              delay: 0,
              queueingDelay: 0,
              txDelay: 0,
              propDelay: 0,
              shaperDelay: 0,
              queuedAtInterface: null,
              inFlight: null
            };
            this.bgStats.sent += 1;
            this.bgStats.inFlight.set(bgPkt.id, bgPkt);
            this._enqueueOrTransmitOnInterface(bgPkt, fromNode, toNode, edge);
          }
          break;
        }

        case 'PACKET_FORWARD': {
          const pkt = p.packet;
          if (!pkt || (pkt.status !== 'IN_FLIGHT' && pkt.status !== 'SHAPED')) return;
          pkt.status = 'IN_FLIGHT';

          const curNode = this.nodes.find((n) => n.id === pkt.currentRouter);
          if (!curNode || !curNode.up) {
            this._dropPacket(pkt, 'ROUTER_DOWN');
            return;
          }

          if (pkt.currentRouter === pkt.destination) {
            this._schedule(this.simTime, 'PACKET_DELIVER', { packet: pkt });
            return;
          }

          if (pkt.ttl <= 0) {
            this._dropPacket(pkt, 'TTL_EXPIRED');
            return;
          }

          const entry = curNode.routingTable?.[pkt.destination];
          if (!entry || entry.status !== 'ACTIVE' || !entry.nextHop) {
            this._dropPacket(pkt, 'NO_ROUTE');
            return;
          }

          const nextNode = this.nodes.find((n) => n.id === entry.nextHop);
          const edge = this.findEdge(curNode.id, entry.nextHop);
          if (!nextNode || !nextNode.up) {
            this._dropPacket(pkt, 'ROUTER_DOWN');
            return;
          }
          if (!edge || !edge.up) {
            this._dropPacket(pkt, 'LINK_DOWN');
            return;
          }

          this._enqueueOrTransmitOnInterface(pkt, curNode, nextNode, edge);
          break;
        }

        case 'INTERFACE_TX_DONE': {
          const q = this.interfaceQueues.get(p.queueId);
          if (!q) return;
          q.finishTransmit();

          const edge = this.findEdge(p.from, p.to);
          const fromNode = this.nodes.find((n) => n.id === p.from);
          const toNode = this.nodes.find((n) => n.id === p.to);

          if (!edge || !edge.up || !fromNode || !fromNode.up || !toNode || !toNode.up) {
            const drained = q.drainAll();
            const reason = !edge || !edge.up ? 'LINK_DOWN' : 'ROUTER_DOWN';
            for (const dp of drained) this._dropPacket(dp, reason);
            return;
          }

          const nextItem = q.dequeue(this.simTime);
          if (!nextItem) return;

          const nextPkt = nextItem.packet;
          if (nextPkt.status === 'DROPPED') {
            // Skip dropped packet and trigger next immediately if any
            if (q.waiting.length) {
              this._schedule(this.simTime, 'INTERFACE_TX_DONE', p);
            }
            return;
          }

          nextPkt.queueingDelay += nextItem.queueingDelay;
          nextPkt.status = 'IN_FLIGHT';
          const txDelay = this.calcTransmissionDelay(nextPkt.size, edge.bandwidthMbps);
          const propDelay = edge.propagationDelay;
          q.beginTransmit(nextPkt, this.simTime, txDelay, false);
          this._startPacketHopTransit(nextPkt, p.from, p.to, q, txDelay, propDelay);
          break;
        }

        case 'PACKET_ARRIVE': {
          const pkt = p.packet;
          if (!pkt || pkt.status !== 'IN_FLIGHT') return;
          pkt.inFlight = null;

          const toNode = this.nodes.find((n) => n.id === p.to);
          const edge = this.findEdge(p.from, p.to);
          if (!toNode || !toNode.up) {
            this._dropPacket(pkt, 'ROUTER_DOWN');
            return;
          }
          if (!edge || !edge.up) {
            this._dropPacket(pkt, 'LINK_DOWN');
            return;
          }

          pkt.path.push(p.to);
          pkt.currentRouter = p.to;

          if (p.to === pkt.destination) {
            this._schedule(this.simTime, 'PACKET_DELIVER', { packet: pkt });
          } else {
            this._schedule(this.simTime, 'PACKET_FORWARD', { packet: pkt });
          }
          break;
        }

        case 'PACKET_DELIVER': {
          const pkt = p.packet;
          if (!pkt || pkt.status !== 'IN_FLIGHT') return;
          pkt.status = 'DELIVERED';
          pkt.deliveredAt = this.simTime;
          pkt.delay = this.simTime - pkt.createdAt;
          pkt.inFlight = null;

          if (pkt.isBackground) {
            this.bgStats.inFlight.delete(pkt.id);
            this.bgStats.delivered += 1;
            return;
          }

          this.inFlightPackets.delete(pkt.id);
          this.stats.delivered += 1;
          this.stats.totalDelay += pkt.delay;
          this.stats.totalQueueingDelay += pkt.queueingDelay;
          this.stats.totalTxDelay += pkt.txDelay;
          this.stats.totalPropDelay += pkt.propDelay;
          this.stats.totalShaperDelay += pkt.shaperDelay;
          this.stats.deliveredBytes += pkt.size;

          const bucket = Math.floor(this.simTime / 1000);
          this.throughputBuckets.set(bucket, (this.throughputBuckets.get(bucket) || 0) + 1);
          this.throughputByteBuckets.set(
            bucket,
            (this.throughputByteBuckets.get(bucket) || 0) + pkt.size
          );
          break;
        }

        case 'CONGESTION_MONITOR': {
          this.adaptiveMonitorScheduled = false;
          if (!this.trafficActive) return;

          let significantChange = false;
          const changedEdges = new Set();

          for (const e of this.edges) {
            for (const q of this.getEdgeQueues(e)) {
              q.updateSmoothedUtilization(0.35);
            }
            if (this.usable(e)) {
              const curUtil = Math.max(...this.getEdgeQueues(e).map((q) => q.smoothedUtilization));
              if (Math.abs(curUtil - (e._lastAdaptiveUtil || 0)) >= this.adaptiveThreshold) {
                significantChange = true;
                changedEdges.add(e);
              }
            }
          }

          if (
            this.policy === 'adaptive' &&
            significantChange &&
            !this.activeConvergence &&
            this.inFlightTriggered === 0
          ) {
            this._beginConvergence('Adaptive congestion threshold update');
            const endpoints = new Set();
            for (const e of changedEdges) {
              e._lastAdaptiveUtil = Math.max(
                ...this.getEdgeQueues(e).map((q) => q.smoothedUtilization)
              );
              endpoints.add(e.a);
              endpoints.add(e.b);
            }
            for (const rid of endpoints) {
              const node = this.nodes.find((n) => n.id === rid);
              if (!node || !node.up) continue;
              this.inFlightTriggered += 1;
              this._schedule(this.simTime, 'ROUTING_UPDATE', {
                subtype: 'LOCAL_RECOMPUTE',
                routerId: rid,
                reason: 'adaptive-congestion',
                isTriggered: true
              });
            }
          }

          this.adaptiveMonitorScheduled = true;
          this._schedule(this.simTime + this.adaptiveIntervalMs, 'CONGESTION_MONITOR', {});
          break;
        }

        case 'FAILURE_DETECT': {
          if (p.isTriggered) this.inFlightTriggered = Math.max(0, this.inFlightTriggered - 1);
          if (this.activeConvergence && this.activeConvergence.detectedAt === null) {
            this.activeConvergence.detectedAt = this.simTime;
          }
          if (this.lastRecoveryTimeline && this.lastRecoveryTimeline.failureDetectedAt === null) {
            this.lastRecoveryTimeline.failureDetectedAt = this.simTime;
          }
          const res = Protocols.handleLocalChange(
            p.routerId,
            this.nodes,
            this.edges,
            (e) => this.cost(e),
            (e) => this.usable(e),
            this.protocol,
            (msg) => this._emitControlMessage(msg),
            { reason: 'failure-detect' }
          );
          this._recordProtocolResult(p.routerId, 'FAILURE_DETECT (' + p.failedTarget + ')', res);
          this._refreshRouteState();
          this._checkConvergenceComplete();
          break;
        }

        case 'LINK_RESTORE': {
          if (p.isTriggered) this.inFlightTriggered = Math.max(0, this.inFlightTriggered - 1);
          const res = Protocols.handleLocalChange(
            p.routerId,
            this.nodes,
            this.edges,
            (e) => this.cost(e),
            (e) => this.usable(e),
            this.protocol,
            (msg) => this._emitControlMessage(msg),
            { reason: 'restore', syncTargets: p.syncTargets || [], forceSend: true }
          );
          this._recordProtocolResult(p.routerId, 'LINK_RESTORE', res);
          this._refreshRouteState();
          this._checkConvergenceComplete();
          break;
        }

        case 'ROUTING_UPDATE': {
          if (p.subtype === 'DV_PERIODIC') {
            this.periodicDvScheduled = false;
            if (this.protocol === 'distance-vector' && this.trafficActive) {
              for (const n of this.nodes) {
                if (n.up) {
                  Protocols.sendPeriodicDv(
                    n.id,
                    this.nodes,
                    this.edges,
                    (e) => this.cost(e),
                    (e) => this.usable(e),
                    (msg) => this._emitControlMessage(msg)
                  );
                }
              }
              this.periodicDvScheduled = true;
              this._schedule(this.simTime + this.dvPeriodicIntervalMs, 'ROUTING_UPDATE', {
                subtype: 'DV_PERIODIC'
              });
            }
            return;
          }

          if (p.isTriggered) {
            this.inFlightTriggered = Math.max(0, this.inFlightTriggered - 1);
          }

          if (p.subtype === 'DV_TRIGGERED_FLUSH') {
            const router = this.nodes.find((n) => n.id === p.routerId);
            if (router && router.up && router.dvState) {
              router._dvFlushPending = false;
              router._lastDvTriggeredAt = this.simTime;
              for (const nbrId of Object.keys(router.dvState.localNeighbors)) {
                const edge = this.findEdge(router.id, nbrId);
                if (!edge || !this.usable(edge)) continue;
                this._emitControlMessage({
                  type: 'DV',
                  from: router.id,
                  to: nbrId,
                  vector: Protocols.buildDvAdvertisement(router, nbrId),
                  linkCost: this.cost(edge),
                  isPeriodic: false,
                  fromCoalesceFlush: true
                });
              }
            } else if (router) {
              router._dvFlushPending = false;
            }
            this._checkConvergenceComplete();
            return;
          }

          if (p.subtype === 'LOCAL_RECOMPUTE') {
            const res = Protocols.handleLocalChange(
              p.routerId,
              this.nodes,
              this.edges,
              (e) => this.cost(e),
              (e) => this.usable(e),
              this.protocol,
              (msg) => this._emitControlMessage(msg),
              { reason: p.reason || 'recompute' }
            );
            this._recordProtocolResult(p.routerId, 'LOCAL_RECOMPUTE', res);
            this._refreshRouteState();
            this._checkConvergenceComplete();
            return;
          }

          if (p.subtype === 'LSA') {
            const res = Protocols.receiveLsa(
              p.to,
              p.from,
              p.lsa,
              this.nodes,
              this.edges,
              (e) => this.cost(e),
              (e) => this.usable(e),
              (msg) => this._emitControlMessage(msg)
            );
            if (res.accepted) {
              this._recordProtocolResult(
                p.to,
                'LSA ' + p.lsa.originId + '#' + p.lsa.seq + ' from ' + p.from,
                res
              );
              this._refreshRouteState();
            }
            this._checkConvergenceComplete();
            return;
          }

          if (p.subtype === 'DV') {
            const res = Protocols.receiveDv(
              p.to,
              p.from,
              p.vector,
              this.nodes,
              this.edges,
              (e) => this.cost(e),
              (e) => this.usable(e),
              (msg) => this._emitControlMessage(msg)
            );
            if (res.updated || res.changedEntries > 0) {
              this._recordProtocolResult(
                p.to,
                (p.isPeriodic ? 'Periodic DV' : 'Triggered DV') + ' from ' + p.from,
                res
              );
              this._refreshRouteState();
            }
            this._checkConvergenceComplete();
          }
          break;
        }
      }
    }

    _recordProtocolResult(routerId, label, res) {
      if (!res) return;
      this.stats.totalAlgoExecMs += res.execMs || 0;
      if (this.activeConvergence) {
        this.activeConvergence.totalExecMs += res.execMs || 0;
        if (res.changedEntries > 0) {
          this.activeConvergence.lastChangeTime = this.simTime;
          this.activeConvergence.routesUpdatedAt = this.simTime;
          this.activeConvergence.anyTableChanged = true;
          if (this.lastRecoveryTimeline) {
            this.lastRecoveryTimeline.routesUpdatedAt = this.simTime;
          }
        }
      }
      if (res.changedEntries > 0) {
        this._logEvent(
          routerId + ' updated routing table (' + res.changedEntries + ' changed) via ' + label,
          'routing'
        );
      }
    }

    _dropPacket(pkt, reason) {
      if (pkt.status === 'DROPPED') return;
      pkt.status = 'DROPPED';
      pkt.droppedAt = this.simTime;
      pkt.dropReason = reason;
      pkt.inFlight = null;
      pkt.queuedAtInterface = null;

      if (pkt.isBackground) {
        this.bgStats.inFlight.delete(pkt.id);
        this.bgStats.lost += 1;
        return;
      }

      this.inFlightPackets.delete(pkt.id);
      this.stats.lost += 1;
      this._logEvent(pkt.id + ' dropped at ' + pkt.currentRouter + ' (' + reason + ')', 'packet');
    }

    getThroughputHistory(samples = 30) {
      const currentSec = Math.floor(this.simTime / 1000);
      const out = [];
      const startSec = Math.max(0, currentSec - samples + 1);
      for (let s = startSec; s <= currentSec; s++) {
        out.push(this.throughputBuckets.get(s) || 0);
      }
      return out;
    }

    getPacketAccounting() {
      const outstanding = this.inFlightPackets.size;
      return {
        generated: this.stats.sent,
        delivered: this.stats.delivered,
        dropped: this.stats.lost,
        outstanding,
        consistent: this.stats.sent === this.stats.delivered + this.stats.lost + outstanding
      };
    }

    getCurrentLinkLoad(edge) {
      const qs = this.getEdgeQueues(edge);
      if (!qs.length) return 0;
      return qs.reduce((s, q) => s + q.occupancy + (q.isBusy ? 1 : 0), 0);
    }

    getMaxQueueUtilization() {
      let maxPct = 0;
      for (const q of this.interfaceQueues.values()) {
        maxPct = Math.max(maxPct, q.peakUtilization * 100, q.utilization * 100);
      }
      return maxPct;
    }

    /**
     * Explain why `routerId` selected its route to `destId` by inspecting candidate neighbors.
     */
    explainRouteSelection(routerId, destId) {
      const router = this.nodes.find((n) => n.id === routerId);
      if (!router) return null;
      if (!router.up) {
        return { selected: null, reason: 'Router ' + routerId + ' is currently DOWN.', candidates: [] };
      }
      if (routerId === destId) {
        return { selected: routerId, reason: 'Destination is the local router itself (cost 0).', candidates: [] };
      }
      const entry = router.routingTable?.[destId];
      const candidates = [];
      for (const item of this.getRouterOutgoingQueues(routerId)) {
        const edge = item.edge;
        const nbr = this.nodes.find((n) => n.id === item.neighbor);
        if (!this.usable(edge) || !nbr || !nbr.up) continue;
        const linkCost = this.cost(edge);
        let viaTotal = Infinity;
        if (item.neighbor === destId) {
          viaTotal = linkCost;
        } else {
          const nbrEntry = nbr.routingTable?.[destId];
          if (nbrEntry && nbrEntry.status === 'ACTIVE' && Number.isFinite(nbrEntry.totalCost)) {
            viaTotal = linkCost + nbrEntry.totalCost;
          }
        }
        candidates.push({
          neighbor: item.neighbor,
          linkCost,
          totalCost: viaTotal,
          chosen: entry?.status === 'ACTIVE' && entry?.nextHop === item.neighbor
        });
      }
      candidates.sort((a, b) => a.totalCost - b.totalCost);

      if (!entry || entry.status !== 'ACTIVE') {
        return {
          selected: null,
          reason: 'No usable path exists from ' + routerId + ' to ' + destId + ' in the surviving topology.',
          candidates
        };
      }
      const alt = candidates.find((c) => !c.chosen && Number.isFinite(c.totalCost));
      const reason =
        this.protocol === 'link-state'
          ? 'Dijkstra SPF on ' +
            routerId +
            "'s LSDB chose next hop " +
            entry.nextHop +
            ' (cost ' +
            entry.totalCost.toFixed(1) +
            ', ' +
            entry.hopCount +
            ' hops)' +
            (alt ? ' over ' + alt.neighbor + ' (cost ' + alt.totalCost.toFixed(1) + ').' : '.')
          : 'Distributed Bellman-Ford chose neighbor ' +
            entry.nextHop +
            ' (cost ' +
            entry.totalCost.toFixed(1) +
            ', ' +
            entry.hopCount +
            ' hops)' +
            (alt ? ' over ' + alt.neighbor + ' (cost ' + alt.totalCost.toFixed(1) + ').' : '.');
      return { selected: entry.nextHop, reason, candidates };
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { SimEngine };
  }
  global.NetRescue = global.NetRescue || {};
  global.NetRescue.SimEngine = SimEngine;
})(typeof window !== 'undefined' ? window : globalThis);
