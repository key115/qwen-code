/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末内に画像を表示するコンポーネント（TerminalImage.tsx）のテスト。
// 画像は Kitty グラフィックスプロトコル（エスケープシーケンスで画像データを端末に送る方式）か、
// chafa コマンドによる ANSI 文字アート（kind: 'ansi'）で描画され、どちらも使えなければ理由付きの代替テキストを出す。
// 実際の変換処理（../utils/terminal-image-renderer.ts）はモックし、TerminalImage 側の判断
// （サンドボックス時の無効化、ワークスペース外パスの拒否、Kitty データの二重送信防止、スクリーンリーダー対応）を検証する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { Static, useIsScreenReaderEnabled } from 'ink';
import type { Config } from '@qwen-code/qwen-code-core';
import { ConfigContext } from '../contexts/ConfigContext.js';
import { TerminalOutputProvider } from '../contexts/TerminalOutputContext.js';
import {
  prepareInlineTerminalImage,
  renderTerminalImage,
  type TerminalImageRenderResult,
} from '../utils/terminal-image-renderer.js';
import { TerminalImage } from './TerminalImage.js';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る仕組み。vi.mock は import より前に
// 巻き上げ（hoist）られるため、通常の const をファクトリ内で参照すると未初期化エラーになる。
// writtenKeys は「端末へ送信済みの Kitty 画像キー」を記録する偽のキャッシュ（wasKittyImageWritten/markKittyImageWritten の代役）。
const { writtenKeys } = vi.hoisted(() => ({ writtenKeys: new Set<string>() }));

vi.mock('../utils/terminal-image-renderer.js', () => ({
  prepareInlineTerminalImage: vi.fn(),
  renderTerminalImage: vi.fn(),
  wasKittyImageWritten: vi.fn((key: string) => writtenKeys.has(key)),
  markKittyImageWritten: vi.fn((key: string) => {
    writtenKeys.add(key);
  }),
}));

// 【補足】ink の useIsScreenReaderEnabled だけをモックし、テストごとにスクリーンリーダー有無を切り替えられるようにする。
vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  return {
    ...actual,
    useIsScreenReaderEnabled: vi.fn(() => false),
  };
});

const mockedRenderTerminalImage = vi.mocked(renderTerminalImage);
const mockedPrepareInlineTerminalImage = vi.mocked(prepareInlineTerminalImage);

// 【補足】画像パスがワークスペース内かどうかの判定結果だけを返す Config スタブ。
// `as unknown as Config` は、形が合わないオブジェクトを強制的に Config 型として扱う二段キャスト。
function configWithWorkspaceResult(isWithinWorkspace: boolean): Config {
  return {
    getWorkspaceContext: () => ({
      isPathWithinWorkspace: () => isWithinWorkspace,
    }),
  } as unknown as Config;
}

// 【補足】履歴に保存されるファイル参照型の画像アイテム（ツール結果などから生成される）。
const IMAGE = {
  type: 'terminal_image' as const,
  filePath: '/workspace/chart.png',
  mimeType: 'image/png' as const,
};

// 【補足】base64 データを直接持つインライン画像（例: MCP ツールが返した画像）。
const INLINE_IMAGE = {
  data: 'iVBORw0KGgo=',
  mimeType: 'image/png',
};

// 【補足】Kitty プロトコルでの描画結果。sequence が端末へそのまま書き込む生のエスケープシーケンス、
// placeholder は Ink 側のレイアウト上に確保する代替文字（Unicode プレースホルダ）の情報。
const KITTY_RESULT: TerminalImageRenderResult = {
  kind: 'kitty',
  key: 'kitty-payload',
  sequence: '\x1b_Gpayload\x1b\\',
  placeholder: {
    color: '#00002a',
    imageId: 42,
    lines: ['placeholder'],
  },
};

// 【補足】renderTerminalImage の戻り値を 1 回だけ result に固定し、Ink の <Static>（一度描画したら再描画しない領域）内で
// TerminalImage を描画するヘルパー。writeRaw は Ink を介さず端末へ生のバイト列を書き込む関数の差し替え口。
function renderImage(
  result: TerminalImageRenderResult,
  writeRaw: (...args: unknown[]) => void = vi.fn(),
) {
  mockedRenderTerminalImage.mockReturnValueOnce(result);
  return render(
    <TerminalOutputProvider value={writeRaw}>
      <Static items={[IMAGE]}>
        {(item) => (
          <TerminalImage
            data={item}
            config={configWithWorkspaceResult(true)}
            contentWidth={80}
            availableTerminalHeight={20}
          />
        )}
      </Static>
    </TerminalOutputProvider>,
  );
}

