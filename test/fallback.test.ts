import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { InterceptorRuntime } from '../src/index.ts';
import type { Interceptor, InterceptorContext, RequestOutcome } from '../src/index.ts';
import { delay, plainDelay } from './helpers.ts';

/**
 * 备用链（降级）场景。
 *
 * 需求要点：
 * - 网关主处理链在写出响应前报出「允许降级」的业务错误时，可用备用链完成同一个请求；
 * - 决定切换时：取消主链尚在运行的子请求 → 等后续任务、子作用域、清理动作退出 →
 *   再从原请求输入启动一次备用链；
 * - 已送出的首块响应、显式正常结束的空响应都算「已提交」，提交后的错误由原响应流
 *   或其请求结果结算，不再降级；
 * - 等待清理期间收到取消 → 直接结束请求，不启动备用链；
 * - 同一个主链分别在第一块之前、之后触发同类错误：
 *   前一例对外只看到备用链的响应，后一例只看到主链已送出的块与原请求的一次失败。
 */

interface Probe {
  order: string[];
  rootCtx: InterceptorContext | null;
  childCtx: InterceptorContext | null;
  childOutcome: RequestOutcome | null;
}

/**
 * 构造「同一个主链」：是否在首块之前失败由原请求输入 `mode` 决定，
 * 其余结构（发起尚在运行的子请求、登记异步清理、抛出同类业务错误）完全一致。
 */
function buildMainChain(probe: Probe, opts: { slowChildMs?: number; cleanupMs?: number } = {}): Interceptor[] {
  const slowChildMs = opts.slowChildMs ?? 30;
  const cleanupMs = opts.cleanupMs ?? 5;
  const boom = () => new Error('gateway-switchable-boom');

  return [
    async (ctx, next) => {
      if ((ctx as any).childWork) {
        // 子请求：忽略取消的耗时任务 —— 用来验证「决定切换时取消尚在运行的子请求」。
        await plainDelay(slowChildMs);
        probe.order.push('child:work-done');
        return;
      }

      probe.rootCtx = ctx;
      probe.order.push('main:enter');
      ctx.deferCleanup(async () => {
        await plainDelay(cleanupMs);
        probe.order.push('main:cleanup');
      });

      // 发起一个尚在运行的子请求：同步挂处理器，避免游离 rejection。
      const child = ctx.spawn({
        id: `${ctx.scopeId}>slow`,
        init: (c) => {
          (c as any).childWork = true;
          probe.childCtx = c;
        },
      });
      child.then(
        (o) => {
          probe.childOutcome = o;
        },
        () => {},
      );

      await next();
    },
    async (ctx) => {
      if ((ctx as any).childWork) return;
      const mode = (ctx as any).mode;
      if (mode === 'before') {
        // 第一块之前触发可降级错误：尚未提交响应。
        throw boom();
      }
      if (mode === 'after') {
        // 先送出首块（响应提交），再触发同一类错误。
        ctx.response.write('main-chunk-0');
        throw boom();
      }
      if (mode === 'empty-end') {
        // 显式正常结束的空响应同样算提交。
        ctx.response.end();
        throw boom();
      }
      if (mode === 'fatal') {
        const err = new Error('not-switchable');
        (err as any).fatal = true;
        throw err;
      }
      await next();
    },
  ];
}

function buildFallbackChain(probe: Probe, behavior: 'ok' | 'fail' = 'ok'): Interceptor[] {
  return [
    async (ctx) => {
      probe.order.push('fallback:enter');
      // 备用链读取「原请求输入」：与主链看到同一份输入。
      probe.order.push(`fallback:input=${String((ctx as any).mode)}`);
      if (behavior === 'fail') {
        throw new Error('fallback-failed');
      }
      ctx.response.write('fallback-chunk-0');
      ctx.response.write('fallback-chunk-1');
      ctx.response.end();
    },
  ];
}

function newProbe(): Probe {
  return { order: [], rootCtx: null, childCtx: null, childOutcome: null };
}

