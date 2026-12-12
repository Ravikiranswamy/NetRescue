'use strict';

const $ = (id) => document.getElementById(id);
const ns = 'http://www.w3.org/2000/svg';
const SimEngine = window.NetRescue.SimEngine;
const Benchmark = window.NetRescue.Benchmark;
const PdfExport = window.NetRescue.PdfExport;

const key = (a, b) => [a, b].sort().join('|');

let engine = new SimEngine();
let inspectedRouter = 'R1';
let selectedTarget = 'n:R1';
let activePage = 'simulator';
let activeSubPage = 'perf';
let selectedPacketId = null;
let lastRoutingComparison = null;
let lastShapingComparison = null;
let dragState = null;
let rafId = null;
let lastFrameTime = null;

function readRate() {
  return Math.max(1, Math.min(200, Math.floor(Number($('rate').value) || 5)));
}

function readPacketSize() {
  return Math.max(64, Math.min(9000, Math.floor(Number($('pkt-size').value) || 512)));
}

function readDetectDelay() {
  return Math.max(0, Math.min(1000, Number($('detect-delay').value) || 0));
}

function readSpeed() {
  return Math.max(0.05, Number($('speed').value) || 1);
}

function readShaperConfig() {
  return {
    mode: $('shaper-mode').value,
    bucketCapacity: Math.max(1, Math.min(100, Math.floor(Number($('shaper-cap').value) || 8))),
    rate: Math.max(1, Math.min(200, Number($('shaper-rate').value) || 10)),
    queueCapacity: 20
  };
}

function syncInputsFromEngine() {
  $('protocol').value = engine.protocol;
  $('policy').value = engine.policy;
  $('src').value = engine.src;
  $('dst').value = engine.dst;
  $('rate').value = String(engine.rate);
  $('pkt-size').value = String(engine.packetSize);
  $('detect-delay').value = String(engine.failureDetectionDelay);
  $('shaper-mode').value = engine.shaper.mode;
  $('shaper-cap').value = String(engine.shaper.bucketCapacity);
  $('shaper-rate').value = String(engine.shaper.rate);
  $('thresh-high').value = String(engine.highUtilThreshold);
  $('thresh-cong').value = String(engine.congestedThreshold);
}

function stopLoop() {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  lastFrameTime = null;
}

function startLoop() {
  if (rafId !== null) return;
  lastFrameTime = performance.now();

  const frame = (now) => {
    if (!engine.running) {
      rafId = null;
      lastFrameTime = null;
      render();
      return;
    }
    const dtWall = Math.min(100, Math.max(0, now - lastFrameTime));
    lastFrameTime = now;
    const dtSim = dtWall * readSpeed();
    engine.advanceTo(engine.simTime + dtSim);
    render();
    rafId = requestAnimationFrame(frame);
  };

  rafId = requestAnimationFrame(frame);
}

function switchPage(pageId) {
  activePage = pageId;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.page === pageId);
  });
  document.querySelectorAll('.page').forEach((sec) => {
    sec.classList.toggle('active', sec.id === 'page-' + pageId);
  });
  render();
}

function populateOptions() {
  const nodes = engine.nodes;
  const edges = engine.edges;
  for (const id of [
    'src',
    'dst',
    'extra-src',
    'extra-dst',
    'from',
    'to',
    'target',
    'cong',
    'split-link',
    'inspect-router'
  ]) {
    const el = $(id);
    if (!el) continue;
    const old = el.value;
    let values;
    if (id === 'target') {
      values = [
        ...nodes.map((n) => ['n:' + n.id, 'Router ' + n.id]),
        ...edges.map((e) => ['e:' + key(e.a, e.b), 'Link ' + e.a + ' – ' + e.b])
      ];
    } else if (id === 'cong' || id === 'split-link') {
      values = edges.map((e) => [key(e.a, e.b), e.a + ' – ' + e.b]);
    } else if (id === 'inspect-router') {
      values = nodes.map((n) => [n.id, 'Router ' + n.id]);
    } else {
      values = nodes.map((n) => [n.id, n.id]);
    }
    el.replaceChildren(...values.map(([v, t]) => new Option(t, v)));
    if (values.some((v) => v[0] === old)) el.value = old;
  }

  if ($('split-nodeid')) $('split-nodeid').value = engine.suggestNextRouterId();
  if ($('from') && $('to') && $('from').value === $('to').value && nodes.length > 1) {
    $('from').value = nodes[0].id;
    $('to').value = nodes[1].id;
  }

  if ($('extra-src') && !$('extra-src').value && nodes[0]) $('extra-src').value = nodes[0].id;
  if ($('extra-dst') && !$('extra-dst').value && nodes.length > 1) {
    $('extra-dst').value = nodes[nodes.length - 1].id;
  }

  if (!nodes.some((n) => n.id === inspectedRouter)) {
    inspectedRouter = nodes[0]?.id || '';
  }
  if (inspectedRouter) {
    $('inspect-router').value = inspectedRouter;
  }

  const targetOptions = Array.from($('target').options).map((o) => o.value);
  if (!targetOptions.includes(selectedTarget)) {
    selectedTarget = nodes[0] ? 'n:' + nodes[0].id : '';
  }
  if (selectedTarget) {
    $('target').value = selectedTarget;
  }
}

