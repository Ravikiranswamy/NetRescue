(function (global) {
  'use strict';

  const PAGE_W = 612; // US Letter width (pt)
  const PAGE_H = 792; // US Letter height (pt)
  const MARGIN_X = 40;
  const MARGIN_TOP = 52;
  const MARGIN_BOTTOM = 48;
  const CONTENT_W = PAGE_W - MARGIN_X * 2; // 532 pt

  const ASCII_MAP = {
    '\u2192': '->',
    '\u2190': '<-',
    '\u2194': '<->',
    '\u2014': '-',
    '\u2013': '-',
    '\u2212': '-',
    '\u2018': "'",
    '\u2019': "'",
    '\u201c': '"',
    '\u201d': '"',
    '\u2026': '...',
    '\u00d7': 'x',
    '\u2265': '>=',
    '\u2264': '<=',
    '\u221e': 'Inf',
    '\u2022': '*',
    '\u00b7': '-',
    '\u2713': 'OK'
  };

  /**
   * Normalize dynamic strings to ASCII/WinAnsi-safe text for PDF Type1 fonts.
   */
  function normalizePdfText(value) {
    if (value === null || value === undefined) return 'N/A';
    let text = String(value);
    for (const [src, dst] of Object.entries(ASCII_MAP)) {
      text = text.split(src).join(dst);
    }
    let out = '';
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 10 || (code >= 32 && code <= 126) || (code >= 160 && code <= 255)) {
        out += text[i];
      } else if (code !== 13) {
        out += '?';
      }
    }
    return out;
  }

  function escapePdfString(text) {
    const safe = normalizePdfText(text);
    return safe
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
  }

  function estimateCharWidth(ch, fontSize) {
    if (ch === ' ' || ch === '.' || ch === ',' || ch === ':' || ch === ';' || ch === 'i' || ch === 'l' || ch === '!' || ch === '|') {
      return fontSize * 0.28;
    }
    if (ch === 'I' || ch === 'j' || ch === 'f' || ch === 't' || ch === 'r' || ch === '(' || ch === ')' || ch === '-') {
      return fontSize * 0.34;
    }
    if (ch === 'm' || ch === 'w' || ch === 'M' || ch === 'W' || ch === '@' || ch === '%' || ch === 'Q' || ch === 'G') {
      return fontSize * 0.78;
    }
    if (ch >= 'A' && ch <= 'Z') {
      return fontSize * 0.64;
    }
    return fontSize * 0.52;
  }

  function estimateTextWidth(text, fontSize) {
    let w = 0;
    for (let i = 0; i < text.length; i++) {
      w += estimateCharWidth(text[i], fontSize);
    }
    return w;
  }

  function wrapText(text, maxWidth, fontSize) {
    const normalized = normalizePdfText(text);
    const paragraphs = normalized.split('\n');
    const lines = [];

    for (const para of paragraphs) {
      if (!para) {
        lines.push('');
        continue;
      }
      const words = para.split(/\s+/);
      let current = '';

      for (const word of words) {
        if (!current) {
          if (estimateTextWidth(word, fontSize) <= maxWidth) {
            current = word;
          } else {
            // Hard-break long tokens (e.g., long route strings)
            let chunk = '';
            for (let i = 0; i < word.length; i++) {
              const cand = chunk + word[i];
              if (chunk && estimateTextWidth(cand, fontSize) > maxWidth) {
                lines.push(chunk);
                chunk = word[i];
              } else {
                chunk = cand;
              }
            }
            current = chunk;
          }
        } else {
          const candidate = current + ' ' + word;
          if (estimateTextWidth(candidate, fontSize) <= maxWidth) {
            current = candidate;
          } else {
            lines.push(current);
            if (estimateTextWidth(word, fontSize) <= maxWidth) {
              current = word;
            } else {
              let chunk = '';
              for (let i = 0; i < word.length; i++) {
                const cand = chunk + word[i];
                if (chunk && estimateTextWidth(cand, fontSize) > maxWidth) {
                  lines.push(chunk);
                  chunk = word[i];
                } else {
                  chunk = cand;
                }
              }
              current = chunk;
            }
          }
        }
      }
      if (current) lines.push(current);
    }

    return lines.length ? lines : [''];
  }

  function rgbFill(r, g, b) {
    return `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`;
  }

  function rgbStroke(r, g, b) {
    return `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} RG`;
  }

  class PdfDocBuilder {
    constructor(headerLabel) {
      this.headerLabel = normalizePdfText(headerLabel || 'NetRescue Simulation Report');
      this.pages = [];
      this.currentOps = [];
      this.y = PAGE_H - MARGIN_TOP;
      this.newPage(true);
    }

    newPage(isFirst = false) {
      if (this.currentOps.length) {
        this.pages.push(this.currentOps);
      }
      this.currentOps = [];
      this.y = PAGE_H - (isFirst ? 36 : MARGIN_TOP);
    }

    ensureSpace(neededHeight) {
      if (this.y - neededHeight < MARGIN_BOTTOM) {
        this.newPage(false);
        return true;
      }
      return false;
    }

    drawTextLine(text, x, y, fontKey = 'F1', size = 9, color = [0.06, 0.09, 0.16]) {
      this.currentOps.push('BT');
      this.currentOps.push(`/${fontKey} ${size} Tf`);
      this.currentOps.push(rgbFill(color[0], color[1], color[2]));
      this.currentOps.push(`1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm`);
      this.currentOps.push(`(${escapePdfString(text)}) Tj`);
      this.currentOps.push('ET');
    }

    drawRect(x, y, w, h, fillRgb, strokeRgb = null, lineWidth = 0.5) {
      this.currentOps.push('q');
      if (fillRgb) this.currentOps.push(rgbFill(fillRgb[0], fillRgb[1], fillRgb[2]));
      if (strokeRgb) {
        this.currentOps.push(rgbStroke(strokeRgb[0], strokeRgb[1], strokeRgb[2]));
        this.currentOps.push(`${lineWidth.toFixed(2)} w`);
      }
      this.currentOps.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re`);
      if (fillRgb && strokeRgb) this.currentOps.push('B');
      else if (fillRgb) this.currentOps.push('f');
      else this.currentOps.push('S');
      this.currentOps.push('Q');
    }

    drawLine(x1, y1, x2, y2, strokeRgb = [0.8, 0.84, 0.88], lineWidth = 0.6) {
      this.currentOps.push('q');
      this.currentOps.push(rgbStroke(strokeRgb[0], strokeRgb[1], strokeRgb[2]));
      this.currentOps.push(`${lineWidth.toFixed(2)} w`);
      this.currentOps.push(`${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
      this.currentOps.push('Q');
    }

    addTitleBanner(title, subtitle) {
      const boxH = 52;
      this.drawRect(MARGIN_X, this.y - boxH, CONTENT_W, boxH, [0.09, 0.15, 0.27]);
      this.drawRect(MARGIN_X, this.y - boxH, 5, boxH, [0.15, 0.39, 0.92]);
      this.drawTextLine(title, MARGIN_X + 16, this.y - 22, 'F2', 15, [1, 1, 1]);
      this.drawTextLine(subtitle, MARGIN_X + 16, this.y - 39, 'F1', 8.5, [0.82, 0.88, 0.96]);
      this.y -= boxH + 14;
    }

    addSectionHeading(title) {
      this.ensureSpace(28);
      this.y -= 4;
      this.drawTextLine(title, MARGIN_X, this.y - 11, 'F2', 11, [0.09, 0.15, 0.27]);
      this.drawLine(MARGIN_X, this.y - 16, MARGIN_X + CONTENT_W, this.y - 16, [0.15, 0.39, 0.92], 1.0);
      this.y -= 24;
    }

    addParagraph(text, fontSize = 8.5, color = [0.2, 0.25, 0.33]) {
      const lines = wrapText(text, CONTENT_W, fontSize);
      const lineH = fontSize + 3.5;
      for (const line of lines) {
        this.ensureSpace(lineH + 2);
        this.drawTextLine(line, MARGIN_X, this.y - fontSize, 'F1', fontSize, color);
        this.y -= lineH;
      }
      this.y -= 4;
    }

    addTable(headers, rows, colFractions, options = {}) {
      const fontSize = options.fontSize || 8;
      const lineH = fontSize + 3;
      const padX = 5;
      const padY = 4;
      const colWidths = colFractions.map((f) => f * CONTENT_W);

      const drawHeaderRow = () => {
        const wrappedCols = headers.map((h, i) =>
          wrapText(h, Math.max(12, colWidths[i] - padX * 2), fontSize)
        );
        const maxLines = Math.max(...wrappedCols.map((w) => w.length));
        const rowH = maxLines * lineH + padY * 2;
        this.ensureSpace(rowH + 16);

        const topY = this.y;
        const botY = topY - rowH;
        this.drawRect(MARGIN_X, botY, CONTENT_W, rowH, [0.12, 0.16, 0.24], [0.12, 0.16, 0.24], 0.4);

        let cx = MARGIN_X;
        for (let i = 0; i < headers.length; i++) {
          if (i > 0) {
            this.drawLine(cx, botY, cx, topY, [0.25, 0.32, 0.42], 0.4);
          }
          const lines = wrappedCols[i];
          for (let li = 0; li < lines.length; li++) {
            const ty = topY - padY - fontSize - li * lineH;
            this.drawTextLine(lines[li], cx + padX, ty, 'F2', fontSize, [1, 1, 1]);
          }
          cx += colWidths[i];
        }
        this.y = botY;
      };

      drawHeaderRow();

      rows.forEach((row, rIdx) => {
        const wrappedCols = row.map((cell, i) =>
          wrapText(cell === null || cell === undefined ? '' : String(cell), Math.max(12, colWidths[i] - padX * 2), fontSize)
        );
        const maxLines = Math.max(...wrappedCols.map((w) => w.length));
        const rowH = maxLines * lineH + padY * 2;

        if (this.y - rowH < MARGIN_BOTTOM) {
          this.newPage(false);
          drawHeaderRow();
        }

        const topY = this.y;
        const botY = topY - rowH;
        const bg = rIdx % 2 === 1 ? [0.97, 0.98, 0.99] : [1, 1, 1];
        this.drawRect(MARGIN_X, botY, CONTENT_W, rowH, bg, [0.8, 0.84, 0.88], 0.4);

        let cx = MARGIN_X;
        for (let i = 0; i < row.length; i++) {
          if (i > 0) {
            this.drawLine(cx, botY, cx, topY, [0.85, 0.88, 0.92], 0.4);
          }
          const isBold = Boolean(options.firstColBold && i === 0);
          const lines = wrappedCols[i];
          for (let li = 0; li < lines.length; li++) {
            const ty = topY - padY - fontSize - li * lineH;
            this.drawTextLine(lines[li], cx + padX, ty, isBold ? 'F2' : 'F1', fontSize, [0.06, 0.09, 0.16]);
          }
          cx += colWidths[i];
        }
        this.y = botY;
      });

      this.y -= 10;
    }

    build() {
      if (this.currentOps.length) {
        this.pages.push(this.currentOps);
        this.currentOps = [];
      }

      const totalPages = this.pages.length;
      const stampedStreams = this.pages.map((ops, idx) => {
        const chrome = [];
        const pageNum = idx + 1;
        if (pageNum > 1) {
          chrome.push('BT', '/F2 8 Tf', rgbFill(0.28, 0.34, 0.42), `1 0 0 1 ${MARGIN_X} ${PAGE_H - 28} Tm`, `(${escapePdfString(this.headerLabel)}) Tj`, 'ET');
          chrome.push('q', rgbStroke(0.8, 0.84, 0.88), '0.60 w', `${MARGIN_X} ${PAGE_H - 34} m ${PAGE_W - MARGIN_X} ${PAGE_H - 34} l S`, 'Q');
        }
        // Footer on all pages
        chrome.push('q', rgbStroke(0.8, 0.84, 0.88), '0.60 w', `${MARGIN_X} 34 m ${PAGE_W - MARGIN_X} 34 l S`, 'Q');
        chrome.push('BT', '/F1 8 Tf', rgbFill(0.39, 0.45, 0.55), `1 0 0 1 ${MARGIN_X} 22 Tm`, `(NetRescue Discrete-Event Network Simulator) Tj`, 'ET');
        const pageStr = `Page ${pageNum} of ${totalPages}`;
        const pageStrW = estimateTextWidth(pageStr, 8);
        chrome.push('BT', '/F1 8 Tf', rgbFill(0.39, 0.45, 0.55), `1 0 0 1 ${(PAGE_W - MARGIN_X - pageStrW).toFixed(2)} 22 Tm`, `(${pageStr}) Tj`, 'ET');

        return ops.concat(chrome).join('\n');
      });

      // Assemble PDF 1.4 objects
      // 1: Catalog, 2: Pages, 3: F1 Helvetica, 4: F2 Helvetica-Bold, 5: F3 Courier
      // Then for each page i: Page object (6 + 2*i), Content stream object (6 + 2*i + 1)
      const objects = [];
      const pageObjIds = [];

      objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
      objects.push(''); // placeholder for Pages (obj 2)
      objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n');
      objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n');
      objects.push('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>\nendobj\n');

      for (let i = 0; i < stampedStreams.length; i++) {
        const pageId = 6 + i * 2;
        const contentId = pageId + 1;
        pageObjIds.push(pageId);
        const streamBody = stampedStreams[i];

        objects.push(
          `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
        );
        objects.push(
          `${contentId} 0 obj\n<< /Length ${streamBody.length} >>\nstream\n${streamBody}\nendstream\nendobj\n`
        );
      }

      objects[1] = `2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>\nendobj\n`;

      const header = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
      const chunks = [header];
      const offsets = [0];
      let cursor = header.length;

      for (const obj of objects) {
        offsets.push(cursor);
        chunks.push(obj);
        cursor += obj.length;
      }

      const xrefOffset = cursor;
      let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
      for (let i = 1; i <= objects.length; i++) {
        xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
      }
      xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
      chunks.push(xref);

      const fullStr = chunks.join('');
      const bytes = new Uint8Array(fullStr.length);
      for (let i = 0; i < fullStr.length; i++) {
        bytes[i] = fullStr.charCodeAt(i) & 0xff;
      }
      return bytes;
    }
  }

  function fmtNum(val, digits = 2, suffix = '') {
    if (val === null || val === undefined || !Number.isFinite(Number(val))) return 'N/A';
    return `${Number(val).toFixed(digits)}${suffix}`;
  }

  /**
   * Build a professional multi-section PDF report (Uint8Array) directly from
   * current in-memory simulation and benchmark comparison state.
   */
  function buildPdfReport({ engine, routingComparison, shapingComparison } = {}) {
    const generatedAt = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    const doc = new PdfDocBuilder('NetRescue Simulation & Performance Report');

    doc.addTitleBanner(
      'NetRescue Simulation & Performance Report',
      `Generated: ${generatedAt}  |  Discrete-Event Network Simulator`
    );

    if (engine) {
      const acct = engine.getPacketAccounting();
      const delivered = acct.delivered;
      const sent = acct.generated;
      const pdr = sent ? (100 * delivered) / sent : 0;
      const lossPct = sent ? (100 * acct.dropped) / sent : 0;
      const meanDelay = delivered ? engine.stats.totalDelay / delivered : 0;
      const meanQDelay = delivered ? engine.stats.totalQueueingDelay / delivered : 0;
      const meanTxDelay = delivered ? engine.stats.totalTxDelay / delivered : 0;
      const meanPropDelay = delivered ? engine.stats.totalPropDelay / delivered : 0;
      const meanShaperDelay = delivered ? engine.stats.totalShaperDelay / delivered : 0;
      const throughputMbps =
        engine.simTime > 0 ? (engine.stats.deliveredBytes * 8) / (engine.simTime * 1000) : 0;
      const shaper = engine.shaper.getSummary(engine.simTime);

      // 1. Simulation Overview
      doc.addSectionHeading('1. Active Simulation Overview & Configuration');
      doc.addTable(
        ['Parameter', 'Configured / Measured Value'],
        [
          ['Routing Protocol', engine._protocolLabel()],
          ['Routing Policy', engine.policy === 'adaptive' ? 'Congestion-aware (Experimental)' : 'Shortest cost'],
          ['Primary Flow', `${engine.src} -> ${engine.dst} (${engine.rate} pkt/s, ${engine.packetSize} B)`],
          ['Active Forwarding Path', engine.route.length ? engine.route.join(' -> ') : 'UNREACHABLE'],
          ['Simulation Clock', `${engine.simTime.toFixed(1)} ms`],
          ['Failure Detection Delay', `${engine.failureDetectionDelay} ms`],
          ['Topology Size', `${engine.nodes.length} routers / ${engine.edges.length} links`],
          ['Scenario Mode', engine.scenarioName || 'Custom / Interactive'],
          [
            'Traffic Shaper',
            shaper.mode === 'none'
              ? 'Disabled (Baseline)'
              : `${shaper.mode} (cap=${shaper.bucketCapacity} pkt, rate=${shaper.rate} pkt/s, delayed=${shaper.delayedCount}, dropped=${shaper.droppedCount})`
          ]
        ],
        [0.34, 0.66],
        { firstColBold: true }
      );

      // 2. Traffic Flows
      if (engine.flows && engine.flows.length) {
        doc.addSectionHeading('2. Configured Traffic Flows');
        doc.addTable(
          ['Flow ID', 'Source', 'Destination', 'Rate (pkt/s)', 'Packet Size (B)', 'Status'],
          engine.flows.map((f) => [
            f.id,
            f.src,
            f.dst,
            String(f.rate),
            String(f.packetSize),
            f.enabled ? 'Enabled' : 'Disabled'
          ]),
          [0.18, 0.16, 0.16, 0.16, 0.18, 0.16]
        );
      }

      // 3. Performance Metrics
      doc.addSectionHeading('3. Packet Accounting & QoS Performance Summary');
      doc.addTable(
        ['Metric', 'Value', 'Notes / Units'],
        [
          ['Packets Generated', String(acct.generated), 'Total primary + extra flow packets'],
          ['Packets Delivered', String(acct.delivered), `${pdr.toFixed(2)}% Packet Delivery Ratio`],
          ['Packets Dropped', String(acct.dropped), `${lossPct.toFixed(2)}% packet loss`],
          ['Packets Outstanding', String(acct.outstanding), acct.consistent ? 'Accounting balanced (Gen = Del + Drop + Out)' : 'Inconsistent'],
          ['Throughput', `${throughputMbps.toFixed(4)} Mbps`, `${engine.stats.deliveredBytes} delivered bytes`],
          ['Mean End-to-End Delay', `${meanDelay.toFixed(2)} ms`, 'Shaper + Queue + Tx + Prop'],
          ['Mean Queueing Delay', `${meanQDelay.toFixed(2)} ms`, 'FIFO wait time across hops'],
          ['Mean Transmission Delay', `${meanTxDelay.toFixed(2)} ms`, 'Serialization across hops'],
          ['Mean Propagation Delay', `${meanPropDelay.toFixed(2)} ms`, 'Signal propagation across hops'],
          ['Mean Shaper Delay', `${meanShaperDelay.toFixed(2)} ms`, 'Ingress shaper holding time'],
          ['Last Convergence Time', engine.stats.lastConvergenceMs !== null ? `${engine.stats.lastConvergenceMs.toFixed(1)} ms` : 'N/A', 'Simulated network time'],
          ['Last Outage Duration', engine.stats.lastOutageMs !== null ? `${engine.stats.lastOutageMs.toFixed(1)} ms` : 'N/A', 'Simulated time without valid route'],
          ['Algorithm CPU Time', `${engine.stats.totalAlgoExecMs.toFixed(3)} ms`, 'Host JS execution time (separate from sim time)'],
          ['Control Overhead', `${engine.stats.controlMessages} msgs`, `${engine.stats.lsaMessages} LSA, ${engine.stats.dvMessages} DV (${engine.stats.controlBytes} B)`],
          ['Link Buffer Overflows', String(engine.stats.bufferOverflows), `Max queue util: ${engine.getMaxQueueUtilization().toFixed(1)}%`],
          ['Shaper Drops', String(engine.stats.shaperDrops), 'Dropped at ingress traffic shaper']
        ],
        [0.32, 0.24, 0.44],
        { firstColBold: true }
      );

      // 4. Link & Queue Telemetry
      doc.addSectionHeading('4. Link Configuration & Directional Queue Telemetry');
      const linkRows = [];
      for (const e of engine.edges) {
        const qs = engine.getEdgeQueues(e);
        const cState = engine.getEdgeCongestionState(e);
        const qInfo = qs
          .map((q) => `${q.from}->${q.to}: ${q.occupancy}/${q.maxCapacity} (peak ${q.peakOccupancy})`)
          .join('; ');
        const txSum = qs.reduce((s, q) => s + q.transmittedCount, 0);
        const dropSum = qs.reduce((s, q) => s + q.overflowCount, 0);
        const deqSum = qs.reduce((s, q) => s + q.dequeuedCount, 0);
        const avgQ = deqSum ? qs.reduce((s, q) => s + q.totalQueueingDelay, 0) / deqSum : 0;
        linkRows.push([
          `${e.a}-${e.b}`,
          cState,
          `${e.bandwidthMbps} Mbps`,
          `${e.propagationDelay} ms`,
          String(e.routingCost),
          qInfo,
          String(txSum),
          String(dropSum),
          `${avgQ.toFixed(1)} ms`
        ]);
      }
      doc.addTable(
        ['Link', 'State', 'BW', 'Prop', 'Cost', 'Directional Queues', 'Tx', 'Drop', 'Avg Q'],
        linkRows,
        [0.10, 0.10, 0.10, 0.08, 0.06, 0.33, 0.07, 0.07, 0.09],
        { fontSize: 7.5 }
      );

      // 5. Failure Recovery & Convergence History
      doc.addSectionHeading('5. Failure Recovery & Convergence History');
      if (engine.recoveryHistory && engine.recoveryHistory.length) {
        doc.addTable(
          ['Event', 'Protocol', 'Start (ms)', 'Detect (ms)', 'Propagate (ms)', 'Converge (ms)', 'Algo CPU (ms)'],
          engine.recoveryHistory.map((r) => [
            r.reason,
            r.protocol === 'link-state' ? 'Link State' : 'Distance Vector',
            r.startTime.toFixed(1),
            r.detectionTimeMs.toFixed(1),
            r.propagationTimeMs.toFixed(1),
            r.convergenceTimeMs.toFixed(1),
            r.algoExecMs.toFixed(3)
          ]),
          [0.26, 0.16, 0.11, 0.11, 0.12, 0.12, 0.12],
          { fontSize: 7.5 }
        );
      } else {
        doc.addParagraph('No failure or topology convergence events recorded in this session.');
      }

      // 6. Recent Packet Trace
      doc.addSectionHeading('6. Recent Packet Trace');
      if (engine.packets && engine.packets.length) {
        const maxTrace = 40;
        const traceSlice = engine.packets.slice(0, maxTrace);
        if (sent > engine.packets.length) {
          doc.addParagraph(
            `Note: SimEngine buffers the latest ${engine.packets.length} packets in memory out of ${sent} generated; showing the ${traceSlice.length} most recent packet(s). Aggregate metrics in Section 3 reflect 100% of generated packets.`
          );
        } else if (engine.packets.length > maxTrace) {
          doc.addParagraph(`Showing the ${traceSlice.length} most recent packet(s) out of ${engine.packets.length} recorded.`);
        }
        doc.addTable(
          ['Packet', 'Src -> Dst', 'Size', 'Created', 'Path', 'Delay Breakdown (ms)', 'Status'],
          traceSlice.map((pkt) => [
            pkt.id,
            `${pkt.source}->${pkt.destination}`,
            `${pkt.size}B`,
            `${pkt.createdAt.toFixed(1)}`,
            pkt.path.join('->'),
            `Tx:${pkt.txDelay.toFixed(1)} P:${pkt.propDelay.toFixed(1)} Q:${pkt.queueingDelay.toFixed(1)} S:${pkt.shaperDelay.toFixed(1)}`,
            pkt.status === 'DELIVERED'
              ? `DELIVERED (${pkt.delay.toFixed(1)}ms)`
              : pkt.status === 'DROPPED'
                ? `DROPPED (${pkt.dropReason || 'ERR'})`
                : pkt.status
          ]),
          [0.10, 0.11, 0.07, 0.08, 0.19, 0.27, 0.18],
          { fontSize: 7 }
        );
      } else {
        doc.addParagraph('No data packets have been generated yet in the active simulation.');
      }
    }

    // 7. Routing Algorithm Comparison
    if (routingComparison) {
      const ls = routingComparison.linkState;
      const dv = routingComparison.distanceVector;
      doc.addSectionHeading('7. Routing Algorithm Comparison (Link State vs. Distance Vector)');
      doc.addParagraph(
        `Scenario: ${routingComparison.scenarioName}  |  Seed: ${routingComparison.seed}  |  Duration: ${routingComparison.durationMs} ms`
      );
      doc.addTable(
        ['Metric', 'Link State (Dijkstra)', 'Distance Vector (Bellman-Ford)'],
        [
          ['Packets Generated', String(ls.generated), String(dv.generated)],
          ['Packets Delivered', String(ls.delivered), String(dv.delivered)],
          ['Packets Dropped', String(ls.dropped), String(dv.dropped)],
          ['Packet Delivery Ratio (%)', `${ls.deliveryRatioPct.toFixed(2)}%`, `${dv.deliveryRatioPct.toFixed(2)}%`],
          ['Packet Loss (%)', `${ls.lossPct.toFixed(2)}%`, `${dv.lossPct.toFixed(2)}%`],
          ['Average End-to-End Delay (ms)', `${ls.avgDelayMs.toFixed(2)} ms`, `${dv.avgDelayMs.toFixed(2)} ms`],
          ['Average Queueing Delay (ms)', `${ls.avgQueueingDelayMs.toFixed(2)} ms`, `${dv.avgQueueingDelayMs.toFixed(2)} ms`],
          ['Throughput (Mbps)', `${ls.throughputMbps.toFixed(4)} Mbps`, `${dv.throughputMbps.toFixed(4)} Mbps`],
          ['Convergence Time (sim ms)', ls.converged ? fmtNum(ls.convergenceTimeMs, 1, ' ms') : 'Not converged', dv.converged ? fmtNum(dv.convergenceTimeMs, 1, ' ms') : 'Not converged'],
          ['Service Recovery Time (sim ms)', fmtNum(ls.serviceRecoveryTimeMs, 1, ' ms'), fmtNum(dv.serviceRecoveryTimeMs, 1, ' ms')],
          ['Algorithm CPU Time (ms)', `${ls.algoExecMs.toFixed(3)} ms`, `${dv.algoExecMs.toFixed(3)} ms`],
          ['Control Messages', String(ls.controlMessages), String(dv.controlMessages)],
          ['Control Overhead (bytes)', `${ls.controlBytes} B`, `${dv.controlBytes} B`],
          ['Max Queue Utilization (%)', `${ls.maxQueueUtilPct.toFixed(1)}%`, `${dv.maxQueueUtilPct.toFixed(1)}%`]
        ],
        [0.40, 0.30, 0.30],
        { firstColBold: true }
      );
      if (routingComparison.interpretation) {
        doc.addParagraph(`Interpretation: ${routingComparison.interpretation}`);
      }
    }

    // 8. Traffic-Shaping Comparison
    if (shapingComparison) {
      const n = shapingComparison.none;
      const l = shapingComparison.leakyBucket;
      const t = shapingComparison.tokenBucket;
      doc.addSectionHeading('8. Traffic-Shaping Comparison');
      doc.addParagraph(
        `Scenario: ${shapingComparison.scenarioName}  |  Seed: ${shapingComparison.seed}  |  Bucket Cap: ${shapingComparison.bucketCapacity} pkt  |  Rate: ${shapingComparison.shaperRate} pkt/s`
      );
      doc.addTable(
        ['Metric', 'No Shaping', 'Leaky Bucket', 'Token Bucket'],
        [
          ['Packets Generated', String(n.generated), String(l.generated), String(t.generated)],
          ['Packets Delivered', String(n.delivered), String(l.delivered), String(t.delivered)],
          ['Delivery Ratio (%)', `${n.deliveryRatioPct.toFixed(2)}%`, `${l.deliveryRatioPct.toFixed(2)}%`, `${t.deliveryRatioPct.toFixed(2)}%`],
          ['Link Buffer Overflows', String(n.bufferOverflows), String(l.bufferOverflows), String(t.bufferOverflows)],
          ['Shaper Drops', String(n.shaperDrops), String(l.shaperDrops), String(t.shaperDrops)],
          ['Avg End-to-End Delay (ms)', `${n.avgDelayMs.toFixed(2)} ms`, `${l.avgDelayMs.toFixed(2)} ms`, `${t.avgDelayMs.toFixed(2)} ms`],
          ['Avg Queueing Delay (ms)', `${n.avgQueueingDelayMs.toFixed(2)} ms`, `${l.avgQueueingDelayMs.toFixed(2)} ms`, `${t.avgQueueingDelayMs.toFixed(2)} ms`],
          ['Throughput (Mbps)', `${n.throughputMbps.toFixed(4)} Mbps`, `${l.throughputMbps.toFixed(4)} Mbps`, `${t.throughputMbps.toFixed(4)} Mbps`],
          ['Max Queue Util (%)', `${n.maxQueueUtilPct.toFixed(1)}%`, `${l.maxQueueUtilPct.toFixed(1)}%`, `${t.maxQueueUtilPct.toFixed(1)}%`]
        ],
        [0.34, 0.22, 0.22, 0.22],
        { firstColBold: true }
      );
      if (shapingComparison.interpretation) {
        doc.addParagraph(`Interpretation: ${shapingComparison.interpretation}`);
      }
    }

    doc.addSectionHeading('Technical Notes');
    doc.addParagraph(
      '1. Simulation timestamps, packet delays, and convergence times reflect the discrete-event simulator clock (ms). ' +
      'Algorithm CPU time (ms) measures host JavaScript execution duration independently of simulated network time.\n' +
      '2. This report was generated strictly from current in-memory simulation and benchmark comparison state.'
    );

    return doc.build();
  }

  const api = {
    normalizePdfText,
    escapePdfString,
    buildPdfReport
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.NetRescue = global.NetRescue || {};
  global.NetRescue.PdfExport = api;
})(typeof window !== 'undefined' ? window : globalThis);
