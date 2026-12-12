(function (global) {
  'use strict';

  /**
   * Finite FIFO output queue for a single directed router interface (from -> to).
   */
  class InterfaceQueue {
    constructor(from, to, maxCapacity = 10) {
      this.id = from + '->' + to;
      this.from = from;
      this.to = to;
      this.maxCapacity = Math.max(1, Math.floor(maxCapacity));
      this.waiting = [];
      this.transmitting = null;
      this.busyUntil = 0;

      // Instrumentation & timestamps
      this.arrivalTimestamps = [];
      this.departureTimestamps = [];
      this.overflowCount = 0;
      this.dequeuedCount = 0;
      this.transmittedCount = 0;
      this.transmittedBits = 0;
      this.totalQueueingDelay = 0;
      this.peakOccupancy = 0;
      this.peakUtilization = 0;
      this.smoothedUtilization = 0;
    }

    get occupancy() {
      return this.waiting.length;
    }

    get isBusy() {
      return this.transmitting !== null;
    }

    get utilization() {
      if (this.maxCapacity <= 0) return 0;
      return Math.min(1, this.waiting.length / this.maxCapacity);
    }

    get averageQueueingDelay() {
      return this.dequeuedCount > 0 ? this.totalQueueingDelay / this.dequeuedCount : 0;
    }

    setCapacity(cap) {
      this.maxCapacity = Math.max(1, Math.floor(cap));
      this._updatePeaks();
    }

    _recordTimestamp(arr, ts) {
      arr.push(ts);
      if (arr.length > 200) arr.shift();
    }

    _updatePeaks() {
      if (this.waiting.length > this.peakOccupancy) {
        this.peakOccupancy = this.waiting.length;
      }
      const util = this.utilization;
      if (util > this.peakUtilization) {
        this.peakUtilization = util;
      }
    }

    /**
     * Try to place a packet in the waiting buffer when the link is busy.
     */
    enqueue(packet, now) {
      this._recordTimestamp(this.arrivalTimestamps, now);
      if (this.waiting.length >= this.maxCapacity) {
        this.overflowCount += 1;
        return { accepted: false, reason: 'BUFFER_OVERFLOW' };
      }
      this.waiting.push({ packet, enqueuedAt: now });
      this._updatePeaks();
      return { accepted: true };
    }

    /**
     * Pop the oldest waiting packet from the FIFO queue.
     */
    dequeue(now) {
      if (!this.waiting.length) return null;
      const item = this.waiting.shift();
      const qDelay = Math.max(0, now - item.enqueuedAt);
      this.dequeuedCount += 1;
      this.totalQueueingDelay += qDelay;
      this._recordTimestamp(this.departureTimestamps, now);
      return { packet: item.packet, enqueuedAt: item.enqueuedAt, queueingDelay: qDelay };
    }

    /**
     * Begin serializing a packet onto the physical link.
     * For packets arriving at an idle interface, queueing delay is 0.
     */
    beginTransmit(packet, now, txDelay, enqueuedImmediately = true) {
      if (enqueuedImmediately) {
        this._recordTimestamp(this.arrivalTimestamps, now);
        this._recordTimestamp(this.departureTimestamps, now);
        this.dequeuedCount += 1;
      }
      this.transmitting = packet;
      this.busyUntil = now + txDelay;
      this.transmittedCount += 1;
      this.transmittedBits += (packet.size || 512) * 8;
    }

    finishTransmit() {
      const pkt = this.transmitting;
      this.transmitting = null;
      return pkt;
    }

    /**
     * Clear waiting packets on link/router failure and return them so caller can drop them.
     */
    drainAll() {
      const drained = this.waiting.map((item) => item.packet);
      this.waiting.length = 0;
      if (this.transmitting) {
        drained.unshift(this.transmitting);
        this.transmitting = null;
      }
      this.busyUntil = 0;
      return drained;
    }

    updateSmoothedUtilization(alpha = 0.35) {
      this.smoothedUtilization = alpha * this.utilization + (1 - alpha) * this.smoothedUtilization;
      return this.smoothedUtilization;
    }
  }

  /**
   * Educational traffic shaper supporting Disabled ('none'), Leaky Bucket, and Token Bucket.
   */
  class TrafficShaper {
    constructor(config = {}) {
      this.reset(config);
    }

    reset(config = {}) {
      this.mode = config.mode || 'none'; // 'none' | 'leaky-bucket' | 'token-bucket'
      this.bucketCapacity = Math.max(1, Math.floor(config.bucketCapacity || 8));
      this.rate = Math.max(0.5, Number(config.rate) || 10); // packets per second
      this.queueCapacity = Math.max(1, Math.floor(config.queueCapacity || 20));

      this.waiting = [];
      this.tokens = this.bucketCapacity;
      this.lastRefillAt = 0;
      this.lastLeakedAt = undefined;
      this.releaseScheduled = false;
      this.nextReleaseAt = null;

      this.acceptedCount = 0;
      this.droppedCount = 0;
      this.delayedCount = 0;
      this.totalShaperDelay = 0;
    }

    configure(config = {}, now = 0) {
      const prevMode = this.mode;
      if (config.mode !== undefined) this.mode = config.mode;
      if (config.bucketCapacity !== undefined) {
        this.bucketCapacity = Math.max(1, Math.floor(config.bucketCapacity));
      }
      if (config.rate !== undefined) {
        this.rate = Math.max(0.5, Number(config.rate));
      }
      if (config.queueCapacity !== undefined) {
        this.queueCapacity = Math.max(1, Math.floor(config.queueCapacity));
      }
      if (prevMode !== this.mode) {
        this.tokens = this.bucketCapacity;
        this.lastRefillAt = now;
      } else {
        this.tokens = Math.min(this.tokens, this.bucketCapacity);
      }
    }

    _refillTokens(now) {
      if (now <= this.lastRefillAt) return;
      const elapsedSec = (now - this.lastRefillAt) / 1000;
      this.tokens = Math.min(this.bucketCapacity, this.tokens + elapsedSec * this.rate);
      this.lastRefillAt = now;
    }

    /**
     * Handle a newly generated packet entering the shaper at `now`.
     * Returns:
     *   - { action: 'FORWARD_NOW', shaperDelay: 0 }
     *   - { action: 'QUEUED', scheduleAt: number|null }
     *   - { action: 'DROP', reason: 'SHAPER_OVERFLOW' }
     */
    submit(packet, now) {
      if (this.mode === 'none') {
        this.acceptedCount += 1;
        return { action: 'FORWARD_NOW', shaperDelay: 0 };
      }

      if (this.mode === 'leaky-bucket') {
        if (this.waiting.length >= this.bucketCapacity) {
          this.droppedCount += 1;
          return { action: 'DROP', reason: 'SHAPER_OVERFLOW' };
        }
        this.acceptedCount += 1;
        this.delayedCount += 1;
        this.waiting.push({ packet, enqueuedAt: now });
        let scheduleAt = null;
        if (!this.releaseScheduled) {
          this.releaseScheduled = true;
          const interval = 1000 / this.rate;
          scheduleAt =
            this.lastLeakedAt === undefined
              ? now
              : Math.max(now, this.lastLeakedAt + interval);
          this.nextReleaseAt = scheduleAt;
        }
        return { action: 'QUEUED', scheduleAt };
      }

      // Token Bucket
      this._refillTokens(now);

      if (this.waiting.length === 0 && this.tokens >= 1 - 1e-9) {
        this.tokens = Math.max(0, this.tokens - 1);
        this.acceptedCount += 1;
        return { action: 'FORWARD_NOW', shaperDelay: 0 };
      }

      if (this.waiting.length >= this.queueCapacity) {
        this.droppedCount += 1;
        return { action: 'DROP', reason: 'SHAPER_OVERFLOW' };
      }

      this.acceptedCount += 1;
      this.delayedCount += 1;
      this.waiting.push({ packet, enqueuedAt: now });

      let scheduleAt = null;
      if (!this.releaseScheduled) {
        this.releaseScheduled = true;
        const needed = Math.max(0, 1 - this.tokens);
        scheduleAt = now + Math.max(0.01, (needed * 1000) / this.rate);
        this.nextReleaseAt = scheduleAt;
      }
      return { action: 'QUEUED', scheduleAt };
    }

    /**
     * Process a scheduled SHAPER_RELEASE event at `now`.
     * Returns { released: [{ packet, shaperDelay }], nextScheduleAt: number|null }.
     */
    release(now) {
      this.releaseScheduled = false;
      this.nextReleaseAt = null;

      if (this.mode === 'none') {
        const all = this.waiting.map((item) => {
          const d = Math.max(0, now - item.enqueuedAt);
          this.totalShaperDelay += d;
          return { packet: item.packet, shaperDelay: d };
        });
        this.waiting.length = 0;
        return { released: all, nextScheduleAt: null };
      }

      if (this.mode === 'leaky-bucket') {
        const released = [];
        if (this.waiting.length > 0) {
          const item = this.waiting.shift();
          const d = Math.max(0, now - item.enqueuedAt);
          this.totalShaperDelay += d;
          this.lastLeakedAt = now;
          released.push({ packet: item.packet, shaperDelay: d });
        }
        let nextScheduleAt = null;
        if (this.waiting.length > 0) {
          this.releaseScheduled = true;
          nextScheduleAt = now + 1000 / this.rate;
          this.nextReleaseAt = nextScheduleAt;
        }
        return { released, nextScheduleAt };
      }

      // Token Bucket
      this._refillTokens(now);
      const released = [];
      while (this.waiting.length > 0 && this.tokens >= 1 - 1e-9) {
        const item = this.waiting.shift();
        this.tokens = Math.max(0, this.tokens - 1);
        const d = Math.max(0, now - item.enqueuedAt);
        this.totalShaperDelay += d;
        released.push({ packet: item.packet, shaperDelay: d });
      }
      let nextScheduleAt = null;
      if (this.waiting.length > 0) {
        this.releaseScheduled = true;
        const needed = Math.max(0, 1 - this.tokens);
        nextScheduleAt = now + Math.max(0.01, (needed * 1000) / this.rate);
        this.nextReleaseAt = nextScheduleAt;
      }
      return { released, nextScheduleAt };
    }

    getSummary(now = 0) {
      if (this.mode === 'token-bucket') {
        this._refillTokens(now);
      }
      return {
        mode: this.mode,
        bucketCapacity: this.bucketCapacity,
        rate: this.rate,
        queueCapacity: this.queueCapacity,
        waitingCount: this.waiting.length,
        tokens: this.mode === 'token-bucket' ? Number(this.tokens.toFixed(2)) : null,
        acceptedCount: this.acceptedCount,
        droppedCount: this.droppedCount,
        delayedCount: this.delayedCount,
        averageDelayMs: this.delayedCount > 0 ? this.totalShaperDelay / this.delayedCount : 0
      };
    }
  }

  const api = { InterfaceQueue, TrafficShaper };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.NetRescue = global.NetRescue || {};
  global.NetRescue.QueueShaper = api;
})(typeof window !== 'undefined' ? window : globalThis);
