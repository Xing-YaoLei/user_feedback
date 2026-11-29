/**
 * HTTP 内核：路由匹配 -> 请求解析 -> 绑定合成 -> RPC 适配器。
 *
 * 绑定失败（含 JSON 非法、全部契约/冲突问题）时只回问题与来源位置，
 * 保证不调用注入的 RPC 适配器。
 */

import type { BindingOutcome } from './binder.ts';
import { bindRequest, type RouteBinding } from './binder.ts';
import type { ContractRegistry } from './contract.ts';
import type { BindingIssue, FieldSourceMapView } from './location.ts';
import { compileRoute, resolveRequest, type CompiledRoute, type RawHttpRequest, type ResolvedRequest } from './router.ts';

/** 适配器入参：合成后的消息与可复核的实际来源图。 */
export interface RpcCall {
  route: RouteBinding;
  message: Record<string, unknown>;
  sourceMap: FieldSourceMapView;
  request: ResolvedRequest;
}

/** 注入的 RPC 适配器：只在绑定全部通过后被调用。 */
export interface RpcAdapter {
  invoke(call: RpcCall): unknown | Promise<unknown>;
}

interface RegisteredRoute {
  binding: RouteBinding;
  compiled: CompiledRoute;
}

export type KernelResult =
  | {
      status: 'ok';
      message: Record<string, unknown>;
      sourceMap: FieldSourceMapView;
      rpcResult: unknown;
    }
  | {
      status: 'binding_error';
      issues: BindingIssue[];
      partialSourceMap: FieldSourceMapView;
    }
  | { status: 'no_route'; method: string; path: string };

export class HttpKernel {
  private readonly routes: RegisteredRoute[] = [];
  private readonly registry: ContractRegistry;
  private readonly adapter: RpcAdapter;

  constructor(registry: ContractRegistry, adapter: RpcAdapter) {
    this.registry = registry;
    this.adapter = adapter;
  }

  register(binding: RouteBinding): this {
    // 注册时即做静态校验，非法声明直接抛出编程错误。
    const compiled = compileRoute(binding.method, binding.pathTemplate);
    for (const variable of Object.keys(binding.path)) {
      if (!compiled.variables.includes(variable)) {
        throw new Error(
          `路由 ${binding.method} ${binding.pathTemplate} 的路径注解引用了模板中不存在的变量: ${variable}`,
        );
      }
    }
    for (const variable of compiled.variables) {
      if (!binding.path[variable]) {
        throw new Error(
          `路由 ${binding.method} ${binding.pathTemplate} 的模板变量 :${variable} 缺少路径字段注解`,
        );
      }
    }
    this.routes.push({ binding, compiled });
    return this;
  }

  async handle(raw: RawHttpRequest): Promise<KernelResult> {
    const resolved = resolveRequest(raw);

    let matched: RegisteredRoute | undefined;
    let pathVars: Record<string, string> | undefined;
    for (const route of this.routes) {
      const vars = route.compiled.match(resolved.path);
      if (vars) {
        if (route.compiled.method === resolved.method) {
          matched = route;
          pathVars = vars;
        }
        break;
      }
    }
    if (!matched) {
      return { status: 'no_route', method: resolved.method, path: resolved.path };
    }

    const request: ResolvedRequest = { ...resolved, pathVariables: pathVars! };
    const outcome: BindingOutcome = bindRequest(this.registry, matched.binding, request);

    if (!outcome.ok) {
      // 关键保证：失败只回来源位置，不调用适配器、不发请求。
      return {
        status: 'binding_error',
        issues: outcome.issues,
        partialSourceMap: outcome.partialSourceMap,
      };
    }

    const rpcResult = await this.adapter.invoke({
      route: matched.binding,
      message: outcome.message,
      sourceMap: outcome.sourceMap,
      request,
    });

    return {
      status: 'ok',
      message: outcome.message,
      sourceMap: outcome.sourceMap,
      rpcResult,
    };
  }
}
