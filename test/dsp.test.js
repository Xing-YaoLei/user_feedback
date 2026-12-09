// 核心 DSP 与样本金标的真实断言。
// 运行：npm test（node --test test/）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  SOURCE_RATE,
  MONITOR_RATE,
  FADER_STEPS,
  FRAMES_PER_FADER_STEP,
  PCM_BYTES_PER_FRAME,
  mod,
  floorDiv,
  gridAt,
  commonSeal,
  cumulativeFrames,
  sealPlan,
  createSourceBuffer,
  applyWrites,
  renderPcm,
  renderPrefix,
  concatBytes,
  pcmToWav,
} from '../lib/dsp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SAMPLE = path.join(ROOT, 'sample');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
// dsp 模块返回 Uint8Array；用 Buffer 比较字节内容。
const eqBytes = (a, b) => Buffer.from(a).equals(Buffer.from(b));

function loadBand(name) {
  const head = JSON.parse(fs.readFileSync(path.join(SAMPLE, name, 'input.json'), 'utf8'));
  const takes = head.phases.map((rel) =>
    JSON.parse(fs.readFileSync(path.join(SAMPLE, name, rel), 'utf8')),
  );
  return { head, takes };
}

function sourceAtSeal(band, k) {
  const src = createSourceBuffer(band.head.frames);
  for (let i = 0; i <= k; i++) applyWrites(src, band.takes[i].writes);
  return src;
}

function wavDataChunk(file) {
  const b = fs.readFileSync(file);
  assert.equal(b.toString('ascii', 0, 4), 'RIFF');
  assert.equal(b.toString('ascii', 8, 12), 'WAVE');
  let pos = 12;
  while (pos + 8 <= b.length) {
    const cid = b.toString('ascii', pos, pos + 4);
    const sz = b.readUInt32LE(pos + 4);
    if (cid === 'fmt ') {
      assert.equal(b.readUInt16LE(pos + 8 + 2), 2); // stereo
      assert.equal(b.readUInt32LE(pos + 8 + 4), 48000);
      assert.equal(b.readUInt16LE(pos + 8 + 14), 16);
    }
    if (cid === 'data') return b.subarray(pos + 8, pos + 8 + sz);
    pos += 8 + sz + (sz & 1);
  }
  throw new Error('WAV data chunk not found');
}

const EXPECTED_CUM_FRAMES = [144, 369, 596, 930, 1211, 1536];
const EXPECTED_NEW_FRAMES = [144, 225, 227, 334, 281, 325];
const EXPECTED_CHUNK_BYTES = [576, 900, 908, 1336, 1124, 1300];

test('封送帧计划：共同封口 S=min(sealed) 与累计帧数公式命中六封实测值', () => {
  for (const bandName of ['A', 'B']) {
    const band = loadBand(bandName);
    const plan = sealPlan(band.takes);
    assert.deepEqual(plan.map((p) => p.common), [97, 247, 398, 621, 808, 1025]);
    assert.deepEqual(plan.map((p) => p.cumFrames), EXPECTED_CUM_FRAMES);
    assert.deepEqual(plan.map((p) => p.newFrames), EXPECTED_NEW_FRAMES);
    assert.deepEqual(plan.map((p) => p.chunkBytes), EXPECTED_CHUNK_BYTES);
    assert.equal(cumulativeFrames([113, 97]), 144);
    assert.equal(commonSeal([621, 648]), 621);
  }
});

test('采样率常数与格式约定', () => {
  assert.equal(SOURCE_RATE, 32000);
  assert.equal(MONITOR_RATE, 48000);
  assert.equal(PCM_BYTES_PER_FRAME, 4);
  // 32k 源帧 1025 个（0..1024）→ 48k 输出 1536 帧，正好用完末帧作右邻。
  assert.equal((1025 - 1) * (MONITOR_RATE / SOURCE_RATE), 1536);
});

test('推子刻度：首格=phaseShift，每 41 帧进一格，16 后循环', () => {
  assert.equal(FADER_STEPS, 17);
  assert.equal(FRAMES_PER_FADER_STEP, 41);
  // phaseShift=3：第 0..40 帧在第 3 格（第一格由带头指定）。
  for (const n of [0, 1, 40]) assert.equal(gridAt(n, 3), 3, `n=${n}`);
  assert.equal(gridAt(41, 3), 4);
  assert.equal(gridAt(533, 3), 16); // 3 + floor(533/41)=3+13=16
  assert.equal(gridAt(573, 3), 16); // floor(573/41)=13
  assert.equal(gridAt(574, 3), 0);  // 3+14=17 → 循环回 0
  assert.equal(gridAt(614, 3), 0);
  assert.equal(gridAt(615, 3), 1);
  // phaseShift=0 时首格即 0。
  assert.equal(gridAt(0, 0), 0);
  assert.equal(gridAt(41 * 16, 0), 16);
  assert.equal(gridAt(41 * 17, 0), 0);
  assert.equal(mod(-1, 17), 16);
});

