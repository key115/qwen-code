/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルの「推論の強度（reasoning effort）」— 思考にどれだけ計算量を
// かけるか（none/low/medium/high/xhigh/max）— の並べ替え・表示文字列・既定値の判定を行う。
// 主な呼び出し元: ui/components/ModelSelector.tsx（/model のモデル選択画面のゲージ表示や切り替え）、
// ui/commands/modelCommand.ts（切り替え結果メッセージの末尾文言）。
// 実際に対応している強度の一覧は core の getSupportedReasoningEfforts がモデルのメタデータから求める。

import {
  getSupportedReasoningEfforts,
  type ReasoningEffortLevel,
} from '@qwen-code/core';
import { figures } from './figures.js';

/**
 * Every effort level the CLI knows about, weakest first. The catalog does not
 * guarantee an order — `normalizeEffortValues` keeps the server's input order
 * and `getSupportedReasoningEfforts` appends `none` last — so a gauge built
 * straight from the model's list could show "fuller = cheaper". Sort against
 * this before rendering or stepping.
 */
// CLI が把握している推論の強度を弱い順にすべて並べる。
// カタログの並び順は保証されず、normalizeEffortValues はサーバーから受け取った順を保ち、getSupportedReasoningEfforts は末尾に none を加える。
// この順のままゲージを作ると、ゲージが多く埋まるほど処理が軽く見えることがある。
// 描画や段階の切り替えの前にこの順へ並べ替える。
export const ORDERED_EFFORT_LEVELS: readonly ReasoningEffortLevel[] = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

/** The model's supported efforts, weakest first. */
// モデルが対応する推論の強度。
// 弱い順。
export function getOrderedModelEfforts(
  model: EffortCapableModelMetadata,
): ReasoningEffortLevel[] {
  // 【補足】強度名 → 順位 の Map を作り、それを使って並べ替える。未知の強度は 99 として末尾に回す。
  // `as const` はタプル [effort, index] を配列ではなく 2 要素のタプル型として推論させるため。
  const rank = new Map(
    ORDERED_EFFORT_LEVELS.map((effort, index) => [effort, index] as const),
  );
  return [...getModelEfforts(model)].sort(
    (a, b) => (rank.get(a) ?? 99) - (rank.get(b) ?? 99),
  );
}

/**
 * A fixed-width gauge for a model's reasoning effort, e.g. `■■■□□`.
 *
 * Width is fixed rather than per-model on purpose: models support anywhere
 * from 2 to 6 levels, and a gauge that changes width row to row would leave
 * every column after it ragged. Cells beyond the model's level count are
 * rendered as spaces so the columns stay flush.
 *
 * `none` fills zero cells — disabled thinking is the bottom of the scale — and
 * is excluded from the cell count for the same reason. Counting it would cost a
 * model with all six levels one cell of headroom against a five-wide gauge,
 * clamping `xhigh` and `max` to the same all-filled bar.
 */
// モデルの推論の強度を「■■■□□」のような固定幅のゲージで示す。
// モデルの対応段階数は 2～6 と異なり、モデルごとに幅を変えると後続の列が揃わないため、幅を一定にする。
// 対応段数を超えた分は空白で埋める。
// 思考を無効にする none は最下限として塗りつぶしを 0 マスにし、段数にも数えない。
// 数えてしまうと、全 6 段階に対応するモデルでは幅 5 マスから 1 マス分の余裕が失われ、xhigh と max の両方で全マスが埋まる。
export function formatEffortMeter(
  orderedEfforts: readonly ReasoningEffortLevel[],
  current: ReasoningEffortLevel | undefined,
  width: number,
): string {
  if (width <= 0) return '';
  // `none` reads as "off" rather than as the weakest setting, so it is not a
  // rung on the ladder: the scale runs from the weakest *thinking* level up.
  // none は最弱の設定ではなく「オフ」を意味するので、強度の段階には入れない。
  // 実際に思考する最も弱い設定から段階を数える。
  const scale = orderedEfforts.filter((effort) => effort !== 'none');
  if (scale.length === 0) return ' '.repeat(width);
  // 【補足】例: scale = [low, medium, high]、current = medium、width = 5 → "■■□  "
  // （2 マス塗り、1 マス空き、残り 2 マスは空白で幅を揃える）。
  const cells = Math.min(scale.length, width);
  const index =
    current === undefined || current === 'none' ? -1 : scale.indexOf(current);
  const filled = index < 0 ? 0 : Math.min(cells, index + 1);
  let out = '';
  for (let i = 0; i < cells; i++) {
    out += i < filled ? figures.meterFilled : figures.meterEmpty;
  }
  return out + ' '.repeat(width - cells);
}

