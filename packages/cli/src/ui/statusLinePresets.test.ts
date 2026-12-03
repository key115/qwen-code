/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { StreamingState } from './types.js';
import {
  aggregateModelTokens,
  buildStatusLinePresetData,
  buildStatusLinePresetLines,
  DEFAULT_STATUS_LINE_PRESET_CONFIG,
  formatModelWithReasoning,
  formatTokenCount,
  getRunStateLabel,
  inferPullRequestNumber,
  normalizeStatusLinePresetConfig,
  orderStatusLinePresetItems,
  STATUS_LINE_PRESET_ITEM_IDS,
  STATUS_LINE_PRESET_ITEMS,
} from './statusLinePresets.js';

// 【補足】このファイルの役割: ./statusLinePresets.ts（画面下部ステータスラインの「プリセット形式」
// ＝組み込み項目を選んで並べる方式）の純粋関数をテストする。
//   - normalizeStatusLinePresetConfig / orderStatusLinePresetItems: settings.json の設定値の検証と並べ替え
//   - buildStatusLinePresetData / buildStatusLinePresetLines: 実行時情報から表示用 1 行テキストを作る
//   - formatTokenCount / formatModelWithReasoning / getRunStateLabel / inferPullRequestNumber 等の整形
// 設定ファイルはユーザーが手で編集するため、不正な値が混じっても落ちずに正規化できることが重要。
// 本番の利用元は hooks/useStatusLine.ts と /statusline ダイアログ（components/StatusLineDialog.tsx）。