function svg(tag, attrs, parent = $('graph')) {
  const e = document.createElementNS(ns, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  parent.append(e);
  return e;
}

function pathEdges(p) {
  return p.slice(1).map((n, i) => engine.findEdge(p[i], n)).filter(Boolean);
}

function selectTarget(val) {
  selectedTarget = val;
  $('target').value = val;
  if (val.startsWith('n:')) {
    const id = val.slice(2);
    inspectedRouter = id;
    $('inspect-router').value = id;
  } else if (val.startsWith('e:')) {
    const k = val.slice(2);
    const edge = engine.edges.find((e) => key(e.a, e.b) === k);
    if (edge) {
      $('cong').value = k;
      if ($('split-link')) $('split-link').value = k;
      $('bg-rate').value = String(edge.bgRate || 12);
      $('from').value = edge.a;
      $('to').value = edge.b;
      $('bw').value = String(edge.bandwidthMbps);
      $('prop-delay').value = String(edge.propagationDelay);
      $('weight').value = String(edge.routingCost);
      $('cap').value = String(edge.queueCapacity);
    }
  }
  render();
}

function utilFillClass(pct) {
  if (pct >= engine.congestedThreshold) return 'q-fill-congested';
  if (pct >= engine.highUtilThreshold) return 'q-fill-high';
  return 'q-fill-normal';
}

function renderSelectedElement() {
  const badge = $('selected-badge');
  const box = $('selected-details');

  if (selectedTarget.startsWith('e:')) {
    const k = selectedTarget.slice(2);
    const edge = engine.edges.find((e) => key(e.a, e.b) === k);
    if (!edge) {
      badge.textContent = 'None';
      box.textContent = 'Select a router or link on the topology canvas.';
      return;
    }
    const isUp = engine.usable(edge);
    const congState = engine.getEdgeCongestionState(edge);
    badge.className =
      'badge ' +
      (!isUp
        ? 'badge-red'
        : congState === 'CONGESTED' || congState === 'HIGH'
          ? 'badge-amber'
          : 'badge-blue');
    badge.textContent = 'Link ' + edge.a + ' – ' + edge.b;

    const txMs = engine.calcTransmissionDelay(engine.packetSize, edge.bandwidthMbps);
    const stateLabel = !isUp
      ? 'Failed'
      : congState === 'CONGESTED'
        ? 'Congested'
        : congState === 'HIGH'
          ? 'High utilization'
          : 'Normal';

    box.replaceChildren();
    const info = document.createElement('div');
    info.innerHTML =
      '<div><strong>State:</strong> ' +
      stateLabel +
      (edge.bgRate > 0 ? ' · BG: ' + edge.bgRate + ' pkt/s' : '') +
      '</div>' +
      '<div><strong>Bandwidth:</strong> ' +
      edge.bandwidthMbps +
      ' Mbps · <strong>Prop:</strong> ' +
      edge.propagationDelay +
      ' ms · <strong>Cost:</strong> ' +
      edge.routingCost +
      '</div>' +
      '<div><strong>Tx delay (' +
      engine.packetSize +
      ' B):</strong> ' +
      txMs.toFixed(1) +
      ' ms · <strong>Max Q:</strong> ' +
      edge.queueCapacity +
      ' pkt</div>';

    const qSection = document.createElement('div');
    qSection.className = 'q-section';
    const qs = engine.getEdgeQueues(edge);
    for (const q of qs) {
      const pct = Math.round(q.utilization * 100);
      const row = document.createElement('div');
      row.className = 'q-row';
      row.innerHTML =
        '<div class="q-row-head">' +
        '<span><strong>' +
        q.from +
        ' → ' +
        q.to +
        '</strong> (wait ' +
        q.occupancy +
        '/' +
        q.maxCapacity +
        (q.isBusy ? ' +tx' : '') +
        ')</span>' +
        '<span>' +
        pct +
        '% · drop ' +
        q.overflowCount +
        ' · qAvg ' +
        q.averageQueueingDelay.toFixed(1) +
        ' ms</span>' +
        '</div>' +
        '<div class="q-bar"><div class="q-bar-fill ' +
        utilFillClass(pct) +
        '" style="width:' +
        pct +
        '%"></div></div>';
      qSection.append(row);
    }

    const actions = document.createElement('div');
    actions.className = 'form-row-2';
    actions.style.marginTop = '8px';

    const failBtn = document.createElement('button');
    failBtn.className = 'btn-sm btn-danger';
    failBtn.textContent = edge.up ? 'Fail Link' : 'Restore Link';
    failBtn.onclick = () => {
      engine.failureDetectionDelay = readDetectDelay();
      engine.toggleTargetFailure('e:' + k);
      render();
    };

    const congBtn = document.createElement('button');
    congBtn.className = 'btn-sm';
    congBtn.textContent = edge.bgRate ? 'Clear BG Load' : 'Inject BG Load';
    congBtn.onclick = () => {
      engine.toggleCongestion(k);
      render();
    };

    actions.append(failBtn, congBtn);

    const splitRow = document.createElement('div');
    splitRow.className = 'form-row-2';
    splitRow.style.marginTop = '6px';
    const splitInput = document.createElement('input');
    splitInput.type = 'text';
    splitInput.maxLength = 12;
    splitInput.value = engine.suggestNextRouterId();
    splitInput.title = 'New router ID to insert between ' + edge.a + ' and ' + edge.b;
    const splitBtn = document.createElement('button');
    splitBtn.className = 'btn-sm';
    splitBtn.textContent = '+ Insert Router';
    splitBtn.title = 'Split ' + edge.a + '–' + edge.b + ' by inserting a router in between';
    splitBtn.onclick = () => {
      const newId = splitInput.value.trim() || engine.suggestNextRouterId();
      const res = engine.insertRouterBetween(edge.a, edge.b, newId);
      if (!res) {
        return alert('Use a unique ID (letters, digits, _ or -); maximum 16 routers.');
      }
      populateOptions();
      selectTarget('n:' + newId);
    };
    splitRow.append(splitInput, splitBtn);

    box.append(info, qSection, actions, splitRow);
    return;
  }

  const rid = selectedTarget.startsWith('n:') ? selectedTarget.slice(2) : inspectedRouter;
  const node = engine.nodes.find((n) => n.id === rid) || engine.nodes[0];
  if (!node) {
    badge.textContent = 'None';
    box.textContent = 'No routers in topology.';
    return;
  }

  badge.className = 'badge ' + (node.up ? 'badge-blue' : 'badge-red');
  badge.textContent = 'Router ' + node.id;

  const outQueues = engine.getRouterOutgoingQueues(node.id);
  const activeLinksCount = outQueues.filter((item) => engine.usable(item.edge)).length;
  const changedCount = Object.values(node.routingTable || {}).filter((r) => r.changed).length;

  box.replaceChildren();
  const info = document.createElement('div');
  info.innerHTML =
    '<div><strong>State:</strong> ' +
    (node.up ? 'Operational' : 'Failed') +
    ' · <strong>Interfaces:</strong> ' +
    activeLinksCount +
    ' / ' +
    outQueues.length +
    ' active</div>' +
    '<div><strong>Routing table:</strong> ' +
    changedCount +
    (changedCount === 1 ? ' changed entry' : ' changed entries') +
    '</div>';

  const qSection = document.createElement('div');
  qSection.className = 'q-section';
  if (outQueues.length) {
    const tbl = document.createElement('table');
    tbl.className = 'q-mini-table';
    tbl.innerHTML = '<tr><th>Out</th><th>Queue</th><th>Util</th><th>Drops</th><th>Avg Q</th></tr>';
    for (const item of outQueues) {
      const q = item.queue;
      const pct = Math.round(q.utilization * 100);
      const tr = tbl.insertRow();
      tr.insertCell().textContent = '→ ' + item.neighbor;
      tr.insertCell().textContent = q.occupancy + '/' + q.maxCapacity;
      tr.insertCell().textContent = pct + '%';
      tr.insertCell().textContent = String(q.overflowCount);
      tr.insertCell().textContent = q.averageQueueingDelay.toFixed(1) + 'ms';
    }
    qSection.append(tbl);
  }

  const actions = document.createElement('div');
  actions.className = 'form-row-2';
  actions.style.marginTop = '8px';

  const failBtn = document.createElement('button');
  failBtn.className = 'btn-sm btn-danger';
  failBtn.textContent = node.up ? 'Fail Router' : 'Restore Router';
  failBtn.onclick = () => {
    engine.failureDetectionDelay = readDetectDelay();
    engine.toggleTargetFailure('n:' + node.id);
    render();
  };

  const rtBtn = document.createElement('button');
  rtBtn.className = 'btn-sm';
  rtBtn.textContent = 'View Table';
  rtBtn.onclick = () => {
    inspectedRouter = node.id;
    $('inspect-router').value = node.id;
    switchPage('routing');
  };

  actions.append(failBtn, rtBtn);

  const candidates = engine.nodes.filter(
    (other) => other.id !== node.id && !engine.findEdge(node.id, other.id)
  );
  if (candidates.length) {
    const connectRow = document.createElement('div');
    connectRow.className = 'form-row-2';
    connectRow.style.marginTop = '6px';
    const targetSel = document.createElement('select');
    candidates.forEach((c) => targetSel.append(new Option('To ' + c.id, c.id)));
    const connectBtn = document.createElement('button');
    connectBtn.className = 'btn-sm';
    connectBtn.textContent = '+ Connect Link';
    connectBtn.title = 'Add a link between ' + node.id + ' and the selected router';
    connectBtn.onclick = () => {
      engine.upsertEdge(node.id, targetSel.value, {
        bandwidthMbps: 0.1,
        propagationDelay: 10,
        routingCost: 10,
        queueCapacity: 10
      });
      populateOptions();
      selectTarget('e:' + key(node.id, targetSel.value));
    };
    connectRow.append(targetSel, connectBtn);
    box.append(info, qSection, actions, connectRow);
  } else {
    box.append(info, qSection, actions);
  }
}

function renderTopology() {
  const g = $('graph');
  g.replaceChildren();
  const nodes = engine.nodes;
  const edges = engine.edges;
  const route = engine.route;
  const active = new Set(pathEdges(route).map((e) => key(e.a, e.b)));

  for (const e of edges) {
    const a = nodes.find((n) => n.id === e.a);
    const b = nodes.find((n) => n.id === e.b);
    if (!a || !b) continue;
    const k = key(e.a, e.b);
    const isSelected = selectedTarget === 'e:' + k;
    const isUsable = engine.usable(e);
    const isActive = active.has(k);

    if (isSelected) {
      svg('line', {
        x1: a.x,
        y1: a.y,
        x2: b.x,
        y2: b.y,
        stroke: '#2563eb',
        'stroke-width': 9,
        'stroke-opacity': 0.28,
        'stroke-linecap': 'round'
      });
    }

    const congState = engine.getEdgeCongestionState(e);
    const stroke = !isUsable
      ? '#dc2626'
      : congState === 'CONGESTED'
        ? '#d97706'
        : congState === 'HIGH'
          ? '#f59e0b'
          : isActive
            ? '#16a34a'
            : isSelected
              ? '#2563eb'
              : '#94a3b8';

    const line = svg('line', {
      x1: a.x,
      y1: a.y,
      x2: b.x,
      y2: b.y,
      stroke,
      'stroke-width': isActive || congState === 'CONGESTED' ? 4 : isSelected ? 3.5 : 2.5,
      'stroke-dasharray': isUsable ? '' : '7 5',
      'stroke-linecap': 'round',
      cursor: 'pointer'
    });
    line.onclick = () => selectTarget('e:' + k);

    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2 - 9;
    const qs = engine.getEdgeQueues(e);
    const maxOcc = qs.length ? Math.max(...qs.map((q) => q.occupancy)) : 0;
    const labelStr = maxOcc > 0 ? e.routingCost + ' · Q ' + maxOcc + '/' + e.queueCapacity : e.routingCost + ' · ' + e.bandwidthMbps + 'M';
    const boxW = Math.max(46, labelStr.length * 6 + 10);
    const labelBg = svg('rect', {
      x: mx - boxW / 2,
      y: my - 10,
      width: boxW,
      height: 15,
      rx: 4,
      fill: '#ffffff',
      'fill-opacity': 0.92,
      stroke: congState === 'CONGESTED' || congState === 'HIGH' ? '#d97706' : isSelected ? '#2563eb' : '#e2e8f0',
      'stroke-width': 1
    });
    labelBg.style.pointerEvents = 'none';

    const text = svg('text', {
      x: mx,
      y: my + 1,
      fill: !isUsable ? '#dc2626' : congState === 'CONGESTED' || congState === 'HIGH' ? '#b45309' : '#475569',
      'font-size': 10.5,
      'font-weight': 600,
      'text-anchor': 'middle'
    });
    text.style.pointerEvents = 'none';
    text.textContent = labelStr;
  }

  for (const n of nodes) {
    const group = svg('g', { cursor: 'grab' });
    group.onmousedown = (ev) => {
      const rect = g.getBoundingClientRect();
      const scaleX = 800 / Math.max(1, rect.width);
      const scaleY = 400 / Math.max(1, rect.height);
      dragState = {
        nodeId: n.id,
        startX: ev.clientX,
        startY: ev.clientY,
        origX: n.x,
        origY: n.y,
        scaleX,
        scaleY,
        moved: false
      };
    };
    group.onclick = () => {
      if (dragState?.moved) return;
      selectTarget('n:' + n.id);
    };
    const isSelected = selectedTarget === 'n:' + n.id;

    if (isSelected) {
      svg(
        'rect',
        {
          x: n.x - 34,
          y: n.y - 28,
          width: 68,
          height: 56,
          rx: 12,
          fill: '#2563eb',
          'fill-opacity': 0.12,
          stroke: '#2563eb',
          'stroke-width': 2
        },
        group
      );
    }

    svg(
      'rect',
      {
        x: n.x - 28,
        y: n.y - 22,
        width: 56,
        height: 44,
        rx: 8,
        fill: n.up ? '#ffffff' : '#fef2f2',
        stroke: !n.up ? '#dc2626' : isSelected ? '#2563eb' : '#64748b',
        'stroke-width': isSelected ? 2.5 : 1.75
      },
      group
    );

    const t = svg(
      'text',
      {
        x: n.x,
        y: n.y + 5,
        fill: n.up ? '#0f172a' : '#b91c1c',
        'text-anchor': 'middle',
        'font-size': 13,
        'font-weight': 600
      },
      group
    );
    t.textContent = n.id;

    if (n.id === engine.src || n.id === engine.dst) {
      const roleLabel = n.id === engine.src ? 'SRC' : 'DST';
      const roleColor = n.id === engine.src ? '#2563eb' : '#16a34a';
      svg(
        'rect',
        {
          x: n.x - 16,
          y: n.y - 31,
          width: 32,
          height: 14,
          rx: 4,
          fill: roleColor
        },
        group
      );
      const rt = svg(
        'text',
        {
          x: n.x,
          y: n.y - 21,
          fill: '#ffffff',
          'text-anchor': 'middle',
          'font-size': 9,
          'font-weight': 700
        },
        group
      );
      rt.textContent = roleLabel;
    }
  }

  // Display packet movement ONLY when the simulation is running
  if (engine.running) {
    for (const cm of engine.controlVisuals) {
      const fromNode = nodes.find((n) => n.id === cm.from);
      const toNode = nodes.find((n) => n.id === cm.to);
      if (!fromNode || !toNode) continue;

      const span = Math.max(1, cm.arriveAt - cm.sentAt);
      const progress = Math.max(0, Math.min(1, (engine.simTime - cm.sentAt) / span));
      const cx = fromNode.x + (toNode.x - fromNode.x) * progress;
      const cy = fromNode.y + (toNode.y - fromNode.y) * progress;
      const fade =
        engine.simTime > cm.arriveAt
          ? Math.max(0, 1 - (engine.simTime - cm.arriveAt) / 220)
          : 1;
      if (fade <= 0) continue;

      const r = 6;
      svg('polygon', {
        points: `${cx},${cy - r} ${cx + r},${cy} ${cx},${cy + r} ${cx - r},${cy}`,
        fill: cm.type === 'LSA' ? '#2563eb' : '#d97706',
        stroke: '#ffffff',
        'stroke-width': 1.5,
        opacity: fade.toFixed(2)
      });
    }

    for (const pkt of engine.inFlightPackets.values()) {
      if (!pkt.inFlight) continue;
      const fromNode = nodes.find((n) => n.id === pkt.inFlight.from);
      const toNode = nodes.find((n) => n.id === pkt.inFlight.to);
      if (!fromNode || !toNode) continue;

      const span = Math.max(1, pkt.inFlight.arriveAt - pkt.inFlight.departAt);
      const progress = Math.max(0, Math.min(1, (engine.simTime - pkt.inFlight.departAt) / span));
      const cx = fromNode.x + (toNode.x - fromNode.x) * progress;
      const cy = fromNode.y + (toNode.y - fromNode.y) * progress;

      svg('circle', {
        cx,
        cy,
        r: 5.5,
        fill: '#16a34a',
        stroke: '#ffffff',
        'stroke-width': 2
      });
    }
  }
}

function renderRoutingPage() {
  const container = $('routing-table');
  const summary = $('rt-summary');
  const router = engine.nodes.find((n) => n.id === inspectedRouter) || engine.nodes[0];

  if (!router) {
    container.innerHTML = '<div class="empty-state">No routers available in the topology.</div>';
    summary.textContent = '';
  } else {
    const entries = Object.values(router.routingTable || {});
    const changedCount = entries.filter((e) => e.changed).length;
    const protoName =
      engine.protocol === 'link-state' ? 'Link State (Dijkstra)' : 'Distance Vector (Bellman-Ford)';
    summary.textContent =
      'Router ' +
      router.id +
      ' · ' +
      (router.up ? 'Operational' : 'Failed') +
      ' · ' +
      protoName +
      ' · ' +
      changedCount +
      (changedCount === 1 ? ' changed entry' : ' changed entries');

    if (!entries.length) {
      container.innerHTML = '<div class="empty-state">Routing table has not been computed yet.</div>';
    } else {
      const table = document.createElement('table');
      table.innerHTML =
        '<tr><th>Destination</th><th>Next Hop</th><th>Routing Cost</th><th>Hop Count</th><th>Status</th></tr>';

      for (const entry of entries) {
        const tr = table.insertRow();
        if (entry.changed) tr.className = 'rt-changed';

        tr.insertCell().textContent = entry.destination;
        tr.insertCell().textContent =
          entry.status === 'LOCAL'
            ? entry.destination + ' (self)'
            : entry.nextHop || '—';
        tr.insertCell().textContent = Number.isFinite(entry.totalCost)
          ? Number.isInteger(entry.totalCost)
            ? entry.totalCost + ' ms'
            : entry.totalCost.toFixed(1) + ' ms'
          : '∞';
        tr.insertCell().textContent =
          entry.hopCount === null || entry.hopCount === undefined
            ? '—'
            : String(entry.hopCount);

        const statusCell = tr.insertCell();
        const badge = document.createElement('span');
        badge.className =
          'badge ' +
          (entry.status === 'ACTIVE'
            ? 'badge-green'
            : entry.status === 'LOCAL'
              ? 'badge-blue'
              : 'badge-red');
        badge.textContent = entry.status;
        statusCell.append(badge);

        if (entry.changed) {
          const chg = document.createElement('span');
          chg.className = 'badge badge-amber';
          chg.style.marginLeft = '6px';
          chg.textContent = 'Changed';
          statusCell.append(chg);

          if (entry.changeNote) {
            const note = document.createElement('span');
            note.className = 'rt-note';
            note.textContent = entry.changeNote;
            statusCell.append(note);
          }
        }
      }
      container.replaceChildren(table);
    }
  }

  // Route selection explanation (Phase 7)
  const explainBox = $('route-explain');
  if (explainBox && router) {
    const exp = engine.explainRouteSelection(router.id, engine.dst);
    if (exp) {
      const candHtml = exp.candidates.length
        ? '<div class="muted" style="margin-top:4px">Candidate neighbors to ' +
          engine.dst +
          ': ' +
          exp.candidates
            .map(
              (c) =>
                (c.chosen ? '<strong>' : '') +
                c.neighbor +
                ' (' +
                (Number.isFinite(c.totalCost) ? c.totalCost.toFixed(1) : '∞') +
                ')' +
                (c.chosen ? ' ✓</strong>' : '')
            )
            .join(' · ') +
          '</div>'
        : '';
      explainBox.innerHTML =
        '<strong>Why this route was selected (' +
        router.id +
        ' → ' +
        engine.dst +
        '):</strong> ' +
        exp.reason +
        candHtml;
    }
  }

  // Protocol Information
  const protoBadge = $('proto-badge');
  const protoInfo = $('protocol-info');
  if (engine.protocol === 'link-state') {
    protoBadge.textContent = 'Link State (Dijkstra)';
    protoInfo.innerHTML =
      '<ul class="info-list">' +
      '<li><strong>Mechanism:</strong> Routers flood Link State Advertisements (LSAs) with sequence numbers to build an identical topology database (LSDB).</li>' +
      '<li><strong>Path computation:</strong> Each router independently executes Dijkstra\'s Shortest Path First algorithm on its LSDB.</li>' +
      '<li><strong>Current policy:</strong> ' +
      (engine.policy === 'adaptive'
        ? 'Congestion-aware (Experimental — penalizes smoothed queue utilization with threshold hysteresis).'
        : 'Shortest cost (configured routing cost).') +
      '</li></ul>';
  } else {
    protoBadge.textContent = 'Distance Vector (Bellman-Ford)';
    protoInfo.innerHTML =
      '<ul class="info-list">' +
      '<li><strong>Mechanism:</strong> Routers share distance vectors only with direct neighbors via periodic (4 s) and triggered updates.</li>' +
      '<li><strong>Loop prevention:</strong> Uses Split Horizon with Poison Reverse, route invalidation, and a maximum hop limit of 15.</li>' +
      '<li><strong>Current policy:</strong> ' +
      (engine.policy === 'adaptive'
        ? 'Congestion-aware (Experimental — penalizes smoothed queue utilization with threshold hysteresis).'
        : 'Shortest cost (configured routing cost).') +
      '</li></ul>';
  }

  // Routing Update Events
  const rLogs = engine.routingLogs || [];
  $('routing-log-count').textContent = rLogs.length + (rLogs.length === 1 ? ' update' : ' updates');
  const logContainer = $('routing-logs');
  if (!rLogs.length) {
    logContainer.innerHTML =
      '<div class="empty-state">No routing update events recorded yet. Trigger a link failure, restoration, or topology change to inspect protocol convergence.</div>';
  } else {
    logContainer.replaceChildren(
      ...rLogs.slice(0, 60).map((e) => {
        const row = document.createElement('div');
        row.className = 'log-line';
        row.textContent = 't=' + e.simTime.toFixed(1) + ' ms · ' + e.message;
        return row;
      })
    );
  }
}

function drawThroughputChart() {
  const wrap = $('throughput-wrap');
  const history = engine.getThroughputHistory(30);
  const hasTraffic = engine.stats.sent > 0 || history.some((v) => v > 0);
  $('throughput').textContent = 'Latest: ' + (history.at(-1) || 0) + ' pkt/s';

  let g = $('chart');
  if (!hasTraffic) {
    if (g) g.style.display = 'none';
    let empty = wrap.querySelector('.empty-state');
    if (!empty) {
      empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'Start the simulation to record delivered throughput per simulated second.';
      wrap.append(empty);
    }
    return;
  }

  const existingEmpty = wrap.querySelector('.empty-state');
  if (existingEmpty) existingEmpty.remove();
  if (g) {
    g.style.display = 'block';
    g.replaceChildren();
    const max = Math.max(1, ...history);
    for (let row = 0; row <= 3; row++) {
      const y = 20 + (row * 130) / 3;
      svg('line', { x1: 12, y1: y, x2: 788, y2: y, stroke: '#e2e8f0', 'stroke-width': 1 }, g);
    }
    for (let i = 0; i < history.length; i++) {
      const h = (history[i] / max) * 130;
      svg(
        'rect',
        {
          x: 16 + i * 25,
          y: 150 - h,
          width: 17,
          height: h,
          rx: 3,
          fill: '#2563eb'
        },
        g
      );
    }
  }
}

function drawDelayChart() {
  const wrap = $('delay-chart-wrap');
  const delivered = engine.packets.filter((p) => p.status === 'DELIVERED').slice(0, 30).reverse();
  const g = $('delay-chart');

  if (!delivered.length) {
    $('delay-chart-summary').textContent = 'No delivered packets yet';
    if (g) g.style.display = 'none';
    let empty = wrap.querySelector('.empty-state');
    if (!empty) {
      empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'End-to-end packet latency samples will appear here once packets are delivered.';
      wrap.append(empty);
    }
    return;
  }

  const existingEmpty = wrap.querySelector('.empty-state');
  if (existingEmpty) existingEmpty.remove();
  g.style.display = 'block';
  g.replaceChildren();

  const delays = delivered.map((p) => p.delay);
  const max = Math.max(10, ...delays);
  const avg = delays.reduce((s, d) => s + d, 0) / delays.length;
  $('delay-chart-summary').textContent =
    'Last ' + delays.length + ' delivered · Avg ' + avg.toFixed(1) + ' ms';

  for (let row = 0; row <= 3; row++) {
    const y = 20 + (row * 130) / 3;
    svg('line', { x1: 12, y1: y, x2: 788, y2: y, stroke: '#e2e8f0', 'stroke-width': 1 }, g);
  }
  for (let i = 0; i < delays.length; i++) {
    const h = (delays[i] / max) * 130;
    svg(
      'rect',
      {
        x: 16 + i * 25,
        y: 150 - h,
        width: 17,
        height: h,
        rx: 3,
        fill: '#16a34a'
      },
      g
    );
  }
}

function drawComparisonBars(svgId, groups, unitLabel = '') {
  const g = $(svgId);
  if (!g) return;
  g.replaceChildren();
  if (!groups || !groups.length) return;

  const max = Math.max(1, ...groups.flatMap((grp) => grp.bars.map((b) => b.value || 0)));
  for (let row = 0; row <= 3; row++) {
    const y = 20 + (row * 110) / 3;
    svg('line', { x1: 24, y1: y, x2: 776, y2: y, stroke: '#e2e8f0', 'stroke-width': 1 }, g);
  }

  const groupW = 740 / groups.length;
  groups.forEach((grp, gi) => {
    const gx = 30 + gi * groupW;
    const barCount = grp.bars.length;
    const barW = Math.min(44, (groupW - 24) / Math.max(1, barCount) - 6);
    const totalBarsW = barCount * barW + (barCount - 1) * 6;
    const startX = gx + (groupW - totalBarsW) / 2;

    grp.bars.forEach((b, bi) => {
      const val = Math.max(0, b.value || 0);
      const h = (val / max) * 110;
      const x = startX + bi * (barW + 6);
      const y = 130 - h;
      svg('rect', { x, y, width: barW, height: Math.max(2, h), rx: 3, fill: b.color || '#2563eb' }, g);

      const valTxt = svg('text', {
        x: x + barW / 2,
        y: Math.max(13, y - 4),
        fill: '#0f172a',
        'font-size': 10,
        'font-weight': 600,
        'text-anchor': 'middle'
      }, g);
      valTxt.textContent =
        (Number.isInteger(val) ? String(val) : val.toFixed(val < 1 ? 3 : 1)) + unitLabel;
    });

    const lbl = svg('text', {
      x: gx + groupW / 2,
      y: 152,
      fill: '#475569',
      'font-size': 11,
      'font-weight': 600,
      'text-anchor': 'middle'
    }, g);
    lbl.textContent = grp.label;
  });
}

function renderRoutingComparison() {
  const scenId = $('cmp-scenario')?.value || 'single-link-failure';
  const scen = Benchmark.SCENARIOS[scenId];
  if ($('cmp-scenario-desc') && scen) {
    $('cmp-scenario-desc').textContent = scen.description;
  }

  const tblBox = $('routing-cmp-table');
  const interpBox = $('routing-cmp-interp');
  if (!lastRoutingComparison) {
    tblBox.innerHTML =
      '<div class="empty-state">Select an experiment scenario and click <strong>Run Fair Comparison</strong> to compare Link State and Distance Vector on identical isolated runs.</div>';
    interpBox.style.display = 'none';
    ['cmp-chart-pdr', 'cmp-chart-delay', 'cmp-chart-conv', 'cmp-chart-overhead'].forEach((id) =>
      $(id)?.replaceChildren()
    );
    return;
  }

  const { linkState: ls, distanceVector: dv, interpretation } = lastRoutingComparison;
  const tbl = document.createElement('table');
  tbl.innerHTML = '<tr><th>Metric</th><th>Link State (Dijkstra)</th><th>Distance Vector (Bellman-Ford)</th></tr>';
  const rows = [
    ['Packets Generated', ls.generated, dv.generated],
    ['Packets Delivered', ls.delivered, dv.delivered],
    ['Packets Dropped', ls.dropped, dv.dropped],
    ['Packets Outstanding', ls.outstanding, dv.outstanding],
    ['Packet Delivery Ratio (%)', ls.deliveryRatioPct.toFixed(2) + '%', dv.deliveryRatioPct.toFixed(2) + '%'],
    ['Packet Loss (%)', ls.lossPct.toFixed(2) + '%', dv.lossPct.toFixed(2) + '%'],
    ['Average End-to-End Delay (ms)', ls.avgDelayMs.toFixed(2) + ' ms', dv.avgDelayMs.toFixed(2) + ' ms'],
    ['Average Queueing Delay (ms)', ls.avgQueueingDelayMs.toFixed(2) + ' ms', dv.avgQueueingDelayMs.toFixed(2) + ' ms'],
    ['Throughput (Mbps)', ls.throughputMbps.toFixed(4) + ' Mbps', dv.throughputMbps.toFixed(4) + ' Mbps'],
    ['Failure Detection Time (ms)', ls.failureDetectionTimeMs !== null ? ls.failureDetectionTimeMs.toFixed(1) + ' ms' : '—', dv.failureDetectionTimeMs !== null ? dv.failureDetectionTimeMs.toFixed(1) + ' ms' : '—'],
    ['Routing Propagation Time (ms)', ls.routingPropagationTimeMs !== null ? ls.routingPropagationTimeMs.toFixed(1) + ' ms' : '—', dv.routingPropagationTimeMs !== null ? dv.routingPropagationTimeMs.toFixed(1) + ' ms' : '—'],
    ['Routing Convergence Time (ms)', ls.converged ? (ls.convergenceTimeMs ?? 0).toFixed(1) + ' ms' : 'Not converged', dv.converged ? (dv.convergenceTimeMs ?? 0).toFixed(1) + ' ms' : 'Not converged'],
    ['Service Recovery Time (ms)', ls.serviceRecoveryTimeMs !== null ? ls.serviceRecoveryTimeMs.toFixed(1) + ' ms' : 'N/A', dv.serviceRecoveryTimeMs !== null ? dv.serviceRecoveryTimeMs.toFixed(1) + ' ms' : 'N/A'],
    ['Algorithm CPU Time (ms)', ls.algoExecMs.toFixed(3) + ' ms', dv.algoExecMs.toFixed(3) + ' ms'],
    ['Control Messages', String(ls.controlMessages), String(dv.controlMessages)],
    ['Control Overhead (bytes)', ls.controlBytes + ' B', dv.controlBytes + ' B'],
    ['Max Queue Utilization (%)', ls.maxQueueUtilPct.toFixed(1) + '%', dv.maxQueueUtilPct.toFixed(1) + '%']
  ];
  for (const [m, v1, v2] of rows) {
    const tr = tbl.insertRow();
    tr.insertCell().textContent = m;
    tr.insertCell().textContent = String(v1);
    tr.insertCell().textContent = String(v2);
  }
  tblBox.replaceChildren(tbl);

  interpBox.style.display = 'block';
  interpBox.innerHTML = '<strong>Factual Interpretation:</strong> ' + interpretation;

  drawComparisonBars('cmp-chart-pdr', [
    { label: 'Delivery Ratio (%)', bars: [{ value: ls.deliveryRatioPct, color: '#2563eb' }, { value: dv.deliveryRatioPct, color: '#d97706' }] },
    { label: 'Packet Loss (%)', bars: [{ value: ls.lossPct, color: '#2563eb' }, { value: dv.lossPct, color: '#d97706' }] }
  ], '%');

  drawComparisonBars('cmp-chart-delay', [
    { label: 'Avg E2E Delay (ms)', bars: [{ value: ls.avgDelayMs, color: '#2563eb' }, { value: dv.avgDelayMs, color: '#d97706' }] },
    { label: 'Avg Queueing (ms)', bars: [{ value: ls.avgQueueingDelayMs, color: '#2563eb' }, { value: dv.avgQueueingDelayMs, color: '#d97706' }] },
    { label: 'Throughput (Mbps)', bars: [{ value: ls.throughputMbps, color: '#16a34a' }, { value: dv.throughputMbps, color: '#0f766e' }] }
  ]);

  drawComparisonBars('cmp-chart-conv', [
    { label: 'Convergence (ms)', bars: [{ value: ls.convergenceTimeMs || 0, color: '#2563eb' }, { value: dv.convergenceTimeMs || 0, color: '#d97706' }] },
    { label: 'Service Recovery (ms)', bars: [{ value: ls.serviceRecoveryTimeMs || 0, color: '#2563eb' }, { value: dv.serviceRecoveryTimeMs || 0, color: '#d97706' }] }
  ], ' ms');

  drawComparisonBars('cmp-chart-overhead', [
    { label: 'Control Messages', bars: [{ value: ls.controlMessages, color: '#2563eb' }, { value: dv.controlMessages, color: '#d97706' }] },
    { label: 'Control Bytes', bars: [{ value: ls.controlBytes, color: '#2563eb' }, { value: dv.controlBytes, color: '#d97706' }] }
  ]);
}

function renderShapingComparison() {
  const tblBox = $('shaping-cmp-table');
  const interpBox = $('shaping-cmp-interp');
  if (!lastShapingComparison) {
    tblBox.innerHTML =
      '<div class="empty-state">Click <strong>Run Shaping Comparison</strong> to benchmark No Shaping, Leaky Bucket, and Token Bucket under the same congestion workload.</div>';
    interpBox.style.display = 'none';
    ['shp-chart-pdr', 'shp-chart-delay'].forEach((id) => $(id)?.replaceChildren());
    return;
  }

  const { none: n, leakyBucket: l, tokenBucket: t, interpretation } = lastShapingComparison;
  const tbl = document.createElement('table');
  tbl.innerHTML = '<tr><th>Metric</th><th>No Shaping</th><th>Leaky Bucket</th><th>Token Bucket</th></tr>';
  const rows = [
    ['Packets Generated', n.generated, l.generated, t.generated],
    ['Packets Delivered', n.delivered, l.delivered, t.delivered],
    ['Packet Delivery Ratio (%)', n.deliveryRatioPct.toFixed(2) + '%', l.deliveryRatioPct.toFixed(2) + '%', t.deliveryRatioPct.toFixed(2) + '%'],
    ['Link Buffer Overflows', n.bufferOverflows, l.bufferOverflows, t.bufferOverflows],
    ['Shaper Drops', n.shaperDrops, l.shaperDrops, t.shaperDrops],
    ['Average End-to-End Delay (ms)', n.avgDelayMs.toFixed(2) + ' ms', l.avgDelayMs.toFixed(2) + ' ms', t.avgDelayMs.toFixed(2) + ' ms'],
    ['Average Queueing Delay (ms)', n.avgQueueingDelayMs.toFixed(2) + ' ms', l.avgQueueingDelayMs.toFixed(2) + ' ms', t.avgQueueingDelayMs.toFixed(2) + ' ms'],
    ['Throughput (Mbps)', n.throughputMbps.toFixed(4) + ' Mbps', l.throughputMbps.toFixed(4) + ' Mbps', t.throughputMbps.toFixed(4) + ' Mbps'],
    ['Max Queue Utilization (%)', n.maxQueueUtilPct.toFixed(1) + '%', l.maxQueueUtilPct.toFixed(1) + '%', t.maxQueueUtilPct.toFixed(1) + '%']
  ];
  for (const [m, v1, v2, v3] of rows) {
    const tr = tbl.insertRow();
    tr.insertCell().textContent = m;
    tr.insertCell().textContent = String(v1);
    tr.insertCell().textContent = String(v2);
    tr.insertCell().textContent = String(v3);
  }
  tblBox.replaceChildren(tbl);

  interpBox.style.display = 'block';
  interpBox.innerHTML = '<strong>Factual Interpretation:</strong> ' + interpretation;

  drawComparisonBars('shp-chart-pdr', [
    { label: 'Delivery Ratio (%)', bars: [{ value: n.deliveryRatioPct, color: '#64748b' }, { value: l.deliveryRatioPct, color: '#2563eb' }, { value: t.deliveryRatioPct, color: '#16a34a' }] },
    { label: 'Buffer Overflows', bars: [{ value: n.bufferOverflows, color: '#dc2626' }, { value: l.bufferOverflows, color: '#2563eb' }, { value: t.bufferOverflows, color: '#16a34a' }] }
  ]);

  drawComparisonBars('shp-chart-delay', [
    { label: 'Avg End-to-End Delay (ms)', bars: [{ value: n.avgDelayMs, color: '#64748b' }, { value: l.avgDelayMs, color: '#2563eb' }, { value: t.avgDelayMs, color: '#16a34a' }] },
    { label: 'Avg Queueing Delay (ms)', bars: [{ value: n.avgQueueingDelayMs, color: '#64748b' }, { value: l.avgQueueingDelayMs, color: '#2563eb' }, { value: t.avgQueueingDelayMs, color: '#16a34a' }] }
  ], ' ms');
}

function renderAnalysisPage() {
  if (activeSubPage === 'routing-cmp') {
    renderRoutingComparison();
    return;
  }
  if (activeSubPage === 'shaping-cmp') {
    renderShapingComparison();
    return;
  }

  const acct = engine.getPacketAccounting();
  const sent = acct.generated;
  const delivered = acct.delivered;
  const lost = acct.dropped;
  const ratio = sent ? (100 * delivered) / sent : 0;
  const lossPct = sent ? (100 * lost) / sent : 0;
  const meanLatency = delivered ? engine.stats.totalDelay / delivered : 0;
  const meanQueueLatency = delivered ? engine.stats.totalQueueingDelay / delivered : 0;

  $('pa-delivery').textContent = delivered + ' / ' + sent;
  $('pa-ratio').textContent = 'Delivery ratio: ' + ratio.toFixed(1) + '%';
  $('pa-loss').textContent = lossPct.toFixed(1) + '%';
  $('pa-lost-count').textContent = lost + (lost === 1 ? ' packet dropped' : ' packets dropped');
  $('pa-latency').textContent = meanLatency.toFixed(1) + ' ms';
  $('pa-q-latency').textContent = 'Avg queueing: ' + meanQueueLatency.toFixed(1) + ' ms';
  $('pa-recovery').textContent =
    engine.stats.lastConvergenceMs === null ? '—' : engine.stats.lastConvergenceMs.toFixed(1) + ' ms';
  $('pa-algo-time').textContent =
    'Algo CPU time: ' +
    (engine.stats.lastAlgoExecMs === null ? '—' : engine.stats.lastAlgoExecMs.toFixed(3) + ' ms');
  $('control-count').textContent = String(engine.stats.controlMessages);
  $('control-split').textContent =
    engine.stats.lsaMessages + ' LSA · ' + engine.stats.dvMessages + ' DV (' + engine.stats.controlBytes + ' B)';

  $('pa-accounting-note').textContent =
    acct.generated + ' = ' + acct.delivered + ' delivered + ' + acct.dropped + ' dropped + ' + acct.outstanding + ' outstanding';

  const outPct = sent ? (100 * acct.outstanding) / sent : 0;
  $('delivery-breakdown').innerHTML =
    '<div class="q-row">' +
    '<div class="q-row-head"><span><strong>Delivered</strong> (' + delivered + ')</span><span>' + ratio.toFixed(1) + '%</span></div>' +
    '<div class="q-bar"><div class="q-bar-fill" style="width:' + ratio.toFixed(1) + '%;background:#16a34a"></div></div>' +
    '</div>' +
    '<div class="q-row">' +
    '<div class="q-row-head"><span><strong>Dropped</strong> (' + lost + ' · overflow ' + engine.stats.bufferOverflows + ', shaper ' + engine.stats.shaperDrops + ')</span><span>' + lossPct.toFixed(1) + '%</span></div>' +
    '<div class="q-bar"><div class="q-bar-fill" style="width:' + lossPct.toFixed(1) + '%;background:#dc2626"></div></div>' +
    '</div>' +
    '<div class="q-row">' +
    '<div class="q-row-head"><span><strong>Outstanding (In-Transit / Queued)</strong> (' + acct.outstanding + ')</span><span>' + outPct.toFixed(1) + '%</span></div>' +
    '<div class="q-bar"><div class="q-bar-fill q-fill-normal" style="width:' + outPct.toFixed(1) + '%"></div></div>' +
    '</div>';

  drawThroughputChart();
  drawDelayChart();

  // Failure recovery timeline (only events that actually occurred)
  const tlBox = $('recovery-timeline');
  const tl = engine.lastRecoveryTimeline;
  if (!tl) {
    tlBox.innerHTML = '';
  } else {
    const stages = [
      ['Failure / Event Occurred', tl.failureOccurredAt],
      ['Failure Detected', tl.failureDetectedAt],
      ['Routing Updates Exchanged', tl.updatesExchangedAt],
      ['Routes Updated', tl.routesUpdatedAt],
      ['Service Recovered', tl.serviceRecoveredAt],
      ['Network Converged', tl.convergedAt]
    ].filter(([, ts]) => ts !== null && ts !== undefined);

    if (stages.length) {
      tlBox.innerHTML =
        '<div style="font-size:12px;font-weight:600;margin-bottom:4px">Latest Recovery Timeline: ' +
        tl.reason +
        '</div>' +
        stages
          .map(
            ([label, ts]) =>
              '<div class="timeline-row"><span>' +
              label +
              '</span><span class="badge badge-blue tabular">t = ' +
              ts.toFixed(1) +
              ' ms</span></div>'
          )
          .join('');
    } else {
      tlBox.innerHTML = '';
    }
  }

  // Failure recovery & convergence history
  const recList = engine.recoveryHistory || [];
  $('recovery-count').textContent = recList.length + (recList.length === 1 ? ' event' : ' events');
  const recBox = $('recovery-history');
  if (!recList.length) {
    recBox.innerHTML =
      '<div class="empty-state">No failure or topology convergence events recorded yet.</div>';
  } else {
    const table = document.createElement('table');
    table.innerHTML =
      '<tr><th>Event</th><th>Protocol</th><th>Sim Time</th><th>Convergence</th><th>Algo CPU</th></tr>';
    for (const r of recList) {
      const tr = table.insertRow();
      tr.insertCell().textContent = r.reason;
      tr.insertCell().textContent = r.protocol === 'link-state' ? 'Link State' : 'Distance Vector';
      tr.insertCell().textContent = r.startTime.toFixed(1) + ' ms';
      tr.insertCell().textContent = r.convergenceTimeMs.toFixed(1) + ' ms';
      tr.insertCell().textContent = r.algoExecMs.toFixed(3) + ' ms';
    }
    recBox.replaceChildren(table);
  }

  // Link telemetry
  const linkTable = document.createElement('table');
  linkTable.innerHTML =
    '<tr><th>Link</th><th>State</th><th>BW</th><th>Queue (A→B / B→A)</th><th>Util</th><th>Drops</th><th>Avg Q-Delay</th></tr>';
  for (const e of engine.edges) {
    const tr = linkTable.insertRow();
    tr.insertCell().textContent = e.a + ' – ' + e.b;
    const stCell = tr.insertCell();
    const b = document.createElement('span');
    const cState = engine.getEdgeCongestionState(e);
    b.className =
      'badge ' +
      (cState === 'DOWN'
        ? 'badge-red'
        : cState === 'CONGESTED' || cState === 'HIGH'
          ? 'badge-amber'
          : 'badge-green');
    b.textContent = cState === 'HIGH' ? 'HIGH UTIL' : cState;
    stCell.append(b);

    const qs = engine.getEdgeQueues(e);
    const qAB = qs[0];
    const qBA = qs[1];
    const maxUtil = Math.round(engine.getEdgeUtilization(e) * 100);
    const totalDrops = qs.reduce((s, q) => s + q.overflowCount, 0);
    const totalDeq = qs.reduce((s, q) => s + q.dequeuedCount, 0);
    const avgQ = totalDeq
      ? qs.reduce((s, q) => s + q.totalQueueingDelay, 0) / totalDeq
      : 0;

    tr.insertCell().textContent = e.bandwidthMbps + ' Mbps';
    tr.insertCell().textContent =
      (qAB ? qAB.occupancy : 0) + '/' + e.queueCapacity + ' · ' + (qBA ? qBA.occupancy : 0) + '/' + e.queueCapacity;
    tr.insertCell().textContent = maxUtil + '%';
    tr.insertCell().textContent = String(totalDrops);
    tr.insertCell().textContent = avgQ.toFixed(1) + ' ms';
  }
  $('links').replaceChildren(linkTable);

  // Packet trace & contextual packet inspector
  $('pkt-summary').textContent =
    acct.generated + ' generated · ' + acct.delivered + ' delivered · ' + acct.dropped + ' dropped · ' + acct.outstanding + ' outstanding';
  const pktInsp = $('packet-inspector');
  const selPkt = selectedPacketId ? engine.packets.find((p) => p.id === selectedPacketId) : null;
  if (selPkt) {
    pktInsp.style.display = 'block';
    pktInsp.innerHTML =
      '<strong>Packet Inspector — ' +
      selPkt.id +
      ':</strong> ' +
      selPkt.source +
      ' → ' +
      selPkt.destination +
      ' · Size ' +
      selPkt.size +
      ' B · Remaining TTL ' +
      selPkt.ttl +
      ' · Path [' +
      selPkt.path.join(' → ') +
      '] · Delays: Tx ' +
      selPkt.txDelay.toFixed(1) +
      ' ms + Prop ' +
      selPkt.propDelay.toFixed(1) +
      ' ms + Queue ' +
      selPkt.queueingDelay.toFixed(1) +
      ' ms' +
      (selPkt.shaperDelay > 0 ? ' + Shaper ' + selPkt.shaperDelay.toFixed(1) + ' ms' : '') +
      (selPkt.status === 'DELIVERED'
        ? ' = <strong>' + selPkt.delay.toFixed(1) + ' ms</strong>'
        : selPkt.status === 'DROPPED'
          ? ' · <span style="color:#b91c1c">Dropped (' + selPkt.dropReason + ')</span>'
          : ' · ' + selPkt.status);
  } else {
    pktInsp.style.display = 'none';
  }

  const pktBox = $('packets');
  const recent = engine.packets.slice(0, 20);
  if (!recent.length) {
    pktBox.innerHTML =
      '<div class="empty-state">No packets generated yet. Click Start or Step on the Simulator page.</div>';
  } else {
    const pktTable = document.createElement('table');
    pktTable.innerHTML =
      '<tr><th>Packet ID</th><th>Src → Dst</th><th>Size</th><th class="tooltip-hint" title="Time To Live: max remaining router hops before packet is dropped">TTL</th><th>Created</th><th>Path</th><th>Status</th></tr>';
    for (const pkt of recent) {
      const tr = pktTable.insertRow();
      tr.className = 'pkt-row-btn';
      tr.onclick = () => {
        selectedPacketId = pkt.id;
        renderAnalysisPage();
      };
      tr.insertCell().textContent = pkt.id;
      tr.insertCell().textContent = pkt.source + ' → ' + pkt.destination;
      tr.insertCell().textContent = pkt.size + ' B';
      tr.insertCell().textContent = String(pkt.ttl);
      tr.insertCell().textContent = pkt.createdAt.toFixed(1) + ' ms';
      tr.insertCell().textContent = pkt.path.join(' → ');

      const stCell = tr.insertCell();
      const b = document.createElement('span');
      if (pkt.status === 'DELIVERED') {
        b.className = 'badge badge-green';
        b.textContent = 'Delivered (' + pkt.delay.toFixed(1) + ' ms)';
      } else if (pkt.status === 'SHAPED') {
        b.className = 'badge badge-amber';
        b.textContent = 'Shaped';
      } else if (pkt.status === 'IN_FLIGHT') {
        b.className = 'badge badge-blue';
        b.textContent = pkt.queuedAtInterface ? 'Queued (' + pkt.queuedAtInterface + ')' : 'In Flight';
      } else {
        b.className = 'badge badge-red';
        b.textContent = 'Dropped (' + (pkt.dropReason || 'ERR') + ')';
      }
      stCell.append(b);
    }
    pktBox.replaceChildren(pktTable);
  }
}

function renderLogs() {
  const logs = engine.events || [];
  $('log-count').textContent = '(' + logs.length + (logs.length === 1 ? ' event)' : ' events)');
  const el = $('logs');
  if (!logs.length) {
    el.textContent = 'No simulation events recorded yet.';
    return;
  }
  el.replaceChildren(
    ...logs.slice(0, 100).map((e) => {
      const row = document.createElement('div');
      row.className = 'log-row';
      const ts = document.createElement('span');
      ts.className = 'muted tabular';
      ts.textContent = 't=' + e.simTime.toFixed(1).padStart(7, ' ') + 'ms';
      const pill = document.createElement('span');
      pill.className =
        'log-pill ' +
        (e.category === 'routing'
          ? 'log-pill-ctrl'
          : e.category === 'packet'
            ? 'log-pill-pkt'
            : 'log-pill-sys');
      pill.textContent = e.category === 'routing' ? 'CTRL' : e.category === 'packet' ? 'PKT' : 'SYS';
      const msg = document.createElement('span');
      msg.textContent = e.message;
      row.append(ts, pill, msg);
      return row;
    })
  );
}

function updateSequenceStrip(isConverging) {
  const sDetect = $('seq-detect');
  const sExch = $('seq-exchange');
  const sComp = $('seq-compute');
  const sConv = $('seq-converged');
  if (!sDetect) return;

  const tl = engine.lastRecoveryTimeline;
  if (!tl) {
    sDetect.className = 'seq-step';
    sExch.className = 'seq-step';
    sComp.className = 'seq-step';
    sConv.className = 'seq-step done';
    return;
  }

  sDetect.className =
    'seq-step ' + (tl.failureDetectedAt !== null ? 'done' : isConverging ? 'active' : '');
  sExch.className =
    'seq-step ' +
    (tl.updatesExchangedAt !== null
      ? 'done'
      : tl.failureDetectedAt !== null && isConverging
        ? 'active'
        : '');
  sComp.className =
    'seq-step ' +
    (tl.routesUpdatedAt !== null
      ? 'done'
      : tl.updatesExchangedAt !== null && isConverging
        ? 'active'
        : '');
  sConv.className =
    'seq-step ' + (tl.convergedAt !== null && !isConverging ? 'done' : isConverging ? 'active' : '');
}

function render() {
  const route = engine.route;
  const sent = engine.stats.sent;
  const delivered = engine.stats.delivered;
  const ratio = sent ? (100 * delivered) / sent : 0;
  const lossPct = sent ? (100 * engine.stats.lost) / sent : 0;
  const meanLatency = delivered ? engine.stats.totalDelay / delivered : 0;

  // Header indicators
  $('sim-clock').textContent = 't = ' + engine.simTime.toFixed(1) + ' ms';
  const convBadge = $('conv-badge');
  const isConverging = Boolean(engine.activeConvergence || engine.inFlightTriggered > 0);
  convBadge.className = 'badge ' + (isConverging ? 'badge-amber' : 'badge-green');
  convBadge.textContent = isConverging ? 'Converging' : 'Converged';

  const statusEl = $('status');
  if (!route.length) {
    statusEl.className = 'badge badge-red';
    statusEl.textContent = 'Unreachable';
  } else if (engine.running) {
    statusEl.className = 'badge badge-green';
    statusEl.textContent = 'Running';
  } else if (engine.paused) {
    statusEl.className = 'badge badge-amber';
    statusEl.textContent = 'Paused';
  } else {
    statusEl.className = 'badge badge-blue';
    statusEl.textContent = 'Ready';
  }

  // Toolbar Start / Pause / Resume visibility & state
  const startBtn = $('start');
  const stopBtn = $('stop');
  const resumeBtn = $('resume');
  if (engine.paused && engine.trafficActive && !engine.running) {
    startBtn.style.display = 'none';
    resumeBtn.style.display = 'inline-block';
    resumeBtn.disabled = false;
    stopBtn.disabled = true;
  } else {
    startBtn.style.display = 'inline-block';
    startBtn.disabled = engine.running || engine.trafficActive;
    resumeBtn.style.display = 'none';
    resumeBtn.disabled = true;
    stopBtn.disabled = !engine.running;
  }

  // Network alert banner
  const alertEl = $('network-alert');
  const alertText = $('network-alert-text');
  if (!route.length) {
    alertEl.className = 'alert-banner alert-red show';
    alertText.textContent =
      'Network unreachable: No valid path from ' +
      engine.src +
      ' to ' +
      engine.dst +
      '. Restore failed components or add links to resume delivery.';
  } else if (isConverging) {
    alertEl.className = 'alert-banner alert-amber show';
    alertText.textContent =
      'Routing convergence in progress (' +
      (engine.protocol === 'link-state' ? 'LSA flooding & SPF' : 'Bellman-Ford neighbor updates') +
      ')…';
  } else {
    alertEl.className = 'alert-banner';
  }

  // Simulator page essential metrics
  if ($('topo-heading')) {
    $('topo-heading').textContent =
      'Network Topology (' + engine.nodes.length + ' Routers • ' + engine.edges.length + ' Links)';
  }
  $('route').textContent = route.join(' → ') || 'Unreachable';
  if ($('path-chip')) $('path-chip').textContent = route.join(' → ') || 'Unreachable';
  if ($('path-hops')) {
    $('path-hops').textContent = route.length > 1 ? (route.length - 1) + ' hops' : '0 hops';
  }
  const pathCost = pathEdges(route).reduce((s, e) => s + e.routingCost, 0);
  const pathProp = pathEdges(route).reduce((s, e) => s + e.propagationDelay, 0);
  $('cost').textContent = 'Cost: ' + pathCost + ' · Prop: ' + pathProp + ' ms';
  $('delivery-ratio').textContent = ratio.toFixed(1) + '%';
  $('delivery').textContent = delivered + ' / ' + sent + ' packets';
  $('latency').textContent = meanLatency.toFixed(1) + ' ms';
  $('loss').textContent = lossPct.toFixed(1) + '% packet loss';
  $('recovery').textContent =
    engine.stats.lastConvergenceMs === null ? '—' : engine.stats.lastConvergenceMs.toFixed(1) + ' ms';
  $('algo-time').textContent =
    'Algo CPU: ' +
    (engine.stats.lastAlgoExecMs === null ? '—' : engine.stats.lastAlgoExecMs.toFixed(3) + ' ms');

  const nextEvt = engine.queue.peek();
  $('next-event').textContent = nextEvt
    ? 'Queue: ' + engine.queue.size + ' · Next: ' + nextEvt.type + ' @ ' + nextEvt.time.toFixed(1) + ' ms'
    : 'Queue: empty';

  updateSequenceStrip(isConverging);
  renderShaperStatus();
  renderFlowList();
  renderTopology();
  renderSelectedElement();
  renderLogs();

  if (activePage === 'routing') {
    renderRoutingPage();
  } else if (activePage === 'analysis') {
    renderAnalysisPage();
  }
}

function renderShaperStatus() {
  const el = $('shaper-status');
  if (!el) return;
  const s = engine.shaper.getSummary(engine.simTime);
  if (s.mode === 'none') {
    el.textContent = 'Shaper disabled (baseline).';
    return;
  }
  const label = s.mode === 'leaky-bucket' ? 'Leaky Bucket' : 'Token Bucket';
  const tokStr = s.tokens !== null ? ' · tokens ' + s.tokens : '';
  el.textContent =
    label +
    ': wait ' +
    s.waitingCount +
    tokStr +
    ' · delayed ' +
    s.delayedCount +
    ' · dropped ' +
    s.droppedCount;
}

function renderFlowList() {
  const listEl = $('flow-list');
  if (!listEl) return;
  listEl.replaceChildren(
    ...engine.flows.map((f) => {
      const chip = document.createElement('div');
      chip.className = 'flow-chip';
      const info = document.createElement('span');
      info.textContent =
        f.id + ': ' + f.src + '→' + f.dst + ' (' + f.rate + ' pkt/s, ' + f.packetSize + ' B)';
      chip.append(info);
      if (f.id !== 'FLOW-1') {
        const rm = document.createElement('button');
        rm.className = 'btn-sm btn-danger';
        rm.textContent = '×';
        rm.title = 'Remove flow';
        rm.onclick = () => {
          engine.removeFlow(f.id);
          render();
        };
        chip.append(rm);
      }
      return chip;
    })
  );
}

function resetSimulation() {
  stopLoop();
  const shaperCfg = readShaperConfig();
  engine.reset({
    protocol: $('protocol').value,
    policy: $('policy').value,
    rate: readRate(),
    packetSize: readPacketSize(),
    failureDetectionDelay: readDetectDelay(),
    shaperMode: shaperCfg.mode,
    shaperBucketCapacity: shaperCfg.bucketCapacity,
    shaperRate: shaperCfg.rate,
    shaperQueueCapacity: shaperCfg.queueCapacity,
    highUtilThreshold: Number($('thresh-high').value) || 70,
    congestedThreshold: Number($('thresh-cong').value) || 90
  });
  inspectedRouter = 'R1';
  selectedTarget = 'n:R1';
  populateOptions();
  syncInputsFromEngine();
  $('inspect-router').value = inspectedRouter;
  $('target').value = selectedTarget;
  render();
}

// Navigation tabs
document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.onclick = () => switchPage(btn.dataset.page);
});

