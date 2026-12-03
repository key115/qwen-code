/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'ink-testing-library';
import type { Config } from '@qwen-code/qwen-code-core';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { MermaidDiagram } from './MermaidDiagram.js';
import { TerminalOutputProvider } from '../contexts/TerminalOutputContext.js';
import { renderMermaidImageAsync } from './mermaidImageRenderer.js';

// 【補足】このファイルの役割: MermaidDiagram.tsx（Markdown 中の ```mermaid コードブロックを表示する
// Ink コンポーネント）の単体テスト。表示は 2 段構え:
//   1. まずテキストのワイヤーフレーム（例: 'Mermaid flowchart (TD)'）を即座に描画する
//   2. 非同期の renderMermaidImageAsync() で画像化に成功すれば、Kitty グラフィックスプロトコル等の
//      エスケープシーケンスを TerminalOutputProvider 経由の「生出力（raw output）」で端末に書き込む
// 画像レンダラーは重く環境依存なので vi.mock で差し替え、各テストで戻り値（成功/不可/reject）を指定する。
// 検証点: ツール実行サンドボックス中は画像化しない、iTerm2 方式の遅延出力はしない、
// 生成途中（isPending）では開始しない、高さ変更で再描画する、失敗時は理由を表示して代替表示を続ける。
vi.mock('./mermaidImageRenderer.js', async () => {
  const actual = await vi.importActual<
    typeof import('./mermaidImageRenderer.js')
  >('./mermaidImageRenderer.js');
  return {
    ...actual,
    renderMermaidImageAsync: vi.fn(),
  };
});

const mockedRenderMermaidImageAsync = vi.mocked(renderMermaidImageAsync);