describe('拦截器运行模块：备用链降级', () => {
  test('首块之前触发同类错误：对外只看到备用链的响应', async () => {
    const probe = newProbe();
    const runtime = new InterceptorRuntime(buildMainChain(probe));
    const outcome = await runtime.dispatch({
      id: 'fb-before',
      init: (ctx) => {
        (ctx as any).mode = 'before';
      },
      fallback: { chain: buildFallbackChain(probe) },
    });

    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.errors.length, 0, '主链错误被备用链吸收，不对外暴露');
    assert.equal(outcome.mainError, null);
    assert.equal(outcome.fallbackUsed, true);
    assert.equal(outcome.attemptCount, 2);
    assert.equal(outcome.responseStarted, true);
    assert.equal(outcome.responseEnded, 'end');
    assert.equal(outcome.responseTerminationCount, 1);

    // 对外「只看到备用链的响应」：响应流里没有任何主链写出的块。
    assert.deepEqual(probe.rootCtx!.response.chunks, ['fallback-chunk-0', 'fallback-chunk-1']);

    // 主链错误作为被吸收的错误留档，便于诊断，但不参与对外错误集合。
    assert.ok(outcome.supersededErrors && outcome.supersededErrors.length >= 1);
    assert.equal(outcome.supersededErrors[0].kind, 'business');
    assert.match(outcome.supersededErrors[0].message, /gateway-switchable-boom/);

    // 备用链在「原请求输入」上运行。
    assert.ok(probe.order.includes('fallback:input=before'));
  });

  test('首块之后触发同类错误：只看到主链已送出的块与原请求的一次失败', async () => {
    const probe = newProbe();
    const runtime = new InterceptorRuntime(buildMainChain(probe));
    const outcome = await runtime
      .dispatch({
        id: 'fb-after',
        init: (ctx) => {
          (ctx as any).mode = 'after';
        },
        fallback: { chain: buildFallbackChain(probe) },
      })
      .catch((error) => {
        const attached = (error as { outcome?: RequestOutcome }).outcome;
        assert.ok(attached, '失败时应附带 outcome');
        return attached!;
      });

    // 提交后错误由原响应流结算：只失败一次，不再降级。
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.fallbackUsed, false);
    assert.equal(outcome.attemptCount, 1);
    assert.equal(outcome.supersededErrors, null);
    assert.equal(outcome.mainError?.kind, 'business');
    assert.match(outcome.mainError!.message, /gateway-switchable-boom/);
    assert.equal(outcome.errors.filter((e) => e.kind === 'business').length, 1);
    assert.equal(outcome.responseTerminationCount, 1);
    assert.equal(outcome.responseEnded, 'error');

    // 对外只看到主链已送出的首块，备用链从未被启动。
    assert.deepEqual(probe.rootCtx!.response.chunks, ['main-chunk-0']);
    assert.ok(!probe.order.includes('fallback:enter'), '提交后不再进入备用链');
  });

  test('决定切换时取消主链尚在运行的子请求，并等待其子作用域与清理退出后再启动备用链', async () => {
    const probe = newProbe();
    const runtime = new InterceptorRuntime(buildMainChain(probe, { slowChildMs: 25, cleanupMs: 15 }));
    const outcome = await runtime.dispatch({
      id: 'fb-cancel-child',
      init: (ctx) => {
        (ctx as any).mode = 'before';
      },
      fallback: { chain: buildFallbackChain(probe) },
    });

    assert.equal(outcome.fallbackUsed, true);
    assert.equal(outcome.status, 'completed');
    // 主链的子请求被取消（仍会自行退出）。
    assert.equal(probe.childCtx!.signal.aborted, true, '切换时取消尚在运行的子请求');
    assert.ok(probe.childOutcome, '子作用域最终关闭并产出结果');
    assert.equal(probe.childOutcome!.status, 'cancelled');

    // 顺序：子请求退出 → 主链清理 → 备用链启动。
    const childDone = probe.order.indexOf('child:work-done');
    const mainCleanup = probe.order.indexOf('main:cleanup');
    const fallbackEnter = probe.order.indexOf('fallback:enter');
    assert.ok(childDone >= 0, '等待子作用域退出');
    assert.ok(mainCleanup >= 0, '等待主链清理动作退出');
    assert.ok(
      childDone < fallbackEnter && mainCleanup < fallbackEnter,
      '备用链必须在后续任务、子作用域与清理全部退出之后才启动',
    );
  });

  test('显式正常结束的空响应也算提交：不再降级，失败由请求结果结算', async () => {
    const probe = newProbe();
    const runtime = new InterceptorRuntime(buildMainChain(probe));
    const outcome = await runtime
      .dispatch({
        id: 'fb-empty-end',
        init: (ctx) => {
          (ctx as any).mode = 'empty-end';
        },
        fallback: { chain: buildFallbackChain(probe) },
      })
      .catch((error) => (error as { outcome: RequestOutcome }).outcome);

    assert.equal(outcome.fallbackUsed, false);
    assert.equal(outcome.attemptCount, 1);
    assert.equal(outcome.responseStarted, false, '空响应没有送出任何块');
    assert.equal(outcome.responseEnded, 'end', '显式正常结束的空响应被保留');
    assert.equal(outcome.responseTerminationCount, 1);
    assert.equal(outcome.status, 'failed');
    assert.ok(!probe.order.includes('fallback:enter'));
  });

  test('等待清理期间收到取消：直接结束请求，不启动备用链', async () => {
    const probe = newProbe();
    const controller = new AbortController();
    const runtime = new InterceptorRuntime(buildMainChain(probe, { slowChildMs: 10, cleanupMs: 60 }));

    const dispatch = runtime.dispatch({
      id: 'fb-cancel-during-cleanup',
      signal: controller.signal,
      init: (ctx) => {
        (ctx as any).mode = 'before';
      },
      fallback: { chain: buildFallbackChain(probe) },
    });
    // 主链已报出可切换错误，随后进入清理等待；此时外部取消。
    setTimeout(() => controller.abort(new Error('external cancel')), 20);

    const outcome = await dispatch.catch((error) => (error as { outcome: RequestOutcome }).outcome);
    assert.equal(outcome.fallbackUsed, false);
    assert.equal(outcome.attemptCount, 1);
    assert.equal(outcome.status, 'aborted', '等待清理期间的取消直接结束请求');
    assert.equal(outcome.responseStarted, false, '未提交的响应不写回');
    assert.ok(!probe.order.includes('fallback:enter'), '取消后不再启动备用链');
  });

  test('canSwitch 拒绝的错误不降级，保留原请求失败', async () => {
    const probe = newProbe();
    const runtime = new InterceptorRuntime(buildMainChain(probe));
    const outcome = await runtime
      .dispatch({
        id: 'fb-fatal',
        init: (ctx) => {
          (ctx as any).mode = 'fatal';
        },
        fallback: {
          chain: buildFallbackChain(probe),
          canSwitch: (error) => !(error as { fatal?: boolean }).fatal,
        },
      })
      .catch((error) => (error as { outcome: RequestOutcome }).outcome);

    assert.equal(outcome.fallbackUsed, false);
    assert.equal(outcome.attemptCount, 1);
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.mainError!.message, /not-switchable/);
    assert.ok(!probe.order.includes('fallback:enter'));
  });

  test('备用链自身失败：只保留备用链的错误，主链错误留档为被吸收', async () => {
    const probe = newProbe();
    const runtime = new InterceptorRuntime(buildMainChain(probe));
    const outcome = await runtime
      .dispatch({
        id: 'fb-fallback-fail',
        init: (ctx) => {
          (ctx as any).mode = 'before';
        },
        fallback: { chain: buildFallbackChain(probe, 'fail') },
      })
      .catch((error) => (error as { outcome: RequestOutcome }).outcome);

    assert.equal(outcome.fallbackUsed, true);
    assert.equal(outcome.attemptCount, 2);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.mainError!.message, 'fallback-failed', '对外只看到备用链的错误');
    assert.equal(outcome.errors.length, 1);
    assert.ok(
      outcome.supersededErrors!.some((e) => /gateway-switchable-boom/.test(e.message)),
      '主链错误作为被吸收的错误留档',
    );
  });

  test('子请求可显式配置自己的备用链，独立完成同一个子请求', async () => {
    const events: string[] = [];
    let capturedChild: InterceptorContext | null = null;
    let childOutcome: RequestOutcome | null = null;
    const rootChain: Interceptor[] = [
      async (ctx, next) => {
        await next();
      },
      async (ctx) => {
        // 子请求：主链在写出响应前失败（未提交）→ 走自己的备用链。
        const child = ctx.spawn({
          id: 'fb-sub>child',
          init: (c) => {
            capturedChild = c;
          },
          chain: [
            async () => {
              events.push('sub-main:fail');
              throw new Error('sub-switchable');
            },
          ],
          fallback: {
            chain: [
              async (innerCtx: InterceptorContext) => {
                events.push('sub-fallback:ok');
                innerCtx.response.write('sub-fallback-chunk');
                innerCtx.response.end();
              },
            ],
          },
        });
        childOutcome = await child;
      },
    ];
    const runtime = new InterceptorRuntime(rootChain);
    const rootOutcome = await runtime
      .dispatch({ id: 'fb-sub' })
      .catch((error) => (error as { outcome: RequestOutcome }).outcome);

    assert.equal(rootOutcome.status, 'completed', '子请求由备用链完成后父请求正常结束');
    assert.ok(capturedChild, '子作用域已创建');
    assert.ok(childOutcome);
    assert.equal(childOutcome!.requestId, 'fb-sub', '子请求保留原请求 ID');
    assert.equal(childOutcome!.status, 'completed');
    assert.equal(childOutcome!.fallbackUsed, true);
    assert.equal(childOutcome!.attemptCount, 2);
    assert.ok(events.includes('sub-fallback:ok'));
    assert.deepEqual(capturedChild!.response.chunks, ['sub-fallback-chunk']);
  });

  test('未配置备用链时行为与基线一致：直接失败', async () => {
    const probe = newProbe();
    const runtime = new InterceptorRuntime(buildMainChain(probe));
    const outcome = await runtime
      .dispatch({
        id: 'fb-none',
        init: (ctx) => {
          (ctx as any).mode = 'before';
        },
      })
      .catch((error) => (error as { outcome: RequestOutcome }).outcome);

    assert.equal(outcome.fallbackUsed, false);
    assert.equal(outcome.attemptCount, 1);
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.mainError!.message, /gateway-switchable-boom/);
    assert.equal(outcome.supersededErrors, null);
  });

  test('备用链只跑一次：其内部再失败不会再次降级', async () => {
    const probe = newProbe();
    const runtime = new InterceptorRuntime(buildMainChain(probe));
    // 备用链也报出可切换错误，但同样只允许执行一次尝试。
    const outcome = await runtime
      .dispatch({
        id: 'fb-once',
        init: (ctx) => {
          (ctx as any).mode = 'before';
        },
        fallback: { chain: buildFallbackChain(probe, 'fail') },
      })
      .catch((error) => (error as { outcome: RequestOutcome }).outcome);

    const fallbackEnters = probe.order.filter((o) => o === 'fallback:enter').length;
    assert.equal(fallbackEnters, 1, '备用链最多执行一次');
    assert.equal(outcome.attemptCount, 2);
  });

  test('主链用流错误终结了未提交的空响应：备用链仍拿到干净响应流并正常输出', async () => {
    const probe = newProbe();
    const mainChain: Interceptor[] = [
      async (ctx, next) => {
        ctx.deferCleanup(() => probe.order.push('main:cleanup'));
        await next();
      },
      async (ctx) => {
        // 未送出任何块，却主动以流错误终结（这类终结不算提交）。
        ctx.response.fail(new Error('stream terminated before commit'));
        (probe as any).mainCtx = ctx;
        probe.rootCtx = ctx;
        throw new Error('gateway-switchable-boom');
      },
    ];
    const runtime = new InterceptorRuntime(mainChain);
    const outcome = await runtime.dispatch({
      id: 'fb-fresh-stream',
      init: (ctx) => {
        (ctx as any).mode = 'before';
      },
      fallback: { chain: buildFallbackChain(probe) },
    });

    assert.equal(outcome.fallbackUsed, true);
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.errors.length, 0);
    assert.equal(outcome.responseEnded, 'end');
    assert.equal(outcome.responseTerminationCount, 1, '备用链的干净流只终结一次');
    // 备用链写出的块完整可见（若沿用主链已终结的流，这里会是空数组）。
    assert.deepEqual(probe.rootCtx!.response.chunks, ['fallback-chunk-0', 'fallback-chunk-1']);
  });

  test('主链清理错误随降级被吸收，不进入对外结果', async () => {
    const probe = newProbe();
    const mainChain: Interceptor[] = [
      async (ctx, next) => {
        ctx.deferCleanup(() => {
          throw new Error('main-cleanup-failure');
        });
        await next();
      },
      async () => {
        throw new Error('gateway-switchable-boom');
      },
    ];
    const runtime = new InterceptorRuntime(mainChain);
    const outcome = await runtime.dispatch({
      id: 'fb-absorb-cleanup',
      init: (ctx) => {
        (ctx as any).mode = 'before';
      },
      fallback: { chain: buildFallbackChain(probe) },
    });

    assert.equal(outcome.fallbackUsed, true);
    assert.equal(outcome.status, 'completed', '主链清理错误被吸收，不影响备用链成功');
    assert.equal(outcome.errors.length, 0);
    const absorbed = outcome.supersededErrors!;
    assert.ok(
      absorbed.some((e) => e.kind === 'business' && /gateway-switchable-boom/.test(e.message)),
    );
    assert.ok(
      absorbed.some((e) => e.kind === 'cleanup' && /main-cleanup-failure/.test(e.message)),
      '主链清理错误留档为被吸收',
    );
  });

  test('主链与备用链复用同一个错误对象实例：备用链失败仍被如实记录', async () => {
    const sharedBoom = new Error('shared-boom');
    const runtime = new InterceptorRuntime([async () => {
      throw sharedBoom;
    }]);
    const outcome = await runtime
      .dispatch({
        id: 'fb-shared-error',
        fallback: { chain: [async () => {
          throw sharedBoom;
        }] },
      })
      .catch((error) => (error as { outcome: RequestOutcome }).outcome);

    assert.equal(outcome.fallbackUsed, true);
    assert.equal(outcome.attemptCount, 2);
    assert.equal(outcome.status, 'failed', '备用链抛出的同一实例必须记为一次新的失败');
    assert.equal(outcome.errors.length, 1);
    assert.equal(outcome.errors[0].error, sharedBoom);
    assert.equal(outcome.supersededErrors!.length, 1, '主链那一次错误已被归档');
  });

  test('降级后主链游离回调的迟到子请求被拒绝：备用链结果不被污染', async () => {
    const events: string[] = [];
    let capturedResponse: InterceptorContext['response'] | null = null;
    const mainChain: Interceptor[] = [
      async (ctx, next) => {
        if (ctx.depth === 0) {
          capturedResponse = ctx.response;
          // 游离回调：会在备用链运行期间才迟到发起子请求。
          setTimeout(() => {
            events.push('late:spawn');
            ctx.spawn({ id: `${ctx.scopeId}>late` }).then(
              () => events.push('late:child-ok'),
              (error) => events.push(`late:child-rejected:${(error as Error).name}`),
            );
          }, 15);
        }
        await next();
      },
      async (ctx) => {
        if (ctx.depth > 0) return;
        throw new Error('gateway-switchable-boom');
      },
    ];
    const fallbackChain: Interceptor[] = [
      async (ctx) => {
        events.push('fallback:enter');
        await plainDelay(60);
        ctx.response.write('fallback-only');
        ctx.response.end();
      },
    ];
    const runtime = new InterceptorRuntime(mainChain);
    const outcome = await runtime.dispatch({
      id: 'fb-seal',
      init: (ctx) => {
        (ctx as any).mode = 'before';
      },
      fallback: { chain: fallbackChain },
    });
    // 等迟到回调触发完毕。
    await plainDelay(40);

    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.fallbackUsed, true);
    assert.ok(!events.includes('late:child-ok'), '降级后不应再有子请求成功闯入');
    assert.ok(
      events.some((e) => e.startsWith('late:child-rejected:')),
      '迟到的子请求以专用错误拒绝',
    );
    assert.deepEqual(capturedResponse!.chunks, ['fallback-only']);
    const diags = runtime.getDiagnosticsFor('fb-seal');
    assert.ok(diags.some((d) => d.kind === 'late-failure'), '迟到子请求走诊断入口');
  });
});