// 【補足】強度の判定に必要なモデルのメタデータ。サーバー（snake_case）とクライアント設定（camelCase）
// の両方の命名で値が来る可能性があるため、両方のフィールドを持たせている。
export interface EffortCapableModelMetadata {
  efforts?: readonly string[] | null;
  supports_disabled?: boolean | null;
  supportsDisabled?: boolean | null;
  default_effort?: string | null;
  defaultEffort?: string | null;
}

export function getModelEfforts(
  model: EffortCapableModelMetadata,
): ReasoningEffortLevel[] {
  return getSupportedReasoningEfforts(model);
}

// 【補足】選択画面などで使う表示名。none だけは「Disabled（思考無効）」と表示する。
export function formatEffortLabel(effort: ReasoningEffortLevel): string {
  if (effort === 'none') return 'Disabled';
  return effort;
}

// 【補足】モデルの既定の強度。メタデータの default_effort が対応一覧に含まれていればそれを、
// 無ければ none 以外で最初の強度を返す。
export function getDefaultReasoningEffort(
  model: EffortCapableModelMetadata,
): ReasoningEffortLevel | undefined {
  const efforts = getModelEfforts(model);
  const raw = model.default_effort ?? model.defaultEffort;
  if (raw && efforts.includes(raw as ReasoningEffortLevel)) {
    return raw as ReasoningEffortLevel;
  }
  return efforts.find((effort) => effort !== 'none');
}

// 【補足】文中に埋め込む小文字の表記（none は 'disabled'）。
export function formatEffortInline(effort: ReasoningEffortLevel): string {
  return effort === 'none' ? 'disabled' : effort;
}

// 【補足】モデルの既定強度を「medium effort」のような短い説明にする。思考を有効にできる段階が無く、
// 無効化だけ可能なモデルなら 'enabled effort'、none だけなら 'disabled effort'、
// 推論強度に関する情報が無ければ undefined。
export function formatDefaultEffortInline(
  model: EffortCapableModelMetadata,
): string | undefined {
  const efforts = getModelEfforts(model);
  const enabledEfforts = efforts.filter((effort) => effort !== 'none');
  const supportsDisabled =
    model.supports_disabled === true || model.supportsDisabled === true;

  if (enabledEfforts.length > 0) {
    const defaultEffort = getDefaultReasoningEffort(model);
    if (defaultEffort === 'none') {
      return 'disabled effort';
    }
    return `${formatEffortInline(defaultEffort ?? enabledEfforts[0])} effort`;
  }

  if (supportsDisabled) {
    return 'enabled effort';
  }

  if (efforts.includes('none')) {
    return 'disabled effort';
  }

  return undefined;
}

// 【補足】/model の結果メッセージに付ける末尾（例: " with high effort"）。強度未指定なら空文字列。
export function formatEffortCommandSuffix(
  effort: ReasoningEffortLevel | undefined,
): string {
  if (effort === undefined) return '';
  return effort === 'none'
    ? ' with disabled thinking'
    : ` with ${effort} effort`;
}

// 【補足】現在の強度が、切り替え先のモデルでも使えるかを判定する。使えない場合、
// ModelSelector.tsx は既定の強度に戻すなどの判断をする。
export function supportsCurrentReasoningEffort(
  model: EffortCapableModelMetadata | undefined,
  effort: ReasoningEffortLevel | undefined,
): boolean {
  return (
    effort !== undefined && !!model && getModelEfforts(model).includes(effort)
  );
}
