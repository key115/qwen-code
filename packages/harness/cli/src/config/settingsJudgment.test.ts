/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_CONFIG_DIR } from '@qwen-code/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

// 【補足】このファイルの役割: settings.json の judgment 設定（自動モードでツール実行の可否などを
// 判定する外部の判定モデル。TypeSafe または Bailian のマネージドサービス）と、autoMode.classifier
// （判定に既存の LLM 分類器を使うか、judgment モデル 'jev' を使うか）の読み込み・検証のテスト。
// 型は packages/harness/resource/src/settings/judgmentSettings.ts の JudgmentSettings（判別共用体）で、
// backend: 'typesafe' なら model / baseUrl / apiKey が必須、'bailian' なら model だけ（任意）という形。
// 判別共用体（discriminated union）は backend の値によって他のフィールドの型が決まる TypeScript の型で、
// Java の sealed interface + record に近い。
describe('judgment settings loading', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'qwen-judgment-settings-'));
    await mkdir(path.join(root, 'user'));
    await mkdir(path.join(root, 'workspace'));
    vi.stubEnv(ENV_CONFIG_DIR, path.join(root, 'user'));

    // 【補足】設定ファイル内の '${TYPESAFE_API_KEY}' を展開させるための環境変数。
    vi.stubEnv('TYPESAFE_API_KEY', 'test-key');
    vi.resetModules();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    await rm(root, { recursive: true, force: true });
  });
  // 【補足】マージ後の設定（merged）では ${TYPESAFE_API_KEY} が環境変数の値に展開される一方、
  // ファイル由来の元設定（originalSettings）は展開前のまま保たれることを確認する。
  // 元設定まで展開してしまうと、設定保存時に API キーの実値がファイルへ書き出されてしまう危険がある。
  it('loads the native settings and expands the key without rewriting the source', async () => {
    const source = {
      judgment: {
        backend: 'typesafe',
        model: 'jev-latest',
        baseUrl: 'https://api.typesafe.ai',
        apiKey: '${TYPESAFE_API_KEY}',
      },
    };
    const file = path.join(root, 'user', 'settings.json');
    await writeFile(file, JSON.stringify(source));
    const { loadSettings } = await import('../test-utils/resolveSettings.js');
    const loaded = loadSettings(path.join(root, 'workspace'));
    expect(loaded.merged.judgment).toEqual({
      ...source.judgment,
      apiKey: 'test-key',
    });
    expect(loaded.user.originalSettings.judgment).toEqual(source.judgment);
  });
  // 【補足】未設定なら judgment は undefined のまま（既定の接続先を勝手に作らない）。
  it('does not create a default judgment configuration', async () => {
    const { loadSettings } = await import('../test-utils/resolveSettings.js');
    expect(
      loadSettings(path.join(root, 'workspace')).merged.judgment,
    ).toBeUndefined();
  });
  // 【補足】autoMode.classifier は 'jev' と 'llm' のみ許可し、それ以外は検証エラー。
  it('accepts explicit classifier selections and rejects unknown selectors', async () => {
    const { validateSettings } = await import('./settings-validation.js');
    expect(validateSettings({ autoMode: { classifier: 'jev' } }).success).toBe(
      true,
    );
    expect(validateSettings({ autoMode: { classifier: 'llm' } }).success).toBe(
      true,
    );
    expect(
      validateSettings({ autoMode: { classifier: 'unknown' } }).success,
    ).toBe(false);
  });
  // 【補足】backend は 'typesafe' / 'bailian' のみ。それ以外の値はすべて拒否される。
  it.each(['local', 'online', 'invalid'])(
    'rejects unsupported backend %s',
    async (backend) => {
      const { validateSettings } = await import('./settings-validation.js');
      expect(
        validateSettings({ judgment: { backend, model: 'model' } }).success,
      ).toBe(false);
    },
  );
  // 【補足】TypeSafe では baseUrl と apiKey が欠けていると検証エラーになる。
  it('requires all TypeSafe connection fields', async () => {
    const { validateSettings } = await import('./settings-validation.js');
    expect(
      validateSettings({
        judgment: { backend: 'typesafe', model: 'jev-latest' },
      }).success,
    ).toBe(false);
  });
  // 【補足】Bailian は資格情報なしで読み込め、model の指定は任意。一方で apiKey や baseUrl を追加すると拒否される。
  // 接続先を任意の URL（untrusted.invalid）に向けて資格情報を流出させるような設定を防ぐ意図【推測】。
  it('loads Bailian without API credentials and validates backend choices', async () => {
    await writeFile(
      path.join(root, 'user', 'settings.json'),
      JSON.stringify({
        judgment: { backend: 'bailian' },
      }),
    );
    const { loadSettings } = await import('../test-utils/resolveSettings.js');
    expect(loadSettings(path.join(root, 'workspace')).merged.judgment).toEqual({
      backend: 'bailian',
    });
    const { validateSettings } = await import('./settings-validation.js');
    expect(validateSettings({ judgment: { backend: 'bailian' } }).success).toBe(
      true,
    );
    expect(
      validateSettings({
        judgment: { backend: 'bailian', model: 'custom-jev' },
      }).success,
    ).toBe(true);
    for (const extra of [
      { apiKey: 'secret' },
      { baseUrl: 'https://untrusted.invalid' },
    ]) {
      expect(
        validateSettings({ judgment: { backend: 'bailian', ...extra } })
          .success,
      ).toBe(false);
    }
  });
});

// 【補足】実験的な autoMode.jevQuestionMode は 'single' / 'multi' のみ許可されることを確認する
// （multi は 3 つのチェックすべてが確率 0.6 で通る必要がある、とスキーマの説明にある）。
it('validates experimental question mode selectors', async () => {
  const { validateSettings } = await import('./settings-validation.js');
  for (const mode of ['single', 'multi'])
    expect(
      validateSettings({
        autoMode: { classifier: 'jev', jevQuestionMode: mode },
      }).success,
    ).toBe(true);
  expect(
    validateSettings({
      autoMode: { classifier: 'jev', jevQuestionMode: 'other' },
    }).success,
  ).toBe(false);
});
