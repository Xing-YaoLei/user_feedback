/**
 * 检查点的 JSON 持久化辅助，便于跨进程/跨调用继续未完成的搜索。
 * 临时检查点文件应由调用方放在其工作区内，本模块只负责编解码。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { Checkpoint } from './types.ts';

export class CheckpointFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointFormatError';
  }
}

export function encodeCheckpoint(checkpoint: Checkpoint): string {
  return JSON.stringify(checkpoint, null, 2);
}

export function decodeCheckpoint(text: string): Checkpoint {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new CheckpointFormatError(`检查点不是合法 JSON: ${(cause as Error).message}`);
  }
  const checkpoint = parsed as Partial<Checkpoint>;
  if (
    checkpoint === null ||
    typeof checkpoint !== 'object' ||
    checkpoint.version !== 1 ||
    typeof checkpoint.modelIdentity !== 'string' ||
    !Array.isArray(checkpoint.visited) ||
    !Array.isArray(checkpoint.frontier) ||
    checkpoint.stats === undefined
  ) {
    throw new CheckpointFormatError('检查点结构不完整或版本不受支持');
  }
  return checkpoint as Checkpoint;
}

export function saveCheckpoint(path: string, checkpoint: Checkpoint): void {
  writeFileSync(path, encodeCheckpoint(checkpoint), 'utf8');
}

export function loadCheckpoint(path: string): Checkpoint {
  return decodeCheckpoint(readFileSync(path, 'utf8'));
}
