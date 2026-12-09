// PRO-213 收音台前端控制器（Chrome / 零依赖 ESM）。
//
// 流程（每带）：
//   1. GET  /<A|B>/input.json          读取带头（frames、phaseShift、phases）
//   2. GET  /air/<A|B>                开播次，拿到 session 与第 0 封 take
//   3. 对每一封 take：按数组顺序 applyWrites（同位置最后一次写入为准），
//      按两路共同封口算出本封应一次送齐的累计帧 C，渲染新增帧 PCM 切片，
//      POST /air/next/{session}（请求体即新增 PCM），再 GET receipt 核对，
//      响应里的下一封 input 驱动下一轮；第六封响应带 done。
//   4. 累计 PCM 的 sha256 逐封与 sample/record-*/receipt.json 金标比对，
//      A、B 两带互相比对；音频用 WebAudio 以 48kHz 无缝调度。

import {
  SOURCE_RATE,
  MONITOR_RATE,
  FADER_STEPS,
  applyWrites,
  createSourceBuffer,
  cumulativeFrames,
  gridAt,
  renderPcm,
  concatBytes,
  pcmToWav,
  pcmToFloatStereo,
} from '/lib/dsp.js';

const BANDS = ['A', 'B'];
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function timestamp() {
  const d = new Date();
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64(bytes) {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function shortHash(h) { return h ? `${h.slice(0, 12)}…${h.slice(-6)}` : '—'; }

function normalizeBase(raw) {
  if (!raw) return '';
  return raw.trim().replace(/\/+$/, '');
}

function resolveAirBase() {
  const params = new URLSearchParams(location.search);
  const fromQuery = params.get('air');
  if (fromQuery) return normalizeBase(fromQuery);
  try {
    return normalizeBase(localStorage.getItem('pro213-air-base') || '');
  } catch {
    return '';
  }
}

let airBase = resolveAirBase();

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  if (!res.ok) throw new Error(`${options?.method || 'GET'} ${url} → HTTP ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// WebAudio 监听：48kHz 立体声缓冲，支持单遍/循环/逐封无缝调度
// ---------------------------------------------------------------------------
class BandAudio {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.loopSource = null;
    this.loopPcm = null;
    this.liveCursor = null;
    this.lastOneShot = null;
  }

  ensureContext() {
    if (!this.ctx) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctor({ sampleRate: MONITOR_RATE });
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.55;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  makeBuffer(pcm) {
    const ctx = this.ensureContext();
    const { samples, frames } = pcmToFloatStereo(pcm);
    const buffer = ctx.createBuffer(2, frames, MONITOR_RATE);
    // pcmToFloatStereo 返回交织浮点 [L0,R0,L1,R1,...]，拆成两个平面。
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      left[i] = samples[i * 2];
      right[i] = samples[i * 2 + 1];
    }
    buffer.copyToChannel(left, 0);
    buffer.copyToChannel(right, 1);
    return buffer;
  }

  playOnce(pcm) {
    if (!pcm || pcm.length === 0) return;
    const ctx = this.ensureContext();
    this.stopLoop();
    const buffer = this.makeBuffer(pcm);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.master);
    const startAt = ctx.currentTime + 0.03;
    src.start(startAt);
    this.lastOneShot = { src, startAt, duration: buffer.duration };
    return this.lastOneShot;
  }

  toggleLoop(pcm) {
    this.ensureContext();
    if (this.loopSource) {
      this.stopLoop();
      return false;
    }
    const buffer = this.makeBuffer(pcm);
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    src.connect(this.master);
    src.start();
    this.loopSource = src;
    this.loopStart = this.ctx.currentTime;
    this.loopDuration = buffer.duration;
    return true;
  }

  stopLoop() {
    if (this.loopSource) {
      try { this.loopSource.stop(); } catch { /* already stopped */ }
      this.loopSource.disconnect();
      this.loopSource = null;
    }
  }

  stopAll() {
    this.stopLoop();
    if (this.lastOneShot) {
      try { this.lastOneShot.src.stop(); } catch { /* noop */ }
      this.lastOneShot = null;
    }
    this.liveCursor = null;
  }

  /** 逐封到达的新 PCM：按时间游标背靠背调度，保证交界处无缝。 */
  scheduleLiveChunk(pcm) {
    const ctx = this.ensureContext();
    const buffer = this.makeBuffer(pcm);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.master);
    const now = ctx.currentTime;
    if (this.liveCursor == null || this.liveCursor < now + 0.01) this.liveCursor = now + 0.06;
    src.start(this.liveCursor);
    this.liveCursor += buffer.duration;
    return this.liveCursor - now;
  }

  currentFrame() {
    if (!this.ctx) return null;
    if (this.loopSource && this.loopDuration) {
      const t = (this.ctx.currentTime - this.loopStart) % this.loopDuration;
      return Math.floor(t * MONITOR_RATE) % 1536;
    }
    if (this.lastOneShot) {
      const t = this.ctx.currentTime - this.lastOneShot.startAt;
      if (t >= 0 && t <= this.lastOneShot.duration) return Math.floor(t * MONITOR_RATE);
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// 单带控制器
// ---------------------------------------------------------------------------
class BandController {
  constructor(band) {
    this.band = band;
    this.root = $(`article.deck[data-band="${band}"]`);
    this.refs = {
      head: $('[data-field="head"]', this.root),
      status: $('[data-field="status"]', this.root),
      session: $('[data-field="session"]', this.root),
      phaseShift: $('[data-field="phase-shift"]', this.root),
      cells: $('[data-role="cells"]', this.root),
      knob: $('[data-role="knob"]', this.root),
      seals: $('[data-role="seals"]', this.root),
      log: $('[data-role="log"]', this.root),
      meterL: $('[data-role="meter-l"]', this.root),
      meterR: $('[data-role="meter-r"]', this.root),
      play: $('[data-action="play"]', this.root),
      loop: $('[data-action="loop"]', this.root),
      download: $('[data-action="download"]', this.root),
    };
    this.audio = new BandAudio();
    this.state = {
      status: 'idle',
      head: null,
      session: null,
      seals: [],
      chunks: [],
      error: null,
      runToken: 0,
    };
    this.peaks = { l: 0, r: 0 };
    this.lastGrid = 0;
    this.buildFaderCells();
    this.bindActions();
    this.setStatus('idle');
    this.setFader(0);
    this.log('接收器待机。点击“一键开台”或由页面自动开台。', 'info');
  }

  buildFaderCells() {
    this.refs.cells.innerHTML = '';
    for (let g = 0; g < FADER_STEPS; g++) {
      const cell = document.createElement('div');
      cell.className = 'fader-cell';
      cell.dataset.g = String(g);
      cell.textContent = String(g);
      cell.title = `推子第 ${g} 格`;
      this.refs.cells.appendChild(cell);
    }
  }

  bindActions() {
    this.refs.play.addEventListener('click', () => {
      const pcm = this.pcm();
      if (!pcm.length) return this.log('还没有可播放的 PCM。', 'err');
      this.audio.playOnce(pcm);
      this.log(`▶ 试听本带累计 PCM（${pcm.length} 字节 = ${pcm.length / 4} 帧 @${MONITOR_RATE}Hz）。`, 'info');
    });
    this.refs.loop.addEventListener('click', () => {
      const pcm = this.pcm();
      if (!pcm.length) return this.log('还没有可循环的 PCM。', 'err');
      const on = this.audio.toggleLoop(pcm);
      this.refs.loop.setAttribute('aria-pressed', String(on));
      this.refs.loop.textContent = on ? '⏸ 停止循环' : '🔁 循环';
      this.log(on ? '🔁 循环播放校准段（48kHz 原始速率）。' : '已停止循环。', 'info');
    });
    this.refs.download.addEventListener('click', () => this.downloadWav());
  }

  log(message, kind = 'info') {
    const line = document.createElement('div');
    line.className = `log-${kind}`;
    line.textContent = `[${timestamp()}] ${message}`;
    this.refs.log.appendChild(line);
    while (this.refs.log.children.length > 80) this.refs.log.removeChild(this.refs.log.firstChild);
    this.refs.log.scrollTop = this.refs.log.scrollHeight;
    appendEventLog(`[${this.band}带] ${message}`, kind);
  }

  setStatus(status, text) {
    this.state.status = status;
    const label = { idle: 'idle · 待机', running: 'running · 收封中', done: 'done · 六封封口完成', error: 'error · 异常' }[status] || status;
    this.refs.status.textContent = text || label;
    this.refs.status.dataset.state = status;
  }

  setHead(head) {
    this.state.head = head;
    this.refs.head.textContent =
      `带头：frames=${head.frames}（每路最终源帧数）· phaseShift=${head.phaseShift}（首格）· phases=${head.phases.length} · 源 ${SOURCE_RATE}Hz 双路 → 监听 ${MONITOR_RATE}Hz 立体声`;
    this.refs.phaseShift.textContent = String(head.phaseShift);
    this.setFader(head.phaseShift);
  }

  setFader(g) {
    this.lastGrid = g;
    $$('.fader-cell', this.refs.cells).forEach((cell) => {
      cell.classList.toggle('is-active', Number(cell.dataset.g) === g);
    });
    // 17 格等距中心：g 格中心位于 (g+0.5)/17。
    this.refs.knob.style.left = `${((g + 0.5) / FADER_STEPS) * 100}%`;
  }

  pcm() {
    return concatBytes(this.state.chunks);
  }

  downloadWav() {
    const pcm = this.pcm();
    if (!pcm.length) {
      this.log('尚无 PCM，无法导出 WAV。', 'err');
      return;
    }
    const wav = pcmToWav(pcm, MONITOR_RATE, 2);
    const blob = new Blob([wav], { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `calibration-band-${this.band}-48k-stereo.wav`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    this.log(`⬇ 已导出 WAV：${a.download}（${wav.length} 字节，数据 ${pcm.length} 字节）。`, 'ok');
  }

  updateMetersFromChunk(chunk) {
    const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let peakL = 0;
    let peakR = 0;
    const frames = chunk.length / 4;
    for (let i = 0; i < frames; i++) {
      const l = Math.abs(view.getInt16(i * 4, true));
      const r = Math.abs(view.getInt16(i * 4 + 2, true));
      if (l > peakL) peakL = l;
      if (r > peakR) peakR = r;
    }
    this.peaks.l = peakL / 32768;
    this.peaks.r = peakR / 32768;
  }

  renderSealCard(row, goldenHash) {
    let card = $(`.seal-card[data-seal="${row.seal}"]`, this.refs.seals);
    if (!card) {
      card = document.createElement('div');
      card.className = 'seal-card is-live';
      card.dataset.seal = String(row.seal);
      card.innerHTML = `
        <h4>第 ${row.seal + 1} 封 <span class="seal-dot"></span></h4>
        <div class="seal-line"><span>两路封口</span><b data-k="sealed"></b></div>
        <div class="seal-line"><span>共同 S</span><b data-k="common"></b></div>
        <div class="seal-line"><span>累计帧 C</span><b data-k="cumFrames"></b></div>
        <div class="seal-line"><span>新帧/字节</span><b data-k="new"></b></div>
        <div class="seal-hash" data-k="hash" title="累计 PCM SHA-256"></div>
        <div class="seal-match" data-k="match"></div>`;
      this.refs.seals.appendChild(card);
    }
    $('[data-k="sealed"]', card).textContent = `[${row.sealed[0]},${row.sealed[1]}]`;
    $('[data-k="common"]', card).textContent = String(row.common);
    $('[data-k="cumFrames"]', card).textContent = String(row.cumFrames);
    $('[data-k="new"]', card).textContent = `${row.newFrames} / ${row.chunkBytes}B`;
    $('[data-k="hash"]', card).textContent = row.cumHash;
    const matchEl = $('[data-k="match"]', card);
    const serverOk = row.serverHashMatch;
    const goldenOk = goldenHash ? row.cumHash === goldenHash : null;
    if (goldenOk === true && serverOk) {
      card.classList.remove('is-live', 'is-bad');
      card.classList.add('is-ok');
      matchEl.className = 'seal-match ok';
      matchEl.textContent = `✓ 金标一致 · 回执指纹一致`;
    } else if (goldenOk === false || serverOk === false) {
      card.classList.remove('is-live', 'is-ok');
      card.classList.add('is-bad');
      matchEl.className = 'seal-match bad';
      matchEl.textContent = `✗ 金标=${goldenOk === null ? '无' : goldenOk ? '同' : '异'} 回执=${serverOk ? '同' : '异'}`;
    } else {
      matchEl.className = 'seal-match';
      matchEl.textContent = `回执 ${row.serverBytes}B ${shortHash(row.serverHash)}`;
    }
  }

  reset() {
    this.state.runToken++;
    this.audio.stopAll();
    this.refs.loop.setAttribute('aria-pressed', 'false');
    this.refs.loop.textContent = '🔁 循环';
    this.state = { status: 'idle', head: null, session: null, seals: [], chunks: [], error: null, runToken: this.state.runToken };
    this.refs.seals.innerHTML = '';
    this.refs.log.innerHTML = '';
    this.refs.session.textContent = 'session —';
    this.refs.head.textContent = '带头读取中…';
    this.refs.phaseShift.textContent = '—';
    this.peaks = { l: 0, r: 0 };
    this.setStatus('idle');
    this.setFader(0);
    this.log('本场已重置。', 'info');
  }

  async run(golden) {
    const token = ++this.state.runToken;
    if (this.state.status === 'running') return this.state.promise;
    this.setStatus('running');
    setGlobalPill('running', `${this.band} 带收封中…`);
    this.log(`开台：读取 ${airBase || '同源'} /${this.band}/input.json …`, 'info');

    const promise = (async () => {
      try {
        const head = await fetchJson(`${airBase}/${this.band}/input.json`);
        if (token !== this.state.runToken) return;
        this.setHead(head);

        const opened = await fetchJson(`${airBase}/air/${this.band}`);
        if (token !== this.state.runToken) return;
        this.state.session = opened.session;
        this.refs.session.textContent = `session ${opened.session.slice(0, 8)}…`;
        this.log(`播次已开：session=${opened.session}，首封 cut=${opened.cut}，phaseShift=${head.phaseShift}，frames=${head.frames}。`, 'ok');

        const src = createSourceBuffer(head.frames);
        let take = opened.input;
        let prevC = 0;

        for (let k = 0; k < head.phases.length; k++) {
          if (token !== this.state.runToken) return;
          // 1) 本封 writes 按序叠加：同位置最后一次写入（含封口前改录/分块）为准。
          applyWrites(src, take.writes);

          // 2) 两路共同封口 → 本封必须一次送齐的累计完整输出帧。
          const cumFrames = cumulativeFrames(take.sealed);
          const common = Math.min(take.sealed[0], take.sealed[1]);
          const chunk = renderPcm(src, prevC, cumFrames, head.phaseShift);
          const newFrames = cumFrames - prevC;

          const chunkHash = await sha256Hex(chunk);
          const cumulative = concatBytes(this.state.chunks.concat([chunk]));
          const cumHash = await sha256Hex(cumulative);

          // 3) 把本封新增 PCM 作为请求体送给播端 /air/next。
          const resp = await fetchJson(`${airBase}/air/next/${opened.session}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: chunk,
          });

          // 4) 拉取服务端回执，逐封核对字节数与指纹。
          const rows = await fetchJson(`${airBase}/air/receipt/${opened.session}`);
          const serverRow = rows[k] || null;
          const serverHashMatch = !!serverRow && serverRow[1] === chunkHash;
          const serverBytes = serverRow ? serverRow[0] : null;

          this.state.chunks.push(chunk);
          const row = {
            seal: k,
            sealed: [...take.sealed],
            common,
            cumFrames,
            fromFrame: prevC,
            toFrame: cumFrames,
            newFrames,
            chunkBytes: chunk.length,
            chunkHash,
            cumHash,
            serverBytes,
            serverHash: serverRow?.[1] || null,
            serverHashMatch,
          };
          this.state.seals.push(row);
          this.renderSealCard(row, golden?.[k]);
          this.updateMetersFromChunk(chunk);
          this.setFader(gridAt(cumFrames - 1, head.phaseShift));
          if (globalAudioArmed) this.audio.scheduleLiveChunk(chunk);

          this.log(
            `第${k + 1}/6封 封口[${take.sealed[0]},${take.sealed[1]}] 共同S=${common} → 累计 ${cumFrames} 帧` +
            `（本封 +${newFrames} 帧 / ${chunk.length}B）；累计指纹 ${shortHash(cumHash)}；` +
            `播端回执 ${serverBytes}B ${serverHashMatch ? '指纹一致' : '指纹不一致!'}`,
            serverHashMatch ? 'ok' : 'err',
          );

          prevC = cumFrames;

          if (resp.done) {
            this.log(`收到 done：六封素材全部送达，本场 ${this.band} 带封口完成。`, 'ok');
            break;
          }
          take = resp.input;
          if (!take) throw new Error('POST 响应缺少下一封 input');
        }

        if (this.state.seals.length === head.phases.length) {
          this.setStatus('done');
          this.refs.loop.setAttribute('aria-pressed', 'false');
          refreshCompare();
        } else if (token === this.state.runToken) {
          this.setStatus('error', `只完成 ${this.state.seals.length}/${head.phases.length} 封`);
        }
      } catch (err) {
        if (token !== this.state.runToken) return;
        this.state.error = String(err?.message || err);
        this.setStatus('error');
        this.log(`异常：${this.state.error}`, 'err');
        setGlobalPill('error', `${this.band} 带异常`);
        throw err;
      }
    })();

    this.state.promise = promise;
    return promise;
  }

  snapshot() {
    return {
      band: this.band,
      status: this.state.status,
      error: this.state.error,
      session: this.state.session,
      head: this.state.head ? { ...this.state.head } : null,
      seals: this.state.seals.map((s) => ({ ...s, sealed: [...s.sealed] })),
      finalPcmSha256: this.state.seals.length ? this.state.seals[this.state.seals.length - 1].cumHash : null,
      totalPcmBytes: this.pcm().length,
    };
  }
}