describe('MermaidDiagram', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】Config.getShellExecutionSandbox() がサンドボックス設定を返す（ツール実行サンドボックスが有効な）
  // 場合は、外部プロセスを使う画像レンダラーを起動せずワイヤーフレームだけを表示する。
  it('renders only the wireframe in a tool sandbox', () => {
    const config = {
      getShellExecutionSandbox: () => ({ network: 'closed' }),
    } as unknown as Config;
    const { lastFrame } = render(
      <ConfigContext.Provider value={config}>
        <MermaidDiagram
          source={'flowchart TD\nA[Start] --> B[End]'}
          sourceCopyCommand="/copy mermaid 1"
          contentWidth={80}
          isPending={false}
        />
      </ConfigContext.Provider>,
    );
    expect(lastFrame()).toContain('Mermaid flowchart (TD)');
    expect(mockedRenderMermaidImageAsync).not.toHaveBeenCalled();
  });

  // 【補足】ワイヤーフレームは同期的に表示され、画像（Kitty プロトコルのシーケンス）は非同期処理の完了後に
  // writeRaw（Ink を通さず端末へ直接書く関数）で出力されることを確認する。
  // Ink の Text に制御シーケンスを混ぜるとレイアウト計算が壊れるため、生出力の経路を使う。
  it('renders the wireframe immediately and writes Kitty images through raw output', async () => {
    const writeRaw = vi.fn();
    mockedRenderMermaidImageAsync.mockResolvedValueOnce({
      kind: 'terminal-image',
      title: 'Mermaid diagram image (kitty)',
      sequence: '\x1b_Gpayload\x1b\\',
      rows: 2,
      protocol: 'kitty',
      placeholder: {
        color: '#00002a',
        imageId: 42,
        lines: ['placeholder'],
      },
    });

    const { lastFrame } = render(
      <TerminalOutputProvider value={writeRaw}>
        <MermaidDiagram
          source={'flowchart TD\nA[Start] --> B[End]'}
          sourceCopyCommand="/copy mermaid 1"
          contentWidth={80}
          isPending={false}
          availableTerminalHeight={20}
        />
      </TerminalOutputProvider>,
    );

    expect(lastFrame()).toContain('Mermaid flowchart (TD)');
    await vi.waitFor(() => {
      expect(writeRaw).toHaveBeenCalledWith('\x1b_Gpayload\x1b\\');
    });
  });

  // 【補足】iTerm2 方式の画像は、TUI が後から（遅延して）書き込むとカーソル位置とずれて画面を崩すため、
  // レンダラーが呼ばれても writeRaw には書き込まないことを確認する。
  // 【推測】Kitty はプレースホルダー文字で位置を確保できるが、iTerm2 方式にはその仕組みが無いため。
  it('does not emit delayed iTerm2 image sequences from the TUI', async () => {
    const writeRaw = vi.fn();
    mockedRenderMermaidImageAsync.mockResolvedValueOnce({
      kind: 'terminal-image',
      title: 'Mermaid diagram image (iterm2)',
      sequence: '\x1b]1337;File=inline=1:payload\x07',
      rows: 3,
      protocol: 'iterm2',
    });

    render(
      <TerminalOutputProvider value={writeRaw}>
        <MermaidDiagram
          source={'flowchart TD\nA[Start] --> B[End]'}
          sourceCopyCommand="/copy mermaid 1"
          contentWidth={80}
          isPending={false}
          availableTerminalHeight={20}
        />
      </TerminalOutputProvider>,
    );

    await vi.waitFor(() => {
      expect(mockedRenderMermaidImageAsync).toHaveBeenCalled();
    });
    expect(writeRaw).not.toHaveBeenCalled();
  });

  // 【補足】isPending=true は LLM の応答ストリーミング中でソースがまだ書きかけの状態。
  // 不完全な図を何度も画像化しないよう、確定するまで画像レンダリングを始めない。
  it('does not start image rendering while the Mermaid block is pending', () => {
    render(
      <MermaidDiagram
        source={'flowchart TD\nA[Start] --> B[End]'}
        sourceCopyCommand="/copy mermaid 1"
        contentWidth={80}
        isPending={true}
      />,
    );

    expect(mockedRenderMermaidImageAsync).not.toHaveBeenCalled();
  });

  // 【補足】幅が同じでも利用可能な端末の高さ（availableTerminalHeight）が変われば、
  // 画像サイズを合わせ直すためにレンダリングをやり直し、新しい高さ 8 で呼ばれることを確認する。
  it('restarts image rendering for height-only resizes', async () => {
    mockedRenderMermaidImageAsync.mockResolvedValue({
      kind: 'unavailable',
      reason: 'disabled',
      showReason: false,
    });

    const { rerender } = render(
      <MermaidDiagram
        source={'flowchart TD\nA[Start] --> B[End]'}
        sourceCopyCommand="/copy mermaid 1"
        contentWidth={80}
        isPending={false}
        availableTerminalHeight={20}
      />,
    );

    await vi.waitFor(() => {
      expect(mockedRenderMermaidImageAsync).toHaveBeenCalledTimes(1);
    });

    rerender(
      <MermaidDiagram
        source={'flowchart TD\nA[Start] --> B[End]'}
        sourceCopyCommand="/copy mermaid 1"
        contentWidth={80}
        isPending={false}
        availableTerminalHeight={8}
      />,
    );

    await vi.waitFor(() => {
      expect(mockedRenderMermaidImageAsync).toHaveBeenCalledTimes(2);
    });
    expect(mockedRenderMermaidImageAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({
        availableTerminalHeight: 8,
      }),
    );
  });

  // 【補足】非同期の画像レンダリングが例外（reject）になっても、ワイヤーフレーム表示は残し、
  // 失敗理由（'Image rendering unavailable: ...'）を表示することを確認する。未処理の reject で UI が落ちないため。
  it('shows the wireframe fallback when async image rendering rejects', async () => {
    mockedRenderMermaidImageAsync.mockRejectedValueOnce(
      new Error('renderer exploded'),
    );

    const { lastFrame } = render(
      <MermaidDiagram
        source={'flowchart TD\nA[Start] --> B[End]'}
        sourceCopyCommand="/copy mermaid 1"
        contentWidth={80}
        isPending={false}
        availableTerminalHeight={20}
      />,
    );

    expect(lastFrame()).toContain('Mermaid flowchart (TD)');
    await vi.waitFor(() => {
      expect(lastFrame()).toContain(
        'Image rendering unavailable: renderer exploded',
      );
    });
  });
});
