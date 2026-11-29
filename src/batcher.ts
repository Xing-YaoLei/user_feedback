/**
 * Partitioned message batcher.
 *
 * The caller supplies:
 *  - an async framing/compression adapter (`frameBatch`): payloads -> frame bytes.
 *    The produced byte length is NOT guaranteed to be monotonic in the record
 *    count (a wrapper may compress 2 messages into an over-limit frame yet fit
 *    3 under the limit), so fitting is decided by the adapter's actual bytes.
 *  - a send adapter (`sendFrame`): frame + callback. The callback may fire
 *    more than once; only the first invocation settles that send, and a
 *    callback always belongs to the one send it was handed to — late or
 *    duplicate invocations never affect other sends.
 *  - `maxRecordsPerBatch`: bound on records per batch (the candidate prefix).
 *  - `maxFrameBytes`: bound on the final frame size in bytes.
 *  - `maxBatchWaitMs`: longest batching wait before an unsealed candidate is
 *    sealed and processed.
 *  - `maxSendRetries` (optional, default 0): how many times a record that was
 *    explicitly NOT received may be re-framed and re-sent.
 *
 * Settlement by received prefix: besides the legacy whole-frame outcome
 * (`done(err?)`), the send adapter may acknowledge a leading prefix of the
 * frame's records via `done(undefined, { received, tail })`. The confirmed
 * prefix settles `sent` per record. The remaining tail is either
 * `'not-received'` (explicitly rejected: re-framed by actual produced bytes
 * and re-sent, bounded by `maxSendRetries`, ahead of any later records of the
 * same partition) or `'unknown'` (reception indeterminate: settled `failed`
 * so the caller can check those records).
 *
 * Per round, a bounded prefix of the partition's pending messages is fixed as
 * the candidate. The longest prefix whose actual frame fits is sent; if no
 * head-containing candidate fits, only the head fails as `too-large` and the
 * remaining records are processed. Messages may be cancelled any time before
 * their batch is handed to the send adapter; cancelled messages never appear
 * in a frame, and a frame computed while a cancellation landed mid-compression
 * is discarded and recomputed. Once the transport accepts a batch, each
 * message resolves `sent` — no recall is promised. Batches of one partition
 * are sent strictly after the previous batch settles; different partitions
 * proceed in parallel.
 */

export type MessageResult =
  | { readonly status: 'sent'; readonly batchId: number }
  | { readonly status: 'cancelled' }
  | { readonly status: 'too-large' }
  | { readonly status: 'failed'; readonly error: unknown };

export interface MessageHandle {
  readonly id: number;
  readonly partition: string;
  /** Resolves exactly once with this message's own outcome (traceable per message). */
  readonly result: Promise<MessageResult>;
  /**
   * Cancel while the message has not yet been handed to the send adapter.
   * Returns true when the cancellation took effect.
   */
  cancel(): boolean;
}

/**
 * Per-prefix acknowledgement of a sent frame. The first `received` records of
 * the frame are confirmed and settle `sent`; `tail` states what is known
 * about the records after that prefix:
 *  - 'not-received': explicitly not received — eligible for re-framing/retry
 *    (bounded by `maxSendRetries`);
 *  - 'unknown': reception cannot be determined — settled `failed` so the
 *    caller can check those records.
 */
export interface FrameAck {
  readonly received: number;
  readonly tail: 'not-received' | 'unknown';
}

export interface BatcherOptions {
  /** Maximum number of records in one batch (bounds the candidate prefix). */
  readonly maxRecordsPerBatch: number;
  /** Maximum allowed size in bytes of the final frame. */
  readonly maxFrameBytes: number;
  /** Longest time to assemble a batch before the open candidate is sealed. */
  readonly maxBatchWaitMs: number;
  /**
   * How many times an explicitly not-received record may be re-framed and
   * re-sent. Defaults to 0 (no retries: such records settle `failed`).
   */
  readonly maxSendRetries?: number;
  /** Async framing/compression adapter: record payloads -> final frame bytes. */
  frameBatch(payloads: readonly Uint8Array[]): Promise<Uint8Array>;
  /**
   * Send adapter. Legacy form `done(err?)` settles the whole frame as
   * sent/failed. `done(undefined, ack)` settles by received prefix (see
   * `FrameAck`). `done` may be invoked repeatedly; only the first call counts,
   * and it counts only for the send it was handed to.
   */
  sendFrame(frame: Uint8Array, done: (err?: unknown, ack?: FrameAck) => void): void;
}

type MsgState =
  | 'queued' // waiting in the partition queue
  | 'candidate' // inside the open/sealed candidate, still cancellable
  | 'sending' // handed to the send adapter, no longer cancellable
  | 'settled'; // final result delivered

interface Msg {
  id: number;
  payload: Uint8Array;
  state: MsgState;
  retriesLeft: number; // remaining re-send budget for a not-received record
  settle: (r: MessageResult) => void;
}

