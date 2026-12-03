/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: auto_mode_review_presets（./autoModeReviewPresets.ts）のテスト。
// Auto モード（ツール実行を自動承認するモード）でも、rm や git reset のような危険なコマンドは追加の審査に回す。
// その対象リストを設定で差し替えられるが、不正な値が来たら同梱の既定リスト（autoModeReviewPresets.defaults.json）へ丸ごと戻す。
// 利用元は permissions/permission-modes/auto/auto-review-policy.ts。ここでは本物の EnvConfigService を使い、
// environment オブジェクトを書き換えて設定変更を再現する。警告ログの重複抑止の動きも検証する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';
import { EnvConfigService } from '../env-config-service.js';
import { installConfigService, stopConfigService } from '../index.js';
import { getAutoModeReviewPresets } from './autoModeReviewPresets.js';
import defaults from './autoModeReviewPresets.defaults.json' with { type: 'json' };
import { runLogger } from '../../utils/runLogger.js';

// 【補足】key: 既定ブランドでは 'QWEN_CONFIG_AUTO_MODE_REVIEW_PRESETS'。empty: すべての審査対象を空にした「明示的に空」のポリシー。
const key = `${BRAND_FIXED_ENV_PREFIX}CONFIG_AUTO_MODE_REVIEW_PRESETS`;
let environment: NodeJS.ProcessEnv;
const empty = {
  commands: [],
  git_subcommands: [],
  find_delete: false,
  mkfs_variants: false,
};

// 【補足】各テストの前に空の environment で設定ソースを導入し、一度 getAutoModeReviewPresets() を呼んで
// 警告の重複抑止状態（直前の不正値）を「正常値」でリセットしておく。後片付けでスパイを戻し、ソースを外す。
beforeEach(() => {
  environment = {};
  installConfigService(new EnvConfigService({ environment }));
  getAutoModeReviewPresets();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await stopConfigService();
});

describe('auto_mode_review_presets', () => {
  // 【補足】未設定時は既定 JSON と同じ値を返し、既定 JSON をそのまま設定しても同じ結果になることを確認する。
  it('uses the initial QCS payload as the built-in fallback', () => {
    expect(getAutoModeReviewPresets()).toEqual(defaults);
    environment[key] = JSON.stringify(defaults);
    expect(getAutoModeReviewPresets()).toEqual(defaults);
  });

  // 【補足】有効なカスタム値は既定を「置き換える」（マージしない）こと、全項目空のポリシーも正当な値として受け入れることを確認する。
  it('replaces defaults and accepts an explicitly empty policy', () => {
    const custom = {
      ...empty,
      commands: ['docker'],
      git_subcommands: [['fetch'], ['remote', 'remove']],
    };
    environment[key] = JSON.stringify(custom);
    expect(getAutoModeReviewPresets()).toEqual(custom);
    environment[key] = JSON.stringify(empty);
    expect(getAutoModeReviewPresets()).toEqual(empty);
  });

  // 【補足】不正な値の一覧: 空文字・非 JSON・null・配列・必須フィールド欠落、空文字やスペース入り（'git reset'）・パス付き（'/bin/rm'）・
  // ワイルドカード（'rm*'）・数値のコマンド名、配列でない／空／null を含む git サブコマンド、boolean でない真偽値フィールドなど。
  // いずれも一度 empty を有効にした後で更新すると、前回値ではなく組み込み既定に戻ることを確認する
  // （危険コマンドの審査が不正設定で無効化されないための安全策）。
  it.each([
    '',
    'not-json',
    'null',
    '[]',
    '{}',
    JSON.stringify({ commands: [] }),
    JSON.stringify({ ...empty, commands: [''] }),
    JSON.stringify({ ...empty, commands: ['git reset'] }),
    JSON.stringify({ ...empty, commands: ['/bin/rm'] }),
    JSON.stringify({ ...empty, commands: ['rm*'] }),
    JSON.stringify({ ...empty, commands: [7] }),
    JSON.stringify({ ...empty, git_subcommands: ['reset'] }),
    JSON.stringify({ ...empty, git_subcommands: [[]] }),
    JSON.stringify({ ...empty, git_subcommands: [['stash', null]] }),
    JSON.stringify({ ...empty, find_delete: 'false' }),
    JSON.stringify({ ...empty, mkfs_variants: 0 }),
  ])('restores defaults on an invalid update: %s', (value) => {
    environment[key] = JSON.stringify(empty);
    expect(getAutoModeReviewPresets()).toEqual(empty);
    environment[key] = value;
    expect(getAutoModeReviewPresets()).toEqual(defaults);
  });

  // 【補足】キーが消えた場合や、設定ソース自体が stopConfigService() で外された場合も既定に戻ることを確認する。
  it('restores defaults when the key or config source disappears', async () => {
    environment[key] = JSON.stringify(empty);
    expect(getAutoModeReviewPresets()).toEqual(empty);
    delete environment[key];
    expect(getAutoModeReviewPresets()).toEqual(defaults);
    environment[key] = JSON.stringify(empty);
    await stopConfigService();
    expect(getAutoModeReviewPresets()).toEqual(defaults);
  });

  // 【補足】vi.spyOn(runLogger, 'warn') で警告ログの呼び出しを監視する（本物の関数を包んで呼び出し記録を取る）。
  // 値が無い・正当な値（空プリセット含む）のときは警告しないことを確認する。
  it('does not warn for missing or valid values, including empty presets', () => {
    const warn = vi.spyOn(runLogger, 'warn');
    getAutoModeReviewPresets();
    environment[key] = JSON.stringify(defaults);
    getAutoModeReviewPresets();
    environment[key] = JSON.stringify(empty);
    getAutoModeReviewPresets();
    expect(warn).not.toHaveBeenCalled();
  });

  // 【補足】同じ不正値が繰り返し来ても警告は 1 回だけ、別の不正値（'{}'）に変わったら再度警告することを確認する（ログ汚染の防止）。
  it('warns once for repeated invalid values and warns again when they change', () => {
    const warn = vi.spyOn(runLogger, 'warn');
    environment[key] = 'invalid';
    for (let i = 0; i < 3; i++) {
      expect(getAutoModeReviewPresets()).toEqual(defaults);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'Invalid auto_mode_review_presets; using built-in defaults',
      ),
    );
    environment[key] = '{}';
    getAutoModeReviewPresets();
    getAutoModeReviewPresets();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  // 【補足】不正値 → 正常値（未設定または empty）→ 同じ不正値、と回復を挟んだ場合は、再び警告が出ること（計 2 回）を確認する。
  it.each([undefined, JSON.stringify(empty)])(
    'warns again after recovery through %s',
    (recovered) => {
      const warn = vi.spyOn(runLogger, 'warn');
      environment[key] = 'invalid';
      getAutoModeReviewPresets();
      environment[key] = recovered;
      getAutoModeReviewPresets();
      environment[key] = 'invalid';
      getAutoModeReviewPresets();
      expect(warn).toHaveBeenCalledTimes(2);
    },
  );
});
