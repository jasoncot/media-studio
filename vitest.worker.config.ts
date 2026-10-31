import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { environment: 'node', include: ['src/**/__tests__/*.worker.test.ts'], testTimeout: 30000, fileParallelism: false } });
