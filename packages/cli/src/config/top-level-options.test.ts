/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  APPROVAL_MODE_INFO,
  APPROVAL_MODES,
  AuthType,
} from '@qwen-code/qwen-code-core';
import { DEFAULT_COMMAND_OPTIONS } from './top-level-options.js';

// top-level-options.ts mirrors core's ApprovalMode and AuthType as literals so
// the bootstrap entry never pulls the core barrel into its import closure. Its
// `satisfies` checks and Record witnesses catch a member core adds or removes,
// but not a member whose VALUE or description core rewords — that would ship a
// silently stale `qwen --help`. Tests carry no bootstrap cost, so they can
// import core directly and pin the copies against the real thing.
//
// 日本語
// top-level-options.ts はコアの ApprovalMode と AuthType をリテラルで再掲し、
// 起動エントリーポイントがコアの一括エクスポートを依存関係に取り込まないようにする。
// `satisfies` の検査と Record による確認は、コアが項目を追加または削除した場合に検出する。
// ただし値や説明の文言だけがコアで変わると気付かず、
// 古い `qwen --help` を出荷し得る。テストは起動時のコストに影響しないので、
// コアを直接インポートして、コピーを実物と照合できる。
//
// 【補足】このファイルの役割: CLI の --approval-mode（ツール実行の承認モード）と --auth-type（認証方式）の
// 選択肢・説明文が、core の定義（APPROVAL_MODES / APPROVAL_MODE_INFO / AuthType）と一致しているかを確認する同期テスト。
// top-level-options.ts は起動を速くするため core を import せずに値を手書きでコピーしているので、
// core 側の変更に追従し忘れると `qwen --help` の表示や受け付ける値が古くなる。それをここで検出する。
describe('shared option definitions stay in sync with core', () => {
  it('mirrors core ApprovalMode values in the --approval-mode choices', () => {
    expect(DEFAULT_COMMAND_OPTIONS['approval-mode'].choices).toEqual(
      APPROVAL_MODES,
    );
  });

  // 【補足】ヘルプ文は "Set the approval mode: <mode> (<説明>), ..." の形で組み立てられる。core 側の説明文の変更が
  // CLI のヘルプにも反映されているかを、期待値を同じ規則で組み立てて比較する。
  it('mirrors core approval-mode descriptions in the --approval-mode help', () => {
    const expected = `Set the approval mode: ${APPROVAL_MODES.map(
      (mode) => `${mode} (${APPROVAL_MODE_INFO[mode].description})`,
    ).join(', ')}`;

    expect(DEFAULT_COMMAND_OPTIONS['approval-mode'].description).toBe(expected);
  });

  it('mirrors core AuthType values in the --auth-type choices', () => {
    // Compared as sets: the help output deliberately lists these in a
    // different order than core declares them, and that order is part of the
    // pre-existing help text this PR keeps unchanged.
    //
    // 日本語
    // 順序を無視し、集合として比較する。ヘルプはコアの宣言とは異なる順序を意図的に使う。
    // その並びは、この変更でも維持している
    // 既存のヘルプ文面の一部である。
    const choices: readonly string[] =
      DEFAULT_COMMAND_OPTIONS['auth-type'].choices;

    expect([...choices].sort()).toEqual([...Object.values(AuthType)].sort());
  });
});