class PartitionState {
  queue: Msg[] = [];
  candidate: Msg[] | null = null; // non-null while the batching window is open
  timer: ReturnType<typeof setTimeout> | null = null;
  roundActive = false; // a round (candidate assembly + sends) is in progress
}

/** How one send settled: confirmed prefix length + what to do with the tail. */
interface SendOutcome {
  readonly received: number;
  readonly tail: 'none' | 'not-received' | 'unknown';
}

export class PartitionedMessageBatcher {
  private readonly opts: BatcherOptions;
  private readonly maxRetries: number;
  private readonly partitions = new Map<string, PartitionState>();
  private nextMessageId = 1;
  private nextBatchId = 1;

  constructor(opts: BatcherOptions) {
    if (!Number.isInteger(opts.maxRecordsPerBatch) || opts.maxRecordsPerBatch < 1) {
      throw new RangeError('maxRecordsPerBatch must be a positive integer');
    }
    if (!Number.isInteger(opts.maxFrameBytes) || opts.maxFrameBytes < 1) {
      throw new RangeError('maxFrameBytes must be a positive integer');
    }
    if (!(opts.maxBatchWaitMs >= 0)) {
      throw new RangeError('maxBatchWaitMs must be a non-negative number');
    }
    const retries = opts.maxSendRetries ?? 0;
    if (!Number.isInteger(retries) || retries < 0) {
      throw new RangeError('maxSendRetries must be a non-negative integer');
    }
    if (typeof opts.frameBatch !== 'function' || typeof opts.sendFrame !== 'function') {
      throw new TypeError('frameBatch and sendFrame adapters are required');
    }
    this.opts = opts;
    this.maxRetries = retries;
  }

  /** Enqueue a message for a partition. Returns a handle with a per-message result promise. */
  enqueue(partition: string, payload: Uint8Array): MessageHandle {
    const ps = this.partitionState(partition);
    let settleFn!: (r: MessageResult) => void;
    const result = new Promise<MessageResult>((resolve) => {
      settleFn = resolve;
    });
    const msg: Msg = {
      id: this.nextMessageId++,
      payload,
      state: 'queued',
      retriesLeft: this.maxRetries,
      settle: settleFn,
    };
    ps.queue.push(msg);
    const handle: MessageHandle = {
      id: msg.id,
      partition,
      result,
      cancel: () => this.cancel(msg),
    };
    this.drive(ps);
    return handle;
  }

  private cancel(msg: Msg): boolean {
    // Only cancellable before the batch is handed to the send adapter.
    if (msg.state === 'queued' || msg.state === 'candidate') {
      msg.state = 'settled';
      msg.settle({ status: 'cancelled' });
      return true;
    }
    return false;
  }

  private partitionState(name: string): PartitionState {
    let ps = this.partitions.get(name);
    if (!ps) {
      ps = new PartitionState();
      this.partitions.set(name, ps);
    }
    return ps;
  }

  /**
   * Advance a partition after an enqueue or at the end of a round: join the
   * open candidate, or start a new round fixing a bounded prefix of the queue.
   */
  private drive(ps: PartitionState): void {
    if (ps.candidate) {
      this.fillCandidate(ps);
      if (ps.candidate.length >= this.opts.maxRecordsPerBatch) this.seal(ps);
      return;
    }
    if (ps.roundActive) return;
    this.compactQueue(ps);
    if (ps.queue.length === 0) return;
    ps.roundActive = true;
    ps.candidate = [];
    this.fillCandidate(ps);
    if (ps.candidate.length >= this.opts.maxRecordsPerBatch) {
      this.seal(ps); // full batch: no need to wait out the batching window
      return;
    }
    ps.timer = setTimeout(() => {
      ps.timer = null;
      this.seal(ps); // batching wait expired: seal the unsealed candidate
    }, this.opts.maxBatchWaitMs);
    if (typeof ps.timer.unref === 'function') ps.timer.unref();
  }

  /** Move queued messages into the open candidate, up to the record bound. */
  private fillCandidate(ps: PartitionState): void {
    const cand = ps.candidate!;
    while (cand.length < this.opts.maxRecordsPerBatch) {
      this.compactQueue(ps);
      const head = ps.queue.shift();
      if (!head) break;
      head.state = 'candidate';
      cand.push(head);
    }
  }

  /** Drop settled (cancelled) messages from the queue front. */
  private compactQueue(ps: PartitionState): void {
    while (ps.queue.length > 0 && ps.queue[0].state === 'settled') ps.queue.shift();
  }

  /** Close the batching window and process the sealed candidate. */
  private seal(ps: PartitionState): void {
    if (ps.timer) {
      clearTimeout(ps.timer);
      ps.timer = null;
    }
    const cand = ps.candidate;
    ps.candidate = null;
    if (!cand) return;
    void this.processCandidate(cand).then(
      () => {
        ps.roundActive = false;
        this.drive(ps);
      },
      () => {
        ps.roundActive = false;
        this.drive(ps);
      },
    );
  }

