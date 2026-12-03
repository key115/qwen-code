/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { docsCommand } from './docsCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { MessageType } from '../types.js';

// 【補足】このファイルの役割: スラッシュコマンド `/docs`（docsCommand.ts）の単体テスト。
// `/docs` はドキュメント URL をブラウザで開くコマンド。実際にブラウザを起動しないよう、
// コアの openBrowserSecurely() をモックに差し替え、環境（通常 / サンドボックス / 非対話モード / 起動失敗）
// ごとに「表示されるメッセージ」と「ブラウザを開こうとしたか」を検証する。
// vi.hoisted() は vi.mock() より先に評価される値を作るための仕組み。vi.mock() はファイル先頭へ
// 巻き上げ（hoist）られるため、通常の const をモック工場関数から参照すると未初期化エラーになる。
const mockOpenBrowserSecurely = vi.hoisted(() => vi.fn());

// 【補足】コアパッケージ全体を本物（importOriginal）で読み込みつつ、openBrowserSecurely だけをモックに置き換える
// （部分モック。Java の Mockito の spy に近い使い方）。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    openBrowserSecurely: mockOpenBrowserSecurely,
  };
});

describe('docsCommand', () => {
  let mockContext: CommandContext;
  beforeEach(() => {
    // Create a fresh mock context before each test
    // 日本語: 各テストの前に新しいモックコンテキストを作る
    // 【補足】ブラウザ起動モックの呼び出し履歴を消し、既定では成功（undefined で resolve）するようにする。
    mockContext = createMockCommandContext();
    mockOpenBrowserSecurely.mockClear();
    mockOpenBrowserSecurely.mockResolvedValue(undefined);
  });

  afterEach(() => {
    // Restore any stubbed environment variables
    // 日本語: テスト中に差し替えた環境変数（vi.stubEnv）を元に戻す
    vi.unstubAllEnvs();
  });

  // 【補足】モデルの応答ストリーミング中でも実行できる（canRunDuringStreaming）ことを確認する。
  // URL を開くだけで会話状態に影響しないため、実行中でも許可している。
  it('opts in to running during streaming', () => {
    expect(docsCommand.canRunDuringStreaming).toBe(true);
  });

  // 【補足】通常環境（SANDBOX 環境変数なし）では「ブラウザで開きます」の info メッセージを履歴に追加し、
  // openBrowserSecurely() を URL 付きで呼ぶことを確認する。
  // `if (!docsCommand.action) throw` は action が省略可能プロパティのため、型を絞り込む（narrowing）目的の記述。
  it("should add an info message and call 'open' in a non-sandbox environment", async () => {
    if (!docsCommand.action) {
      throw new Error('docsCommand must have an action.');
    }

    const docsUrl = 'https://qwenlm.github.io/qwen-code-docs/en';

    await docsCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: `Opening documentation in your browser: ${docsUrl}`,
      },
      expect.any(Number),
    );

    expect(mockOpenBrowserSecurely).toHaveBeenCalledWith(docsUrl);
  });

  // 【補足】サンドボックス（コンテナ）内ではホストのブラウザを開けないため、URL を表示するだけで
  // ブラウザ起動は行わないことを確認する。
  it('should only add an info message in a sandbox environment', async () => {
    if (!docsCommand.action) {
      throw new Error('docsCommand must have an action.');
    }

    // Simulate a sandbox environment
    // 日本語: サンドボックス環境を模擬する（vi.stubEnv で環境変数 SANDBOX を一時的に設定）
    vi.stubEnv('SANDBOX', 'gemini-sandbox');
    const docsUrl = 'https://qwenlm.github.io/qwen-code-docs/en';

    await docsCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: `Please open the following URL in your browser to view the documentation:\n${docsUrl}`,
      },
      expect.any(Number),
    );

    // Ensure 'open' was not called in the sandbox
    // 日本語: サンドボックス内では 'open'（ブラウザ起動）が呼ばれていないことを確認
    expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
  });

  // 【補足】macOS の sandbox-exec（Seatbelt）はコンテナではなくホスト上で動くサンドボックスなので、
  // 例外的にブラウザを開ける。そのため通常環境と同じ挙動になることを確認する。
  it("should not open browser for 'sandbox-exec'", async () => {
    if (!docsCommand.action) {
      throw new Error('docsCommand must have an action.');
    }

    // Simulate the specific 'sandbox-exec' environment
    // 日本語: 特定の 'sandbox-exec' 環境を模擬する
    vi.stubEnv('SANDBOX', 'sandbox-exec');
    const docsUrl = 'https://qwenlm.github.io/qwen-code-docs/en';

    await docsCommand.action(mockContext, '');

    // The logic should fall through to the 'else' block
    // 日本語: 処理は 'else' ブロック（通常環境と同じ分岐）に流れるはず
    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: `Opening documentation in your browser: ${docsUrl}`,
      },
      expect.any(Number),
    );

    // Browser launch should be called in this specific sandbox case.
    // 日本語: この特定のサンドボックスの場合はブラウザ起動が呼ばれるはず
    expect(mockOpenBrowserSecurely).toHaveBeenCalledWith(docsUrl);
  });

  // 【補足】openBrowserSecurely() が想定外に失敗（reject）した場合でも、コマンドは例外を投げず、
  // URL を含むエラーメッセージを表示してユーザーが手動で開けるようにすることを確認する。
  it('should show the docs URL when browser opening throws unexpectedly', async () => {
    if (!docsCommand.action) {
      throw new Error('docsCommand must have an action.');
    }

    const docsUrl = 'https://qwenlm.github.io/qwen-code-docs/en';
    mockOpenBrowserSecurely.mockRejectedValueOnce(new Error('bad url'));

    await docsCommand.action(mockContext, '');

    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: MessageType.ERROR,
        text: `Failed to open browser. View documentation at ${docsUrl}`,
      },
      expect.any(Number),
    );
  });

  // 【補足】非対話モード（`qwen -p ...` のようなヘッドレス実行）の検証。画面（ui.addItem）もブラウザも使わず、
  // URL を含む message を戻り値として返す（呼び出し側がそれを出力する）ことを確認する。
  describe('non-interactive mode', () => {
    it('should return docs URL without opening browser', async () => {
      if (!docsCommand.action) throw new Error('Command has no action');

      const nonInteractiveContext = createMockCommandContext({
        executionMode: 'non_interactive',
      });

      const result = await docsCommand.action(nonInteractiveContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: expect.stringContaining('qwenlm.github.io'),
      });
      expect(mockOpenBrowserSecurely).not.toHaveBeenCalled();
      expect(nonInteractiveContext.ui.addItem).not.toHaveBeenCalled();
    });
  });
});
