/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: shell-pager-env.ts の getDefaultShellPager / getShellPagerEnv の単体テスト。
// エージェントが実行するシェルコマンドで `git log` などが less 等の対話型ページャーを起動すると、
// 非対話の子プロセスでは入力待ちのまま止まってしまう。それを防ぐために PAGER / GIT_PAGER を
// どう設定するか（OS 別の既定値、明示設定の尊重、空文字による無効化）を表形式で確認する。
// 実際の利用元: packages/core/src/services/shellExecutionService.ts（子プロセス env の構築時）。
// platform 引数を明示して渡しているので、テストを実行する OS に依存せず Windows の挙動も検証できる。
import { describe, expect, it } from 'vitest';
import { getDefaultShellPager, getShellPagerEnv } from './shell-pager-env.js';

describe('shellPagerEnv', () => {
  // 【補足】Linux / macOS では既定のページャーが `cat`（出力をそのまま流すだけ）になることを確認。
  it('defaults to cat on non-Windows platforms', () => {
    expect(getDefaultShellPager('linux')).toBe('cat');
    expect(getDefaultShellPager('darwin')).toBe('cat');
  });

  // 【補足】Windows には Unix の `cat` が標準で無いため、既定値は undefined になり、
  // その結果 PAGER は空文字（＝ページャー無効）になることを確認する。
  it('does not default to Unix-only cat on Windows', () => {
    expect(getDefaultShellPager('win32')).toBeUndefined();
    expect(getShellPagerEnv(undefined, { platform: 'win32' })).toEqual({
      PAGER: '',
    });
  });

  // 【補足】includeGitPager: true でも有効なページャーが無い場合は、GIT_PAGER も空文字で上書きする。
  // 親プロセスから引き継いだ GIT_PAGER（例: less）が残ると git がそれを使ってしまうため、明示的に消す必要がある。
  it('clears inherited git pager values when requested without an effective pager', () => {
    expect(
      getShellPagerEnv(undefined, {
        includeGitPager: true,
        platform: 'win32',
      }),
    ).toEqual({
      PAGER: '',
      GIT_PAGER: '',
    });
  });

  // 【補足】ページャー未指定の Linux では PAGER と GIT_PAGER の両方が `cat` になる（git は PAGER より GIT_PAGER を優先する）。
  it('sets both PAGER and GIT_PAGER to cat on non-Windows when pager is unset', () => {
    expect(
      getShellPagerEnv(undefined, {
        includeGitPager: true,
        platform: 'linux',
      }),
    ).toEqual({
      PAGER: 'cat',
      GIT_PAGER: 'cat',
    });
  });

  // 【補足】includeGitPager: false のときは戻り値に GIT_PAGER キー自体が含まれないこと（toEqual は余分なキーも検出する）。
  it('omits GIT_PAGER when git pager output is not requested', () => {
    expect(
      getShellPagerEnv('less', {
        includeGitPager: false,
        platform: 'linux',
      }),
    ).toEqual({
      PAGER: 'less',
    });
  });

  // 【補足】既定ページャー（cat）を使う場合でも、includeGitPager: false なら GIT_PAGER を追加しない。
  it('uses the default pager without GIT_PAGER when git pager output is not requested', () => {
    expect(
      getShellPagerEnv(undefined, {
        includeGitPager: false,
        platform: 'linux',
      }),
    ).toEqual({
      PAGER: 'cat',
    });
  });

  // 【補足】空文字 '' は「未指定（undefined）」とは区別され、ユーザーが明示的にページャーを無効化した意味になる。
  // 実装は `pager ?? 既定値` なので、'' は既定値 cat に置き換わらない（`??` は null/undefined のときだけ右辺を使う）。
  it('treats an empty pager as an explicit request to disable pager env values', () => {
    expect(
      getShellPagerEnv('', { includeGitPager: true, platform: 'linux' }),
    ).toEqual({
      PAGER: '',
      GIT_PAGER: '',
    });
  });

  // 【補足】Windows でもユーザーが明示指定したページャー（more）はそのまま PAGER / GIT_PAGER に使われる。
  it('preserves explicit pager configuration on Windows', () => {
    expect(
      getShellPagerEnv('more', { includeGitPager: true, platform: 'win32' }),
    ).toEqual({
      PAGER: 'more',
      GIT_PAGER: 'more',
    });
  });
});
