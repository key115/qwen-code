/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  resolveLocalPromptMode,
  resolvePromptPolicy,
} from './bundle-resolver.js';

// 【補足】このファイルの役割: bundle-resolver.ts の単体テスト。
// システムプロンプトには「full（完全版）」と「lean（軽量版）」の 2 種類のバンドルがあり、
// resolvePromptPolicy() がモデルごとにどちらを使うか、どのオプションセクション（セクションゲート）を
// 有効にするかを決める。prompts/turn-prompt-resolver.ts からターンごとに呼ばれる。
// 決定の優先順位: ローカル環境変数（QWEN_SIMPLE_SYSTEM_PROMPT）＞ リモートポリシー ＞ 既定値 full。
// QCS はリモートからプロンプトポリシーを配信する設定サービスを指す【推測】。

// 【補足】リモートポリシーが何も指定していない状態（モデル別バンドル・セクションゲートともに空）。
const emptyPolicy = Object.freeze({
  bundleByModel: Object.freeze({}),
  sectionGates: Object.freeze({}),
});

describe('prompt bundle resolver', () => {
  // 【補足】ローカル環境変数の「3 状態」解釈: true 系 → 'lean'、false 系 → 'full'、
  // 未設定・不正値 → undefined（リモートポリシーに任せる）。前後空白や大文字も許容する。
  it('parses the local three-state environment contract', () => {
    expect(resolveLocalPromptMode(undefined)).toBeUndefined();
    expect(resolveLocalPromptMode(' TRUE ')).toBe('lean');
    expect(resolveLocalPromptMode('1')).toBe('lean');
    expect(resolveLocalPromptMode('false')).toBe('full');
    expect(resolveLocalPromptMode('0')).toBe('full');
    expect(resolveLocalPromptMode('invalid')).toBeUndefined();
  });

  // 【補足】どの指定も無ければ、モデル名に関係なく full。lean は明示的に有効化された場合だけ。
  it('defaults all models to Full until Lean is explicitly enabled', () => {
    for (const effectiveModel of [
      'ultimate',
      'alibaba/qwen3.8-max',
      'custom',
    ]) {
      expect(
        resolvePromptPolicy({
          effectiveModel,
          localMode: undefined,
          policy: emptyPolicy,
        }).bundle,
      ).toBe('full');
    }
  });

  // 【補足】ローカルで lean を指定すれば、どのモデル名（大文字小文字違いを含む）でも lean になる。
  it('lets the local override enable Lean for any model key', () => {
    for (const effectiveModel of ['qwen3.8-max', 'ULTIMATE', 'custom']) {
      expect(
        resolvePromptPolicy({
          effectiveModel,
          localMode: 'lean',
          policy: emptyPolicy,
        }).bundle,
      ).toBe('lean');
    }
  });

  // 【補足】リモートポリシーの bundleByModel（モデル名 → バンドル）で、モデル単位に lean / full を指定できる。
  it('lets the remote policy explicitly enable or disable Lean for any model', () => {
    expect(
      resolvePromptPolicy({
        effectiveModel: 'custom',
        localMode: undefined,
        policy: {
          bundleByModel: { custom: 'lean' },
          sectionGates: {},
        },
      }).bundle,
    ).toBe('lean');
    expect(
      resolvePromptPolicy({
        effectiveModel: 'custom',
        localMode: undefined,
        policy: {
          bundleByModel: { custom: 'full' },
          sectionGates: {},
        },
      }).bundle,
    ).toBe('full');
  });

  // 【補足】ローカル指定とリモート指定が食い違う場合はローカルが勝つ（両方向で確認）。
  // ユーザーが手元で明示的に選んだ設定を、サーバー側の配信設定で覆さないため。
  it('gives an explicit local override precedence over the remote policy', () => {
    expect(
      resolvePromptPolicy({
        effectiveModel: 'ultimate',
        localMode: 'lean',
        policy: {
          bundleByModel: { ultimate: 'full' },
          sectionGates: {},
        },
      }).bundle,
    ).toBe('lean');
    expect(
      resolvePromptPolicy({
        effectiveModel: 'ultimate',
        localMode: 'full',
        policy: {
          bundleByModel: { ultimate: 'lean' },
          sectionGates: {},
        },
      }).bundle,
    ).toBe('full');
  });

  // 【補足】リモートポリシーの sectionGates で 'enable' にしたオプションセクションが、
  // モデルに関係なく enabledSectionGates にそのままの順序で入ることを確認する。
  it.each(['ultimate', 'custom'])(
    'lets QCS enable optional behavior sections for %s',
    (effectiveModel) => {
      const resolved = resolvePromptPolicy({
        effectiveModel,
        localMode: undefined,
        policy: {
          bundleByModel: {},
          sectionGates: {
            'communication.turn_updates': 'enable',
            'behavior.verified_vs_assumed': 'enable',
            'behavior.act_dont_rederive': 'enable',
            'behavior.delivering_work': 'enable',
            'behavior.overcorrection': 'enable',
            'behavior.tool_argument_json': 'enable',
            'behavior.autonomy': 'enable',
          },
        },
      });

      expect(resolved.enabledSectionGates).toEqual([
        'communication.turn_updates',
        'behavior.verified_vs_assumed',
        'behavior.act_dont_rederive',
        'behavior.delivering_work',
        'behavior.overcorrection',
        'behavior.tool_argument_json',
        'behavior.autonomy',
      ]);
    },
  );

  // 【補足】ポリシーが空なら、オプションセクションは 1 つも有効にならない（既定は無効）。
  it('keeps behavior gates disabled when QCS has no policy', () => {
    const resolved = resolvePromptPolicy({
      effectiveModel: 'ultimate',
      localMode: undefined,
      policy: emptyPolicy,
    });

    expect(resolved.enabledSectionGates).toEqual([]);
  });

  // 【補足】'disable' 指定のセクションは当然無効のまま。
  it('keeps an explicitly disabled behavior section off', () => {
    const resolved = resolvePromptPolicy({
      effectiveModel: 'ultimate',
      localMode: undefined,
      policy: {
        bundleByModel: {},
        sectionGates: {
          'behavior.act_dont_rederive': 'disable',
        },
      },
    });

    expect(resolved.enabledSectionGates).toEqual([]);
  });
});
