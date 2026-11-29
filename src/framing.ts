/**
 * 有序字节消息的长度前缀封装与拆帧。
 *
 * 帧格式：[4 字节大端无符号长度 L][L 字节消息体]。
 * 空消息编码为长度字段为 0 的帧；真实尾零原样保留在消息体中。
 *
 * 拆帧侧的所有长度字段都来自不可信输入：先对照工作预算做算术检查，
 * 确认边界落在已有缓冲区内，才进行切片，绝不按声明值预分配。
 */

import { CodecError } from "./errors.ts";
import type { Budget } from "./types.ts";

const LENGTH_PREFIX_BYTES = 4;

/** 将一批有序消息封装为连续字节载荷。 */
export function frameMessages(messages: readonly Uint8Array[], budget: Budget): Uint8Array {
  if (messages.length > budget.maxMessages) {
    throw new CodecError(
      "BUDGET_EXCEEDED",
      `message count ${messages.length} exceeds budget ${budget.maxMessages}`,
      { declared: messages.length, budget: budget.maxMessages },
    );
  }

  // 先做溢出与预算检查，再一次性分配可信大小的缓冲区。
  let total = 0;
  for (const message of messages) {
    if (message.length > 0xffffffff) {
      throw new CodecError(
        "INVALID_PARAMETERS",
        `message of ${message.length} bytes does not fit a 4-byte length prefix`,
      );
    }
    total = safeAdd(total, message.length + LENGTH_PREFIX_BYTES);
  }
  if (total > budget.maxBytes) {
    throw new CodecError(
      "BUDGET_EXCEEDED",
      `framed payload of ${total} bytes exceeds budget ${budget.maxBytes}`,
      { declared: total, budget: budget.maxBytes },
    );
  }

  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const message of messages) {
    view.setUint32(offset, message.length);
    offset += LENGTH_PREFIX_BYTES;
    out.set(message, offset);
    offset += message.length;
  }
  return out;
}

/**
 * 从字节载荷中按长度前缀拆出全部消息。
 * 长度字段视为不可信数据：任何越界、截断、超预算都报 MALFORMED_BATCH。
 */
export function parseFrames(payload: Uint8Array, budget: Budget): Uint8Array[] {
  const messages: Uint8Array[] = [];
  let offset = 0;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);

  while (offset < payload.length) {
    if (payload.length - offset < LENGTH_PREFIX_BYTES) {
      throw new CodecError(
        "MALFORMED_BATCH",
        "truncated length prefix at end of payload",
        { offset },
      );
    }
    const declaredLength = view.getUint32(offset);

    // 预算检查先于任何分配/切片。
    if (declaredLength > budget.maxBytes) {
      throw new CodecError(
        "BUDGET_EXCEEDED",
        `frame declares ${declaredLength} bytes, budget is ${budget.maxBytes}`,
        { declared: declaredLength, budget: budget.maxBytes, offset },
      );
    }
    const bodyStart = offset + LENGTH_PREFIX_BYTES;
    const bodyEnd = safeAdd(bodyStart, declaredLength);
    if (bodyEnd > payload.length) {
      throw new CodecError(
        "MALFORMED_BATCH",
        "frame body exceeds payload boundary (declared length is not trustworthy)",
        { offset, declaredLength, payloadLength: payload.length },
      );
    }
    if (messages.length >= budget.maxMessages) {
      throw new CodecError(
        "BUDGET_EXCEEDED",
        `frame count exceeds budget ${budget.maxMessages}`,
        { budget: budget.maxMessages },
      );
    }

    messages.push(payload.slice(bodyStart, bodyEnd));
    offset = bodyEnd;
  }

  return messages;
}

/** 安全整数加法，溢出即报错（防御性，2^53 内正常数据不会触发）。 */
function safeAdd(a: number, b: number): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new CodecError("BUDGET_EXCEEDED", "length arithmetic overflow");
  }
  return sum;
}
