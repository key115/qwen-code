/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_AGENT_SDK_ENTRYPOINT } from "../config/brand.js";

import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: headless.ts の isSDKMode() のテスト。
// isSDKMode() は、CLI が Agent SDK（TypeScript SDK など）の子プロセスとして起動されたかを、
// SDK が設定する環境変数 ENV_AGENT_SDK_ENTRYPOINT（config/brand.ts でブランド接頭辞付きの名前を生成）
// の有無で判定する。hooks/hookRunner.ts や utils/authConsent.ts などが対話 UI を出すか判断するのに使う。
// ここでは「サイト選択用の環境変数（QODERCLI_SITE）の値に左右されない」ことを確認している。

describe('isSDKMode', () => {
  // 【補足】vi.stubEnv で書き換えた環境変数を戻し、モジュールキャッシュも破棄して
  // 次のテストに影響を残さないようにする。
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // 【補足】環境変数を設定してから vi.resetModules() → 動的 import（await import）で
  // headless.js を読み直すことで、モジュール読み込み時の環境変数で評価された状態を得る。
  it('detects SDK mode from the SDK protocol env', async () => {
    vi.stubEnv('QODERCLI_SITE', 'global');
    vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, 'sdk-ts');
    vi.resetModules();

    const { isSDKMode } = await import('./headless.js');

    expect(isSDKMode()).toBe(true);
  });

  // 【補足】サイトを 'cn' に変えても SDK モード判定の結果が変わらないこと（設定の独立性）。
  it('keeps SDK mode detection independent from site selection', async () => {
    vi.stubEnv('QODERCLI_SITE', 'cn');
    vi.stubEnv(ENV_AGENT_SDK_ENTRYPOINT, 'sdk-ts');
    vi.resetModules();

    const { isSDKMode } = await import('./headless.js');

    expect(isSDKMode()).toBe(true);
  });
});