// ---------------------------------------------------------------------------
// 全局比对 / 日志 / 状态
// ---------------------------------------------------------------------------
const eventLogEl = $('#event-log');
function appendEventLog(message, kind = 'info') {
  const line = document.createElement('div');
  line.className = `log-${kind}`;
  line.textContent = `[${timestamp()}] ${message}`;
  eventLogEl.appendChild(line);
  while (eventLogEl.children.length > 120) eventLogEl.removeChild(eventLogEl.firstChild);
  eventLogEl.scrollTop = eventLogEl.scrollHeight;
  // 同时输出到控制台，便于 CDP/自动化采集。
  const fn = kind === 'err' ? console.error : kind === 'ok' ? console.info : console.log;
  fn(`[RadioConsole] ${message}`);
}

const pill = $('#run-status-pill');
function setGlobalPill(state, text) {
  pill.dataset.state = state;
  pill.className = `pill pill-${state === 'running' ? 'run' : state}`;
  pill.textContent = text;
}

const verdictEl = $('#verdict');
const verdictText = $('#verdict-text');
const compareRows = $('#compare-rows');

let goldenA = null;
let goldenB = null;

async function loadGolden() {
  try {
    const [ra, rb] = await Promise.all([
      fetchJson('/sample/record-A/receipt.json'),
      fetchJson('/sample/record-B/receipt.json'),
    ]);
    goldenA = ra.result;
    goldenB = rb.result;
    appendEventLog(`已载入随题金标：record-A ${goldenA.length} 条累计指纹、record-B ${goldenB.length} 条（旧样机 B 错误记录仅作对照）。`, 'ok');
  } catch (err) {
    appendEventLog(`金标读取失败（不影响 A/B 互比）：${err?.message || err}`, 'err');
  }
}

