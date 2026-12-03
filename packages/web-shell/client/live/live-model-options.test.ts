/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: live/live-model-options.ts の liveModelOptions() のテスト。
// liveModelOptions() は、設定値 model（ユーザーが選んだリアルタイム音声モデル）と
// デーモンが返すモデル一覧 models（id と provider の組＝「ルート」）から、
// 設定画面（live/LiveVoiceSettingsCard.tsx）のモデル選択プルダウンの選択肢と選択値を作る。
// 戻り値: { selected: 選択中の value, options: [{ value, label, route }] }。
// route: true はデーモンに実在するルート、false は一覧にない手入力のモデル名を表す。
import { describe, expect, it } from 'vitest';
import { liveModelOptions } from './live-model-options';

describe('liveModelOptions', () => {
  // 【補足】id が一意なら "provider:" を付けない素の id（bare id）を value にし、
  // name があれば表示名に使う（なければ id をそのまま表示）ことを検証。
  it('offers each realtime route by its bare id and display name', () => {
    expect(
      liveModelOptions({
        model: 'omni-realtime',
        models: [
          { id: 'omni-realtime', provider: 'openai', name: 'Omni Realtime' },
          { id: 'omni-flash-realtime', provider: 'openai' },
        ],
      }),
    ).toEqual({
      selected: 'omni-realtime',
      options: [
        { value: 'omni-realtime', label: 'Omni Realtime', route: true },
        {
          value: 'omni-flash-realtime',
          label: 'omni-flash-realtime',
          route: true,
        },
      ],
    });
  });

  // 【補足】同じ id を 2 つのプロバイダーが持つ場合、素の id ではどちらか区別できないため
  // value を "provider:id" 形式に修飾し、ラベルにも "id · provider" とプロバイダー名を添える。
  it('qualifies an id two providers share, which is ambiguous when bare', () => {
    const { options } = liveModelOptions({
      model: 'openai:omni-realtime',
      models: [
        { id: 'omni-realtime', provider: 'openai' },
        { id: 'omni-realtime', provider: 'dashscope-intl' },
      ],
    });
    expect(options.map((option) => option.value)).toEqual([
      'openai:omni-realtime',
      'dashscope-intl:omni-realtime',
    ]);
    expect(options[1]!.label).toBe('omni-realtime · dashscope-intl');
  });

  // 【補足】設定が "openai:omni-realtime" のように修飾済みでも、id が一意なら選択肢の value は
  // 素の id なので、selected もその素の id に正規化されてプルダウンで正しく選択状態になる。
  it('selects the route a qualified setting names even when the id is unique', () => {
    expect(
      liveModelOptions({
        model: 'openai:omni-realtime',
        models: [{ id: 'omni-realtime', provider: 'openai' }],
      }).selected,
    ).toBe('omni-realtime');
  });

  // 【補足】一覧にないモデル名を手入力していた場合でも、設定値を失わないよう
  // route: false の選択肢として先頭に追加し、選択状態を保つことを検証。
  it('keeps a hand-written model that names no route as the selection', () => {
    expect(
      liveModelOptions({
        model: 'qwen3.5-omni-plus-realtime',
        models: [{ id: 'omni-flash-realtime', provider: 'openai' }],
      }),
    ).toEqual({
      selected: 'qwen3.5-omni-plus-realtime',
      options: [
        {
          value: 'qwen3.5-omni-plus-realtime',
          label: 'qwen3.5-omni-plus-realtime',
          route: false,
        },
        {
          value: 'omni-flash-realtime',
          label: 'omni-flash-realtime',
          route: true,
        },
      ],
    });
  });

  // 【補足】models を返さない（古い等の）デーモンでも落ちず、設定値だけの選択肢を返す互換性の確認。
  it('works against a daemon that lists no models', () => {
    expect(liveModelOptions({ model: 'm' })).toEqual({
      selected: 'm',
      options: [{ value: 'm', label: 'm', route: false }],
    });
  });
});