test('负分数一律向负无穷取整（不是向零截断）', () => {
  assert.equal(floorDiv(-1, 3), -1);
  assert.equal(floorDiv(-2, 3), -1);
  assert.equal(floorDiv(-3, 3), -1); // 整除恰好 -1
  assert.equal(floorDiv(-4, 3), -2); // floor(-1.333) = -2（向负无穷）
  assert.equal(floorDiv(4, 3), 1);
  // 构造单帧渲染：n=1 时源坐标 2/3，在 -1 与 0 之间线性插值为 -1/3，
  // 每路先 floor → -1；phaseShift=0 → n=0 的格为 0，左声道全取源路0。
  const src = createSourceBuffer(8);
  src[0][0] = -1;
  src[0][1] = 0;
  src[1][0] = 0;
  src[1][1] = 0;
  const pcm = renderPcm(src, 1, 2, 0);
  const view = new DataView(pcm.buffer);
  assert.equal(view.getInt16(0, true), -1, '左路插值 floor(-1/3) 应为 -1');
  assert.equal(view.getInt16(2, true), 0);

  // 混合结果同样向负无穷：n=0、phaseShift=1（g=1），L = floor((15*-1 + 1*0)/16) = -1。
  const pcm0 = renderPcm(src, 0, 1, 1);
  const v0 = new DataView(pcm0.buffer);
  assert.equal(v0.getInt16(0, true), -1, '混合 floor(-15/16) = -1');
  // 右声道方向相反：R = floor(1*p0 + 15*p1)/16 = floor(-1/16) = -1。
  assert.equal(v0.getInt16(2, true), -1, '右声道反向混合同样 floor');
});

test('A 带：六封累计 PCM 指纹与 sample/record-A/receipt.json 逐条一致', () => {
  const band = loadBand('A');
  const receipt = JSON.parse(fs.readFileSync(path.join(SAMPLE, 'record-A', 'receipt.json'), 'utf8'));
  for (let k = 0; k < 6; k++) {
    const src = sourceAtSeal(band, k);
    const C = cumulativeFrames(band.takes[k].sealed);
    const pcm = renderPrefix(src, C, band.head.phaseShift);
    assert.equal(pcm.length, C * PCM_BYTES_PER_FRAME, `seal ${k} 字节数`);
    assert.equal(sha256(pcm), receipt.result[k], `A 第${k + 1}封累计指纹`);
  }
});

test('A 带：最终 1536 帧 PCM 与参考 frame-01.wav 数据块逐字节相等', () => {
  const band = loadBand('A');
  const src = sourceAtSeal(band, 5);
  const pcm = renderPrefix(src, 1536, band.head.phaseShift);
  const wavData = wavDataChunk(path.join(SAMPLE, 'record-A', 'frame-01.wav'));
  assert.ok(eqBytes(pcm, wavData), '渲染 PCM 必须等于旧样机 A 卷 WAV 的 data 块');
  assert.equal(sha256(pcm), '9cc70eed23cadbfe2c0ba4cce1cd2c153806a0927f85c4f8f061fa59fe2cba82');
});

test('B 带：最后写入为准（覆盖封口前改录草稿）后，六封输出与 A 完全相同', () => {
  const A = loadBand('A');
  const B = loadBand('B');
  const goldenA = JSON.parse(fs.readFileSync(path.join(SAMPLE, 'record-A', 'receipt.json'), 'utf8')).result;
  const goldenB = JSON.parse(fs.readFileSync(path.join(SAMPLE, 'record-B', 'receipt.json'), 'utf8')).result;

  for (let k = 0; k < 6; k++) {
    const srcA = sourceAtSeal(A, k);
    const srcB = sourceAtSeal(B, k);
    const C = cumulativeFrames(B.takes[k].sealed);
    const pcmA = renderPrefix(srcA, C, A.head.phaseShift);
    const pcmB = renderPrefix(srcB, C, B.head.phaseShift);
    assert.ok(eqBytes(pcmA, pcmB), `第${k + 1}封 A/B 累计 PCM 必须逐采样相同`);
    assert.equal(sha256(pcmB), goldenA[k], `B 修正后第${k + 1}封必须命中 A 金标`);
    // 旧 B 记录是错误输出，任何一封都不应等于正确结果。
    assert.notEqual(sha256(pcmB), goldenB[k], `第${k + 1}封旧 B 错误指纹应与正确结果不同`);
  }

  // 最终两带 PCM 完全一致且为 6144 字节（1536 立体声帧）。
  const finalB = renderPrefix(sourceAtSeal(B, 5), 1536, B.head.phaseShift);
  assert.equal(finalB.length, 6144);
  assert.ok(eqBytes(finalB, renderPrefix(sourceAtSeal(A, 5), 1536, A.head.phaseShift)));
});

