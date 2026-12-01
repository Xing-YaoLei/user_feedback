import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

export const testDir = dirname(fileURLToPath(import.meta.url));
export const workspaceRoot = resolve(testDir, '..');
export const examplesDir = resolve(workspaceRoot, 'examples');
export const fixturesDir = resolve(testDir, 'fixtures');
export const tmpDir = resolve(testDir, 'tmp');

export const examplePath = (...parts) => resolve(examplesDir, ...parts);
export const fixturePath = (...parts) => resolve(fixturesDir, ...parts);
export const workspacePath = (...parts) => resolve(workspaceRoot, ...parts);
export const binPath = resolve(workspaceRoot, 'bin', 'config-pack-assembler.js');

/** 题面核心场景：两个各自带私有 timeout 的组件。 */
export function timeoutComponents() {
  const api = {
    name: 'team/api',
    version: '1.0.0',
    location: 'components/api.json',
    private: { timeout: 5000, retries: 3 },
    public: {
      client: {
        service: 'api',
        timeout: { $ref: 'timeout' },
        retries: { $ref: 'retries' },
      },
      timeout: { $ref: 'timeout' },
    },
  };

  const db = {
    name: 'infra/db',
    version: '1.0.0',
    location: 'components/db.json',
    private: { timeout: 8000 },
    public: {
      pool: { max: 10, idleTimeout: { $ref: 'timeout' } },
      timeout: { $ref: 'timeout' },
    },
  };

  const app = {
    name: 'team/app',
    version: '1.0.0',
    location: 'app.json',
    private: { timeout: 1 },
    public: {
      apiClient: { $ref: 'api.client' },
      dbPool: { $ref: 'db.pool' },
      appOwnTimeout: { $ref: 'timeout' },
    },
    dependencies: {
      api: 'team/api@1.0.0',
      db: { name: 'infra/db', version: '1.0.0' },
    },
  };

  return { app, api, db };
}
