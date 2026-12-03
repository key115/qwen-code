/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  applyVerifyPrCoordinateEnv,
  VERIFY_PR_COORDINATE_ENV,
} from './verify-pr-coordinates.js';
import { WORKSPACE_RESTRICTED_ROOT_SETTINGS } from './settingsUtils.js';

// 【補足】このファイルの役割: applyVerifyPrCoordinateEnv()（verify-pr-coordinates.ts）の単体テスト。
// settings.json の verifyPr.assetsRepo / assetsBranch（verify-pr スキルが PR の検証スクリーンショットを公開する
// GitHub リポジトリとブランチ）を、環境変数 QWEN_VERIFY_ASSETS_REPO / QWEN_VERIFY_ASSETS_BRANCH に橋渡しする。
// 規則:
//   - 利用者が自分で export した値（空文字以外）が常に優先され、関数はそれを上書きも削除もしない
//   - 関数自身が書いた値は、設定が変われば置き換え、設定が消えれば削除する（WeakMap で「自分が書いたもの」を記録）
//   - 値は前後の空白を除去し、空白だけの値は無視する
// 各テストは本物の process.env ではなく空のオブジェクトを env として渡し、テスト間で状態が混ざらないようにしている。

describe('applyVerifyPrCoordinateEnv', () => {
  it('fills both variables when the environment has neither', () => {
    const env: NodeJS.ProcessEnv = {};
    const applied = applyVerifyPrCoordinateEnv(
      { assetsRepo: 'wenshao/qwen-code', assetsBranch: 'assets/wenshao' },
      env,
    );

    expect(applied).toEqual([
      VERIFY_PR_COORDINATE_ENV.assetsRepo,
      VERIFY_PR_COORDINATE_ENV.assetsBranch,
    ]);
    expect(env['QWEN_VERIFY_ASSETS_REPO']).toBe('wenshao/qwen-code');
    expect(env['QWEN_VERIFY_ASSETS_BRANCH']).toBe('assets/wenshao');
  });

  it('leaves an exported variable alone, so a one-off run still wins', () => {
    const env: NodeJS.ProcessEnv = {
      QWEN_VERIFY_ASSETS_REPO: 'QwenLM/qwen-code',
    };

    applyVerifyPrCoordinateEnv({ assetsRepo: 'wenshao/qwen-code' }, env);

    expect(env['QWEN_VERIFY_ASSETS_REPO']).toBe('QwenLM/qwen-code');
  });

  it('treats an empty export as unset', () => {
    const env: NodeJS.ProcessEnv = { QWEN_VERIFY_ASSETS_BRANCH: '' };

    applyVerifyPrCoordinateEnv({ assetsBranch: 'assets/pr1-validation' }, env);

    expect(env['QWEN_VERIFY_ASSETS_BRANCH']).toBe('assets/pr1-validation');
  });

  it('ignores blank values and absent settings', () => {
    const env: NodeJS.ProcessEnv = {};

    expect(applyVerifyPrCoordinateEnv(undefined, env)).toEqual([]);
    expect(applyVerifyPrCoordinateEnv({ assetsRepo: '   ' }, env)).toEqual([]);
    expect(env['QWEN_VERIFY_ASSETS_REPO']).toBeUndefined();
  });

  it('trims the configured value', () => {
    const env: NodeJS.ProcessEnv = {};

    applyVerifyPrCoordinateEnv({ assetsRepo: ' wenshao/qwen-code ' }, env);

    expect(env['QWEN_VERIFY_ASSETS_REPO']).toBe('wenshao/qwen-code');
  });

  // A long-lived process reloads settings without restarting; an add-only
  // bridge would keep publishing to the host the previous value named.
  //
  // 日本語
  // 長時間動くプロセスは再起動せずに設定を読み直す。
  // 追加するだけの連携では、古い値が指すホストへ公開し続けてしまう。
  it('replaces a value it wrote when the setting changes', () => {
    const env: NodeJS.ProcessEnv = {};

    applyVerifyPrCoordinateEnv({ assetsRepo: 'wenshao/qwen-code' }, env);
    applyVerifyPrCoordinateEnv({ assetsRepo: 'QwenLM/qwen-code' }, env);

    expect(env['QWEN_VERIFY_ASSETS_REPO']).toBe('QwenLM/qwen-code');
  });

  it('removes a value it wrote when the setting disappears', () => {
    const env: NodeJS.ProcessEnv = {};

    applyVerifyPrCoordinateEnv({ assetsRepo: 'wenshao/qwen-code' }, env);
    applyVerifyPrCoordinateEnv(undefined, env);

    expect(env['QWEN_VERIFY_ASSETS_REPO']).toBeUndefined();
  });

  it('leaves an exported value in place when the setting disappears', () => {
    const env: NodeJS.ProcessEnv = { QWEN_VERIFY_ASSETS_REPO: 'operator/fork' };

    applyVerifyPrCoordinateEnv({ assetsRepo: 'wenshao/qwen-code' }, env);
    applyVerifyPrCoordinateEnv(undefined, env);

    expect(env['QWEN_VERIFY_ASSETS_REPO']).toBe('operator/fork');
  });

  // The list is what strips a workspace value before the merge; deleting the
  // entry would silently let a cloned repository choose the publishing host.
  //
  // 日本語
  // この一覧を使って、マージ前にワークスペースの値を除去する。
  // 項目を削除すると、クローンしたリポジトリが公開先ホストを黙って選べてしまう。
  it('is registered as a workspace-restricted root', () => {
    expect([...WORKSPACE_RESTRICTED_ROOT_SETTINGS]).toContain('verifyPr');
  });
});
