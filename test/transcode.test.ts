import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { encodeResponse, NotAcceptableError, BodyAbortedError } from '../src/index.ts';
import { callGateway, syntheticBytes, withTimeout } from './support/gateway.ts';

/** A text-and-binary payload that survives every coding combination. */
function payload(): Buffer {
  return Buffer.concat([
    Buffer.from('The quick brown fox jumps over the lazy dog.\n'.repeat(300)),
    syntheticBytes(8192, 31),
    Buffer.from('</end>\n'),
  ]);
}

/**
 * Build a source that emits the response body in chunks of `chunkSize`, with
 * an event-loop turn between each chunk so the encoder is genuinely streaming
 * rather than being handed one big buffer.
 */
function chunkedSource(bytes: Buffer, chunkSize: number): AsyncIterable<Buffer> {
  return {
    async *[Symbol.asyncIterator]() {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        yield bytes.subarray(offset, offset + chunkSize);
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
  };
}

describe('streaming transcode: gzip-then-br source, gzip-only client', () => {
  test('decodes br then gzip and re-encodes gzip, round-tripping the payload', async () => {
    const original = payload();
    const wire = zlib.brotliCompressSync(zlib.gzipSync(original));
    const result = await callGateway(
      { headers: { 'accept-encoding': 'gzip' } },
      { status: 200, headers: { 'content-encoding': 'gzip, br', 'content-length': String(wire.length) }, body: wire },
      { transcode: true },
    );
    await withTimeout(result.response.completion, 2000, 'transcode completion');
    assert.equal(result.response.status, 200);
    assert.equal(result.response.headers['content-encoding'], 'gzip');
    assert.equal(result.response.headers['content-length'], undefined);
    assert.equal(result.response.transcoded, true);
    assert.equal(result.response.compressed, true);
    assert.deepEqual(result.response.decode(), original);
  });

  test('chunked delivery of the gzip+br stream yields a body the client can read incrementally', async () => {
    const original = payload();
    // A big enough payload that the output cannot be one chunk.
    const big = Buffer.concat([original, original, original]);
    const wire = zlib.brotliCompressSync(zlib.gzipSync(big));
    const result = await callGateway(
      { headers: { 'accept-encoding': 'gzip' } },
      { status: 200, headers: { 'content-encoding': 'gzip, br', 'content-length': String(wire.length) }, body: chunkedSource(wire, 5) },
      { transcode: true, highWaterMark: 1024 },
    );
    await withTimeout(result.response.completion, 2000, 'chunked transcode completion');
    assert.equal(result.response.headers['content-encoding'], 'gzip');
    assert.ok(result.chunks.length > 1, `expected more than one output chunk, got ${result.chunks.length}`);
    assert.deepEqual(result.response.decode(), big);
  });

  test('a byte-by-byte feed of the double-encoded stream still transcodes', async () => {
    const original = Buffer.from('arbitrary chunk boundaries. '.repeat(400));
    const wire = zlib.gzipSync(zlib.brotliCompressSync(original));
    const result = await callGateway(
      { headers: { 'accept-encoding': 'gzip, identity;q=0' } },
      { status: 200, headers: { 'content-encoding': 'br, gzip', 'content-length': String(wire.length) }, body: chunkedSource(wire, 1) },
      { transcode: true, highWaterMark: 256 },
    );
    await withTimeout(result.response.completion, 2000, 'byte-by-byte transcode');
    assert.equal(result.response.headers['content-encoding'], 'gzip');
    assert.deepEqual(result.response.decode(), original);
  });

  test('the transcoded body starts before the double-encoded upstream has finished', async () => {
    const original = Buffer.concat([
      Buffer.from('stream me early '.repeat(6000)),
      syntheticBytes(32 * 1024, 53),
    ]);
    const wire = zlib.brotliCompressSync(zlib.gzipSync(original));
    let produced = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });

    async function* upstream(): AsyncGenerator<Buffer> {
      for (let offset = 0; offset < wire.length; offset += 4096) {
        produced += 1;
        yield wire.subarray(offset, offset + 4096);
        if (offset === 0) await gate; // hold the rest until the client has a byte
      }
    }

    const encoded = encodeResponse({
      preferences: 'gzip, identity;q=0',
      response: { status: 200, headers: { 'content-encoding': 'gzip, br', 'content-length': String(wire.length) } },
      body: upstream(),
      options: { transcode: true, highWaterMark: 4096 },
    });

    const iterator = encoded.body[Symbol.asyncIterator]();
    const first = await withTimeout(iterator.next(), 1500, 'first transcoded chunk');
    assert.equal(first.done, false, 'output must appear before the upstream finishes');
    assert.equal(produced, 1, 'the upstream was not drained before the first byte');

    release();
    const rest: Buffer[] = [];
    for (;;) {
      const step = await iterator.next();
      if (step.done) break;
      rest.push(Buffer.from(step.value));
    }
    await withTimeout(encoded.completion, 3000, 'completion');
    assert.deepEqual(zlib.gunzipSync(Buffer.concat([Buffer.from(first.value!), ...rest])), original);
  });

  test('the negotiated coding can also be br or identity', async () => {
    const original = Buffer.from('pick the negotiated output coding '.repeat(120));
    const wire = zlib.brotliCompressSync(zlib.gzipSync(original));

    const asBr = await callGateway(
      { headers: { 'accept-encoding': 'br, gzip;q=0' } },
      { status: 200, headers: { 'content-encoding': 'gzip, br', 'content-length': String(wire.length) }, body: wire },
      { transcode: true },
    );
    await asBr.response.completion;
    assert.equal(asBr.response.headers['content-encoding'], 'br');
    assert.deepEqual(asBr.response.decode(), original);

    const asIdentity = await callGateway(
      { headers: { 'accept-encoding': 'identity' } },
      { status: 200, headers: { 'content-encoding': 'gzip, br', 'content-length': String(wire.length) }, body: wire },
      { transcode: true },
    );
    await asIdentity.response.completion;
    assert.equal(asIdentity.response.headers['content-encoding'], undefined, 'identity output drops Content-Encoding');
    assert.deepEqual(asIdentity.response.body, original);
  });
});