// Collapsible configuration drawer
$('toggle-config').onclick = () => {
  const ws = $('sim-workspace');
  const collapsed = ws.classList.toggle('config-collapsed');
  $('toggle-config').textContent = collapsed ? 'Show Configuration' : 'Hide Configuration';
};

// Playback & controls
$('start').onclick = () => {
  engine.setPrimaryFlow($('src').value, $('dst').value, readRate(), readPacketSize());
  engine.failureDetectionDelay = readDetectDelay();
  engine.setShaper(readShaperConfig());
  engine.setCongestionThresholds($('thresh-high').value, $('thresh-cong').value);
  engine.startTraffic();
  startLoop();
  render();
};

$('stop').onclick = () => {
  engine.pause();
  stopLoop();
  render();
};

$('resume').onclick = () => {
  engine.resume();
  startLoop();
  render();
};

$('step').onclick = () => {
  if (engine.running) {
    engine.pause();
    stopLoop();
  }
  engine.setPrimaryFlow($('src').value, $('dst').value, readRate(), readPacketSize());
  engine.failureDetectionDelay = readDetectDelay();
  engine.setShaper(readShaperConfig());
  engine.stepOnce();
  render();
};

$('reset').onclick = resetSimulation;

$('demo-congestion').onclick = () => {
  stopLoop();
  engine.loadCongestionDemo({
    protocol: $('protocol').value,
    policy: $('policy').value,
    shaperMode: $('shaper-mode').value,
    shaperBucketCapacity: readShaperConfig().bucketCapacity,
    shaperRate: readShaperConfig().rate
  });
  inspectedRouter = 'R1';
  selectedTarget = 'e:' + key('R1', 'R2');
  populateOptions();
  syncInputsFromEngine();
  $('inspect-router').value = inspectedRouter;
  $('target').value = selectedTarget;
  render();
};