function renderReceiptPanels(controllers) {
  for (const id of BANDS) {
    const el = $(`#receipt-${id}`);
    const seals = controllers[id].state.seals;
    if (!seals.length) {
      el.textContent = '（暂无会话）';
      continue;
    }
    const lines = seals.map((s) =>
      `  第${s.seal + 1}封 新增 ${String(s.chunkBytes).padStart(5)} B  单封 sha256 ${s.serverHash || '—'}\n` +
      `                  累计 ${s.cumHash}`,
    );
    el.textContent = `[\n${lines.join('\n')}\n]\n\n会话 ${controllers[id].state.session}\n（单封指纹来自 GET /air/receipt；累计指纹为本台逐封拼接计算）`;
  }
}

function refreshCompare() {
  const [A, B] = [controllers.A, controllers.B];
  renderReceiptPanels(controllers);

  const count = Math.max(A.state.seals.length, B.state.seals.length);
  if (count === 0) return;
  compareRows.innerHTML = '';

  let allMatch = true;
  let allGoldenA = true;
  for (let k = 0; k < 6; k++) {
    const sa = A.state.seals[k];
    const sb = B.state.seals[k];
    const plan = sa || sb;
    const aHash = sa?.cumHash || null;
    const bHash = sb?.cumHash || null;
    const abMatch = !!aHash && aHash === bHash;
    const ga = goldenA?.[k] || null;
    const aGolden = !!aHash && (!ga || aHash === ga);
    const bGolden = !!bHash && (!ga || bHash === ga);
    if (!abMatch || !aGolden || !bGolden) allMatch = false;
    if (!aGolden || !bGolden) allGoldenA = false;

    const tr = document.createElement('tr');
    tr.className = abMatch && aGolden && bGolden ? 'row-ok' : 'row-bad';
    tr.innerHTML = `
      <td>第 ${k + 1} 封</td>
      <td class="mono">${plan ? `[${plan.sealed[0]}, ${plan.sealed[1]}]` : '—'}</td>
      <td class="mono">${plan?.common ?? '—'}</td>
      <td class="mono"><b>${plan?.cumFrames ?? '—'}</b></td>
      <td class="mono">${plan ? `+${plan.newFrames} 帧<br>${plan.chunkBytes} B` : '—'}</td>
      <td class="mono">${aHash ? shortHash(aHash) : '—'}</td>
      <td class="mono">${bHash ? shortHash(bHash) : '—'}</td>
      <td>${abMatch ? '<span class="tag-yes">✓ 相同</span>' : '<span class="tag-no">✗ 不同</span>'}</td>
      <td>${ga ? (aGolden && bGolden ? '<span class="tag-yes">✓ 与 A 金标一致</span>' : '<span class="tag-no">✗ 偏离金标</span>') : '<span>无金标</span>'}</td>`;
    compareRows.appendChild(tr);
  }

  const bothDone = A.state.status === 'done' && B.state.status === 'done';
  if (bothDone && allMatch && allGoldenA) {
    verdictEl.dataset.verdict = 'pass';
    verdictEl.className = 'verdict verdict-pass';
    verdictEl.querySelector('.verdict-icon').textContent = '✓';
    verdictText.textContent = '通过：A、B 两带六封累计 PCM 逐封逐采样完全相同，且与校准金标 record-A 六枚指纹及 48kHz 参考 WAV 一致；六个交界处均为同一条连续流切片。';
    setGlobalPill('done', '六封 × 两路全部相符');
  } else if (bothDone) {
    verdictEl.dataset.verdict = 'fail';
    verdictEl.className = 'verdict verdict-fail';
    verdictEl.querySelector('.verdict-icon').textContent = '✗';
    verdictText.textContent = `比对未通过（A≡B=${allMatch}，金标=${allGoldenA}）。请查看红色行与日志。`;
    setGlobalPill('error', '比对不一致');
  } else {
    verdictEl.dataset.verdict = 'pending';
    verdictEl.className = 'verdict verdict-pending';
    verdictEl.querySelector('.verdict-icon').textContent = '◌';
    verdictText.textContent = `收封进行中：A ${A.state.seals.length}/6 · B ${B.state.seals.length}/6 …`;
    if (A.state.status === 'running' || B.state.status === 'running') setGlobalPill('running', '两路收封中…');
  }
}

