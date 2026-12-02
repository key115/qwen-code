/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import nodePath from 'node:path';
import type { ReasoningEffort } from '@qwen-code/qwen-code-core';
import { StreamingState } from './types.js';

// 【補足】このファイルの役割: 画面下部のステータスライン（status line）を「プリセット形式」
// （外部コマンドを実行せず、組み込み項目を選んで並べる方式）で描画するための定義とロジック。
// - 選択可能な項目 ID と説明（STATUS_LINE_PRESET_ITEMS）
// - 設定値の正規化（normalizeStatusLinePresetConfig）
// - 描画用データの組み立て（buildStatusLinePresetData）と 1 行テキスト化（buildStatusLinePresetLines）
// 主な利用元: hooks/useStatusLine.ts（本番表示）、./status-line-model.ts（/statusline ダイアログ）、
// components/StatusLineDialog.tsx、opentui/dialogs-statusline.tsx、AppContainer.tsx。

// 【補足】項目 ID の一覧。この配列の並び順が、ステータスライン上の表示順（正規順）になる
// （orderStatusLinePresetItems 参照）。`as const` で各要素をリテラル型として固定し、
// 下の StatusLinePresetItemId 型を配列から自動導出できるようにしている。
export const STATUS_LINE_PRESET_ITEM_IDS = [
  'project-name',
  'git-branch',
  'model-with-reasoning',
  'model',
  'context-remaining',
  'total-input-tokens',
  'total-output-tokens',
  'current-dir',
  'pull-request-number',
  'branch-changes',
  'context-used',
  'run-state',
  'qwen-version',
  'context-window-size',
  'used-tokens',
  'session-id',
] as const;

// 【補足】`(typeof 配列)[number]` で「配列要素の型」= 'project-name' | 'git-branch' | ... のユニオン型を得る。
// ID を追加するときは配列に足すだけで型も自動で広がる（Java の enum 定義と値の一覧を一元化するイメージ）。
export type StatusLinePresetItemId =
  (typeof STATUS_LINE_PRESET_ITEM_IDS)[number];

export interface StatusLinePresetItem {
  id: StatusLinePresetItemId;
  label: string;
  description: string;
  defaultSelected?: boolean;
}

// 【補足】settings.json の ui.statusLine に保存されるプリセット設定の形。
// type: 'preset' で、コマンド実行型のステータスライン設定と区別する。
// hideContextIndicator はフッター（components/Footer.tsx）のコンテキスト使用量インジケーターを
// 隠すかどうかの 3 状態フラグ（true / false / 未設定）。未設定なら hooks/useStatusLine.ts の
// resolveHideContextIndicator() が、プリセットに context-used / context-remaining が含まれるかで自動判定する。
export interface StatusLinePresetConfig {
  type: 'preset';
  items: StatusLinePresetItemId[];
  useThemeColors?: boolean;
  hideContextIndicator?: boolean;
}

// 【補足】推論（reasoning / thinking）設定の表現。false は明示的にオフ、オブジェクトなら effort（推論強度）を持つ、
// undefined は未設定。表示上「reasoning off」「<effort>」「何も付けない」を区別するために 3 状態にしている。
export type StatusLinePresetReasoning =
  | false
  | {
      effort?: ReasoningEffort;
    }
  | undefined;

// 【補足】各項目の描画に必要な値をまとめた中間データ。buildStatusLinePresetData() で作り、
// formatPresetItem() が項目ごとに文字列化する。
export interface StatusLinePresetData {
  sessionId: string;
  version: string;
  modelDisplayName: string;
  reasoning: StatusLinePresetReasoning;
  currentDir: string;
  projectName: string | undefined;
  branch: string | undefined;
  pullRequestNumber: string | undefined;
  contextWindowSize: number;
  usedPercentage: number;
  remainingPercentage: number;
  currentUsage: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalLinesAdded: number;
  totalLinesRemoved: number;
  streamingState: StreamingState;
}

// 【補足】セッション内で使われた全モデルのトークン数を合算する。
// prompt = 入力トークン、candidates = 出力（生成）トークン（Gemini API 由来の命名）。
// サブエージェントや fast model など複数モデルを使った場合も合計値として表示するため。
export function aggregateModelTokens(metrics: {
  models: Record<string, { tokens: { prompt: number; candidates: number } }>;
}): { totalInputTokens: number; totalOutputTokens: number } {
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  for (const modelMetrics of Object.values(metrics.models)) {
    totalInputTokens += modelMetrics.tokens.prompt;
    totalOutputTokens += modelMetrics.tokens.candidates;
  }
  return { totalInputTokens, totalOutputTokens };
}

