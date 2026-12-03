/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Settings } from './settingsSchema.js';
import { isLspOptedIn } from './lsp-opt-in.js';

// 【補足】このファイルの役割: lsp-opt-in.ts の isLspOptedIn() の単体テスト。
// LSP（Language Server Protocol: 定義ジャンプや診断情報を提供する言語サーバー）連携は実験的機能で、
// 次のいずれかで有効になる: CLI フラグ --experimental-lsp、設定 tools.lspEnabled、環境変数
// QWEN_CODE_ENABLE_LSP=1。ただし QWEN_CODE_DISABLE_LSP=1（運用者の無効化スイッチ）が常に優先する。
// 呼び出し元: config.ts（起動時）と managed-compatibility.ts（Desktop などの管理ランタイム）。

// 【補足】tools.lspEnabled だけを持つ最小限の Settings を作る補助関数。
const settingsWith = (lspEnabled?: boolean): Settings =>
  ({ tools: { lspEnabled } }) as unknown as Settings;

describe('isLspOptedIn', () => {
  // 【補足】process.env を各テストでコピーに差し替え、実行環境の環境変数がテストに影響しないようにする。
  // afterEach で元のオブジェクトに戻す。
  const realEnv = process.env;
  beforeEach(() => {
    process.env = { ...realEnv };
    delete process.env['QWEN_CODE_ENABLE_LSP'];
    delete process.env['QWEN_CODE_DISABLE_LSP'];
  });
  afterEach(() => {
    process.env = realEnv;
  });

  it('is off with no flag, no setting and no env', () => {
    expect(isLspOptedIn(undefined, settingsWith(undefined))).toBe(false);
  });

  it('turns on from --experimental-lsp alone', () => {
    expect(isLspOptedIn(true, settingsWith(undefined))).toBe(true);
  });

  // 【補足】Desktop アプリは CLI フラグを渡せないので、設定値だけで有効化できる必要がある。
  it('turns on from the setting alone, which is the Desktop path', () => {
    expect(isLspOptedIn(undefined, settingsWith(true))).toBe(true);
  });

  it('turns on from QWEN_CODE_ENABLE_LSP=1 alone', () => {
    expect(
      isLspOptedIn(undefined, settingsWith(false), {
        QWEN_CODE_ENABLE_LSP: '1',
      }),
    ).toBe(true);
  });

  // 【補足】第 3 引数で環境変数のオブジェクトを渡せる（省略時は process.env）。無効化が最優先であることを確認。
  it('honors QWEN_CODE_DISABLE_LSP=1 over the flag and the setting', () => {
    const env = { QWEN_CODE_DISABLE_LSP: '1' };
    expect(isLspOptedIn(true, settingsWith(true), env)).toBe(false);
  });

  it('lets disable win when both env keys are set', () => {
    expect(
      isLspOptedIn(undefined, settingsWith(true), {
        QWEN_CODE_ENABLE_LSP: '1',
        QWEN_CODE_DISABLE_LSP: '1',
      }),
    ).toBe(false);
  });

  it('reads process.env when no env is passed', () => {
    process.env['QWEN_CODE_DISABLE_LSP'] = '1';
    expect(isLspOptedIn(true, settingsWith(true))).toBe(false);
  });

  // 【補足】'true' など '1' 以外の値は未設定と同じ扱い（厳密に '1' だけを有効値とする）。
  it('treats a non-"1" env value as absent', () => {
    expect(
      isLspOptedIn(undefined, settingsWith(false), {
        QWEN_CODE_ENABLE_LSP: 'true',
      }),
    ).toBe(false);
  });

  it('accepts a missing settings object without throwing', () => {
    expect(isLspOptedIn(undefined, undefined)).toBe(false);
    expect(isLspOptedIn(true, undefined)).toBe(true);
  });

  // 【補足】tools 配下の別の設定（workflowsEnabled 等）が true でも LSP は有効にならないことを確認。
  it('is not turned on by a sibling tools setting', () => {
    const settings = {
      tools: { workflowsEnabled: true },
    } as unknown as Settings;
    expect(isLspOptedIn(undefined, settings)).toBe(false);
  });

  // 【補足】Windows では環境変数名の大文字小文字を区別しないため、子プロセスからは小文字のキーでも
  // 同じ変数として見える。process.platform を Object.defineProperty で一時的に書き換え、
  // Windows では小文字キーも読み、POSIX（Linux 等）では読まないことを検証する。
  describe('env spelling', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const runOn = (value: string) =>
      Object.defineProperty(process, 'platform', { value });
    afterEach(() => {
      Object.defineProperty(process, 'platform', platform);
    });

    it('reads a lower-cased enable key on Windows, as the child would', () => {
      runOn('win32');
      expect(
        isLspOptedIn(undefined, settingsWith(false), {
          qwen_code_enable_lsp: '1',
        }),
      ).toBe(true);
    });

    it('lets a lower-cased disable key win on Windows', () => {
      runOn('win32');
      expect(
        isLspOptedIn(undefined, settingsWith(true), {
          QWEN_CODE_ENABLE_LSP: '1',
          qwen_code_disable_lsp: '1',
        }),
      ).toBe(false);
    });

    it('keeps a lower-cased key inert on POSIX', () => {
      runOn('linux');
      expect(
        isLspOptedIn(undefined, settingsWith(false), {
          qwen_code_enable_lsp: '1',
        }),
      ).toBe(false);
    });
  });
});