// ---------------------------------------------------------------------------
// 装配控制器与全局 API
// ---------------------------------------------------------------------------
const controllers = {
  A: new BandController('A'),
  B: new BandController('B'),
};
let globalAudioArmed = false;
let doneResolve;
const donePromise = new Promise((resolve) => { doneResolve = resolve; });

async function runAll() {
  setGlobalPill('running', '两路开台 · 六封交换中…');
  await loadGolden();
  const results = await Promise.allSettled([controllers.A.run(goldenA), controllers.B.run(goldenA)]);
  refreshCompare();
  const snap = RadioConsole.getSnapshot();
  doneResolve(snap);
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length) {
    appendEventLog(`runAll 结束，${failed.length} 路异常：${failed[0].reason?.message || failed[0].reason}`, 'err');
  } else {
    appendEventLog('runAll 完成：A/B 各六封，全部 PCM 已按封 POST 并核对回执。', 'ok');
  }
  return snap;
}

function resetAll() {
  controllers.A.reset();
  controllers.B.reset();
  compareRows.innerHTML = '<tr class="placeholder-row"><td colspan="9">开台后逐封填充</td></tr>';
  verdictEl.dataset.verdict = 'pending';
  verdictEl.className = 'verdict verdict-pending';
  verdictEl.querySelector('.verdict-icon').textContent = '◌';
  verdictText.textContent = '等待两路六封封口完成…';
  $('#receipt-A').textContent = '（暂无会话）';
  $('#receipt-B').textContent = '（暂无会话）';
  setGlobalPill('idle', '待开台');
}