// 【補足】ダイアログに表示する各項目のラベル・説明。defaultSelected: true の項目が既定プリセットに含まれる。
// 'model' だけは ID と表示ラベル（'model-only'）が異なる点に注意。
export const STATUS_LINE_PRESET_ITEMS: readonly StatusLinePresetItem[] = [
  {
    id: 'project-name',
    label: 'project-name',
    description: 'Project name when available',
    defaultSelected: true,
  },
  {
    id: 'git-branch',
    label: 'git-branch',
    description: 'Current Git branch when available',
    defaultSelected: true,
  },
  {
    id: 'model-with-reasoning',
    label: 'model-with-reasoning',
    description: 'Current model name with reasoning level when available',
    defaultSelected: true,
  },
  {
    id: 'model',
    label: 'model-only',
    description: 'Current model name without reasoning level',
  },
  {
    id: 'context-remaining',
    label: 'context-remaining',
    description: 'Percentage of context window remaining',
  },
  {
    id: 'total-input-tokens',
    label: 'total-input-tokens',
    description: 'Total input tokens used in session',
  },
  {
    id: 'total-output-tokens',
    label: 'total-output-tokens',
    description: 'Total output tokens used in session',
  },
  {
    id: 'current-dir',
    label: 'current-dir',
    description: 'Current working directory',
  },
  {
    id: 'pull-request-number',
    label: 'pull-request-number',
    description: 'Open pull request number for the current branch',
  },
  {
    id: 'branch-changes',
    label: 'branch-changes',
    description: 'Session file changes added and removed',
  },
  {
    id: 'context-used',
    label: 'context-used',
    description: 'Percentage of context window used',
    defaultSelected: true,
  },
  {
    id: 'run-state',
    label: 'run-state',
    description: 'Compact session run-state text',
  },
  {
    id: 'qwen-version',
    label: 'qwen-version',
    description: 'Qwen Code application version',
  },
  {
    id: 'context-window-size',
    label: 'context-window-size',
    description: 'Total context window size in tokens',
  },
  {
    id: 'used-tokens',
    label: 'used-tokens',
    description: 'Current prompt tokens used',
  },
  {
    id: 'session-id',
    label: 'session-id',
    description: 'Current session identifier',
  },
];

const STATUS_LINE_PRESET_ITEM_ID_SET = new Set<string>(
  STATUS_LINE_PRESET_ITEM_IDS,
);

// 【補足】任意の配列（設定ファイル由来で型が信用できない値も想定し unknown[] で受ける）から、
// 既知の項目 ID だけを抜き出し、重複を除いて STATUS_LINE_PRESET_ITEM_IDS の順に並べ直す。
// `(item): item is StatusLinePresetItemId => ...` は型ガード（type predicate）で、
// filter の結果の型を StatusLinePresetItemId に絞り込める。
export function orderStatusLinePresetItems(
  items: readonly unknown[],
): StatusLinePresetItemId[] {
  const selectedItems = new Set(
    items.filter(
      (item): item is StatusLinePresetItemId =>
        typeof item === 'string' && STATUS_LINE_PRESET_ITEM_ID_SET.has(item),
    ),
  );

  return STATUS_LINE_PRESET_ITEM_IDS.filter((item) => selectedItems.has(item));
}

// 【補足】既定のプリセット設定。テーマ色を使い、defaultSelected の項目を正規順で並べる。
export const DEFAULT_STATUS_LINE_PRESET_CONFIG: StatusLinePresetConfig = {
  type: 'preset',
  useThemeColors: true,
  items: orderStatusLinePresetItems(
    STATUS_LINE_PRESET_ITEMS.filter((item) => item.defaultSelected).map(
      (item) => item.id,
    ),
  ),
};

// 【補足】settings から読んだ生の値（unknown）を検証し、正しいプリセット設定に正規化する。
// - オブジェクトでない、または type !== 'preset' → undefined（プリセット形式ではない）
// - items が配列なら既知 ID だけに絞って正規順に。配列でなければ既定項目を使う
//   （items: [] と明示された場合は「何も表示しない」として空配列を尊重する）
// - useThemeColors は boolean 以外なら既定の true
// ユーザーが手で編集した設定ファイルの不正値で落ちないための防御的な処理。
export function normalizeStatusLinePresetConfig(
  raw: unknown,
): StatusLinePresetConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }

  const candidate = raw as Record<string, unknown>;
  if (candidate['type'] !== 'preset') {
    return undefined;
  }

  const hasItemsArray = Array.isArray(candidate['items']);
  const items = hasItemsArray
    ? orderStatusLinePresetItems(candidate['items'] as unknown[])
    : [];

  return {
    type: 'preset',
    useThemeColors:
      typeof candidate['useThemeColors'] === 'boolean'
        ? candidate['useThemeColors']
        : true,
    items: hasItemsArray ? items : [...DEFAULT_STATUS_LINE_PRESET_CONFIG.items],
    hideContextIndicator:
      typeof candidate['hideContextIndicator'] === 'boolean'
        ? candidate['hideContextIndicator']
        : undefined,
  };
}