describe('transcode: pass-through is preserved when the client accepts the chain', () => {
  test('a gzip+br chain accepted as-is is never decoded', async () => {
    const original = Buffer.from('do not touch these bytes '.repeat(100));
    const wire = zlib.brotliCompressSync(zlib.gzipSync(original));
    const result = await callGateway(
      { headers: { 'accept-encoding': 'gzip, br' } },
      { status: 200, headers: { 'content-encoding': 'gzip, br', 'content-length': String(wire.length), etag: '"v"' }, body: wire },
      { transcode: true },
    );
    await result.response.completion;
    assert.equal(result.response.compressed, false);
    assert.equal(result.response.transcoded, false);
    assert.equal(result.response.headers['content-length'], String(wire.length), 'length untouched');
    assert.equal(result.response.headers.etag, '"v"', 'validator untouched');
    assert.deepEqual(result.response.body, wire, 'the exact wire bytes are forwarded');
    assert.deepEqual(result.response.decode(), original);
  });

  test('without the option, an unacceptable chain is still a 406 before output', () => {
    const wire = zlib.brotliCompressSync(Buffer.from('x'));
    assert.throws(
      () =>
        encodeResponse({
          preferences: 'gzip',
          response: { status: 200, headers: { 'content-encoding': 'br' } },
          body: wire,
        }),
      (error: unknown) => {
        assert.ok(error instanceof NotAcceptableError);
        assert.equal(error.status, 406);
        return true;
      },
    );
  });
});