  /**
   * Fit and send the sealed candidate. Within one partition the next batch is
   * sent only after the previous batch's send has settled (awaited here).
   */
  private async processCandidate(candidate: Msg[]): Promise<void> {
    let msgs = candidate;
    while (true) {
      // Cancelled messages never enter a frame.
      msgs = msgs.filter((m) => m.state === 'candidate');
      if (msgs.length === 0) return;

      // Choose the longest prefix that fits, judging by the adapter's actual
      // bytes. Sizes are not monotonic in record count, so a shorter prefix
      // may fit where a longer one does not and vice versa; never truncate at
      // the first over-limit result while growing.
      let chosen: Msg[] | null = null;
      let chosenFrame: Uint8Array | null = null;
      let cancelledDuringFit = false;
      for (let len = msgs.length; len >= 1; len--) {
        const prefix = msgs.slice(0, len);
        let frame: Uint8Array;
        try {
          frame = await this.opts.frameBatch(prefix.map((m) => m.payload));
        } catch (err) {
          this.failAll(msgs, err);
          return;
        }
        // A cancellation landed while the async compression was in flight:
        // the frame just produced is stale and must not be sent.
        if (prefix.some((m) => m.state !== 'candidate')) {
          cancelledDuringFit = true;
          break;
        }
        if (frame.byteLength <= this.opts.maxFrameBytes) {
          chosen = prefix;
          chosenFrame = frame;
          break;
        }
      }
      if (cancelledDuringFit) continue; // recompute with the remaining messages

      if (!chosen) {
        // No head-containing candidate fits: only the head fails as too large,
        // subsequent records are still processed.
        const head = msgs[0];
        head.state = 'settled';
        head.settle({ status: 'too-large' });
        continue;
      }

      // Handoff point: messages become uncancellable once given to the sender.
      for (const m of chosen) m.state = 'sending';
      const batchId = this.nextBatchId++;
      const outcome = await this.sendBatch(batchId, chosen, chosenFrame!);
      msgs = msgs.slice(chosen.length);

      if (outcome.tail !== 'none') {
        // The send was acknowledged only up to a prefix; deal with the tail
        // before any later record of this partition is sent.
        const tail = chosen.slice(outcome.received);
        const retry: Msg[] = [];
        for (const m of tail) {
          if (outcome.tail === 'not-received' && m.retriesLeft > 0) {
            m.retriesLeft--;
            m.state = 'candidate'; // re-framed by actual bytes and re-sent
            retry.push(m);
          } else {
            m.state = 'settled';
            m.settle({
              status: 'failed',
              error:
                outcome.tail === 'unknown'
                  ? new Error('receipt unconfirmed: record requires checking')
                  : new Error('record not received and send retries exhausted'),
            });
          }
        }
        // The retried tail goes out ahead of the records queued behind it.
        msgs = retry.concat(msgs);
      }
    }
  }

  private failAll(msgs: Msg[], err: unknown): void {
    for (const m of msgs) {
      if (m.state === 'candidate') {
        m.state = 'settled';
        m.settle({ status: 'failed', error: err });
      }
    }
  }

  /**
   * Send one frame and settle it on the first callback of THIS send. The
   * confirmed prefix settles `sent` per record inside the callback; the
   * outcome handed back describes the remaining tail so the caller can retry
   * or fail it. Duplicate/late callbacks of this send are ignored and can
   * never touch another send (each send gets its own `done` closure).
   */
  private sendBatch(batchId: number, batch: Msg[], frame: Uint8Array): Promise<SendOutcome> {
    return new Promise<SendOutcome>((resolve) => {
      let settled = false;
      const done = (err?: unknown, ack?: FrameAck) => {
        if (settled) return; // duplicate callbacks settle only once
        settled = true;
        if (ack == null) {
          // Legacy whole-frame outcome: every record sent, or every record failed.
          for (const m of batch) {
            m.state = 'settled';
            m.settle(err == null ? { status: 'sent', batchId } : { status: 'failed', error: err });
          }
          resolve({ received: batch.length, tail: 'none' });
          return;
        }
        // Prefix acknowledgement: the confirmed records settle `sent` now.
        const n = Number.isFinite(ack.received) ? Math.floor(ack.received) : 0;
        const received = Math.min(Math.max(n, 0), batch.length);
        for (const m of batch.slice(0, received)) {
          m.state = 'settled';
          m.settle({ status: 'sent', batchId });
        }
        resolve({
          received,
          tail: received >= batch.length ? 'none' : ack.tail === 'not-received' ? 'not-received' : 'unknown',
        });
      };
      try {
        this.opts.sendFrame(frame, done);
      } catch (err) {
        done(err); // synchronous send-adapter crash: fail the batch, keep going
      }
    });
  }
}
