/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ToolGroupMessage（複数ツール呼び出しをまとめて表示する Ink コンポーネント）が、
// 設定 `ui.showToolCallArgs`（ツール呼び出しの引数を画面に表示する）を ON にしても
// 端末の高さ（availableTerminalHeight）を超えて描画しないことを検証する回帰テスト。
// 姉妹ファイル ToolGroupMessage.test.tsx は ToolMessage をモックするため実際の行数が測れず、
// このファイルでは本物の ToolMessage（ToolMessage.tsx）を使って描画結果の行数を数える。
// 関連: ToolGroupMessage.tsx の staticHeight / countOneLineToolCalls による高さ配分、
// ToolMessage.tsx の TOOL_ARGS_INLINE_MAX_LINES（引数行の最大行数、現在 2）。

import { render } from 'ink-testing-library';
import { describe, it, expect } from 'vitest';
import type React from 'react';
import { ToolGroupMessage } from './ToolGroupMessage.js';
import type { IndividualToolCallDisplay } from '../../types.js';
import { StreamingState, ToolCallStatus } from '../../types.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { ConfigContext } from '../../contexts/ConfigContext.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import { StreamingContext } from '../../contexts/StreamingContext.js';
import type { LoadedSettings } from '../../../config/settings.js';

/**
 * The `ui.showToolCallArgs` args row renders through the REAL ToolMessage here
 * — the sibling `ToolGroupMessage.test.tsx` mocks that component away, so it
 * cannot see how tall the row actually draws.
 *
 * `ToolGroupMessage` budgets height as
 * `availableTerminalHeight - staticHeight - countOneLineToolCalls`, hands the
 * remainder to the result renderers only, and counts a tool with no
 * `resultDisplay` as exactly one line. The args row is outside both, so while
 * its only bound was 1000 *characters* a single pending batch drew far past the
 * viewport (six calls measured ~72 rows into a 20-row frame). Once the live,
 * non-`<Static>` frame exceeds the terminal height, ink's
 * `shouldClearTerminalForFrame` wipes scrollback on every repaint (#5798).
 *
 * 日本語
 * `ui.showToolCallArgs` の引数行は、ここでは本物の ToolMessage を通して描画される
 * — 隣の `ToolGroupMessage.test.tsx` はこのコンポーネントをモックで置き換えているため、
 * 引数行が実際に何行の高さで描かれるかを確認できない。
 *
 * `ToolGroupMessage` は高さを
 * `availableTerminalHeight - staticHeight - countOneLineToolCalls` として見積もり、
 * その残りを結果レンダラー（result renderer）だけに割り当て、`resultDisplay` を持たない
 * ツールはちょうど 1 行と数える。引数行はそのどちらにも含まれないため、引数行の上限が
 * 1000 *文字* だけだった頃は、実行待ちの 1 バッチが画面（viewport）を大きくはみ出していた
 * （6 件の呼び出しで、20 行のフレームに対し約 72 行と計測された）。ライブ描画される
 * （`<Static>` でない）フレームが端末の高さを超えると、ink の
 * `shouldClearTerminalForFrame` が再描画のたびにスクロールバック（scrollback）を消してしまう（#5798）。
 *
 * 【補足】Ink は「確定済み出力（<Static>）」と「毎回描き直すライブ領域」を分けて描画する。
 * ライブ領域が端末より高くなると画面全体のクリアが走り、ユーザーが遡って読んでいた
 * 過去ログが消えるという実害が出る。そのため「行数が端末高さ以内」であることが重要な契約になる。
 */
