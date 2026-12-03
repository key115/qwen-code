/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: settings.json が壊れていた（JSON として読めない等）ときに起動時に出す
// SettingsCorruptedDialog（packages/cli/src/ui/components/SettingsCorruptedDialog.tsx）のテスト。
// 選択肢は「終了して復元する（Exit and restore）」と「続行する（Continue with ...）」の 2 つで、
// 矢印キーでの選択移動、Enter / Esc / Ctrl+C の各操作で正しいコールバックが呼ばれるかを検証する。
// ここでは本物の KeypressProvider を使い、stdin.write() で実際の端末入力バイト列を流し込んでいる
// （useKeypress をモックする他のテストより、キー解析まで含めた結合寄りのテスト）。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from 'ink-testing-library';
import { SettingsCorruptedDialog } from './SettingsCorruptedDialog.js';
import { KeypressProvider } from '../contexts/KeypressContext.js';

// 【補足】指定ミリ秒だけ待つヘルパー。キー入力の解析や React の再描画は非同期に行われるため。
const wait = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

// 【補足】lastFrame() は描画前だと undefined を返し得るので、その場合は例外にして string に絞り込む。
// `text == null` は null と undefined の両方を判定する（TypeScript/JS でよく使う書き方）。
const lastFrameText = (lastFrame: () => string | undefined): string => {
  const text = lastFrame();
  if (text == null) {
    throw new Error('lastFrame returned undefined');
  }
  return text;
};