describe('transcode: 206 and no-transform keep the pass-through / reject contract', () => {
  test('a 206 with an unacceptable coding is rejected even if transcode is on', () => {
    assert.throws(
      () =>
        encodeResponse({
          preferences: 'gzip',
          response: { status: 206, headers: { 'content-encoding': 'br', 'content-range': 'bytes 0-9/100' } },
          body: Buffer.alloc(10),
          options: { transcode: true },
        }),
      NotAcceptableError,
    );
  });

  test('a 206 with an acceptable coding is forwarded byte-for-byte with transcode on', async () => {
    const wire = zlib.brotliCompressSync(Buffer.from('range body'));
    const result = await callGateway(
      { headers: { 'accept-encoding': 'br, gzip' } },
      { status: 206, headers: { 'content-encoding': 'br', 'content-range': 'bytes 0-4/50', 'content-length': String(wire.length) }, body: wire },
      { transcode: true },
    );
    await result.response.completion;
    assert.equal(result.response.headers['content-encoding'], 'br');
    assert.equal(result.response.headers['content-length'], String(wire.length));
    assert.deepEqual(result.response.body, wire);
  });

  test('Cache-Control: no-transform blocks transcoding', () => {
    const wire = zlib.brotliCompressSync(Buffer.from('static asset'));
    assert.throws(
      () =>
        encodeResponse({
          preferences: 'gzip',
          response: { status: 200, headers: { 'content-encoding': 'br', 'cache-control': 'public, no-transform, max-age=60' } },
          body: wire,
          options: { transcode: true },
        }),
      NotAcceptableError,
    );
  });

  test('no-transform is case-insensitive and works across repeated header lines', () => {
    const wire = zlib.brotliCompressSync(Buffer.from('asset'));
    assert.throws(
      () =>
        encodeResponse({
          preferences: 'gzip',
          response: { status: 200, headers: { 'content-encoding': 'br', 'cache-control': 'Public, No-Transform' } },
          body: wire,
          options: { transcode: true },
        }),
      NotAcceptableError,
    );
    assert.throws(
      () =>
        encodeResponse({
          preferences: 'gzip',
          response: { status: 200, headers: [['content-encoding', 'br'], ['cache-control', 'public'], ['cache-control', 'no-transform']] },
          body: wire,
          options: { transcode: true },
        }),
      NotAcceptableError,
    );
  });

  test('no-transform with an acceptable chain is still passed through', async () => {
    const wire = zlib.brotliCompressSync(Buffer.from('asset '.repeat(100)));
    const result = await callGateway(
      { headers: { 'accept-encoding': 'br' } },
      { status: 200, headers: { 'content-encoding': 'br', 'cache-control': 'no-transform', 'content-length': String(wire.length) }, body: wire },
      { transcode: true },
    );
    await result.response.completion;
    assert.equal(result.response.transcoded, false);
    assert.equal(result.response.headers['content-length'], String(wire.length));
    assert.deepEqual(result.response.body, wire);
  });
});