$('fail').onclick = () => {
  engine.failureDetectionDelay = readDetectDelay();
  engine.toggleTargetFailure($('target').value);
  render();
};

$('random').onclick = () => {
  engine.failureDetectionDelay = readDetectDelay();
  const targets = [
    ...engine.nodes.filter((n) => n.up).map((n) => 'n:' + n.id),
    ...engine.edges.filter((e) => engine.usable(e)).map((e) => 'e:' + key(e.a, e.b))
  ];
  if (targets.length) {
    const pick = targets[Math.floor(Math.random() * targets.length)];
    selectTarget(pick);
    engine.toggleTargetFailure(pick);
    render();
  }
};

$('restore').onclick = () => {
  engine.restoreAll();
  render();
};

$('load').onclick = () => {
  const k = $('cong').value;
  const edge = engine.edges.find((e) => key(e.a, e.b) === k);
  const bgInput = Math.max(0, Math.min(200, Number($('bg-rate').value) || 0));
  if (edge && edge.bgRate > 0 && bgInput === edge.bgRate) {
    engine.setEdgeBackgroundRate(k, 0);
  } else {
    engine.setEdgeBackgroundRate(k, bgInput);
  }
  render();
};

$('thresh-high').onchange = () => {
  engine.setCongestionThresholds($('thresh-high').value, $('thresh-cong').value);
  render();
};

