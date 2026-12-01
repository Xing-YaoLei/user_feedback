/**
 * JsonStore：工作区内的文件型持久化适配器。
 *
 * 数据布局（全部位于 dataDir）：
 *   state.json        单一状态文档：片段版本、发布记录、应用指针与历史、回收墓碑、审计
 *   state.json.tmp-*  原子写临时文件（写后 rename，残留不影响读取）
 *   .lock/            跨进程写锁（mkdir 原子占用；含 pid 与时间，可识别死锁/过期锁）
 *
 * 所有写操作经 mutate()：进程内 Promise 队列串行 + 跨进程目录锁；
 * 进入事务时从磁盘重读最新状态，因此多个 CLI 进程并发发布同一应用也不会丢更新。
 */
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { sleep, pidAlive, compareVersions } from './util.js';

const STATE_FILE = 'state.json';
const LOCK_DIR = '.lock';
const LOCK_FILE = 'lock.json';

function defaultState(now) {
  return {
    schema: 1,
    createdAt: now,
    seq: 0,
    /** fragments[name][version] = 不可变片段版本记录 */
    fragments: {},
    /** 已过保留期被回收的版本墓碑 */
    tombstones: [],
    /** releases[releaseId] = 固定了整条引用链的配置包发布记录 */
    releases: {},
    /** apps[appId] = { id, currentReleaseId, history[] } */
    apps: {},
    audit: [],
  };
}

export class JsonStore {
  constructor(dataDir, options = {}) {
    this.dataDir = dataDir;
    this.clock = options.clock ?? { now: () => Date.now() };
    mkdirSync(dataDir, { recursive: true });
    this.statePath = path.join(dataDir, STATE_FILE);
    this.lockDir = path.join(dataDir, LOCK_DIR);
    this.lockFile = path.join(this.lockDir, LOCK_FILE);
    this._queue = Promise.resolve();
    /** 进程内缓存；每次 mutate 开始时从磁盘刷新 */
    this.state = this._readStateSync();
  }

  _readStateSync() {
    try {
      return JSON.parse(readFileSync(this.statePath, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') {
        const state = defaultState(this.clock.now());
        this._writeStateSync(state);
        return state;
      }
      throw err;
    }
  }

  _writeStateSync(state) {
    const tmp = path.join(this.dataDir, `state.json.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
    writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    renameSync(tmp, this.statePath);
  }

  async _readStateFromDisk() {
    return JSON.parse(await readFile(this.statePath, 'utf8'));
  }

  async _writeState(state) {
    const tmp = path.join(this.dataDir, `state.json.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
    await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
    await rename(tmp, this.statePath);
  }

  async _acquireLock({ timeoutMs = 15000, staleMs = 30000 } = {}) {
    const started = Date.now();
    for (;;) {
      try {
        await mkdir(this.lockDir, { recursive: false });
        await writeFile(
          this.lockFile,
          JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
          'utf8',
        );
        return;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        let lock = null;
        try {
          lock = JSON.parse(await readFile(this.lockFile, 'utf8'));
        } catch {
          lock = null;
        }
        const dead = lock?.pid ? !pidAlive(lock.pid) : false;
        const stale = Boolean(lock && Date.now() - (lock.startedAt || 0) > staleMs);
        if (dead || stale) {
          await rm(this.lockDir, { recursive: true, force: true });
          continue;
        }
        if (Date.now() - started > timeoutMs) {
          throw new Error(`获取存储写锁超时：${this.lockDir}（可能有其他进程正在写入）`);
        }
        await sleep(20);
      }
    }
  }

  async _releaseLock() {
    await rm(this.lockDir, { recursive: true, force: true });
  }

  /**
   * 在串行事务中读取-修改-写入状态。
   * @param {(state: object) => (any|Promise<any>)} fn 可同步或异步；抛错则不写盘
   * @returns {Promise<any>} fn 的返回值
   */
  mutate(fn) {
    const run = this._queue.then(async () => {
      await this._acquireLock();
      try {
        this.state = await this._readStateFromDisk();
        const result = await fn(this.state);
        await this._writeState(this.state);
        return result;
      } finally {
        await this._releaseLock();
      }
    });
    // 队列本身不因单个事务失败而中断
    this._queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 分配单调递增序号（发布/历史/审计排序用，即使可控时钟回拨也不乱序） */
  nextSeq(state) {
    state.seq = (state.seq || 0) + 1;
    return state.seq;
  }

  audit(state, entry) {
    state.audit.push({ at: this.clock.now(), seq: this.nextSeq(state), ...entry });
    if (state.audit.length > 1000) state.audit.splice(0, state.audit.length - 1000);
  }

  // ---- 同步只读查询（基于当前缓存状态） ----
  getFragmentRecord(name, version) {
    return this.state.fragments?.[name]?.[version] ?? null;
  }

  findTombstone(name, version) {
    return (this.state.tombstones || []).find((t) => t.name === name && t.version === version) ?? null;
  }

  /** 某片段名当前最新的活动版本（按版本号比较），无活动版本返回 null */
  latestVersion(name) {
    const bucket = this.state.fragments?.[name];
    if (!bucket) return null;
    const versions = Object.keys(bucket);
    if (versions.length === 0) return null;
    return versions.reduce((best, v) => (compareVersions(v, best) > 0 ? v : best), versions[0]);
  }

  getRelease(id) {
    return this.state.releases?.[id] ?? null;
  }

  getApp(id) {
    return this.state.apps?.[id] ?? null;
  }
}