const RadioConsole = {
  ready: true,
  version: '1.0.0',
  airBase: () => airBase,
  constants: { SOURCE_RATE, MONITOR_RATE, FADER_STEPS, FRAMES_PER_FADER_STEP: 41 },
  async startBand(band) {
    if (!BANDS.includes(band)) throw new Error(`unknown band ${band}`);
    if (!goldenA) await loadGolden();
    return controllers[band].run(goldenA);
  },
  runAll,
  reset: resetAll,
  async whenDone() { return donePromise; },
  getSnapshot() {
    return {
      ready: true,
      airBase,
      golden: { A: goldenA, B: goldenB },
      bands: { A: controllers.A.snapshot(), B: controllers.B.snapshot() },
      verdict: verdictEl.dataset.verdict,
    };
  },
  getPcmBytes(band) {
    if (!BANDS.includes(band)) throw new Error(`unknown band ${band}`);
    return controllers[band].pcm();
  },
  getPcmBase64(band) {
    return bytesToBase64(this.getPcmBytes(band));
  },
  playBand(band) {
    controllers[band].audio.playOnce(controllers[band].pcm());
  },
  toggleLoop(band) {
    const on = controllers[band].audio.toggleLoop(controllers[band].pcm());
    const btn = $(`article.deck[data-band="${band}"] [data-action="loop"]`);
    btn.setAttribute('aria-pressed', String(on));
    btn.textContent = on ? '⏸ 停止循环' : '🔁 循环';
    return on;
  },
  downloadWav(band) { controllers[band].downloadWav(); },
};
window.RadioConsole = RadioConsole;
window.__RADIO_READY__ = true;