$('thresh-cong').onchange = () => {
  engine.setCongestionThresholds($('thresh-high').value, $('thresh-cong').value);
  render();
};

$('shaper-mode').onchange = () => {
  engine.setShaper(readShaperConfig());
  render();
};

$('shaper-cap').onchange = () => {
  engine.setShaper(readShaperConfig());
  render();
};

$('shaper-rate').onchange = () => {
  engine.setShaper(readShaperConfig());
  render();
};

$('add-flow').onclick = () => {
  const s = $('extra-src').value;
  const d = $('extra-dst').value;
  const r = Math.max(1, Math.min(200, Number($('extra-rate').value) || 5));
  const sz = Math.max(64, Math.min(9000, Math.floor(Number($('extra-size').value) || 512)));
  if (s === d) return alert('Choose distinct Source and Destination routers for the flow.');
  engine.addFlow({ src: s, dst: d, rate: r, packetSize: sz });
  render();
};

$('target').onchange = () => selectTarget($('target').value);

$('protocol').onchange = () => {
  engine.setProtocol($('protocol').value);
  render();
};

$('policy').onchange = () => {
  engine.setPolicy($('policy').value);
  render();
};

$('src').onchange = () => {
  engine.setPrimaryFlow($('src').value, $('dst').value, readRate(), readPacketSize());
  render();
};

