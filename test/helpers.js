/**
 * 测试用夹具与可控时钟。所有数据均为本地合成数据，
 * 文件类临时数据只写入工作区内的 test/tmp（见 catalog-store 测试）。
 */

/**
 * 构造一条目录端点，未显式给出的字段使用合法默认值。
 * @param {Record<string, unknown>} [overrides]
 * @returns {Record<string, unknown>}
 */
export function endpoint(overrides = {}) {
  return {
    id: 'ep-1',
    service: 'svc',
    capabilities: ['cap.a'],
    priority: 1,
    zone: 'zone-1',
    egress: 'egress-1',
    ...overrides,
  };
}

/**
 * 构造目录输入（带版本元数据）。
 * @param {Array<Record<string, unknown>>} entries
 * @param {Record<string, unknown>} [meta]
 */
export function catalog(entries, meta = {}) {
  return { version: 'test-catalog', source: 'unit-test', entries, ...meta };
}

/**
 * 构造组合请求；默认两角色都要求 cap.a，且故障区/出口都必须隔开。
 * @param {Record<string, unknown>} [overrides]
 */
export function request(overrides = {}) {
  return {
    requestId: 'test-request',
    roles: {
      primary: { capabilities: ['cap.a'] },
      backup: { capabilities: ['cap.a'] },
    },
    separation: { zone: true, egress: true },
    ...overrides,
  };
}

/**
 * 可控时钟：`clock()` 返回当前 Date，`tick(ms)` 推进时间。
 */
export class FakeClock {
  /** @param {string} [startIso] */
  constructor(startIso = '2026-12-02T00:00:00.000Z') {
    this.now = new Date(startIso);
  }

  /** @param {number} milliseconds */
  tick(milliseconds) {
    this.now = new Date(this.now.getTime() + milliseconds);
    return this.now;
  }

  /** 作为 CatalogStore 的 clock 适配器。 */
  clock = () => this.now;
}

/**
 * 题面经典陷阱场景的精简夹具：
 * 首选主端点 p1 的三个备用分别与其共用故障区或共享出口，
 * 因此 p1 没有合规配对；p2 可与 b1 组成合规组。
 */
export function headlineFixture() {
  const entries = [
    endpoint({ id: 'p1', role: 'primary', priority: 1, zone: 'z-a', egress: 'g-a' }),
    endpoint({ id: 'p2', role: 'primary', priority: 2, zone: 'z-b', egress: 'g-b' }),
    endpoint({ id: 'p3', role: 'primary', priority: 3, zone: 'z-c', egress: 'g-c' }),
    endpoint({ id: 'b1', role: 'backup', priority: 1, zone: 'z-a', egress: 'g-x1' }),
    endpoint({ id: 'b2', role: 'backup', priority: 2, zone: 'z-a', egress: 'g-x2' }),
    endpoint({ id: 'b3', role: 'backup', priority: 3, zone: 'z-d', egress: 'g-a' }),
  ];
  const req = request({
    requestId: 'headline',
    service: 'svc',
    roles: {
      primary: { capabilities: ['cap.a'] },
      backup: { capabilities: ['cap.a'] },
    },
  });
  return { entries, catalog: catalog(entries, { version: 'headline-v1' }), request: req };
}
