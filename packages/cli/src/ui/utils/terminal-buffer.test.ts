/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getSettingsSchema } from '../../config/settingsSchema.js';
import {
  isInteractiveTerminal,
  shouldUseVirtualViewport,
} from './terminal-buffer.js';

// 【補足】このファイルの役割: ./terminal-buffer.ts の 2 関数のテスト。
// - shouldUseVirtualViewport(useTerminalBuffer, screenReader, terminalInteractive):
//   仮想ビューポート（画面全体を再描画するターミナルバッファ方式）を使うかの判定。
//   ui/startInteractiveUI.tsx や ui/AppContainer.tsx から呼ばれ、描画方式の切り替えに影響する。
// - isInteractiveTerminal(stdoutIsTTY, env): TTY・CI・TERM=dumb から対話端末かを判定。
// 引数で TTY 状態と環境変数を注入できるので、process をモックせずに純粋関数としてテストしている。

describe('shouldUseVirtualViewport', () => {
  // 【補足】設定が未指定（undefined）のときの既定値が settingsSchema の default と一致することを確認。
  // 実装側はフォールバック値をハードコードしているため、スキーマとずれたら検知する狙い。
  it('defaults to virtual viewport when the setting is unset', () => {
    expect(shouldUseVirtualViewport(undefined, false, true)).toBe(
      getSettingsSchema().ui.properties.useTerminalBuffer.default,
    );
  });

  it('respects explicit terminal buffer settings', () => {
    expect(shouldUseVirtualViewport(true, false, true)).toBe(true);
    expect(shouldUseVirtualViewport(false, false, true)).toBe(false);
  });

  // 【補足】スクリーンリーダー有効時は設定に関係なく仮想ビューポートを使わない（読み上げ互換性のため）。
  it('keeps screen-reader mode off the virtual viewport path', () => {
    expect(shouldUseVirtualViewport(undefined, true, true)).toBe(false);
    expect(shouldUseVirtualViewport(true, true, true)).toBe(false);
    expect(shouldUseVirtualViewport(false, true, true)).toBe(false);
  });

  // 【補足】非対話（パイプ出力など）では従来の追記型（append-only）出力を使うことを確認。
  it('keeps non-interactive output on the legacy append-only path', () => {
    expect(shouldUseVirtualViewport(undefined, false, false)).toBe(false);
    expect(shouldUseVirtualViewport(true, false, false)).toBe(false);
  });
});

describe('isInteractiveTerminal', () => {
  it('requires a TTY stdout outside CI', () => {
    expect(isInteractiveTerminal(true, {})).toBe(true);
    expect(isInteractiveTerminal(false, {})).toBe(false);
    expect(isInteractiveTerminal(undefined, {})).toBe(false);
  });

  // 【補足】TERM=dumb（カーソル制御不可の端末）は大文字小文字を問わず非対話扱い。
  it('keeps dumb terminals on the append-only path', () => {
    expect(isInteractiveTerminal(true, { TERM: 'dumb' })).toBe(false);
    expect(isInteractiveTerminal(true, { TERM: 'DUMB' })).toBe(false);
  });

  // 【補足】CI / CONTINUOUS_INTEGRATION / CI_* が「有効な値」なら非対話扱い。
  // 空文字・'0'・'false'（大文字小文字無視）は「CI 無効」と解釈し、対話扱いのままになることを網羅的に確認。
  it('treats CI sessions as non-interactive unless CI is explicitly disabled', () => {
    expect(isInteractiveTerminal(true, { CI: 'true' })).toBe(false);
    expect(
      isInteractiveTerminal(true, { CONTINUOUS_INTEGRATION: 'true' }),
    ).toBe(false);
    expect(isInteractiveTerminal(true, { CI_NAME: 'buildkite' })).toBe(false);
    expect(isInteractiveTerminal(true, { CI: '' })).toBe(true);
    expect(isInteractiveTerminal(true, { CI: '0' })).toBe(true);
    expect(isInteractiveTerminal(true, { CI: 'false' })).toBe(true);
    expect(isInteractiveTerminal(true, { CI: 'False' })).toBe(true);
    expect(isInteractiveTerminal(true, { CONTINUOUS_INTEGRATION: '' })).toBe(
      true,
    );
    expect(isInteractiveTerminal(true, { CONTINUOUS_INTEGRATION: '0' })).toBe(
      true,
    );
    expect(
      isInteractiveTerminal(true, { CONTINUOUS_INTEGRATION: 'false' }),
    ).toBe(true);
    expect(
      isInteractiveTerminal(true, { CONTINUOUS_INTEGRATION: 'FALSE' }),
    ).toBe(true);
    expect(isInteractiveTerminal(true, { CI_NAME: '' })).toBe(true);
    expect(isInteractiveTerminal(true, { CI_NAME: '0' })).toBe(true);
    expect(isInteractiveTerminal(true, { CI_NAME: 'false' })).toBe(true);
    expect(isInteractiveTerminal(true, { CI_NAME: 'False' })).toBe(true);
  });
});
