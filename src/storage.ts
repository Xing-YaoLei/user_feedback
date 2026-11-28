import { mkdir, open, readFile, readdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { STATE_VERSION, type DeadLetterReasonKind, type TransferPlan, type TransferPlanStatus } from './types.ts';
import { DeadLetterError, sha256 } from './normalize.ts';

export interface StoredOperation {
  operationId: string;
  requestFingerprint: string;
  sourceBranchId: string;
  sourceQueue: string;
  reasonKind: DeadLetterReasonKind;
  targets: string[];
  derived: Array<{
    derivationId: string;
    branchId: string;
    targetQueue: string;
    confirmation: 'pending' | 'confirmed';
  }>;
  cycles: Array<{ targetQueue: string; checkedPath: string[]; realPath: string[] }>;
  status: TransferPlanStatus;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

import type { BranchRecord, CatalogDecision } from './types.ts';

export interface StoredCatalog {
  version: typeof STATE_VERSION;
  branches: Record<string, BranchRecord>;
  /** Last plan sequence that wrote each branch. Used to keep replay monotonic. */
  branchSequences: Record<string, number>;
  operations: Record<string, StoredOperation>;
  decisions: CatalogDecision[];
}

export function emptyCatalog(): StoredCatalog {
  return { version: STATE_VERSION, branches: {}, branchSequences: {}, operations: {}, decisions: [] };
}

async function fsyncDirectory(path: string): Promise<void> {
  let handle;
  try {
    handle = await open(path, 'r');
    await handle.sync();
  } catch {
    // Directory fsync is not supported on every platform (notably macOS). The
    // rename is still atomic on the same filesystem.
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

/**
 * Write via a temp file, fsync the file, rename over the target, then fsync the
 * directory. A reader sees either the old complete file or the new complete
 * file, never a torn one.
 */
export async function writeFileDurable(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
  const handle = await open(temp, 'w');
  try {
    await handle.writeFile(contents, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, path);
  await fsyncDirectory(dirname(path));
}

async function readJson<T>(path: string): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new DeadLetterError(
      'corrupt-state',
      `state file ${path} is not valid JSON: ${(error as Error).message}`,
      500,
    );
  }
}

/** Durable local store: one catalog snapshot plus one journal file per operation. */
export class StateStore {
  readonly directory: string;
  readonly journalDirectory: string;
  readonly catalogPath: string;

  constructor(directory: string) {
    this.directory = directory;
    this.journalDirectory = join(directory, 'journal');
    this.catalogPath = join(directory, 'catalog.json');
  }

  async init(): Promise<void> {
    await mkdir(this.journalDirectory, { recursive: true });
  }

  async readCatalog(): Promise<StoredCatalog> {
    const catalog = await readJson<StoredCatalog>(this.catalogPath);
    if (!catalog) return emptyCatalog();
    if (catalog.version !== STATE_VERSION) {
      throw new DeadLetterError('unsupported-state-version', 'catalog version is not supported', 500);
    }
    return {
      version: STATE_VERSION,
      branches: catalog.branches ?? {},
      branchSequences: catalog.branchSequences ?? {},
      operations: catalog.operations ?? {},
      decisions: catalog.decisions ?? [],
    };
  }

  async writeCatalog(catalog: StoredCatalog): Promise<void> {
    await writeFileDurable(this.catalogPath, JSON.stringify(catalog));
  }

  planPath(operationId: string): string {
    return join(this.journalDirectory, `plan-${sha256(operationId)}.json`);
  }

  async writePlan(plan: TransferPlan): Promise<void> {
    await writeFileDurable(this.planPath(plan.operationId), JSON.stringify(plan));
  }

  async readPlan(operationId: string): Promise<TransferPlan | null> {
    const plan = await readJson<TransferPlan>(this.planPath(operationId));
    if (!plan) return null;
    if (plan.operationId !== operationId) {
      throw new DeadLetterError('corrupt-state', 'journal plan does not match its filename', 500);
    }
    return plan;
  }

  async listPlans(): Promise<TransferPlan[]> {
    let names: string[];
    try {
      names = await readdir(this.journalDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const plans: TransferPlan[] = [];
    for (const name of names) {
      if (!name.startsWith('plan-') || !name.endsWith('.json')) continue;
      const plan = await readJson<TransferPlan>(join(this.journalDirectory, name));
      if (plan) plans.push(plan);
    }
    plans.sort((a, b) => {
      if (a.createdAt === b.createdAt) return a.operationId.localeCompare(b.operationId);
      return a.createdAt.localeCompare(b.createdAt);
    });
    return plans;
  }
}
