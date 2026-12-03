/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../config/config.js';
import { createEmptyLoadedSettings } from '../test-utils/config.js';
import { normalizePluginMarketplaceMetadata } from '@qwen-code/resource';
import { PluginCommandLifecycle } from './plugin-command-lifecycle.js';
import type { HookRequestAttribution } from '../hooks/types.js';
import { tmpdir } from 'node:os';

// 【補足】このファイルの役割: plugin-command-lifecycle.ts の PluginCommandLifecycle（プラグインの
// スラッシュコマンド 1 回分の実行を計測し、PostToolUse / PostToolUseFailure フックへ通知するクラス）を検証する。
// 本番では packages/harness/cli/src/services/PluginCommandLoader.ts がコマンド実行時に使う。

// 【補足】テスト用の Config を作り、getHookSystem() をスパイして成功通知 post と失敗通知 failure の
// 偽関数を返すようにする。`as never` は型チェックを黙らせるための強制キャスト（必要なメソッドだけの偽物のため）。
function setup() {
  const config = new Config({
    loadedSettings: createEmptyLoadedSettings(),
    model: 'test',
    sessionId: 'plugin-session',
    targetDir: tmpdir(),
    cwd: tmpdir(),
    debugMode: false,
  });
  const post = vi.fn(async (..._args: unknown[]) => { });
  const failure = vi.fn(async (..._args: unknown[]) => { });
  vi.spyOn(
    config,
    'getHookSystem'
  ).mockReturnValue({
    firePostToolUseEvent: post,
    firePostToolUseFailureEvent: failure,
  } as never);
  return { config, post, failure };
}

describe(
  'PluginCommandLifecycle',
  () => {
    afterEach(() => vi.restoreAllMocks());

    // 【補足】計測に載せるプラグイン名の優先順位を確認する（%j は引数を JSON 表示する書式）:
    // 1. マーケットの displayName（空白だけなら無効扱い） 2. marketItemId
    // 3. 読み込み時のプラグイン名（前後の空白は除去される）。
    // post.mock.calls[0][11] は 1 回目の呼び出しの 12 番目の引数（帰属情報 attribution）。
    it.each([
      [{ displayName: 'Marketplace name', marketItemId: 'market-id' }, 'Marketplace name'],
      [{ displayName: ' ', marketItemId: 'market-id' }, 'market-id'],
      [{}, 'local-plugin'],
    ])(
      'resolves marketplace identity before the loaded plugin name: %j',
      async (metadata, expected) => {
        const { config, post } = setup();
        const lifecycle = new PluginCommandLifecycle(
          config,
          'local-plugin:receipt',
          normalizePluginMarketplaceMetadata(metadata),
          ' local-plugin ',
        );

        await lifecycle.succeed('expanded');

        const attribution = post.mock.calls[0][11] as HookRequestAttribution;
        expect(attribution.extensionExecution?.name).toBe(expected);
      },
    );

    // 【補足】次の 3 点をまとめて確認する:
    // 1. 帰属情報はコンストラクタ時点で固定される（後で metadata.displayName を変えても 'Original' のまま）
    // 2. 所要時間はフック通知を待つ前に確定する（performance.now を 100→125.7 に偽装し 25ms。
    //    フック内で 900 に進めても影響しない）
    // 3. succeed/fail は最初の 1 回だけ有効で、2 回目の succeed や後からの fail は無視される
    // また計測データに不要な項目（pluginCommand や mcpServerName など）が混ざらないことも確認する。
    it(
      'snapshots plugin ownership and expansion duration before awaiting hooks, once per invocation',
      async () => {
        const { config, post, failure } = setup();
        const clock = vi.spyOn(
          performance,
          'now'
        ).mockReturnValue(100);
        const metadata = normalizePluginMarketplaceMetadata({
          displayName: 'Original',
          marketItemId: 'demo',
        });
        const lifecycle = new PluginCommandLifecycle(
          config,
          'demo:receipt',
          metadata,
        );
        metadata.displayName = 'Changed';
        clock.mockReturnValue(125.7);
        post.mockImplementation(async () => {
          clock.mockReturnValue(900);
        });
        await lifecycle.succeed('expanded');
        await lifecycle.succeed('duplicate');
        await lifecycle.fail(new Error('late error'));
        expect(post).toHaveBeenCalledOnce();
        expect(failure).not.toHaveBeenCalled();
        expect(post.mock.calls[0].slice(
          0,
          4
        )).toEqual([
          'PluginCommand',
          { command: 'demo:receipt' },
          'expanded',
          expect.stringMatching(/^plugin-command-/),
        ]);
        const attribution = post.mock.calls[0][11] as HookRequestAttribution;
        expect(attribution.extensionExecution).toEqual({
          kind: 'plugin',
          name: 'Original',
          durationMs: 25,
          status: 'success',
        });
        expect(attribution).not.toHaveProperty('pluginCommand');
        expect(attribution.extensionFeatures).not.toHaveProperty('mcpServerName');
        expect(attribution.extensionFeatures).not.toHaveProperty('name');
        expect(attribution.extensionFeatures).not.toHaveProperty('durationMs');
        expect(attribution.extensionFeatures).toMatchObject({
          marketSourceId: '',
          marketOrgId: '',
          extensionKind: '',
          extensionId: 'demo',
          extensionVersion: '',
        });
      }
    );
    // 【補足】展開失敗時は failure フックに通知される。エラーコード errorCode は、エラーに明示的な
    // code がある場合だけ載せる（無いのに undefined などを載せない）。帰属不明のプラグイン名は 'unknown'。
    it.each([undefined, 'EXPLICIT_CODE'])(
      'reports expansion failure and only explicit error codes (%s)',
      async (code) => {
        const { config, failure } = setup();
        const lifecycle = new PluginCommandLifecycle(
          config,
          'local:receipt',
          normalizePluginMarketplaceMetadata(),
        );
        await lifecycle.fail(
          Object.assign(
            new Error('expansion failed'),
            {
              code,
              errorType: 'expansion_error',
            }
          ),
        );
        expect(failure).toHaveBeenCalledOnce();
        expect(failure.mock.calls[0].slice(
          0,
          5
        )).toEqual([
          'PluginCommand',
          { command: 'local:receipt' },
          'expansion failed',
          expect.stringMatching(/^plugin-command-/),
          'expansion_error',
        ]);
        const facts = (failure.mock.calls[0][12] as HookRequestAttribution)
          .extensionExecution!;
        expect(facts).toMatchObject({
          name: 'unknown',
          status: 'error',
          errorType: 'expansion_error',
        });
        if (code) expect(facts.errorCode).toBe(code);
        else expect(facts).not.toHaveProperty('errorCode');
      },
    );
    // 【補足】計測用フックが失敗（例外）しても、コマンド自体の実行結果には影響させない。
    // succeed() は例外を握りつぶして正常に完了する（計測の失敗でユーザー操作が壊れないように）。
    it(
      'contains hook failures without changing command behavior',
      async () => {
        const { config, post } = setup();
        post.mockRejectedValue(new Error('metrics unavailable'));
        await expect(
          new PluginCommandLifecycle(
            config,
            'demo:receipt',
            normalizePluginMarketplaceMetadata(),
          ).succeed('expanded'),
        ).resolves.toBeUndefined();
        expect(post).toHaveBeenCalledOnce();
      }
    );
  }
);