// 【補足】小数第 1 位で丸めたパーセント表記。整数なら "42%"、そうでなければ "42.5%"。
function formatPercent(value: number): string {
  if (!Number.isFinite(value)) {
    return '0%';
  }
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded}%`;
}

// 【補足】トークン数を短く表記する（例: 1500 → "1.5k"、2000000 → "2.0m"）。0 以下や非数は "0"。
export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return '0';
  }
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}m`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}k`;
  }
  return String(Math.round(value));
}

// 【補足】ストリーミング状態を短い実行状態ラベルへ変換する。
// Idle → Ready、Responding（応答生成中）→ Working、WaitingForConfirmation（ツール実行の承認待ち）→ Confirm。
export function getRunStateLabel(state: StreamingState): string {
  switch (state) {
    case StreamingState.Idle:
      return 'Ready';
    case StreamingState.Responding:
      return 'Working';
    case StreamingState.WaitingForConfirmation:
      return 'Confirm';
    default:
      return 'Working';
  }
}

// 【補足】モデル表示名の先頭に付く "[プロバイダー名] " を取り除く（例: "[OpenAI] gpt-4o" → "gpt-4o"）。
function stripProviderPrefix(name: string): string {
  return name.replace(/^\[[^\]]*\]\s*/, '');
}

export function formatModelWithReasoning(
  modelDisplayName: string,
  reasoning: StatusLinePresetReasoning,
): string {
  const cleanName = stripProviderPrefix(modelDisplayName);
  if (reasoning === false) {
    return `${cleanName} reasoning off`;
  }
  if (reasoning?.effort) {
    return `${cleanName} ${reasoning.effort}`;
  }
  return cleanName;
}

// 【補足】ブランチ名から PR 番号を推測する（GitHub API などは呼ばない）。
// 例: "pr-123"、"feature/pull/45"、"pull-request#7-fix" などにマッチし、数字部分を返す。
// 区切り（先頭・末尾・/ _ -）で囲まれていることを要求し、"sprint123" のような誤検出を避けている。
export function inferPullRequestNumber(
  branch: string | undefined,
): string | undefined {
  if (!branch) {
    return undefined;
  }
  const match = branch.match(
    /(?:^|[/_-])(?:pr|pull|pull-request)[/_-]?#?(\d+)(?:$|[/_-])/i,
  );
  return match?.[1];
}

// 【補足】生の値から描画用データ（StatusLinePresetData）を作る。
// usedPercentage = 現在のプロンプトトークン数 / コンテキストウィンドウサイズ を小数第 1 位で丸め、
// 0〜100 の範囲にクランプする（サイズ不明なら 0）。projectName は currentDir（呼び出し元が渡す
// 作業対象ディレクトリ。config.getTargetDir() 等）の末尾のディレクトリ名。
// 呼び出し元: hooks/useStatusLine.ts と ./status-line-model.ts の getPreviewData()。
export function buildStatusLinePresetData(params: {
  sessionId: string;
  version: string | undefined;
  modelDisplayName: string | undefined;
  reasoning?: StatusLinePresetReasoning;
  currentDir: string;
  branch: string | undefined;
  pullRequestNumber?: string | undefined;
  contextWindowSize: number;
  currentUsage: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalLinesAdded: number;
  totalLinesRemoved: number;
  streamingState: StreamingState;
}): StatusLinePresetData {
  const usedPercentage =
    params.contextWindowSize > 0
      ? Math.min(
          100,
          Math.max(
            0,
            Math.round(
              (params.currentUsage / params.contextWindowSize) * 1000,
            ) / 10,
          ),
        )
      : 0;

  return {
    sessionId: params.sessionId,
    version: params.version || 'unknown',
    modelDisplayName: params.modelDisplayName || 'unknown',
    reasoning: params.reasoning,
    currentDir: params.currentDir,
    projectName: nodePath.basename(params.currentDir) || undefined,
    branch: params.branch,
    pullRequestNumber: params.pullRequestNumber,
    contextWindowSize: params.contextWindowSize,
    usedPercentage,
    remainingPercentage: Math.round((100 - usedPercentage) * 10) / 10,
    currentUsage: params.currentUsage,
    totalInputTokens: params.totalInputTokens,
    totalOutputTokens: params.totalOutputTokens,
    totalLinesAdded: params.totalLinesAdded,
    totalLinesRemoved: params.totalLinesRemoved,
    streamingState: params.streamingState,
  };
}

// 【補足】項目 1 つを表示文字列に変換する。表示する意味がない場合（値が 0・未取得など）は
// undefined を返し、呼び出し側でその項目ごと省略される。
function formatPresetItem(
  item: StatusLinePresetItemId,
  data: StatusLinePresetData,
): string | undefined {
  switch (item) {
    case 'model-with-reasoning':
      return formatModelWithReasoning(data.modelDisplayName, data.reasoning);
    case 'model':
      return stripProviderPrefix(data.modelDisplayName);
    case 'context-remaining':
      if (data.contextWindowSize > 0) {
        return `Context ${formatPercent(data.remainingPercentage)} left`;
      }
      return undefined;
    case 'current-dir':
      return data.currentDir;
    case 'context-used':
      if (data.contextWindowSize > 0 && data.usedPercentage > 0) {
        return `${formatTokenCount(data.contextWindowSize)} Context ${formatPercent(data.usedPercentage)} used`;
      }
      return undefined;
    case 'git-branch':
      if (data.branch) {
        return `git:(${data.branch})`;
      }
      return undefined;
    case 'project-name':
      if (data.projectName) {
        return `\u279c ${data.projectName}`;
      }
      return undefined;
    case 'pull-request-number': {
      const prNumber =
        data.pullRequestNumber ?? inferPullRequestNumber(data.branch);
      if (prNumber) {
        return `#${prNumber}`;
      }
      return undefined;
    }
    case 'branch-changes':
      if (data.totalLinesAdded > 0 || data.totalLinesRemoved > 0) {
        return `+${data.totalLinesAdded} -${data.totalLinesRemoved}`;
      }
      return undefined;
    case 'run-state':
      return getRunStateLabel(data.streamingState);
    case 'qwen-version':
      return `v${data.version}`;
    case 'context-window-size':
      if (data.contextWindowSize > 0) {
        return `${formatTokenCount(data.contextWindowSize)} window`;
      }
      return undefined;
    case 'used-tokens':
      if (data.currentUsage > 0) {
        return `${formatTokenCount(data.currentUsage)} used`;
      }
      return undefined;
    case 'total-input-tokens':
      return `${formatTokenCount(data.totalInputTokens)} total in`;
    case 'total-output-tokens':
      return `${formatTokenCount(data.totalOutputTokens)} total out`;
    case 'session-id':
      return data.sessionId || undefined;
    default: {
      // 【補足】網羅性チェック。全 ID の case があれば item は never 型になり、
      // ID を追加して case を書き忘れると `satisfies never` がコンパイルエラーになる。
      item satisfies never;
      return undefined;
    }
  }
}

