/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: shellSpawnPreparation.ts の prepareShellSpawn() の単体テスト。
// prepareShellSpawn() はシェル系の子プロセス（パイプ/ファイル出力の Bash 実行と PTY 端末セッションの両方）を
// 起動する直前に、引数と環境変数を整える共通処理。shellExecutionService.ts の transformSpawn から使われる。
// ここでは「git 関連の環境変数を壊さないこと」と「製品側が差し込む環境変数加工フックの実行順序」を確認する。
import { describe, expect, it, vi } from 'vitest';
import { prepareShellSpawn } from './shellSpawnPreparation.js';
import type { EnvironmentSanitizationConfig } from './environmentSanitization.js';
import type { SpawnParams } from '../utils/Shell.js';

// 【補足】環境変数の秘匿化（redaction）を無効にした設定。秘匿化の影響を受けずに挙動を観察するために使う。
const NO_REDACTION_CONFIG: EnvironmentSanitizationConfig = {
  allowedEnvironmentVariables: [],
  blockedEnvironmentVariables: [],
  enableEnvironmentVariableRedaction: false,
};

// 【補足】毎回新しいオブジェクトを返す起動パラメータのひな型（テスト間で共有して変更されないように関数にしている）。
function baseParams(): SpawnParams {
  return {
    program: 'bash',
    args: ['-c', 'qwen-scan .'],
    env: {},
    cwd: process.cwd(),
  };
}

describe('prepareShellSpawn — Git environment compatibility', () => {
  // 【補足】ユーザーが環境変数で指定した git 設定（GIT_CONFIG_*、外部 diff、ロック設定）を Bash 子プロセスへそのまま引き継ぎ、
  // 勝手に設定を追加（GIT_CONFIG_KEY_1）したり、コマンド引数を書き換えたりしないことを確認する。
  // vi.stubEnv で書き換えた process.env は finally の vi.unstubAllEnvs() で必ず元に戻す。
  it('preserves Git configuration and extension settings for Bash', async () => {
    const inherited = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'diff.external',
      GIT_CONFIG_VALUE_0: 'custom-diff',
      GIT_EXTERNAL_DIFF: 'custom-external-diff',
      GIT_OPTIONAL_LOCKS: '1',
    };
    for (const [key, value] of Object.entries(inherited))
      vi.stubEnv(key, value);
    try {
      const result = await prepareShellSpawn(baseParams(), {
        sanitizationConfig: NO_REDACTION_CONFIG,
      });
      expect(result.env).toMatchObject(inherited);
      expect(result.env['GIT_CONFIG_KEY_1']).toBeUndefined();
      expect(result.args).toEqual(baseParams().args);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});


// 【補足】environmentPreparation（製品側の環境変数加工フック）のテスト群。
describe('environment preparation extension', () => {
  // 【補足】実行順序の確認:
  // 1. beforeSanitization: 継承した不要な値（OLD_CONTEXT）を消す。
  // 2. 無害化（sanitization）: 秘匿化有効のため AUTH_TOKEN のような秘密らしい変数が除去される。
  // 3. afterSanitization: 信頼できる値（このコマンド専用のトークン）を最後に設定する。
  // 認証情報を最終段で入れるのは、無害化で消されないようにするため（実装側 JSDoc の「Credentials belong in the final phase」）。
  it('cleans inherited values before sanitization and applies trusted values afterwards', async () => {
    const result = await prepareShellSpawn({ ...baseParams(), env: { OLD_CONTEXT: 'old', AUTH_TOKEN: 'inherited' } }, {
      sanitizationConfig: { ...NO_REDACTION_CONFIG, enableEnvironmentVariableRedaction: true },
      environmentPreparation: {
        beforeSanitization(env) { delete env['OLD_CONTEXT']; },
        afterSanitization(env) {
          expect(env['AUTH_TOKEN']).toBeUndefined();
          env['AUTH_TOKEN'] = 'per-command';
        },
      },
    });
    expect(result.env['OLD_CONTEXT']).toBeUndefined();
    expect(result.env['AUTH_TOKEN']).toBe('per-command');
  });
  // 【補足】environmentPreparation は関数（遅延評価）でも渡せる。その場合は最終的な呼び出し設定（config）を引数に
  // 1 回だけ呼ばれ、返されたフックが使われる。実行ごとに異なる値（ここでは modelKey）を環境変数に反映できる。
  it('resolves lazy preparation with the final invocation config', async () => {
    const environmentPreparation = vi.fn(async (config) => ({
      afterSanitization(env: Record<string, string | undefined>) {
        env['CONTEXT'] = config.modelKey;
      },
    }));
    const config = {
      sanitizationConfig: NO_REDACTION_CONFIG,
      modelKey: 'current-invocation',
      environmentPreparation,
    };
    const result = await prepareShellSpawn(baseParams(), config);
    expect(result.env['CONTEXT']).toBe('current-invocation');
    expect(environmentPreparation).toHaveBeenCalledExactlyOnceWith(config);
  });
});