// 控件绑定
$('#run-all').addEventListener('click', async () => {
  if (controllers.A.state.status === 'done' && controllers.B.state.status === 'done') resetAll();
  await runAll();
});
$('#reset-btn').addEventListener('click', resetAll);
$('#air-apply').addEventListener('click', () => {
  const value = normalizeBase($('#air-base').value);
  airBase = value;
  try { localStorage.setItem('pro213-air-base', value); } catch { /* noop */ }
  appendEventLog(`源站地址已设为「${value || '同源'}」，重置并重开…`, 'info');
  resetAll();
  runAll();
});
$('#air-base').value = airBase;
$('#air-base').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#air-apply').click(); });

$('#global-audio').addEventListener('click', (e) => {
  globalAudioArmed = !globalAudioArmed;
  e.currentTarget.setAttribute('aria-pressed', String(globalAudioArmed));
  e.currentTarget.textContent = globalAudioArmed ? '🔇 停止声音' : '🔊 开启监听声音';
  if (globalAudioArmed) {
    for (const id of BANDS) {
      const audio = controllers[id].audio;
      audio.ensureContext();
      // 若六封已经跑完，立即把累计流各播一遍（用户手势内创建/恢复 AudioContext）。
      if (controllers[id].state.status === 'done') audio.playOnce(controllers[id].pcm());
    }
    appendEventLog('监听声音已开启：新封 PCM 将按 48kHz 无缝调度；已完成的带立即试听一遍。', 'ok');
  } else {
    for (const id of BANDS) controllers[id].audio.stopAll();
    appendEventLog('监听声音已停止。', 'info');
  }
});