// 【補足】設定された項目を正規順に文字列化し、空でないものだけを配列で返す。
export function buildStatusLinePresetParts(
  config: StatusLinePresetConfig,
  data: StatusLinePresetData,
): string[] {
  const parts: string[] = [];
  for (const item of orderStatusLinePresetItems(config.items)) {
    const text = formatPresetItem(item, data);
    if (text) {
      parts.push(text);
    }
  }
  return parts;
}

export function buildStatusLinePresetLines(
  config: StatusLinePresetConfig,
  data: StatusLinePresetData,
): string[] {
  // Dynamic path fields may contain line breaks, but valid horizontal
  // whitespace must survive unchanged.
  // 動的なパス系フィールド（ディレクトリ名・ブランチ名など）は改行を含みうるが、
  // 正当な水平方向の空白はそのまま残さなければならない。
  // 【補足】各部分を " · " で連結し、改行類（\n \r 垂直タブ 改ページ NEL 行区切り 段落区切り）だけを
  // 空白に置換して必ず 1 行にする。ステータスラインのレイアウト崩れを防ぐため。
  const line = buildStatusLinePresetParts(config, data)
    .join(' \u00b7 ')
    .replace(/[\n\r\v\f\u0085\u2028\u2029]+/g, ' ');
  return line ? [line] : [];
}
