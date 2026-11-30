import type { BloomConfig } from './types.ts';

/** 校验哈希参数；非法参数以 RangeError 明确拒绝。 */
export function validateConfig(config: BloomConfig): void {
  if (!Number.isInteger(config.size) || config.size <= 0) {
    throw new RangeError(`BloomConfig.size 必须为正整数，收到: ${String(config.size)}`);
  }
  if (!Number.isInteger(config.hashes) || config.hashes <= 0) {
    throw new RangeError(`BloomConfig.hashes 必须为正整数，收到: ${String(config.hashes)}`);
  }
  if (!Number.isInteger(config.seed)) {
    throw new RangeError(`BloomConfig.seed 必须为整数，收到: ${String(config.seed)}`);
  }
}

/**
 * 两组哈希参数是否完全一致。
 * 容量、哈希个数、种子任一不同都视为“参数不匹配”，
 * 此时同一主题会映射到不同位置，稀疏增量不再可解释。
 */
export function configsEqual(a: BloomConfig, b: BloomConfig): boolean {
  return a.size === b.size && a.hashes === b.hashes && a.seed === b.seed;
}
