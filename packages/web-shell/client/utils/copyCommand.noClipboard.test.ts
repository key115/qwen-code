// @vitest-environment jsdom
/**
 * Regression tests for issue #9485: pages served over plain HTTP from a
 * non-loopback host are not secure contexts, so `navigator.clipboard` is
 * undefined and every copy entry point failed. The default writer must fall
 * back to the legacy `document.execCommand('copy')` path.
 *
 * 日本語
 * issue #9485 の回帰テスト: ループバック以外のホストから素の HTTP で配信されたページは
 * 安全なコンテキスト（secure context）ではないため `navigator.clipboard` が undefined になり、
 * すべてのコピー機能が失敗していた。既定の書き込み処理は旧来の
 * `document.execCommand('copy')` 方式にフォールバックしなければならない。
 *
 * 【補足】このファイルの役割: utils/copyCommand.ts の copyFromLastAssistantMessage()（/copy コマンドの本体）を、
 * Clipboard API がない環境で通しで検証する。copyCommand.test.ts とファイルを分けているのは、
 * navigator.clipboard をグローバルに undefined へ差し替えるため、他のテストと環境を共有させないため【推測】。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../adapters/types';
import { copyFromLastAssistantMessage } from './copyCommand';

// 【補足】テスト用の assistant（AI の回答）メッセージを作るヘルパー。
function assistant(content: string): Message {
  return {
    id: `assistant-${content.length}`,
    role: 'assistant',
    content,
  };
}

describe('copyFromLastAssistantMessage without the async Clipboard API (issue #9485)', () => {
  let restoreClipboard: () => void;
  let execCommandMock: ReturnType<typeof vi.fn>;
  let originalExecCommand: Document['execCommand'] | undefined;
  let copiedValue: string | null = null;

  // 【補足】各テストの前に (1) navigator.clipboard を undefined にして非 secure context を再現し、
  // (2) 元のプロパティ記述子を退避して afterEach で戻せるようにし、
  // (3) document.execCommand をモックに差し替える。
  beforeEach(() => {
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    restoreClipboard = () => {
      if (descriptor) {
        Object.defineProperty(navigator, 'clipboard', descriptor);
      }
    };
    originalExecCommand = document.execCommand;
    execCommandMock = vi.fn().mockImplementation((command: string) => {
      // Capture the fallback textarea's value so the test pins text
      // fidelity, not just that execCommand ran.
      // （訳）フォールバック用 textarea の値を記録し、execCommand が実行されたことだけでなく
      // コピーされた文字列が正確であることもテストで固定する。
      if (command === 'copy') {
        copiedValue = document.querySelector('textarea')?.value ?? null;
      }
      return true;
    });
    document.execCommand = execCommandMock;
  });

  afterEach(() => {
    restoreClipboard();
    document.execCommand = originalExecCommand!;
    copiedValue = null;
  });

  it('falls back to a legacy execCommand copy for /copy', async () => {
    const result = await copyFromLastAssistantMessage(
      [assistant('hello fallback')],
      '',
    );

    expect(execCommandMock).toHaveBeenCalledWith('copy');
    expect(copiedValue).toBe('hello fallback');
    expect(result).toEqual({
      status: 'info',
      message: 'Last output copied to the clipboard',
    });
  });

  // 【補足】execCommand も false（失敗）を返す場合、例外ではなく status: 'error' の結果を返すことを確認する。
  it('reports an error when no clipboard mechanism is available', async () => {
    execCommandMock.mockReturnValue(false);

    const result = await copyFromLastAssistantMessage(
      [assistant('hello fallback')],
      '',
    );

    expect(result.status).toBe('error');
    expect(result.message).toContain('Failed to copy to the clipboard.');
  });
});
