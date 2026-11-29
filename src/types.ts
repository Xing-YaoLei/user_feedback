/**
 * 批次编解码的公共类型定义。
 */

/** 工作预算：所有“按不可信声明长度分配/处理”的路径都必须先对照预算检查。 */
export interface Budget {
  /** 允许处理的最大字节数（封装载荷/单片长度均受此约束）。 */
  readonly maxBytes: number;
  /** 允许的最大消息条数。 */
  readonly maxMessages: number;
}

/** 编解码参数。1 <= k <= 16 且 k <= n <= 255。 */
export interface CodecParams {
  readonly k: number;
  readonly n: number;
}

/**
 * 可信清单（manifest）。由编码器随分片一起产出，解码侧据此：
 *  - 只合并同批次（batchId）且同参数（k/n/原长度/消息数）的分片；
 *  - 按 shardDigests[index] 剔除损坏片；
 *  - 恢复后按 originalLength 去填充、按消息边界拆帧、校验原文摘要。
 */
export interface Manifest {
  /** 批次标识，用于区分不同批次，拒绝跨批次合并。 */
  readonly batchId: string;
  readonly k: number;
  readonly n: number;
  /** 封装后整批载荷的原始字节数（不含填充零）。 */
  readonly originalLength: number;
  /** 批内有序消息条数。 */
  readonly messageCount: number;
  /** 封装载荷（含长度前缀帧）的 SHA-256 十六进制摘要。 */
  readonly payloadDigest: string;
  /** 各分片（按 index 0..n-1）的 SHA-256 十六进制摘要。 */
  readonly shardDigests: readonly string[];
}

/** 一个自描述分片：信封元数据 + 等长编码数据。 */
export interface Shard {
  readonly batchId: string;
  readonly k: number;
  readonly n: number;
  /** 分片序号，0..n-1；前 k 片为系统型原始分块。 */
  readonly index: number;
  /** 编码数据，长度 = ceil(originalLength / k)，所有分片等长。 */
  readonly data: Uint8Array;
  readonly digest: string;
}

/** 编码器输入选项。 */
export interface EncodeOptions {
  readonly k: number;
  readonly n: number;
  /** 可选批次标识；缺省时自动生成 UUID。 */
  readonly batchId?: string;
  /** 工作预算，缺省取宽松内置上限。 */
  readonly budget?: Budget;
}

/** 编码器返回的可信清单与分片。 */
export interface EncodeResult {
  readonly manifest: Manifest;
  readonly shards: Shard[];
}

/** addShard 对单个分片的处置结果。 */
export interface AddShardResult {
  readonly accepted: boolean;
  /** 接收/拒绝原因，status() 中按类别汇总。 */
  readonly reason:
    | "accepted"
    | "duplicate"
    | "corrupted"
    | "invalid_index"
    | "param_conflict";
  readonly index: number;
  /** 拒绝时给出可读说明。 */
  readonly message?: string;
}

/** 解码侧的分片处置状态快照（缺片与损坏片均有明确状态）。 */
export interface DecoderStatus {
  readonly batchId: string;
  readonly k: number;
  readonly n: number;
  /** 已通过清单校验并计入有效秩的分片序号。 */
  readonly validIndices: number[];
  /** 摘要不匹配的数据损坏分片序号（含每次到达记录）。 */
  readonly corrupted: number[];
  /** 重复到达、未增加有效秩的分片序号（含每次到达记录）。 */
  readonly duplicates: number[];
  /** 序号越界等结构性非法分片。 */
  readonly rejected: number[];
  /** 参数/批次冲突的独立报错记录。 */
  readonly conflicts: string[];
  /** 清单中存在但至今未收到合法副本的分片序号。 */
  readonly missingIndices: number[];
  /** 当前有效分片数是否已达到 k。 */
  readonly recoverable: boolean;
}

/** 成功解码的结果。 */
export interface DecodeResult {
  readonly manifest: Manifest;
  /** 拆帧还原后的有序原始消息。 */
  readonly messages: Uint8Array[];
  /** 参与本次恢复的 k 个分片序号。 */
  readonly usedIndices: number[];
}