describe('transcode: cancellation', () => {
  test('cancel mid-transcode stops the source and destroys every pipeline stage', async () => {
    let pulled = 0;
    let destroyed = false;
    const wire = zlib.brotliCompressSync(zlib.gzipSync(syntheticBytes(2 * 1024 * 1024, 11)));
    let offset = 0;
    const source = new Readable({
      highWaterMark: 1024,
      read() {
        if (offset >= wire.length) {
          this.push(null);
          return;
        }
        pulled += 1;
        const size = Math.min(1024, wire.length - offset);
        offset += size;
        this.push(wire.subarray(offset - size, offset));
      },
      destroy(error, callback) {
        destroyed = true;
        callback(error);
      },
    });

    const encoded = encodeResponse({
      preferences: 'gzip, identity;q=0',
      response: { status: 200, headers: { 'content-encoding': 'gzip, br' } },
      body: source,
      options: { transcode: true, highWaterMark: 1024 },
    });

    const iterator = encoded.body[Symbol.asyncIterator]();
    await withTimeout(iterator.next(), 1000, 'first chunk');
    const pulledAtCancel = pulled;
    await withTimeout(encoded.cancel(), 1000, 'cancel');

    assert.equal(source.destroyed, true);
    assert.equal(destroyed, true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(pulled, pulledAtCancel, 'no reads after cancel');
    await assert.rejects(encoded.completion, (error: unknown) => error instanceof BodyAbortedError);
  });
});

describe('transcode: identity output', () => {
  test('decoding to identity leaves no Content-Encoding and no Content-Length', async () => {
    const original = Buffer.from('plain after decoding '.repeat(200));
    const wire = zlib.brotliCompressSync(zlib.gzipSync(original));
    const encoded = encodeResponse({
      preferences: 'identity',
      response: { status: 200, headers: { 'content-encoding': 'gzip, br', 'content-length': String(wire.length), etag: '"v"' } },
      body: chunkedSource(wire, 37),
      options: { transcode: true },
    });
    const chunks: Buffer[] = [];
    for await (const chunk of encoded.body) chunks.push(Buffer.from(chunk));
    await encoded.completion;
    assert.equal(encoded.coding, 'identity');
    assert.equal(encoded.compressed, false);
    assert.equal(encoded.transcoded, true);
    assert.equal(encoded.headers.get('content-encoding'), undefined);
    assert.equal(encoded.headers.get('content-length'), undefined);
    assert.equal(encoded.headers.get('etag'), 'W/"v"');
    assert.deepEqual(Buffer.concat(chunks), original);
  });
});

describe('transcode metadata', () => {
  test('Content-Length is removed and a strong ETag weakened', async () => {
    const original = Buffer.from('metadata follows the transformed bytes '.repeat(80));
    const wire = zlib.brotliCompressSync(zlib.gzipSync(original));
    const result = await callGateway(
      { headers: { 'accept-encoding': 'gzip' } },
      {
        status: 200,
        headers: {
          'content-encoding': 'gzip, br',
          'content-length': String(wire.length),
          etag: '"strong-validator"',
          'cache-control': 'max-age=30',
        },
        body: wire,
      },
      { transcode: true },
    );
    await result.response.completion;
    assert.equal(result.response.headers['content-encoding'], 'gzip');
    assert.equal(result.response.headers['content-length'], undefined);
    assert.equal(result.response.headers.etag, 'W/"strong-validator"');
    assert.equal(result.response.headers['cache-control'], 'max-age=30', 'other directives preserved');
    assert.equal(result.response.compressed, true);
  });

  test('an already-weak ETag is left alone during transcoding', async () => {
    const original = Buffer.from('weak stays weak '.repeat(50));
    const wire = zlib.brotliCompressSync(zlib.gzipSync(original));
    const result = await callGateway(
      { headers: { 'accept-encoding': 'gzip' } },
      { status: 200, headers: { 'content-encoding': 'gzip, br', etag: 'W/"already-weak"' }, body: wire },
      { transcode: true },
    );
    await result.response.completion;
    assert.equal(result.response.headers.etag, 'W/"already-weak"');
  });
});

describe('transcode: backpressure reaches the source', () => {
  test('a paused consumer stops the upstream from being drained', async () => {
    const hwm = 4 * 1024;
    const original = syntheticBytes(4 * 1024 * 1024, 7);
    const gz = zlib.gzipSync(original);
    const wire = zlib.brotliCompressSync(gz);

    let produced = 0;
    let offset = 0;
    const source = new Readable({
      highWaterMark: hwm,
      read() {
        if (offset >= wire.length) {
          this.push(null);
          return;
        }
        const size = Math.min(hwm, wire.length - offset);
        offset += size;
        produced += size;
        this.push(wire.subarray(offset - size, offset));
      },
    });

    const encoded = encodeResponse({
      preferences: 'gzip, identity;q=0',
      response: { status: 200, headers: { 'content-encoding': 'gzip, br' } },
      body: source,
      options: { transcode: true, highWaterMark: hwm },
    });

    const iterator = encoded.body[Symbol.asyncIterator]();
    const first = await withTimeout(iterator.next(), 1000, 'first transcoded chunk');
    assert.equal(first.done, false);
    await new Promise((resolve) => setTimeout(resolve, 80));

    // Bounded pipelines may run ahead by a few high-water marks, but they must
    // not drain a 4 MiB upstream into memory while the consumer is paused.
    assert.ok(
      produced < 64 * hwm,
      `upstream produced ${produced} bytes while paused (budget ${64 * hwm})`,
    );

    let out = 0;
    for (;;) {
      const step = await iterator.next();
      if (step.done) break;
      out += step.value.length;
    }
    await withTimeout(encoded.completion, 5000, 'transcode completion');
    assert.equal(produced, wire.length, 'the whole upstream was consumed once resumed');
    assert.ok(out > 0);
  });
});

describe('transcode: truncated source is aborted, never completed', () => {
  for (const input of ['gzip, br', 'br, gzip'] as const) {
    test(`${input}: cutting the tail yields only this response's bytes and completion rejects`, async () => {
      const original = Buffer.concat([
        Buffer.from('a complete body that will be truncated '.repeat(6000)),
        syntheticBytes(64 * 1024, 41),
      ]);
      const full =
        input === 'gzip, br'
          ? zlib.brotliCompressSync(zlib.gzipSync(original))
          : zlib.gzipSync(zlib.brotliCompressSync(original));

      // Cut off the outer coding's trailer. The inner member is complete, but
      // the outer one never terminates, so decoding cannot succeed.
      const truncated = full.subarray(0, full.length - 8);

      const encoded = encodeResponse({
        preferences: 'gzip, identity;q=0',
        response: { status: 200, headers: { 'content-encoding': input } },
        body: chunkedSource(truncated, 256),
        options: { transcode: true },
      });

      const received: Buffer[] = [];
      let thrown: unknown;
      try {
        for await (const chunk of encoded.body) received.push(Buffer.from(chunk));
      } catch (error) {
        thrown = error;
      }
      assert.ok(thrown instanceof Error, 'the iterator must surface the truncation');

      await assert.rejects(withTimeout(encoded.completion, 2000, 'truncated completion'));

      const wire = Buffer.concat(received);
      assert.ok(wire.length > 0, 'some output had already been produced');
      // The partial bytes belong to this response only: decode them and fail.
      assert.throws(() => zlib.gunzipSync(wire));
      assert.equal(encoded.started, true);
      assert.ok(encoded.bytesEmitted > 0);
      assert.equal(encoded.headers.get('content-length'), undefined);
      // It must not be a valid *empty* gzip member masquerading as success.
      assert.notEqual(wire.length, zlib.gzipSync(Buffer.alloc(0)).length);
    });
  }

  test('an inner coding truncated after the outer decodes is also aborted', async () => {
    const original = Buffer.concat([
      Buffer.from('truncate the inner gzip, not the outer br '.repeat(6000)),
      syntheticBytes(64 * 1024, 43),
    ]);
    const gz = zlib.gzipSync(original);
    const brokenInner = gz.subarray(0, gz.length - 8);
    const outer = zlib.brotliCompressSync(brokenInner);
    const encoded = encodeResponse({
      preferences: 'gzip, identity;q=0',
      response: { status: 200, headers: { 'content-encoding': 'gzip, br' } },
      body: chunkedSource(outer, 256),
      options: { transcode: true },
    });
    const chunks: Buffer[] = [];
    await assert.rejects(async () => {
      for await (const chunk of encoded.body) chunks.push(Buffer.from(chunk));
    });
    await assert.rejects(encoded.completion);
    assert.throws(() => zlib.gunzipSync(Buffer.concat(chunks)));
  });

  test('an upstream failure mid-transcode aborts and leaks no cross-response bytes', async () => {
    const original = payload();
    const wire = zlib.brotliCompressSync(zlib.gzipSync(original));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let opened = 0;

    const encoded = encodeResponse({
      preferences: 'gzip, identity;q=0',
      response: { status: 200, headers: { 'content-encoding': 'gzip, br' } },
      body: {
        async *[Symbol.asyncIterator]() {
          opened += 1;
          const half = Math.floor(wire.length / 2);
          yield wire.subarray(0, half);
          await gate;
          throw new Error('upstream died during transcode');
        },
      },
      options: { transcode: true },
    });

    const received: Buffer[] = [];
    let thrown: unknown;
    try {
      for await (const chunk of encoded.body) {
        received.push(Buffer.from(chunk));
        release();
      }
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof Error);
    assert.match((thrown as Error).message, /upstream died during transcode/);
    await assert.rejects(encoded.completion, /upstream died during transcode/);
    assert.equal(opened, 1, 'no retry into a different coding');
    assert.ok(received.length > 0);
    assert.throws(() => zlib.gunzipSync(Buffer.concat(received)), 'partial output is not a complete gzip stream');
  });

  test('two concurrent transcodes never share decoder or compressor state', async () => {
    const a = Buffer.from('response A '.repeat(400));
    const b = Buffer.from('response B '.repeat(400));
    const wireA = zlib.brotliCompressSync(zlib.gzipSync(a));
    const wireB = zlib.brotliCompressSync(zlib.gzipSync(b));

    const [ra, rb] = await Promise.all([
      callGateway(
        { headers: { 'accept-encoding': 'gzip' } },
        { status: 200, headers: { 'content-encoding': 'gzip, br' }, body: chunkedSource(wireA, 43) },
        { transcode: true },
      ),
      callGateway(
        { headers: { 'accept-encoding': 'gzip' } },
        { status: 200, headers: { 'content-encoding': 'gzip, br' }, body: chunkedSource(wireB, 29) },
        { transcode: true },
      ),
    ]);
    await Promise.all([ra.response.completion, rb.response.completion]);
    assert.deepEqual(ra.response.decode(), a);
    assert.deepEqual(rb.response.decode(), b);
  });
});

describe('transcode options validation', () => {
  test('a non-boolean transcode value is rejected', () => {
    assert.throws(
      () =>
        encodeResponse({
          preferences: 'gzip',
          response: { status: 200 },
          body: 'x',
          options: { transcode: 'yes' as never },
        }),
      TypeError,
    );
  });

  test('transcode with no acceptable coding is still a 406', () => {
    const wire = zlib.brotliCompressSync(Buffer.from('x'));
    assert.throws(
      () =>
        encodeResponse({
          preferences: 'gzip;q=0, br;q=0, identity;q=0',
          response: { status: 200, headers: { 'content-encoding': 'br' } },
          body: wire,
          options: { transcode: true },
        }),
      NotAcceptableError,
    );
  });

  test('a chain containing a coding this gateway cannot decode is a 406, not a mid-stream failure', async () => {
    const result = await callGateway(
      { headers: { 'accept-encoding': 'gzip' } },
      { status: 200, headers: { 'content-encoding': 'deflate, br' }, body: zlib.brotliCompressSync(Buffer.from('x')) },
      { transcode: true },
    );
    assert.equal(result.notAcceptable, true);
    assert.equal(result.rejection?.status, 406);
    assert.deepEqual(result.chunks, [], 'no body byte may be read before the decision');
  });

  test('`identity` inside the chain is a no-op stage', async () => {
    const original = Buffer.from('identity in a chain '.repeat(200));
    // `Content-Encoding: identity, gzip` — gzip applied last, identity is a
    // no-op. The client only accepts gzip, but gzip is in the chain, so the
    // representation is acceptable as-is and is passed through.
    const wire = zlib.gzipSync(original);
    const passthrough = await callGateway(
      { headers: { 'accept-encoding': 'gzip' } },
      { status: 200, headers: { 'content-encoding': 'identity, gzip', 'content-length': String(wire.length) }, body: wire },
      { transcode: true },
    );
    await passthrough.response.completion;
    assert.equal(passthrough.response.transcoded, false, 'an acceptable chain is never transcoded');
    assert.deepEqual(passthrough.response.body, wire);
  });
});
