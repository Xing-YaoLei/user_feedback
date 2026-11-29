export { PaginatedIterator } from './iterator.ts';
export type {
  CleanupState,
  CompletedPageEntry,
  IteratorOptions,
  IteratorRecord,
  IteratorState,
  PageStatus,
  PageSummary,
  PositionInfo,
} from './iterator.ts';
export { SyntheticAdapter, SyntheticStream } from './adapter.ts';
export type {
  PageAdapter,
  PageHeader,
  PageStream,
  ReadResult,
  SyntheticAdapterOptions,
  SyntheticHooks,
  SyntheticPage,
} from './adapter.ts';
export {
  ProtocolError,
  RetryExhaustedError,
  SnapshotExpiredError,
  SnapshotInconsistencyError,
  StreamCancelledError,
} from './errors.ts';

import { PaginatedIterator, type IteratorOptions } from './iterator.ts';
import type { PageAdapter } from './adapter.ts';

/** 模块入口：用调用方适配器与配置创建分页迭代器。 */
export function createPaginatedIterator(adapter: PageAdapter, options: IteratorOptions): PaginatedIterator {
  return new PaginatedIterator(adapter, options);
}
