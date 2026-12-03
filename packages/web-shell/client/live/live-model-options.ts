/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Live Voice 設定カード（live/LiveVoiceSettingsCard.tsx）のモデル選択
// プルダウンに並べる選択肢を、デーモンが返す設定状況（DaemonLiveSetupStatus）から組み立てる純粋関数。
import type { DaemonLiveSetupStatus } from '@qwen-code/sdk';

export interface LiveModelOption {
  /** What `experimental.liveVoice.model` is set to when this is picked. （これを選んだときに `experimental.liveVoice.model` 設定へ書き込まれる値） */
  value: string;
  label: string;
  /** False for a configured model that names no `realtimeOnly` route. （設定済みモデルがどの `realtimeOnly` ルートにも該当しない場合は false） */
  route: boolean;
}

/**
 * Choices for the Live Voice model picker, from the `realtimeOnly` routes the
 * daemon lists. An id is written bare unless two providers share it — a bare
 * id is then ambiguous to the daemon, so those are qualified `provider:id`.
 * The configured model is always present and selected, even when it names no
 * route (a hand-written id on the free-standing endpoint/key path).
 *
 * 日本語
 * Live Voice のモデル選択肢を、デーモンが列挙する `realtimeOnly` ルートから作る。
 * ID は基本的にそのまま（bare）書くが、2 つのプロバイダーが同じ ID を持つ場合は、
 * bare な ID だとデーモン側で曖昧になるため `provider:id` の形で修飾する。
 * 現在設定されているモデルは、どのルートにも該当しなくても（独立したエンドポイント/キーで
 * 手書きした ID など）必ず選択肢に含め、選択状態にする。
 * 【補足】例: ルートが [{provider:'a', id:'m1'}, {provider:'b', id:'m1'}, {provider:'a', id:'m2'}] なら
 * 選択肢の value は ['a:m1', 'b:m1', 'm2'] になる。
 */
export function liveModelOptions(
  status: Pick<DaemonLiveSetupStatus, 'model' | 'models'>,
): { options: LiveModelOption[]; selected: string } {
  const routes = status.models ?? [];
  const idCounts = new Map<string, number>();
  for (const route of routes) {
    idCounts.set(route.id, (idCounts.get(route.id) ?? 0) + 1);
  }
  const options: LiveModelOption[] = routes.map((route) => {
    const shared = (idCounts.get(route.id) ?? 0) > 1;
    const name = route.name?.trim() || route.id;
    return {
      value: shared ? `${route.provider}:${route.id}` : route.id,
      label: shared ? `${name} · ${route.provider}` : name,
      route: true,
    };
  });
  // The setting may be qualified even when the id is unique.
  // ID が一意でも、設定値のほうは `provider:id` で修飾されていることがある。
  // 【補足】そのため value 完全一致で見つからなければ、`provider:id` 形式で同じ位置のルートを探す。
  // どちらでも見つからなければ、設定値を先頭に足した選択肢を返す。
  const current =
    options.find((option) => option.value === status.model) ??
    options[
      routes.findIndex(
        (route) => `${route.provider}:${route.id}` === status.model,
      )
    ];
  if (current) return { options, selected: current.value };
  return {
    options: [
      { value: status.model, label: status.model, route: false },
      ...options,
    ],
    selected: status.model,
  };
}
