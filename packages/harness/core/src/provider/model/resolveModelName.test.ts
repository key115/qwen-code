/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: resolveModelName.ts の resolveModelName() を検証するユニットテスト。
// この関数は、ユーザーが入力したモデル名（/model コマンドや設定ファイル、エージェント定義の model 指定など）を
// モデルカタログの 1 件に解決する。照合の優先順位は次のとおり:
// 1. key（内部 ID）の完全一致
// 2. key の大文字小文字を無視した一致
// 3. aliases（別名）または displayName（表示名）の大文字小文字を無視した一致
// 候補が複数残った場合は勝手に 1 つを選ばず ambiguous（曖昧）として返し、呼び出し側がエラー表示などを行う。
// 主な呼び出し元: provider/impl/modelProviderManager.ts、agents/agentModelConfig.ts、config/config.ts。
import { describe, expect, it } from 'vitest';
import { resolveModelName } from './resolveModelName.js';

describe('resolveModelName', () => {
  // 【補足】official は公式モデル（key が内部 ID、displayName が人間向けの名前）、custom はユーザー定義モデルを想定したデータ。
  const official = { key: 'qmodel_38max', displayName: 'Qwen3.8-Max' };
  const custom = { key: 'custom/qwen3.8-flash', displayName: 'qa-test888' };

  // 【補足】表示名・key のどちらでも、大文字小文字を問わず解決できることを確認。
  // Object.freeze で不変にしたカタログを渡し、関数が入力配列やモデルを書き換えない（破壊的変更をしない）ことも同時に保証している。
  it.each([
    ['Qwen3.8-Max', official],
    ['qwen3.8-max', official],
    ['QMODEL_38MAX', official],
    ['qa-test888', custom],
    ['QA-TEST888', custom],
  ])('resolves %s without altering the catalog', (input, expected) => {
    const models = Object.freeze([
      Object.freeze(official),
      Object.freeze(custom),
    ]);
    expect(resolveModelName(models, input)).toEqual({ model: expected });
  });

  // 【補足】'Target' は key 完全一致の models[2] が最優先で選ばれる。
  // 'target'（小文字）は完全一致がないので、key の大文字小文字無視一致（'TARGET' と 'Target'）が 2 件残り曖昧扱いになる。
  // このとき displayName/alias で一致する models[0] は、key 一致が存在するため候補に入らない。
  it('prefers exact keys to case-insensitive keys and display names', () => {
    const models = [
      { key: 'other', displayName: 'Target', aliases: ['Target'] },
      { key: 'TARGET', displayName: 'Upper' },
      { key: 'Target', displayName: 'Mixed' },
    ];
    expect(resolveModelName(models, 'Target')).toEqual({ model: models[2] });
    expect(resolveModelName(models, 'target')).toEqual({
      ambiguous: models.slice(1),
    });
  });

  // 【補足】無効化（enabled: false）されたモデルも名前衝突の対象に含め、どちらか一方を黙って選ばないことを確認。
  // 無効モデルを除外してしまうと、後で有効化したときに解決先が変わり利用者が混乱するため【推測】。
  it('returns conflicting names, including disabled models, instead of picking one', () => {
    const models = [
      { ...official, enabled: true },
      { ...custom, displayName: 'qwen3.8-max', enabled: false },
    ];
    expect(resolveModelName(models, 'Qwen3.8-Max')).toEqual({
      ambiguous: models,
    });
  });

  // 【補足】aliases（別名）でも大文字小文字無視で解決でき、凍結された aliases 配列を変更しないことを確認。
  it('resolves explicit aliases without changing their source', () => {
    const model = {
      ...custom,
      aliases: Object.freeze(['Alternate name', 'My Alias']),
    };
    expect(resolveModelName([model], 'my alias')).toEqual({ model });
  });

  // 【補足】あるモデルの alias と別モデルの displayName が同じ名前になる場合は衝突として報告されることを確認。
  it('reports collisions between aliases and display names', () => {
    const models = [
      { ...official, aliases: ['My Alias'] },
      { ...custom, displayName: 'my alias' },
    ];
    expect(resolveModelName(models, 'MY ALIAS')).toEqual({ ambiguous: models });
  });

  // 【補足】カタログにない名前や、key の一部（'custom/...' のプロバイダー部分）だけでは解決しない（推測で補完しない）ことを確認。
  it('does not interpret unknown names or provider IDs', () => {
    expect(resolveModelName([official, custom], 'custom')).toEqual({
      model: undefined,
    });
    expect(resolveModelName([official, custom], 'missing')).toEqual({
      model: undefined,
    });
  });
});
