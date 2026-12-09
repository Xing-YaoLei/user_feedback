// PRO-213 两路校准带收音台 —— 核心 DSP（浏览器与 Node 测试共用，零依赖）。
//
// 规格来源：sample/说明.md
//   * 录带源：32kHz、双路（声路 0/1）有符号整数，每路源帧编号从 0 开始。
//   * 监听格式：48kHz、16-bit 小端、有符号双声道 PCM，每帧先左后右。
//   * 第一个输出采样与源帧 0 同一时刻：输出帧 n 的源坐标为 n * 32000/48000 = 2n/3。
//   * 每个监听采样在两侧相邻源帧之间做直线（线性）刻度；右侧源帧也必须已封定。
//   * 每条源路插值后先向负无穷取整；推子混合结果再向负无穷取整。
//   * 推子 17 格（0..16），第一格由带头 phaseShift 指定；
//     从 0 到 16 每 41 个输出帧进一格，走完 16 后循环回 0。
//   * 左声道：格 0 全取源路 0，格 16 全取源路 1，中间等距；
//     右声道两路方向相反。
//
// 封口水印（由样本数据验证）：第 k 封 take.sealed = [s0, s1] 是两路各自
// “第一个尚未封定的源帧位置”。两路共同封口 S = min(s0, s1)。
// 输出帧 n 恒以 q = floor(2n/3) 与 q+1 为相邻源帧，按字面规则右侧 q+1
// 也必须封定（q+1 < S），因此本封一次送齐的累计帧数为
//     C(S) = ceil(3 * (S - 1) / 2)
// 样本六封的 C 依次为 144, 369, 596, 930, 1211, 1536，与
// sample/record-*/receipt.json 的累计指纹完全吻合。

export const SOURCE_RATE = 32000;
export const MONITOR_RATE = 48000;
export const CHANNELS = 2;
export const PCM_BYTES_PER_FRAME = 4; // 16-bit * 2 channels
export const FADER_STEPS = 17;
export const FRAMES_PER_FADER_STEP = 41;

/** 数学取模（结果恒非负）。 */
export function mod(n, m) {
  return ((n % m) + m) % m;
}

/** 向负无穷取整的除法（b 为正整数）。 */
export function floorDiv(a, b) {
  return Math.floor(a / b);
}

/** 输出帧 n 所在的推子格号（0..16）。第一格由 phaseShift 指定。 */
export function gridAt(outputFrame, phaseShift) {
  return mod(phaseShift + Math.floor(outputFrame / FRAMES_PER_FADER_STEP), FADER_STEPS);
}

/** 两路（声路 0/1）的共同封口位置 = 两个 sealed 中较小者。 */
export function commonSeal(sealed) {
  return Math.min(sealed[0], sealed[1]);
}

/**
 * 某一封封口后，监听端应一次性拿到的累计完整输出帧数。
 * C = ceil(3*(S-1)/2)，S 为两路共同封口。
 */
export function cumulativeFrames(sealed) {
  return Math.ceil((3 * (commonSeal(sealed) - 1)) / 2);
}

/** 六封的送帧计划：每封的累计帧、本封新增帧与字节数。 */
export function sealPlan(takes) {
  let prev = 0;
  return takes.map((take, k) => {
    const cumFrames = cumulativeFrames(take.sealed);
    const newFrames = cumFrames - prev;
    const plan = {
      seal: k,
      sealed: [...take.sealed],
      common: commonSeal(take.sealed),
      cumFrames,
      fromFrame: prev,
      toFrame: cumFrames,
      newFrames,
      chunkBytes: newFrames * PCM_BYTES_PER_FRAME,
    };
    prev = cumFrames;
    return plan;
  });
}

/** 分配两路源帧缓冲（每路 frames 个 Int32）。 */
export function createSourceBuffer(frames) {
  return [new Int32Array(frames), new Int32Array(frames)];
}