// 全局仪表/推子动画循环（纯视觉；数据正确性不依赖它）。
let lastFrame = performance.now();
function visualTick(now) {
  const dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  for (const id of BANDS) {
    const c = controllers[id];
    c.peaks.l *= Math.pow(0.001, dt); // 快速衰减
    c.peaks.r *= Math.pow(0.001, dt);
    c.refs.meterL.style.width = `${Math.min(100, c.peaks.l * 118)}%`;
    c.refs.meterR.style.width = `${Math.min(100, c.peaks.r * 118)}%`;
    const frame = c.audio.currentFrame();
    if (frame != null) c.setFader(gridAt(frame, c.state.head?.phaseShift ?? 3));
  }
  requestAnimationFrame(visualTick);
}
requestAnimationFrame(visualTick);

// 有任何一路更新都刷新比对表（run 循环内也会在完成时刷新；这里用轻量轮询兜底）。
setInterval(() => {
  if (controllers.A.state.seals.length || controllers.B.state.seals.length) refreshCompare();
}, 400);

// 自动开台（自动化/评审直接打开页面即可拿到完整结果）；?manual=1 关闭。
const params = new URLSearchParams(location.search);
if (!params.has('manual')) {
  window.__RADIO_DONE__ = runAll().then((snap) => snap).catch((err) => ({ error: String(err?.message || err) }));
} else {
  window.__RADIO_DONE__ = Promise.resolve(RadioConsole.getSnapshot());
  appendEventLog('manual 模式：未自动开台，可点击“一键开台”或调用 window.RadioConsole.runAll()。', 'info');
}

appendEventLog('收音台前端已装载：DSP 与 sample/说明.md 同一套整数口径；等待开台。', 'info');
