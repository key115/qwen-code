/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { TestRig } from '../test-helper.js';

// 【補足】このファイルの役割:
// 標準入力のパイプ入力と `--prompt-interactive`（対話モードで最初のプロンプトを渡すフラグ）を
// 同時に使ったとき、CLI がクラッシュせず「パイプ入力時はこのフラグを使えない」という分かりやすい
// エラーで終了することを確認する。
// パイプ入力時は stdin が端末（TTY）ではないため、対話モード用の setRawMode が存在せず、
// 対策前は「setRawMode is not a function」で異常終了していた【推測】。その回帰を防ぐテスト。
// rig.run()（../test-helper.ts）は CLI を非対話で実行し、終了コードが 0 以外なら例外を投げる。

describe('mixed input crash prevention', () => {
  // 【補足】3 種類の入力（stdin・フラグ・位置引数）を混ぜても、終了コード 1 と明確なエラーメッセージで
  // 終わり、致命的エラーにならないこと、そしてモデルへの API リクエストが一度も送られないことを確認する。
  it('should not crash when using mixed prompt inputs', async () => {
    const rig = new TestRig();
    await rig.setup('should not crash when using mixed prompt inputs');

    // Test: echo "say '1'." | gemini --prompt-interactive="say '2'." say '3'.
    // 検証するのは次のコマンドに相当する呼び出し: echo "say '1'." | gemini --prompt-interactive="say '2'." say '3'.
    const stdinContent = "say '1'.";

    try {
      await rig.run(
        { stdin: stdinContent },
        '--prompt-interactive',
        "say '2'.",
        "say '3'.",
      );
      throw new Error('Expected the command to fail, but it succeeded');
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(Error);
      const err = error as Error;

      expect(err.message).toContain('Process exited with code 1');
      expect(err.message).toContain(
        '--prompt-interactive flag cannot be used when input is piped',
      );
      expect(err.message).not.toContain('setRawMode is not a function');
      expect(err.message).not.toContain('unexpected critical error');
    }

    // 【補足】テレメトリーログに api_request イベントが無い＝入力チェックの段階で止まり、LLM を呼んでいない。
    const lastRequest = rig.readLastApiRequest();
    expect(lastRequest).toBeNull();
  });

  // 【補足】位置引数なしの最小構成でも、同じ分かりやすいエラーメッセージになることを確認する。
  it('should provide clear error message for mixed input', async () => {
    const rig = new TestRig();
    await rig.setup('should provide clear error message for mixed input');

    try {
      await rig.run(
        { stdin: 'test input' },
        '--prompt-interactive',
        'test prompt',
      );
      throw new Error('Expected the command to fail, but it succeeded');
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(Error);
      const err = error as Error;

      expect(err.message).toContain(
        '--prompt-interactive flag cannot be used when input is piped',
      );
    }
  });
});