/**
 * 按 writes 顺序把一封的写入叠加进源缓冲。
 * 同路同位置以封口前最后一次写入为准 —— 严格按数组顺序覆盖即可，
 * 这样 B 带中先出现的改录草稿会被其后的定版分块覆盖。
 */
export function applyWrites(src, writes) {
  for (const write of writes) {
    const ch = write[0];
    const start = write[1];
    const values = write[2];
    const lane = src[ch];
    for (let i = 0; i < values.length; i++) {
      lane[start + i] = values[i];
    }
  }
  return src;
}

function clampInt16(v) {
  if (v < -32768) return -32768;
  if (v > 32767) return 32767;
  return v;
}

/**
 * 渲染规范输出流的帧区间 [fromFrame, toFrame)，返回 16-bit 小端立体声 PCM
 * 字节（每帧 4 字节，先左后右）。帧号是全局输出帧号，因此任意封的新增
 * 片段都是同一条连续流的切片，交界处天然逐采样相连。
 */
export function renderPcm(src, fromFrame, toFrame, phaseShift) {
  const frameCount = toFrame - fromFrame;
  const pcm = new Uint8Array(frameCount * PCM_BYTES_PER_FRAME);
  const view = new DataView(pcm.buffer);

  for (let i = 0; i < frameCount; i++) {
    const n = fromFrame + i;

    // 源坐标 x = 2n/3 = q + r/3，q=floor(x)，r∈{0,1,2}。
    const numerator2 = 2 * n;
    const q = Math.floor(numerator2 / 3);
    const r = numerator2 - 3 * q;

    // 每条源路在相邻源帧之间直线插值，并先向负无穷取整。
    // v = a + (r/3)*(b-a) = (a*(3-r) + b*r) / 3
    const path = [0, 0];
    for (let ch = 0; ch < CHANNELS; ch++) {
      const a = src[ch][q];
      const b = src[ch][q + 1];
      path[ch] = floorDiv(a * (3 - r) + b * r, 3);
    }

    const g = gridAt(n, phaseShift);
    const w1 = g; // 源路 1 的权重分子（/16）
    const w0 = 16 - g; // 源路 0 的权重分子（/16）

    // 左声道：格 0 全取源路 0（w0=16），格 16 全取源路 1（w1=16）。
    const left = floorDiv(w0 * path[0] + w1 * path[1], 16);
    // 右声道方向相反。
    const right = floorDiv(w1 * path[0] + w0 * path[1], 16);

    const byteOffset = i * PCM_BYTES_PER_FRAME;
    view.setInt16(byteOffset, clampInt16(left), true);
    view.setInt16(byteOffset + 2, clampInt16(right), true);
  }

  return pcm;
}

/** 渲染从第 0 帧到 count 帧的完整前缀（某封封口时监听端累计应得内容）。 */
export function renderPrefix(src, count, phaseShift) {
  return renderPcm(src, 0, count, phaseShift);
}

/** 拼接若干 PCM 字节段。 */
export function concatBytes(parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** 把裸 PCM 包装成 48kHz/16-bit/立体声 WAV（44 字节标准头）。 */
export function pcmToWav(pcm, sampleRate = MONITOR_RATE, channels = CHANNELS) {
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const dataSize = pcm.length;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeString = (offset, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // format = PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // bits per sample
  writeString(36, 'data');
  view.setUint32(40, dataSize, true);

  new Uint8Array(buffer).set(pcm, 44);
  return new Uint8Array(buffer);
}

/** 把 16-bit 小端立体声 PCM 解码为 Float32 平面 [L0,R0,L1,R1...] 方便音频 API。 */
export function pcmToFloatStereo(pcm) {
  const frames = Math.floor(pcm.length / PCM_BYTES_PER_FRAME);
  const out = new Float32Array(frames * CHANNELS);
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  for (let i = 0; i < frames * CHANNELS; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return { samples: out, frames };
}
