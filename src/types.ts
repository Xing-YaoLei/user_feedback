/**
 * 事务身份：生产者 + 生产者代次 + 事务 ID。
 * 同名事务在不同 epoch 下是互相独立的两个事务，
 * 旧代次的消息（数据/提交/中止）不能作用于新代次的同名事务。
 */
export interface TxnId {
  producer: string;
  epoch: number;
  txnId: string;
}

/** 消费者可见的数据记录。控制记录（commit/abort/fence）永远不会出现在读取结果里。 */
export interface DataRecord<T = unknown> {
  offset: number;
  payload: T;
  /** 缺省表示普通（非事务）数据。 */
  txnId?: TxnId;
}

export interface ReadOptions {
  /** 单次最多返回多少条数据记录；缺省表示读到当前可读边界为止。 */
  maxRecords?: number;
}

export interface ReadResult<T = unknown> {
  /** 本次返回的数据记录（可能为空）。 */
  records: DataRecord<T>[];
  /** 下一次扫描应使用的位置；控制记录与已中止数据虽不返回，仍会推进该位置。 */
  nextOffset: number;
  /**
   * true 表示请求位置已越过当前可读边界（或日志末尾），
   * 日志保持原位置不动，调用方需要等待新数据，不能由日志替它跳过障碍。
   */
  wait: boolean;
}

/**
 * 消费组游标的查询结果。
 * 游标更新登记在事务内，只有“所属事务已提交、且其数据与提交标记同时被稳定前缀覆盖”
 * 时才计入 committedOffset；同组的可见位置只前进（取历史可见更新的最大值）。
 */
export interface GroupCursorStatus {
  group: string;
  /** 稳定前缀内可见的已提交下一消费位置；该组从未登记过游标时为 0。 */
  committedOffset: number;
  /** 已登记但所属事务尚未终结（仍为 pending）的游标更新数。 */
  pendingUpdates: number;
  /** 所属事务已提交，但提交标记尚未被稳定前缀覆盖、暂时不可见的游标更新数。 */
  awaitingBoundary: number;
  /** 随事务中止或被生产者代次栅栏作废的游标更新数。 */
  discardedUpdates: number;
}

export type TxnState = 'pending' | 'committed' | 'aborted';

export interface TxnStatus {
  txnId: TxnId;
  state: TxnState;
  /** 该事务首条数据记录的 offset，read_committed 的可读边界取所有未决事务首条位置的最小值。 */
  firstOffset: number;
  /** 终结记录（commit/abort）或代次栅栏的 offset；未决事务为 undefined。 */
  terminalOffset?: number;
}

// ---- 日志内部记录：所有记录（含控制记录）都占有递增 offset ----

export interface PlainDataRecord<T = unknown> {
  kind: 'data';
  offset: number;
  payload: T;
}

export interface TxnDataRecord<T = unknown> {
  kind: 'txnData';
  offset: number;
  payload: T;
  txnId: TxnId;
}

export interface CommitMarker {
  kind: 'commit';
  offset: number;
  txnId: TxnId;
}

export interface AbortMarker {
  kind: 'abort';
  offset: number;
  txnId: TxnId;
}

/**
 * 代次栅栏：生产者切换到新 epoch 时写入。
 * 写入时该生产者所有旧 epoch 的未决事务被明确中止。
 */
export interface FenceRecord {
  kind: 'fence';
  offset: number;
  producer: string;
  epoch: number;
}

/**
 * 消费组游标更新：日志控制记录，不返回给消费者，但计入扫描位置。
 * 它属于某个事务（txnId），是否生效由该事务的提交标记决定：
 * - 事务提交：游标更新与事务数据、提交标记一起被稳定前缀覆盖后生效。
 * - 事务中止、被代次栅栏作废、或代次陈旧：游标更新一并作废。
 */
export interface CursorRecord {
  kind: 'cursor';
  offset: number;
  txnId: TxnId;
  group: string;
  /** 该消费组提交后的下一消费位置。可见的组位置只前进。 */
  nextOffset: number;
}

export type LogRecord<T = unknown> =
  | PlainDataRecord<T>
  | TxnDataRecord<T>
  | CommitMarker
  | AbortMarker
  | FenceRecord
  | CursorRecord;
