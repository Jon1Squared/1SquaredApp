import path from 'node:path';
import { defineConfig } from 'vitest/config';
import { UNIT_TEST_FILES } from './scripts/vitest-unit-files.mjs';

// Throwaway local/CI PostgreSQL cluster settings (R435, R436). Core has no built-in passwords,
// hosts or hosting mode, so ONLY the `postgres` project sets them explicitly (keeping the
// `unit` project completely free of PostgreSQL settings, S2-03).
const localPostgresTestEnv: Record<string, string> = {
  PLATFORM_HOSTING_MODE: process.env.PLATFORM_HOSTING_MODE || 'multi_tenant',
  PLATFORM_POSTGRES_HOST: process.env.PLATFORM_POSTGRES_HOST || '127.0.0.1',
  PLATFORM_POSTGRES_PORT: process.env.PLATFORM_POSTGRES_PORT || '5432',
  PLATFORM_POSTGRES_MIGRATE_PORT:
    process.env.PLATFORM_POSTGRES_MIGRATE_PORT || '5432',
  PLATFORM_POSTGRES_ADMIN_USER:
    process.env.PLATFORM_POSTGRES_ADMIN_USER || 'postgres',
  PLATFORM_POSTGRES_ADMIN_PASSWORD:
    process.env.PLATFORM_POSTGRES_ADMIN_PASSWORD || 'postgres',
  PLATFORM_POSTGRES_RUNTIME_PASSWORD:
    process.env.PLATFORM_POSTGRES_RUNTIME_PASSWORD || 'onesquared_local_runtime',
  PLATFORM_POSTGRES_MIGRATE_PASSWORD:
    process.env.PLATFORM_POSTGRES_MIGRATE_PASSWORD || 'onesquared_local_migrate',
};

const sharedUnitEnv: Record<string, string> = {
  PLATFORM_TENANT_PACKAGE_DIR: 'client-not-a-law-firm',
  PLATFORM_ENVIRONMENT: 'test',
};

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      zod: path.resolve(__dirname, 'node_modules/zod'),
      vitest: path.resolve(__dirname, 'node_modules/vitest'),
      '@platform/core/testing': path.resolve(__dirname, 'core/src/testing.ts'),
      '@platform/core': path.resolve(__dirname, 'core/src/index.ts'),
      '@platform/core-api': path.resolve(__dirname, 'core/src/api/index.ts'),
      'server-only': path.resolve(__dirname, 'tests/stubs/empty.ts'),
    },
  },
  test: {
    environment: 'node',
    testTimeout: 15000,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          fileParallelism: false,
          globalSetup: [],
          setupFiles: [],
          include: [...UNIT_TEST_FILES],
          env: { ...sharedUnitEnv },
        },
      },
      {
        extends: true,
        test: {
          name: 'postgres',
          fileParallelism: false,
          globalSetup: ['./src/test/vitest.global-setup.ts'],
          setupFiles: ['./src/test/vitest.setup.ts'],
          include: ['src/**/*.test.ts', 'core/tests/**/*.test.ts'],
          exclude: [...UNIT_TEST_FILES],
          env: {
            ...sharedUnitEnv,
            ...localPostgresTestEnv,
          },
        },
      },
    ],
  },
});