describe('TerminalImage', () => {
  // 【補足】送信済みキャッシュ・モック呼び出し履歴・スクリーンリーダー設定をテストごとに初期化する。
  beforeEach(() => {
    writtenKeys.clear();
    vi.clearAllMocks();
    vi.mocked(useIsScreenReaderEnabled).mockReturnValue(false);
  });

  // 【補足】ツール用サンドボックス（シェル実行のネットワークが閉じた環境）内では、ファイル画像もインライン画像も
  // 変換ヘルパーを一切呼ばず、「サンドボックスではプレビュー不可」とだけ表示することを確認。
  it('does not invoke file or inline image helpers in a tool sandbox', () => {
    const config = {
      getShellExecutionSandbox: () => ({ network: 'closed' }),
    } as unknown as Config;
    const { lastFrame } = render(
      <ConfigContext.Provider value={config}>
        <TerminalImage data={IMAGE} config={config} contentWidth={80} />
        <TerminalImage image={INLINE_IMAGE} contentWidth={80} />
      </ConfigContext.Provider>,
    );
    expect(lastFrame()).toContain('Image preview unavailable in tool sandbox');
    expect(mockedRenderTerminalImage).not.toHaveBeenCalled();
    expect(mockedPrepareInlineTerminalImage).not.toHaveBeenCalled();
  });

  // 【補足】Kitty 形式の結果なら、エスケープシーケンスを writeRaw で端末に書き込み、画面にはプレースホルダを描画することを確認。
  // 書き込みは useEffect 内で非同期に行われるので vi.waitFor で待つ。
  it('writes trusted Kitty data and renders its placeholder', async () => {
    const writeRaw = vi.fn();
    const { lastFrame } = renderImage(KITTY_RESULT, writeRaw);

    await vi.waitFor(() => {
      expect(writeRaw).toHaveBeenCalledWith('\x1b_Gpayload\x1b\\');
    });
    expect(lastFrame()).toContain('placeholder');
  });

  // 【補足】chafa が生成した ANSI 文字アートの行がそのまま表示されることを確認。
  it('renders chafa ansi output', () => {
    const { lastFrame } = renderImage({ kind: 'ansi', lines: ['▀▀', '▄▄'] });

    expect(lastFrame()).toContain('▀▀');
    expect(lastFrame()).toContain('▄▄');
  });

  // 【補足】描画手段が無いときは、理由（chafa 未インストール）とファイル名を含む読みやすい代替表示になることを確認。
  it('shows a readable fallback when no renderer is available', () => {
    const { lastFrame } = renderImage({
      kind: 'unavailable',
      reason: 'chafa is not installed',
    });

    expect(lastFrame()).toContain('chafa is not installed');
    expect(lastFrame()).toContain('chart.png');
  });

  // 【補足】セッション復元などで履歴から読み戻した画像パスがワークスペース外を指す場合、読み込みを拒否することを確認。
  // 任意のファイルを勝手に読み出して表示しないためのセキュリティ上のガード。
  it('refuses restored paths outside the current workspace', () => {
    const { lastFrame } = render(
      <TerminalImage
        data={{
          type: 'terminal_image',
          filePath: '/outside/chart.png',
          mimeType: 'image/png',
        }}
        config={configWithWorkspaceResult(false)}
        contentWidth={80}
      />,
    );

    expect(lastFrame()).toContain('outside the current workspace');
    expect(mockedRenderTerminalImage).not.toHaveBeenCalled();
  });

  // 【補足】再描画で送信用 effect が再実行されても（ここでは writeRaw 関数を差し替えて rerender）、
  // 同じ Kitty シーケンスを 2 回送らないことを確認。大きな画像データの重複送信は端末を遅くするため。
  it('does not re-emit the Kitty sequence when the emit effect re-runs', async () => {
    mockedRenderTerminalImage.mockReturnValue(KITTY_RESULT);

    const renderWith = (writer: (...args: unknown[]) => void) => (
      <TerminalOutputProvider value={writer}>
        <TerminalImage
          data={IMAGE}
          config={configWithWorkspaceResult(true)}
          contentWidth={80}
          availableTerminalHeight={20}
        />
      </TerminalOutputProvider>
    );

    const firstWriteRaw = vi.fn();
    const { rerender } = render(renderWith(firstWriteRaw));

    await vi.waitFor(() => {
      expect(firstWriteRaw).toHaveBeenCalledWith('\x1b_Gpayload\x1b\\');
    });
    expect(firstWriteRaw).toHaveBeenCalledTimes(1);

    const secondWriteRaw = vi.fn();
    rerender(renderWith(secondWriteRaw));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(secondWriteRaw).not.toHaveBeenCalled();
    expect(firstWriteRaw).toHaveBeenCalledTimes(1);
  });

  // 【補足】一度アンマウントして新しくマウントし直しても、端末がすでに保持している画像データは再送しないことを確認。
  // writtenKeys（送信済みキー）がコンポーネントの外で保持されているので、マウントをまたいで重複送信を防げる。
  it('does not re-transmit the Kitty payload when the image remounts', async () => {
    mockedRenderTerminalImage.mockReturnValue(KITTY_RESULT);

    const renderWith = (writer: (...args: unknown[]) => void) => (
      <TerminalOutputProvider value={writer}>
        <TerminalImage
          data={IMAGE}
          config={configWithWorkspaceResult(true)}
          contentWidth={80}
          availableTerminalHeight={20}
        />
      </TerminalOutputProvider>
    );

    const firstWriteRaw = vi.fn();
    const first = render(renderWith(firstWriteRaw));
    await vi.waitFor(() => {
      expect(firstWriteRaw).toHaveBeenCalledWith('\x1b_Gpayload\x1b\\');
    });
    first.unmount();

    // A fresh mount (live row -> Static row, or a resize) previously
    // re-transmitted the whole payload even though the terminal still holds it.
    //
    // 日本語
    // 新しいマウント（ライブ表示の行から Static 行への移動や、端末サイズ変更による再マウント）の際、
    // 以前は端末がまだ画像を保持しているにもかかわらずペイロード全体を再送してしまっていた（その回帰防止）。
    const secondWriteRaw = vi.fn();
    const second = render(renderWith(secondWriteRaw));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(secondWriteRaw).not.toHaveBeenCalled();
    second.unmount();
  });

  // 【補足】インライン画像も prepareInlineTerminalImage 経由で共通の描画処理に乗り、Kitty シーケンスの送信と
  // プレースホルダ表示が行われ、disabled: false で呼ばれることを確認。
  it('renders inline image data through the shared renderer', async () => {
    const writeRaw = vi.fn();
    mockedPrepareInlineTerminalImage.mockReturnValue({
      fallbackText: '[image: 1x1 png]',
      result: KITTY_RESULT,
    });

    const { lastFrame } = render(
      <TerminalOutputProvider value={writeRaw}>
        <TerminalImage image={INLINE_IMAGE} contentWidth={80} />
      </TerminalOutputProvider>,
    );

    await vi.waitFor(() => {
      expect(writeRaw).toHaveBeenCalledWith(KITTY_RESULT.sequence);
    });
    expect(lastFrame()).toContain('placeholder');
    expect(mockedPrepareInlineTerminalImage).toHaveBeenCalledWith(
      expect.objectContaining({
        data: INLINE_IMAGE.data,
        mimeType: INLINE_IMAGE.mimeType,
        disabled: false,
      }),
    );
  });

  // 【補足】インライン画像を描画できないとき、代替テキスト（[image: 1x1 png]）と理由の両方を表示することを確認。
  it('explains why an inline image renderer is unavailable', () => {
    mockedPrepareInlineTerminalImage.mockReturnValue({
      fallbackText: '[image: 1x1 png]',
      result: {
        kind: 'unavailable',
        reason: 'chafa is not installed',
      },
    });

    const { lastFrame } = render(
      <TerminalImage image={INLINE_IMAGE} contentWidth={80} />,
    );

    expect(lastFrame()).toContain('[image: 1x1 png]');
    expect(lastFrame()).toContain('chafa is not installed');
  });

  // 【補足】スクリーンリーダー有効時は画像描画を無効化（disabled: true）し、毎回同じ内容になる代替テキストを表示することを確認。
  // 読み上げソフトにとって画像のエスケープシーケンスや文字アートは意味を持たないため。
  it('uses the deterministic inline placeholder for screen readers', () => {
    vi.mocked(useIsScreenReaderEnabled).mockReturnValue(true);
    mockedPrepareInlineTerminalImage.mockReturnValue({
      fallbackText: '[image: 1x1 png]',
      result: null,
    });

    const { lastFrame } = render(
      <TerminalImage image={INLINE_IMAGE} contentWidth={80} />,
    );

    expect(lastFrame()).toContain('[image: 1x1 png]');
    expect(mockedPrepareInlineTerminalImage).toHaveBeenCalledWith(
      expect.objectContaining({ disabled: true }),
    );
  });
});