test('旧 record-B 恰好是“逆序/先写为准”错误语义的产物（锁定陷阱，防止回归）', () => {
  // B 的每封都先出现一份小幅值改录草稿、后出现定版分块；
  // 若错误地让先写入生效（或逆序应用），结果逐封命中 record-B 的六枚指纹。
  const band = loadBand('B');
  const goldenB = JSON.parse(fs.readFileSync(path.join(SAMPLE, 'record-B', 'receipt.json'), 'utf8')).result;
  const src = createSourceBuffer(band.head.frames);
  for (let k = 0; k < 6; k++) {
    const reversed = [...band.takes[k].writes].reverse();
    applyWrites(src, reversed);
    const C = cumulativeFrames(band.takes[k].sealed);
    assert.equal(sha256(renderPrefix(src, C, band.head.phaseShift)), goldenB[k], `错误语义第${k + 1}封复现旧 B`);
  }
});

test('六封新增切片拼接 = 完整流，且各交界就是相邻输出帧（逐采样相符）', () => {
  const band = loadBand('A');
  const plan = sealPlan(band.takes);
  const src = sourceAtSeal(band, 5);
  const chunks = plan.map((p) => renderPcm(src, p.fromFrame, p.toFrame, band.head.phaseShift));
  assert.deepEqual(chunks.map((c) => c.length), EXPECTED_CHUNK_BYTES);
  const joined = concatBytes(chunks);
  const full = renderPrefix(src, 1536, band.head.phaseShift);
  assert.ok(eqBytes(joined, full), '六封 POST 体拼接必须等于最终 48k 录音');

  // 每个交界处：上一封末帧与下一封首帧都是同一条规范流的相邻帧，
  // 且各切片字节与完整流对应区间逐字节相等（六封拼接无重无漏）。
  let byteCursor = 0;
  for (let k = 0; k < 6; k++) {
    const p = plan[k];
    assert.ok(eqBytes(chunks[k], full.subarray(byteCursor, byteCursor + chunks[k].length)),
      `第${k + 1}封切片必须等于完整流 [${p.fromFrame},${p.toFrame})`);
    byteCursor += chunks[k].length;
    if (k > 0) {
      const boundaryFrame = p.fromFrame;
      const prevChunk = chunks[k - 1];
      const lastFrameOffset = prevChunk.length - PCM_BYTES_PER_FRAME;
      // 上一封最后一帧 == 完整流 boundaryFrame-1；本封第一帧 == 完整流 boundaryFrame。
      assert.ok(eqBytes(prevChunk.subarray(lastFrameOffset),
        full.subarray((boundaryFrame - 1) * PCM_BYTES_PER_FRAME, boundaryFrame * PCM_BYTES_PER_FRAME)));
      assert.ok(eqBytes(chunks[k].subarray(0, PCM_BYTES_PER_FRAME),
        full.subarray(boundaryFrame * PCM_BYTES_PER_FRAME, (boundaryFrame + 1) * PCM_BYTES_PER_FRAME)));
      assert.equal(plan[k - 1].toFrame, boundaryFrame);
    }
  }
  assert.equal(byteCursor, full.length);
  assert.equal(sha256(joined), '9cc70eed23cadbfe2c0ba4cce1cd2c153806a0927f85c4f8f061fa59fe2cba82');
});

test('WAV 封装头正确且 data 即输入 PCM', () => {
  const pcm = Buffer.alloc(8, 0); // 2 个立体声帧的静音
  const wav = pcmToWav(pcm, 48000, 2);
  const ascii = (off, len) => Buffer.from(wav.buffer, wav.byteOffset + off, len).toString('ascii');
  assert.equal(wav.length, 52);
  const v = new DataView(wav.buffer);
  assert.equal(ascii(0, 4), 'RIFF');
  assert.equal(ascii(8, 4), 'WAVE');
  assert.equal(ascii(12, 4), 'fmt ');
  assert.equal(v.getUint16(20, true), 1); // PCM
  assert.equal(v.getUint16(22, true), 2); // stereo
  assert.equal(v.getUint32(24, true), 48000);
  assert.equal(v.getUint16(34, true), 16);
  assert.equal(ascii(36, 4), 'data');
  assert.equal(v.getUint32(40, true), 8);
  assert.ok(wav.subarray(44).every((b) => b === 0));
});
