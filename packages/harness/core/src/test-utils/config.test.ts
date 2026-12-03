/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createEmptyLoadedSettings,
  makeFakeConfig,
  createIsolatedPermissionSession,
  checkWithOverride,
} from './config.js';

// 【補足】このファイルの役割: テスト用ヘルパー config.ts 自体のテスト。
// ヘルパーが壊れると、それを使う大量のテストが誤った前提で通ってしまうため、重要な性質だけを固定している。

// 【補足】makeFakeConfig() が作る設定（LoadedSettings）の所有関係を検証する。
describe('Config settings ownership', () => {
  // 【補足】既定値で作った 2 つの Config が設定オブジェクトを共有していないことを確認する。
  // DEFAULT_CONFIG_PARAMETERS.loadedSettings が getter で毎回新しい設定を作るおかげで、
  // 一方に flag 設定（コマンドライン引数由来の設定）を入れても、もう一方は空のままになる。
  it('keeps empty settings isolated between default test configs', () => {
    const first = makeFakeConfig().getLoadedSettings();
    const second = makeFakeConfig().getLoadedSettings();
    const flag = { model: { name: 'session-model' } };
    first.setFlagSettings({ path: '', settings: flag, originalSettings: flag });

    expect(first).not.toBe(second);
    expect(first.merged.model.name).toBe('session-model');
    expect(second.flag.settings).toEqual({});
    expect(second.merged).toEqual({});
    expect(first.user.readOnly).toBe(true);
    expect(first.user.path).toBe('');
  });

  // 【補足】呼び出し側が loadedSettings を渡した場合は、コピーせずに同じインスタンスを使うことを確認する。
  it('retains the caller-provided instance', () => {
    const loadedSettings = createEmptyLoadedSettings();
    expect(makeFakeConfig({ loadedSettings }).getLoadedSettings()).toBe(
      loadedSettings,
    );
  });
});

// 【補足】checkWithOverride() の一時的な askHandler 差し替えが、並行する別の check に漏れないことを検証する。
describe('temporary approval handler in test fixtures', () => {
  // 【補足】シナリオ:
  //   1. 常に ask を返す 'Question' ツールのチェッカーだけを持つ独立セッションを作る（元のハンドラーは承認を返す）。
  //   2. 1 回目の check を一時ハンドラー付きで開始する。一時ハンドラーは pending が解決されるまで待ってから拒否を返す。
  //   3. その待機中に 2 回目の check を普通に行うと、元のハンドラーが使われて allow になるはず。
  //   4. release() で一時ハンドラーを進めると、1 回目は deny で終わる。
  // 各ハンドラーがちょうど 1 回ずつ呼ばれたことも確認する。
  // `let release!: () => void` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  it('restores the original handler before another check starts', async () => {
    const original = vi.fn(async () => ({ kind: 'approved' as const }));
    const permission = createIsolatedPermissionSession({
      permissionMode: 'default',
      rules: { allow: {}, deny: {}, ask: {} },
      cwd: '/repo',
      additionalDirectories: [],
      askHandler: original,
      toolCheckerMap: new Map([
        [
          'Question',
          {
            check: () => ({
              kind: 'ask',
              reason: {
                message: 'Answer',
                attribution: { type: 'interaction', reason: 'Answer required' },
              },
            }),
          },
        ],
      ]),
    });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const temporary = vi.fn(async () => {
      await pending;
      return { kind: 'rejected' as const };
    });
    const request = { toolName: 'Question', input: {}, toolUseId: 'first' };
    try {
      const first = checkWithOverride(permission, request, {
        askHandler: temporary,
      });
      expect(
        (await permission.check({ ...request, toolUseId: 'second' })).kind,
      ).toBe('allow');
      release();
      expect((await first).kind).toBe('deny');
      expect(original).toHaveBeenCalledOnce();
      expect(temporary).toHaveBeenCalledOnce();
    } finally {
      release();
      await permission.dispose();
    }
  });
});
