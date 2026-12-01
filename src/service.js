/**
 * ConfigPackage —— CODE-235 的主入口（配置包发布 / 读取 / 回退 / 片段保留回收）。
 *
 * 典型用法：
 *   const pkg = new ConfigPackage({ dataDir: './data', clock: new ManualClock(now) });
 *   await pkg.publishFragment({ name: 'team.db', version: '1.0.0', content: {...}, refs: [...] });
 *   const { releaseId, runtime } = await pkg.publishPackage({ appId: 'checkout', values: {...}, refs: [...] });
 *   const rt = pkg.readPackage('checkout');
 *   rt.explain('db.host');
 *   await pkg.rollback('checkout', { releaseId: oldReleaseId });
 *   await pkg.recycleExpired({ retentionMs: 30 * 864e5 });
 */
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { JsonStore } from './store.js';
import { SystemClock } from './clock.js';
import { ValidationError, NotFoundError, ChainProblemError, RollbackBlockedError } from './errors.js';
import { normalizeRef, buildResolvedGraph, analyzeReleaseGraph } from './chain.js';
import { assembleGraph, assembleRelease } from './assembler.js';
import { isPlainObject, stableStringify, hashContent, deepClone, compareVersions } from './util.js';

/** 默认保留期 30 天：超过保留期的片段版本可被 recycleExpired 回收 */
export const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export class ConfigPackage {
  /**
   * @param {object} options
   * @param {string} [options.dataDir] 数据目录（默认 ./config-data；测试传入工作区内临时目录）
   * @param {object} [options.clock] 时钟（SystemClock / ManualClock）
   * @param {number} [options.retentionMs] 默认保留期毫秒
   */
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.join(process.cwd(), 'config-data');
    this.clock = options.clock ?? new SystemClock();
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.store = new JsonStore(this.dataDir, { clock: this.clock });
  }

  /** 当前持久化状态（只读视图；写操作请走各方法） */
  get state() {
    return this.store.state;
  }

  // ---------------- 片段（团队共用、版本化、不可变） ----------------

  /**
   * 发布一个片段版本。版本不可变：同名同版本重复发布直接拒绝；更新片段请发新版本。
   * @param {{name:string, version:string, content:object, refs?:Array}} input
   */
  async publishFragment(input) {
    const { name, version, content, refs = [] } = validateFragmentInput(input);
    // 提前做序列化校验（循环引用/大整数等）
    const contentHash = hashContent(content);
    const normalizedRefs = refs.map(normalizeRef);
    const now = this.clock.now();

    return this.store.mutate((state) => {
      state.fragments[name] ??= {};
      if (state.fragments[name][version]) {
        throw new ValidationError(`片段版本已存在且不可变：${name}@${version}；更新共用片段请发布新版本`, {
          name,
          version,
        });
      }
      const record = {
        name,
        version,
        content: deepClone(content),
        refs: deepClone(normalizedRefs),
        contentHash,
        createdAt: now,
      };
      state.fragments[name][version] = record;
      this.store.audit(state, { action: 'fragment.publish', name, version });
      return deepClone(record);
    });
  }

  getFragment(name, version) {
    return this.store.getFragmentRecord(name, version) ? deepClone(this.store.getFragmentRecord(name, version)) : null;
  }

  /** 片段名当前最新活动版本号（按版本号比较，不解析引用） */
  latestFragmentVersion(name) {
    return this.store.latestVersion(name);
  }

  listFragmentVersions(name) {
    const bucket = this.store.state.fragments?.[name] || {};
    return Object.values(bucket)
      .map((r) => ({ name: r.name, version: r.version, createdAt: r.createdAt, contentHash: r.contentHash }))
      .sort((a, b) => compareVersions(a.version, b.version));
  }

  // ---------------- 配置包发布（草稿 → 整条链钉版本 → 固定组合） ----------------

  /**
   * 发布应用配置包。
   * 草稿可只给片段名（spec 缺省即 `latest`）；发布时把整条引用链解析到具体版本，
   * 生成不可变发布记录（含钉定图与发布当时实际组装的值/来源快照），并把应用当前指针切到新发布。
   * @param {{appId:string, values?:object, refs?:Array, draft?:{values?:object, refs?:Array}, note?:string}} input
   * @returns {Promise<{releaseId:string, release:object, runtime:object}>}
   */
  async publishPackage(input) {
    const appId = requireNonEmptyString(input?.appId, 'appId');
    const draft = input.draft ?? { values: input.values ?? {}, refs: input.refs ?? [] };
    const values = isPlainObject(draft.values) ? draft.values : {};
    const refs = Array.isArray(draft.refs) ? draft.refs : [];
    if (!isPlainObject(draft.values) && draft.values != null) {
      throw new ValidationError('draft.values 必须是配置对象');
    }
    // 确保可序列化
    stableStringify(values);
    const normalizedRefs = refs.map(normalizeRef);

    return this.store.mutate((state) => {
      const root = { id: 'root', label: `app:${appId}`, refs: normalizedRefs };
      const { graph, problems } = buildResolvedGraph(root, state);
      if (problems.length > 0) {
        // 发布失败：事务回调抛错 → 不写盘，当前发布保持不变
        throw new ChainProblemError(problems);
      }

      const seq = this.store.nextSeq(state);
      const releaseId = `rel_${seq.toString(36)}_${randomBytes(6).toString('hex')}`;
      const createdAt = this.clock.now();

      const draftSnapshot = { values: deepClone(values), refs: deepClone(normalizedRefs) };
      // 用钉定图在发布当时组装一次，作为“此前实际读取”的冻结基线
      const runtime = assembleGraph(
        graph,
        draftSnapshot.values,
        appId,
        releaseId,
        (n, v) => state.fragments[n]?.[v] ?? null,
        createdAt,
      );

      const release = {
        id: releaseId,
        seq,
        appId,
        note: input.note ? String(input.note) : null,
        createdAt,
        draft: draftSnapshot,
        graph,
        pins: graph.nodes.map((n) => ({ occurrence: n.id, name: n.name, version: n.version })),
        frozen: {
          values: runtime.values,
          provenance: runtime.explainAll(),
        },
      };

      state.releases[releaseId] = release;
      const app = (state.apps[appId] ??= { id: appId, currentReleaseId: null, createdAt, history: [] });
      app.currentReleaseId = releaseId;
      app.updatedAt = createdAt;
      app.history.push({ seq, releaseId, kind: 'publish', at: createdAt });
      this.store.audit(state, {
        action: 'package.publish',
        appId,
        releaseId,
        pins: release.pins.map((p) => `${p.name}@${p.version}`),
      });

      return { releaseId, release: deepClone(release), runtime };
    });
  }

  // ---------------- 运行时读取（逐值来源可解释） ----------------

  /**
   * 读取应用当前发布（或指定发布）的运行时配置包。
   * 返回 ResolvedPackage：`.values` 为合并后配置，`.explain(path)` 解释任意叶子来源。
   * @param {string} appId
   * @param {{releaseId?:string}} [options]
   */
  readPackage(appId, options = {}) {
    const state = this.store.state;
    const app = state.apps[appId];
    const releaseId = options.releaseId ?? app?.currentReleaseId;
    if (!releaseId) {
      throw new NotFoundError(`应用「${appId}」还没有已发布的配置包`, { appId });
    }
    const release = state.releases[releaseId];
    if (!release) {
      throw new NotFoundError(`发布「${releaseId}」不存在（应用 ${appId}）`, { appId, releaseId });
    }
    return assembleRelease(release, state);
  }

  /** 解释某个值的来源（便捷方法） */
  explainValue(appId, path, options = {}) {
    return this.readPackage(appId, options).explain(path);
  }

  /** 列出应用的全部发布（按发布序号升序），附带是否当前 */
  listReleases(appId) {
    const state = this.store.state;
    const app = state.apps[appId];
    return Object.values(state.releases || {})
      .filter((r) => r.appId === appId)
      .sort((a, b) => (a.seq || 0) - (b.seq || 0))
      .map((r) => ({
        id: r.id,
        seq: r.seq,
        createdAt: r.createdAt,
        note: r.note,
        current: app?.currentReleaseId === r.id,
        pins: (r.pins || []).map((p) => `${p.name}@${p.version}`),
      }));
  }

  // ---------------- 回退（引用曾发布的确切内容） ----------------

  /** 解析回退目标发布 id（只读，不改动状态） */
  resolveRollbackTarget(appId, options = {}) {
    const state = this.store.state;
    const app = state.apps[appId];
    if (!app) throw new NotFoundError(`应用「${appId}」不存在`, { appId });
    const releases = Object.values(state.releases || {})
      .filter((r) => r.appId === appId)
      .sort((a, b) => (a.seq || 0) - (b.seq || 0));

    if (options.releaseId) {
      if (!state.releases[options.releaseId]) {
        throw new NotFoundError(`回退目标发布「${options.releaseId}」不存在`, { appId, releaseId: options.releaseId });
      }
      return { app, targetId: options.releaseId, releases };
    }

    const currentIndex = releases.findIndex((r) => r.id === app.currentReleaseId);
    const steps = Number.isInteger(options.steps) ? options.steps : 1;
    if (currentIndex < 0) {
      throw new NotFoundError(`应用「${appId}」的当前指针「${app.currentReleaseId}」指向缺失发布`, { appId });
    }
    const target = releases[currentIndex - steps];
    if (!target) {
      throw new ValidationError(`没有可回退的更早发布（当前是第 ${currentIndex + 1} 个发布，请求向前 ${steps} 步）`, {
        appId,
        steps,
      });
    }
    return { app, targetId: target.id, releases };
  }

  /**
   * 回退前检：不改动任何状态，返回目标链是否可安全回退及全部阻断项（含具体链路）。
   */
  preflightRollback(appId, options = {}) {
    const { app, targetId } = this.resolveRollbackTarget(appId, options);
    const target = this.store.getRelease(targetId);
    const analysis = analyzeReleaseGraph(target, this.store.state);
    return {
      appId,
      targetReleaseId: targetId,
      currentReleaseId: app.currentReleaseId,
      ok: analysis.ok,
      blockers: analysis.blockers,
    };
  }

  /**
   * 回退应用到指定发布（默认上一个发布）。
   *
   * 关键语义：回退按目标发布**钉定的具体版本**从片段仓库重新读取确切内容，
   * 不会重新解析 latest，因此共用片段后来更新（新增版本）不影响回退结果。
   * 若目标链存在引用环，或钉定版本已过保留期被回收/缺失/哈希不符，
   * 抛 RollbackBlockedError（blockers 带具体链路），且**不移动当前指针**。
   *
   * @returns {Promise<{ok:true, appId:string, fromReleaseId:string, releaseId:string, runtime:ResolvedPackage}>}
   */
  async rollback(appId, options = {}) {
    const { targetId } = this.resolveRollbackTarget(appId, options);

    return this.store.mutate((state) => {
      const app = state.apps[appId];
      const target = state.releases[targetId];
      if (!app || !target) {
        throw new NotFoundError(`回退失败：应用或目标发布不存在`, { appId, releaseId: targetId });
      }

      const analysis = analyzeReleaseGraph(target, state);
      if (!analysis.ok) {
        // 抛错 → 事务不写盘：当前发布指针与历史保持原样
        throw new RollbackBlockedError({
          appId,
          releaseId: targetId,
          blockers: analysis.blockers,
          currentReleaseId: app.currentReleaseId,
        });
      }

      const fromReleaseId = app.currentReleaseId;
      const now = this.clock.now();
      const seq = this.store.nextSeq(state);
      app.currentReleaseId = targetId;
      app.updatedAt = now;
      app.history.push({ seq, releaseId: targetId, kind: 'rollback', at: now, fromReleaseId, toReleaseId: targetId });
      this.store.audit(state, { action: 'package.rollback', appId, fromReleaseId, toReleaseId: targetId });

      // 按钉定版本重新组装：回退结果就是曾发布时确认过的那些片段版本内容
      const runtime = assembleRelease(target, state);
      return { ok: true, appId, fromReleaseId, releaseId: targetId, runtime, rolledBackAt: now };
    });
  }

  // ---------------- 保留期限与回收 ----------------

  /**
   * 回收超过保留期的片段版本：把活动记录移入 tombstones 并从活动仓库删除。
   * 注意：被旧发布钉定的版本同样可能被回收；此后回退该发布将被拦截并列出链路
   * （这正是题面要求的安全行为——不静默用别的内容顶替）。
   * @param {{now?:number, retentionMs?:number, dryRun?:boolean}} [options]
   */
  async recycleExpired(options = {}) {
    const now = options.now ?? this.clock.now();
    const retentionMs = options.retentionMs ?? this.retentionMs;
    const dryRun = Boolean(options.dryRun);

    return this.store.mutate((state) => {
      const recycled = [];
      for (const [name, bucket] of Object.entries(state.fragments || {})) {
        for (const [version, record] of Object.entries(bucket)) {
          const age = now - (record.createdAt ?? 0);
          if (age >= retentionMs) {
            const entry = {
              name,
              version,
              createdAt: record.createdAt,
              contentHash: record.contentHash,
              recycledAt: now,
              reason: 'retention-expired',
            };
            recycled.push(entry);
            if (!dryRun) {
              delete bucket[version];
              state.tombstones.push(entry);
            }
          }
        }
        if (!dryRun && Object.keys(bucket).length === 0) delete state.fragments[name];
      }
      if (!dryRun && recycled.length > 0) {
        this.store.audit(state, { action: 'fragment.recycle', count: recycled.length, retentionMs, at: now });
      }
      return { now, retentionMs, dryRun, recycled };
    });
  }

  /** 手动回收指定片段版本（故障注入/运维清理适配器） */
  async recycleFragmentVersion(name, version, reason = 'manual') {
    return this.store.mutate((state) => {
      const record = state.fragments?.[name]?.[version];
      if (!record) return { recycled: false, name, version, reason, tombstone: this.store.findTombstone(name, version) };
      const entry = {
        name,
        version,
        createdAt: record.createdAt,
        contentHash: record.contentHash,
        recycledAt: this.clock.now(),
        reason,
      };
      delete state.fragments[name][version];
      if (Object.keys(state.fragments[name]).length === 0) delete state.fragments[name];
      state.tombstones.push(entry);
      this.store.audit(state, { action: 'fragment.recycle-manual', name, version, reason });
      return { recycled: true, entry };
    });
  }

  /** 检查某个发布的钉定链现状（不改动状态） */
  inspectRelease(releaseId) {
    const release = this.store.getRelease(releaseId);
    if (!release) throw new NotFoundError(`发布「${releaseId}」不存在`, { releaseId });
    const analysis = analyzeReleaseGraph(release, this.store.state);
    return {
      releaseId,
      appId: release.appId,
      createdAt: release.createdAt,
      pins: release.pins,
      ok: analysis.ok,
      blockers: analysis.blockers,
    };
  }
}

function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ValidationError(`参数 ${field} 必须是非空字符串`);
  }
  return value.trim();
}

function validateFragmentInput(input) {
  if (!input || typeof input !== 'object') throw new ValidationError('片段输入必须是对象');
  const name = requireNonEmptyString(input.name, 'name');
  const version = requireNonEmptyString(input.version, 'version');
  if (!isPlainObject(input.content)) {
    throw new ValidationError(`片段 ${name}@${version} 的 content 必须是 JSON 配置对象`);
  }
  try {
    stableStringify(input.content);
  } catch (err) {
    throw new ValidationError(`片段 ${name}@${version} 的 content 无法序列化为 JSON：${err.message}`);
  }
  const refs = Array.isArray(input.refs) ? input.refs : [];
  return { name, version, content: input.content, refs };
}