describe('ToolGroupMessage height budget under ui.showToolCallArgs', () => {
  // 【補足】小さめの端末（20 行 × 幅 100 列）を想定し、はみ出しを検出しやすくしている。
  const AVAILABLE_TERMINAL_HEIGHT = 20;
  const CONTENT_WIDTH = 100;

  // 【補足】ToolMessage が参照する Config のメソッドだけを持つ最小モック。
  // `as unknown as Config` は TypeScript の型を強制変換する書き方で、Java のキャストと違い
  // 実行時チェックは行われない（テスト用に必要なメソッドだけ用意する目的）。
  const mockConfig = {
    getShouldUseNodePtyShell: () => false,
  } as unknown as Config;

  // 【補足】設定 showToolCallArgs の ON/OFF を切り替えて描画するヘルパー。
  // ToolGroupMessage/ToolMessage は React Context（Settings/Config/Streaming）から値を読むため、
  // 各 Provider で包んでから ink-testing-library の render() に渡す。
  // StreamingState.Responding は「モデルが応答中」の状態で、実行中ツールの表示条件を再現する。
  const renderWithArgsSetting = (
    component: React.ReactElement,
    showToolCallArgs: boolean,
  ) =>
    render(
      <SettingsContext.Provider
        value={{ merged: { ui: { showToolCallArgs } } } as LoadedSettings}
      >
        <ConfigContext.Provider value={mockConfig}>
          <StreamingContext.Provider value={StreamingState.Responding}>
            {component}
          </StreamingContext.Provider>
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );

  // Six executing edits, each with an args payload far past the character cap
  // — the shape the reviewer's probe used.
  // 実行中（Executing）の Edit を 6 件。それぞれの引数ペイロードは文字数上限を大きく超える
  // — レビュアーが検証（probe）に使ったのと同じ形のデータ。
  // 【補足】resultDisplay: undefined なので各ツールは「結果なし＝1 行」と数えられ、
  // 引数行だけが高さ配分の外で増える、という問題の起きる条件を再現している。
  const pendingBatch: IndividualToolCallDisplay[] = Array.from(
    { length: 6 },
    (_unused, i) => ({
      callId: `edit-${i}`,
      name: 'Edit',
      description: `file${i}.ts`,
      resultDisplay: undefined,
      status: ToolCallStatus.Executing,
      confirmationDetails: undefined,
      renderOutputAsMarkdown: false,
      args: {
        file_path: `file${i}.ts`,
        old_string: 'a'.repeat(2000),
        new_string: 'b'.repeat(2000),
      },
    }),
  );

  // 【補足】描画結果（文字列）を改行で分割し、端末上で占める行数を数える。
  const frameLines = (frame: string) => frame.split('\n').length;

  // 【補足】設定 ON でも、実行待ちバッチ全体の描画行数が端末の高さ（20 行）以内に収まることを検証。
  it('keeps a pending batch inside the terminal height with the setting on', () => {
    const { lastFrame } = renderWithArgsSetting(
      <ToolGroupMessage
        groupId={1}
        toolCalls={pendingBatch}
        contentWidth={CONTENT_WIDTH}
        isFocused={true}
        isPending={true}
        availableTerminalHeight={AVAILABLE_TERMINAL_HEIGHT}
      />,
      true,
    );
    const frame = lastFrame() ?? '';

    // The rows are actually there — this is a bound, not a regression to the
    // compact view. If the args row were dropped the next assertion would pass
    // vacuously.
    // 引数行が実際に描画されていることを先に確認する — これは高さの上限の検証であり、
    // コンパクト表示への退行ではない。もし引数行が消えていたら、次のアサーションは
    // 中身のないまま（vacuously）通ってしまう。
    // 【補足】'chars (ctrl+o)' は、引数が切り詰められたときに出る「全 N 文字（ctrl+o で展開）」系の案内表示。
    expect(frame).toContain('old_string');
    expect(frame).toContain('chars (ctrl+o)');
    // Each tool costs its header plus at most TOOL_ARGS_INLINE_MAX_LINES rows.
    // 各ツールが使うのは、ヘッダー行と最大 TOOL_ARGS_INLINE_MAX_LINES 行の引数行だけ。
    expect(frameLines(frame)).toBeLessThanOrEqual(AVAILABLE_TERMINAL_HEIGHT);
  });

  // 【補足】同じバッチを設定 OFF / ON で描画し、増えた行数が「引数行の上限 × ツール数」以下であることを検証。
  // ペイロードの長さ（2000 文字）に比例して伸びていないこと＝行数上限が効いていることを確かめる。
  it('is not taller than the same batch with the setting off, by more than the args rows', () => {
    const { lastFrame: offFrame } = renderWithArgsSetting(
      <ToolGroupMessage
        groupId={1}
        toolCalls={pendingBatch}
        contentWidth={CONTENT_WIDTH}
        isFocused={true}
        isPending={true}
        availableTerminalHeight={AVAILABLE_TERMINAL_HEIGHT}
      />,
      false,
    );
    const { lastFrame: onFrame } = renderWithArgsSetting(
      <ToolGroupMessage
        groupId={1}
        toolCalls={pendingBatch}
        contentWidth={CONTENT_WIDTH}
        isFocused={true}
        isPending={true}
        availableTerminalHeight={AVAILABLE_TERMINAL_HEIGHT}
      />,
      true,
    );

    const off = frameLines(offFrame() ?? '');
    const on = frameLines(onFrame() ?? '');
    // 2 rows per call, no more: the growth is bounded by the line cap rather
    // than by how long the payload happens to be.
    // 1 呼び出しあたり 2 行まで。増加量はペイロードの長さではなく、行数の上限で抑えられている。
    expect(on - off).toBeLessThanOrEqual(2 * pendingBatch.length);
  });
});
