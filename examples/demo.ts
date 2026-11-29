/**
 * Runnable example: mirrors a synthetic request body through a local primary
 * adapter and a deliberately slow mirror adapter. No network is involved.
 *
 *   node examples/demo.ts
 */

import { createRequestMirror, oneShotStream } from '../src/index.ts';
import type {
  MirrorAdapter,
  MirrorRequest,
  MirrorResponse,
  PrimaryAdapter,
  PrimaryExchange,
  PrimaryRequest,
  PrimaryResponse,
} from '../src/index.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const primary: PrimaryAdapter = {
  async send(_request: PrimaryRequest): Promise<PrimaryExchange> {
    const received: string[] = [];
    let resolveResponse!: (value: PrimaryResponse) => void;
    const response = new Promise<PrimaryResponse>((resolve) => {
      resolveResponse = resolve;
    });
    return {
      async write(chunk: Uint8Array) {
        received.push(decoder.decode(chunk));
        await sleep(2); // simulate upstream upload pacing
      },
      end() {
        console.log(`[primary] request body complete: ${received.join('')}`);
        resolveResponse({ status: 200, headers: { 'x-primary': 'ok' } });
      },
      response,
    };
  },
};

const mirror: MirrorAdapter = {
  send(request: MirrorRequest): MirrorResponse {
    const consumed: string[] = [];
    const exited = (async () => {
      for await (const chunk of request.input) {
        consumed.push(decoder.decode(chunk));
        await sleep(60); // deliberately slower than the primary
      }
      console.log(`[mirror] consumed: ${consumed.join('')}`);
    })();
    return { status: 202, exited, close: () => free() };
  },
};

const free = () => console.log('[mirror] close() called');

const engine = createRequestMirror(primary, mirror, {
  maxLagBytes: 4, // tiny on purpose: this slow mirror will be truncated
  mirrorTimeoutMs: 500,
});

const body = oneShotStream(['alpha-', 'beta-', 'gamma-', 'delta']);
const result = await engine.forward({ headers: { 'content-type': 'text/plain' }, read: () => body });

console.log('[primary] outward response:', result.response.status);
const status = await result.waitForMirror();
console.log('[mirror] state:', status.state, '| reason:', status.stopReason?.kind);
console.log('[mirror] forwarded', status.forwardedBytes, 'of', status.totalInputBytes, 'bytes');

await engine.dispose();
void encoder;