$('dst').onchange = () => {
  engine.setPrimaryFlow($('src').value, $('dst').value, readRate(), readPacketSize());
  render();
};

$('rate').onchange = () => {
  engine.setPrimaryFlow($('src').value, $('dst').value, readRate(), readPacketSize());
  render();
};

$('pkt-size').onchange = () => {
  engine.setPrimaryFlow($('src').value, $('dst').value, readRate(), readPacketSize());
  render();
};

$('detect-delay').onchange = () => {
  engine.failureDetectionDelay = readDetectDelay();
};

$('inspect-router').onchange = () => {
  inspectedRouter = $('inspect-router').value;
  selectedTarget = 'n:' + inspectedRouter;
  $('target').value = selectedTarget;
  render();
};

$('addnode').onclick = () => {
  const id = $('nodeid').value.trim();
  if (
    !/^[A-Za-z0-9_-]{1,12}$/.test(id) ||
    engine.nodes.some((n) => n.id === id) ||
    engine.nodes.length >= 16
  ) {
    return alert('Use a unique ID (letters, digits, _ or -); maximum 16 routers.');
  }
  engine.addNode(id);
  populateOptions();
  selectTarget('n:' + id);
};

$('delnode').onclick = () => {
  const id = $('nodeid').value.trim();
  if (engine.nodes.length <= 2 || !engine.nodes.some((n) => n.id === id)) {
    return alert('Keep at least two routers and enter an existing ID.');
  }
  engine.removeNode(id);
  populateOptions();
  render();
};