describe('statusLinePresets', () => {
  // 【補足】未知の ID（'bogus'）と重複（'model' が 2 回）を除去し、ユーザーが書いた順ではなく
  // STATUS_LINE_PRESET_ITEM_IDS の定義順（優先順位）に並べ替えることを確認する。
  // useThemeColors のような他の設定は保持される。
  it('normalizes valid preset configs and orders items by priority', () => {
    expect(
      normalizeStatusLinePresetConfig({
        type: 'preset',
        useThemeColors: false,
        items: ['model', 'bogus', 'git-branch', 'model'],
      }),
    ).toEqual({
      type: 'preset',
      useThemeColors: false,
      items: ['git-branch', 'model'],
    });
  });

  // 【補足】items: [] は「何も表示しない」というユーザーの明示的な選択なので、既定値で
  // 埋めずに空のまま残す。useThemeColors は未指定なら既定値 true になる。
  it('keeps an explicit empty item list', () => {
    expect(
      normalizeStatusLinePresetConfig({
        type: 'preset',
        items: [],
      }),
    ).toEqual({
      type: 'preset',
      useThemeColors: true,
      items: [],
    });
  });

  // 【補足】一方、items 自体が無い場合は既定のプリセット設定にフォールバックする。
  it('falls back to defaults when preset items are missing', () => {
    expect(
      normalizeStatusLinePresetConfig({
        type: 'preset',
      }),
    ).toEqual(DEFAULT_STATUS_LINE_PRESET_CONFIG);
  });

  // 【補足】既定設定の items が、すでに正規の優先順で書かれていることを保証する
  // （逆順にしてから並べ替えた結果と一致するか）。定義を編集したときの並び崩れを防ぐ。
  it('keeps default preset items in priority order', () => {
    expect(DEFAULT_STATUS_LINE_PRESET_CONFIG.items).toEqual(
      orderStatusLinePresetItems(
        [...DEFAULT_STATUS_LINE_PRESET_CONFIG.items].reverse(),
      ),
    );
  });

  // 【補足】orderStatusLinePresetItems は unknown[] を受け取り、文字列以外（42, null）や
  // 未知の ID を捨て、重複を除いて正規順に並べる。
  it('orders preset items directly', () => {
    expect(orderStatusLinePresetItems([])).toEqual([]);
    expect(orderStatusLinePresetItems(['bogus'])).toEqual([]);
    expect(orderStatusLinePresetItems([42, null])).toEqual([]);
    expect(
      orderStatusLinePresetItems([
        'run-state',
        'model',
        'git-branch',
        'model',
        'context-remaining',
      ]),
    ).toEqual(['git-branch', 'model', 'context-remaining', 'run-state']);
  });

  // 【補足】reasoning（思考/推論モード）の表示: false なら「reasoning off」、effort 指定があれば
  // その強度（high 等）を付け、effort が無い・未設定ならモデル名だけにする。
  it('formats model reasoning directly', () => {
    expect(formatModelWithReasoning('qwen3-code-plus', false)).toBe(
      'qwen3-code-plus reasoning off',
    );
    expect(
      formatModelWithReasoning('qwen3-code-plus', { effort: 'high' }),
    ).toBe('qwen3-code-plus high');
    expect(
      formatModelWithReasoning('qwen3-code-plus', { effort: undefined }),
    ).toBe('qwen3-code-plus');
    expect(formatModelWithReasoning('qwen3-code-plus', undefined)).toBe(
      'qwen3-code-plus',
    );
  });

  // 【補足】'model' 項目の表示ラベルが 'model-only'（推論表示なしのモデル名）であることを確認する。
  // /statusline ダイアログで 'model-with-reasoning' と区別するためのラベル。
  it('labels the plain model preset as model-only', () => {
    expect(
      STATUS_LINE_PRESET_ITEMS.find((item) => item.id === 'model')?.label,
    ).toBe('model-only');
  });

  // 【補足】実際の描画: 指定した順序（run-state が先頭）に関わらず、正規順で ' · ' 区切りの
  // 1 行になることを確認する。PR 番号はブランチ名 'feature/pr-4087-...' から推定され、
  // コンテキスト残量は 1 - 250/1000 = 75%、branch-changes は追加 +12 / 削除 -3 行。
  it('renders available preset items in priority order', () => {
    const data = buildStatusLinePresetData({
      sessionId: 'session-123',
      version: '1.2.3',
      modelDisplayName: 'qwen3-code-plus',
      currentDir: '/repo/project',
      branch: 'feature/pr-4087-statusline',
      contextWindowSize: 1000,
      currentUsage: 250,
      totalInputTokens: 1200,
      totalOutputTokens: 340,
      totalLinesAdded: 12,
      totalLinesRemoved: 3,
      streamingState: StreamingState.Idle,
    });

    expect(
      buildStatusLinePresetLines(
        {
          type: 'preset',
          items: [
            'run-state',
            'model',
            'branch-changes',
            'pull-request-number',
            'current-dir',
            'context-remaining',
          ],
        },
        data,
      ),
    ).toEqual([
      'qwen3-code-plus · Context 75% left · /repo/project · #4087 · +12 -3 · Ready',
    ]);
  });

  // 【補足】パラメータ化テスト（JUnit の @ParameterizedTest 相当）。ディレクトリ名などに
  // 改行文字（LF/CR/VT/FF に加え、Unicode の NEL/LS/PS も）が含まれていても、ステータスラインが
  // 複数行に崩れないよう空白 1 つに置き換える。一方、通常の空白やタブ（水平方向の空白）は
  // そのまま残すことを確認する。
  it.each([
    ['LF', '\n', ' '],
    ['CR', '\r', ' '],
    ['VT', '\v', ' '],
    ['FF', '\f', ' '],
    ['NEL', '\u0085', ' '],
    ['LS', '\u2028', ' '],
    ['PS', '\u2029', ' '],
    ['horizontal whitespace', '  \t', '  \t'],
  ])('normalizes only line breaks: %s', (_name, input, expected) => {
    const data = buildStatusLinePresetData({
      sessionId: 'session-123',
      version: '1.2.3',
      modelDisplayName: 'qwen3-code-plus',
      currentDir: `/repo/pro${input}ject`,
      branch: undefined,
      contextWindowSize: 1000,
      currentUsage: 250,
      totalInputTokens: 1200,
      totalOutputTokens: 340,
      totalLinesAdded: 12,
      totalLinesRemoved: 3,
      streamingState: StreamingState.Idle,
    });

    expect(
      buildStatusLinePresetLines(
        { type: 'preset', items: ['current-dir'] },
        data,
      ),
    ).toEqual([`/repo/pro${expected}ject`]);
  });

  // 【補足】全項目を有効にしたときの出力をまとめて固定するスナップショット的なテスト。
  // 各項目の表示形式（'\u279c' は ➜ 記号、1.2k 等の短縮表記など）が意図せず変わったら検出できる。
  it('renders every preset item with representative data', () => {
    const data = buildStatusLinePresetData({
      sessionId: 'session-123',
      version: '1.2.3',
      modelDisplayName: 'qwen3-code-plus',
      reasoning: { effort: 'high' },
      currentDir: '/repo/project',
      branch: 'feature/pr-4087-statusline',
      contextWindowSize: 1000,
      currentUsage: 250,
      totalInputTokens: 1200,
      totalOutputTokens: 340,
      totalLinesAdded: 12,
      totalLinesRemoved: 3,
      streamingState: StreamingState.Idle,
    });

    expect(
      buildStatusLinePresetLines(
        {
          type: 'preset',
          items: [...STATUS_LINE_PRESET_ITEM_IDS],
        },
        data,
      ),
    ).toEqual([
      '\u279c project · git:(feature/pr-4087-statusline) · qwen3-code-plus high · qwen3-code-plus · Context 75% left · 1.2k total in · 340 total out · /repo/project · #4087 · +12 -3 · 1.0k Context 25% used · Ready · v1.2.3 · 1.0k window · 250 used · session-123',
    ]);
  });

  // 【補足】'model' と 'model-with-reasoning' を同時に選んだ場合は両方表示される
  // （正規順では model-with-reasoning が先）。
  it('renders model and model-with-reasoning together', () => {
    const data = buildStatusLinePresetData({
      sessionId: 'session-123',
      version: '1.2.3',
      modelDisplayName: 'qwen3-code-plus',
      reasoning: { effort: 'high' },
      currentDir: '/repo/project',
      branch: undefined,
      contextWindowSize: 0,
      currentUsage: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalLinesAdded: 0,
      totalLinesRemoved: 0,
      streamingState: StreamingState.Idle,
    });

    expect(
      buildStatusLinePresetLines(
        {
          type: 'preset',
          items: ['model', 'model-with-reasoning'],
        },
        data,
      ),
    ).toEqual(['qwen3-code-plus high · qwen3-code-plus']);
  });

  // 【補足】reasoning: false（推論を明示的に無効化）なら 'reasoning off' と表示する。
  it('shows when reasoning is disabled', () => {
    const data = buildStatusLinePresetData({
      sessionId: 'session-123',
      version: '1.2.3',
      modelDisplayName: 'qwen3-code-plus',
      reasoning: false,
      currentDir: '/repo/project',
      branch: undefined,
      contextWindowSize: 0,
      currentUsage: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalLinesAdded: 0,
      totalLinesRemoved: 0,
      streamingState: StreamingState.Idle,
    });

    expect(
      buildStatusLinePresetLines(
        {
          type: 'preset',
          items: ['model-with-reasoning'],
        },
        data,
      ),
    ).toEqual(['qwen3-code-plus reasoning off']);
  });

  // 【補足】reasoning が未設定ならモデル名だけを表示する。
  it('falls back to the model name when reasoning is unset', () => {
    const data = buildStatusLinePresetData({
      sessionId: 'session-123',
      version: '1.2.3',
      modelDisplayName: 'qwen3-code-plus',
      currentDir: '/repo/project',
      branch: undefined,
      contextWindowSize: 0,
      currentUsage: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalLinesAdded: 0,
      totalLinesRemoved: 0,
      streamingState: StreamingState.Idle,
    });

    expect(
      buildStatusLinePresetLines(
        {
          type: 'preset',
          items: ['model-with-reasoning'],
        },
        data,
      ),
    ).toEqual(['qwen3-code-plus']);
  });

  // 【補足】モデル表示名の先頭に付く '[ModelStudio Standard] ' のようなプロバイダー名を
  // 取り除き、ステータスラインを短く保つことを確認する。
  it('strips provider prefix from model display name', () => {
    const data = buildStatusLinePresetData({
      sessionId: 'session-123',
      version: '1.2.3',
      modelDisplayName: '[ModelStudio Standard] glm-5.2',
      currentDir: '/repo/project',
      branch: undefined,
      contextWindowSize: 0,
      currentUsage: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalLinesAdded: 0,
      totalLinesRemoved: 0,
      streamingState: StreamingState.Idle,
    });

    expect(
      buildStatusLinePresetLines(
        {
          type: 'preset',
          items: ['model', 'model-with-reasoning'],
        },
        data,
      ),
    ).toEqual(['glm-5.2 · glm-5.2']);
  });

  // 【補足】PR 番号が明示的に渡された場合（pullRequestNumber）は、ブランチ名からの推定
  // （'feature/pr-1' → 1）よりそちらを優先する。
  it('renders an explicit pull request number before branch-name inference', () => {
    const data = buildStatusLinePresetData({
      sessionId: 'session-123',
      version: '1.2.3',
      modelDisplayName: 'qwen3-code-plus',
      currentDir: '/repo/project',
      branch: 'feature/pr-1',
      pullRequestNumber: '4087',
      contextWindowSize: 1000,
      currentUsage: 250,
      totalInputTokens: 1200,
      totalOutputTokens: 340,
      totalLinesAdded: 0,
      totalLinesRemoved: 0,
      streamingState: StreamingState.Idle,
    });

    expect(
      buildStatusLinePresetLines(
        {
          type: 'preset',
          items: ['pull-request-number'],
        },
        data,
      ),
    ).toEqual(['#4087']);
  });

  // 【補足】セッション中に複数モデルを使った場合、モデルごとの入力（prompt）/出力（candidates）
  // トークン数を合計する。candidates は Gemini API 由来の「生成された応答」の呼び名。
  it('aggregates model token counts', () => {
    expect(
      aggregateModelTokens({
        models: {
          qwen: { tokens: { prompt: 100, candidates: 20 } },
          coder: { tokens: { prompt: 300, candidates: 40 } },
        },
      }),
    ).toEqual({ totalInputTokens: 400, totalOutputTokens: 60 });
  });

  // 【補足】トークン数を短く表示する（NaN は 0、1000 以上は k、100 万以上は m）。
  // 2_400_000 の `_` は数値リテラルの桁区切り（Java と同じ書き方）。
  it('formats token counts compactly', () => {
    expect(formatTokenCount(Number.NaN)).toBe('0');
    expect(formatTokenCount(999)).toBe('999');
    expect(formatTokenCount(1200)).toBe('1.2k');
    expect(formatTokenCount(2_400_000)).toBe('2.4m');
  });

  // 【補足】ストリーミング状態（待機中 / 応答生成中 / ツール実行の確認待ち）を短いラベルに変換する。
  it('labels run states', () => {
    expect(getRunStateLabel(StreamingState.Idle)).toBe('Ready');
    expect(getRunStateLabel(StreamingState.Responding)).toBe('Working');
    expect(getRunStateLabel(StreamingState.WaitingForConfirmation)).toBe(
      'Confirm',
    );
  });

  // 【補足】ブランチ名の 'pr-<番号>' や 'pull-request_<番号>' といったパターンから PR 番号を
  // 推定する。該当しない場合やブランチ不明（undefined）なら undefined を返す。
  it('infers pull request numbers from branch names', () => {
    expect(inferPullRequestNumber('feature/pr-4087-statusline')).toBe('4087');
    expect(inferPullRequestNumber('dragon/pull-request_99')).toBe('99');
    expect(inferPullRequestNumber('main')).toBeUndefined();
    expect(inferPullRequestNumber(undefined)).toBeUndefined();
  });
});
