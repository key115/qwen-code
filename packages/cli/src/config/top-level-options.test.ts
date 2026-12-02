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
describe('shared option definitions stay in sync with core', () => {
  it('mirrors core ApprovalMode values in the --approval-mode choices', () => {
    expect(DEFAULT_COMMAND_OPTIONS['approval-mode'].choices).toEqual(
      APPROVAL_MODES,
    );
  });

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