$('insertbetween').onclick = () => {
  const linkVal = $('split-link')?.value || '';
  const edge = engine.edges.find((e) => key(e.a, e.b) === linkVal);
  if (!edge) {
    return alert('Choose an existing link to insert a router on.');
  }
  const id = ($('split-nodeid')?.value || '').trim() || engine.suggestNextRouterId();
  const res = engine.insertRouterBetween(edge.a, edge.b, id);
  if (!res) {
    return alert('Use a unique ID (letters, digits, _ or -); maximum 16 routers.');
  }
  populateOptions();
  selectTarget('n:' + id);
};

$('addlink').onclick = () => {
  const a = $('from').value;
  const b = $('to').value;
  const bandwidthMbps = Number($('bw').value);
  const propagationDelay = Number($('prop-delay').value);
  const routingCost = Number($('weight').value);
  const queueCapacity = Number($('cap').value);
  if (
    a === b ||
    !Number.isFinite(bandwidthMbps) ||
    bandwidthMbps < 0.01 ||
    bandwidthMbps > 1000 ||
    !Number.isFinite(propagationDelay) ||
    propagationDelay < 0.1 ||
    propagationDelay > 1000 ||
    !Number.isFinite(routingCost) ||
    routingCost < 1 ||
    routingCost > 1000 ||
    !Number.isInteger(queueCapacity) ||
    queueCapacity < 1 ||
    queueCapacity > 200
  ) {
    return alert('Choose distinct routers and valid bandwidth, delay, cost, and queue capacity.');
  }
  engine.upsertEdge(a, b, { bandwidthMbps, propagationDelay, routingCost, queueCapacity });
  populateOptions();
  selectTarget('e:' + key(a, b));
};

