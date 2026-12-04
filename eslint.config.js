import { defineConfig } from 'eslint/config'
import * as config from '@lvce-editor/eslint-config'

export default defineConfig([
  ...config.default,
  ...config.recommendedActions,
  {
    // These scripts and fixtures exercise the remote protocol over raw WebSockets.
    files: [
      'packages/e2e/scripts/run-remote-web-cli.js',
      'packages/e2e/scripts/run-remote-web.js',
      'packages/e2e/scripts/verify-account-browser.js',
      'packages/node/test/WorkspaceBackendRpc.test.ts',
    ],
    rules: { 'rpc/no-manual-json-rpc-messages': 'off' },
  },
  {
    rules: {
      '@typescript-eslint/prefer-readonly-parameter-types': 'off',
      'github-actions/ci-versions': 'off',
      'unicorn/no-top-level-side-effects': 'off',
    },
  },
])