// 【補足】predicate（中で expect を呼ぶ関数）が例外を投げなくなるまで interval ごとに再試行し、
// timeout を超えたら最後の失敗をそのまま投げるポーリング用ヘルパー
// （@testing-library の waitFor と同様の考え方）。描画タイミングのばらつきでテストが不安定に
// なる（flaky）のを防ぐ。
const waitFor = async (
  predicate: () => void,
  options: { timeout?: number; interval?: number } = {},
) => {
  const { timeout = 1000, interval = 10 } = options;
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeout) {
    try {
      predicate();
      return;
    } catch (e) {
      lastError = e;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  if (lastError) {
    throw lastError;
  }
  throw new Error('waitFor timed out');
};

// 【補足】端末が送るキーの生バイト列。'\u001B[A' は ESC [ A（上矢印の ANSI エスケープシーケンス）。
// TypeScript の enum は Java の enum と違い、ここでは単なる文字列定数の集まりとして使っている。
enum TerminalKeys {
  ENTER = '\u000D',
  UP_ARROW = '\u001B[A',
  DOWN_ARROW = '\u001B[B',
  ESCAPE = '\u001B',
}

describe('SettingsCorruptedDialog', () => {
  // 【補足】破損した設定ファイルを退避した先のパス（テスト用のダミー値）。
  const mockCorruptedPath = '/home/user/.qwen/settings.json.corrupted';
  const mockOnExit = vi.fn();
  const mockOnContinue = vi.fn();

  beforeEach(() => {
    mockOnExit.mockClear();
    mockOnContinue.mockClear();
  });

  // 【補足】破損ファイルから一部設定を復元できた場合（wasRecovered=true）は
  // 「復元した設定で続行」というラベルになることを検証する。
  it('should show recovered settings label when wasRecovered=true', async () => {
    const { lastFrame, unmount } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <SettingsCorruptedDialog
          corruptedPath={mockCorruptedPath}
          wasRecovered={true}
          onExit={mockOnExit}
          onContinue={mockOnContinue}
        />
      </KeypressProvider>,
    );

    await wait();
    await waitFor(() => {
      expect(lastFrame()).toContain('Continue with recovered settings (esc)');
    });
    unmount();
  });

  // 【補足】復元できなかった場合（wasRecovered=false）は「空の設定で続行」というラベルになる。
  it('should show empty settings label when wasRecovered=false', async () => {
    const { lastFrame, unmount } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <SettingsCorruptedDialog
          corruptedPath={mockCorruptedPath}
          wasRecovered={false}
          onExit={mockOnExit}
          onContinue={mockOnContinue}
        />
      </KeypressProvider>,
    );

    await wait();
    await waitFor(() => {
      expect(lastFrame()).toContain('Continue with empty settings (esc)');
    });
    unmount();
  });

  // 【補足】選択カーソル（'>'）が上下キーで移動することを検証する。初期選択は安全側の EXIT。
  it('should move selection with up/down arrows', async () => {
    const { stdin, lastFrame, unmount } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <SettingsCorruptedDialog
          corruptedPath={mockCorruptedPath}
          wasRecovered={false}
          onExit={mockOnExit}
          onContinue={mockOnContinue}
        />
      </KeypressProvider>,
    );

    // Initially EXIT is selected — the line containing "Exit and restore"
    // must have '>' in it
    // 初期状態では EXIT が選択されている — "Exit and restore" を含む行に
    // '>' が含まれていなければならない
    await wait();
    await waitFor(() => {
      const lines = lastFrameText(lastFrame).split('\n');
      const exitLine = lines.find((l) => l.includes('Exit and restore'));
      expect(exitLine).toBeTruthy();
      expect(exitLine).toContain('>');
    });

    // Press down — CONTINUE line gets '>'
    // 下キーを押す — CONTINUE の行に '>' が付く
    stdin.write(TerminalKeys.DOWN_ARROW as string);
    await wait();
    await waitFor(() => {
      const lines = lastFrameText(lastFrame).split('\n');
      const continueLine = lines.find((l) => l.includes('Continue with'));
      expect(continueLine).toBeTruthy();
      expect(continueLine).toContain('>');
    });

    // Press up — EXIT line gets '>' back
    // 上キーを押す — EXIT の行に '>' が戻る
    stdin.write(TerminalKeys.UP_ARROW as string);
    await wait();
    await waitFor(() => {
      const lines = lastFrameText(lastFrame).split('\n');
      const exitLine = lines.find((l) => l.includes('Exit and restore'));
      expect(exitLine).toBeTruthy();
      expect(exitLine).toContain('>');
    });

    unmount();
  });

  // 【補足】初期選択（EXIT）のまま Enter で onExit だけが呼ばれることを検証する。
  it('should call onExit when pressing Enter on EXIT option', async () => {
    const { stdin, unmount } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <SettingsCorruptedDialog
          corruptedPath={mockCorruptedPath}
          wasRecovered={false}
          onExit={mockOnExit}
          onContinue={mockOnContinue}
        />
      </KeypressProvider>,
    );

    await wait();
    stdin.write(TerminalKeys.ENTER as string);
    await wait();
    await waitFor(() => {
      expect(mockOnExit).toHaveBeenCalled();
      expect(mockOnContinue).not.toHaveBeenCalled();
    });

    unmount();
  });

  // 【補足】下キーで CONTINUE に移動してから Enter で onContinue だけが呼ばれることを検証する。
  it('should call onContinue when pressing Enter on CONTINUE option', async () => {
    const { stdin, lastFrame, unmount } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <SettingsCorruptedDialog
          corruptedPath={mockCorruptedPath}
          wasRecovered={false}
          onExit={mockOnExit}
          onContinue={mockOnContinue}
        />
      </KeypressProvider>,
    );

    await wait();
    stdin.write(TerminalKeys.DOWN_ARROW as string);
    await wait();
    await waitFor(() => {
      const lines = lastFrameText(lastFrame).split('\n');
      const continueLine = lines.find((l) => l.includes('Continue with'));
      expect(continueLine).toBeTruthy();
      expect(continueLine).toContain('>');
    });
    await wait();
    stdin.write(TerminalKeys.ENTER as string);
    await wait();
    await waitFor(() => {
      expect(mockOnContinue).toHaveBeenCalled();
      expect(mockOnExit).not.toHaveBeenCalled();
    });

    unmount();
  });

  // 【補足】Esc はラベルの「(esc)」どおり「続行」のショートカットであることを検証する。
  it('should call onContinue when pressing escape', async () => {
    const { stdin, unmount } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <SettingsCorruptedDialog
          corruptedPath={mockCorruptedPath}
          wasRecovered={false}
          onExit={mockOnExit}
          onContinue={mockOnContinue}
        />
      </KeypressProvider>,
    );

    await wait();
    stdin.write(TerminalKeys.ESCAPE as string);
    await wait();
    await waitFor(() => {
      expect(mockOnContinue).toHaveBeenCalled();
      expect(mockOnExit).not.toHaveBeenCalled();
    });

    unmount();
  });

  // 【補足】Ctrl+C（生バイト '\x03'）は終了扱いで onExit が呼ばれることを検証する。
  it('should call onExit when pressing Ctrl+C', async () => {
    const { stdin, unmount } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <SettingsCorruptedDialog
          corruptedPath={mockCorruptedPath}
          wasRecovered={false}
          onExit={mockOnExit}
          onContinue={mockOnContinue}
        />
      </KeypressProvider>,
    );

    await wait();
    stdin.write('\x03');
    await wait();
    await waitFor(() => {
      expect(mockOnExit).toHaveBeenCalled();
      expect(mockOnContinue).not.toHaveBeenCalled();
    });

    unmount();
  });

  // 【補足】ユーザーが手で直せるよう、退避した破損ファイルのパスが表示されることを検証する。
  it('should display the corrupted file path', async () => {
    const { lastFrame, unmount } = render(
      <KeypressProvider kittyProtocolEnabled={false}>
        <SettingsCorruptedDialog
          corruptedPath={mockCorruptedPath}
          wasRecovered={false}
          onExit={mockOnExit}
          onContinue={mockOnContinue}
        />
      </KeypressProvider>,
    );

    await wait();
    await waitFor(() => {
      expect(lastFrame()).toContain(mockCorruptedPath);
    });
    unmount();
  });
});