$('dellink').onclick = () => {
  engine.removeEdge($('from').value, $('to').value);
  populateOptions();
  render();
};

// Segmented sub-tabs on Performance Analysis
document.querySelectorAll('.seg-tab').forEach((btn) => {
  btn.onclick = () => {
    activeSubPage = btn.dataset.subpage;
    document.querySelectorAll('.seg-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.subpage === activeSubPage);
    });
    document.querySelectorAll('.sub-page').forEach((p) => {
      p.classList.toggle('active', p.id === 'subpage-' + activeSubPage);
    });
    renderAnalysisPage();
  };
});

// Router drag-and-drop on SVG canvas
window.addEventListener('mousemove', (ev) => {
  if (!dragState) return;
  const dx = (ev.clientX - dragState.startX) * dragState.scaleX;
  const dy = (ev.clientY - dragState.startY) * dragState.scaleY;
  if (Math.hypot(dx, dy) > 4) dragState.moved = true;
  if (dragState.moved) {
    const node = engine.nodes.find((n) => n.id === dragState.nodeId);
    if (node) {
      node.x = Math.max(40, Math.min(760, Math.round(dragState.origX + dx)));
      node.y = Math.max(35, Math.min(365, Math.round(dragState.origY + dy)));
      renderTopology();
    }
  }
});

window.addEventListener('mouseup', () => {
  if (dragState) {
    setTimeout(() => {
      dragState = null;
    }, 0);
  }
});

// Phase 6 comparison runners
$('cmp-scenario').onchange = () => renderRoutingComparison();

$('run-routing-cmp').onclick = () => {
  const scenarioId = $('cmp-scenario').value;
  const seed = Number($('cmp-seed').value) || 42;
  lastRoutingComparison = Benchmark.compareRoutingAlgorithms(engine, { scenarioId, seed });
  renderRoutingComparison();
};

$('run-shaping-cmp').onclick = () => {
  const bucketCapacity = Number($('shp-cap').value) || 8;
  const shaperRate = Number($('shp-rate').value) || 11;
  const seed = Number($('shp-seed').value) || 42;
  lastShapingComparison = Benchmark.compareTrafficShapers(engine, {
    scenarioId: 'network-congestion',
    bucketCapacity,
    shaperRate,
    seed
  });
  renderShapingComparison();
};

function downloadFile(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$('export').onclick = () => {
  const payload = Benchmark.buildJsonReport({
    engine,
    routingComparison: lastRoutingComparison,
    shapingComparison: lastShapingComparison
  });
  downloadFile(JSON.stringify(payload, null, 2), 'netrescue-report.json', 'application/json');
};

$('export-csv').onclick = () => {
  const csv = Benchmark.buildCsvReport({
    engine,
    routingComparison: lastRoutingComparison,
    shapingComparison: lastShapingComparison
  });
  downloadFile('\uFEFF' + csv, 'netrescue-report.csv', 'text/csv;charset=utf-8');
};

$('export-pdf').onclick = () => {
  const pdfBytes = PdfExport.buildPdfReport({
    engine,
    routingComparison: lastRoutingComparison,
    shapingComparison: lastShapingComparison
  });
  downloadFile(pdfBytes, 'netrescue-report.pdf', 'application/pdf');
};

// Initialize UI
populateOptions();
syncInputsFromEngine();
$('inspect-router').value = inspectedRouter;
$('target').value = selectedTarget;
render();
