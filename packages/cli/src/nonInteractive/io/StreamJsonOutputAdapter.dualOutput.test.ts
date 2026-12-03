/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: StreamJsonOutputAdapter のうち「デュアル出力（dual output）」用の拡張だけを検証する単体テスト。
// デュアル出力とは、対話型 TUI を表示しながら同じセッションのイベントを stream-json 形式で別の出力先
// （--json-fd の fd や --json-file のファイル）にも書き出す機能で、本体は packages/cli/src/dualOutput/DualOutputBridge.ts。
// ここでは (1) 出力先ストリームの差し替え、(2) ツール承認用の control_request / control_response の JSON 形が
// 外部の読み手（SDK や IDE 連携）と約束した形のままであることを固定する。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { LlmEventType } from '@qwen-code/qwen-code-core';
import { StreamJsonOutputAdapter } from './StreamJsonOutputAdapter.js';

/**
 * Tests covering the dual-output extensions to StreamJsonOutputAdapter:
 *   - injected outputStream (used by DualOutputBridge to redirect output
 *     to fd / file instead of stdout);
 *   - emitPermissionRequest / emitControlResponse, which carry tool
 *     approval events over the same channel.
 *
 * Kept in a separate file from StreamJsonOutputAdapter.test.ts so new
 * assertions do not force a relint of the pre-existing file.
 *
 * 日本語
 * StreamJsonOutputAdapter のデュアル出力向け拡張を対象とするテスト:
 *   - 出力ストリームの注入（DualOutputBridge が stdout ではなく fd / ファイルに出力を向けるために使う）
 *   - emitPermissionRequest / emitControlResponse（ツール承認イベントを同じチャネルで運ぶ）
 *
 * 既存の StreamJsonOutputAdapter.test.ts とファイルを分けているのは、新しいアサーションの追加で
 * 既存ファイル全体の lint やり直しが必要にならないようにするため。
 */

// 【補足】アダプターが Config から使うのはセッション ID とモデル名だけなので、その 2 メソッドだけを持つ
// 最小のモックを作り、`as unknown as Config` で型を合わせている（Java の Mockito で必要なメソッドだけ stub するのに近い）。
function createMockConfig(): Config {
  return {
    getSessionId: vi.fn().mockReturnValue('test-session-id'),
    getModel: vi.fn().mockReturnValue('test-model'),
  } as unknown as Config;
}

describe('StreamJsonOutputAdapter — dual-output extensions', () => {
  let mockConfig: Config;
  // 【補足】stdoutWriteSpy は process.stdout.write の spy。mockImplementation で実際の端末出力を抑止しつつ、
  // 何が書かれたかを mock.calls から取り出して JSON として検証する。
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let stdoutWriteSpy: any;

  beforeEach(() => {
    mockConfig = createMockConfig();
    stdoutWriteSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
  });

  // 【補足】コンストラクタ第 3 引数で出力ストリームを渡した場合の動作を検証する。
  describe('custom outputStream injection', () => {
    // 【補足】注入したストリームにだけ書き込まれ、stdout には一切書かれないことを確認する。
    // デュアル出力では stdout は TUI 描画に使われているため、JSON が混ざると画面が壊れる。
    // 最後の行が assistant メッセージ（finalizeAssistantMessage の出力）であることも確認する。
    it('writes to the injected stream instead of stdout', () => {
      const writes: string[] = [];
      const customStream = {
        write(chunk: string): boolean {
          writes.push(chunk);
          return true;
        },
      } as unknown as NodeJS.WritableStream;

      const adapter = new StreamJsonOutputAdapter(
        mockConfig,
        false,
        customStream,
      );
      adapter.startAssistantMessage();
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'sidecar',
      });
      adapter.finalizeAssistantMessage();

      expect(writes.length).toBeGreaterThan(0);
      expect(stdoutWriteSpy).not.toHaveBeenCalled();

      const lastParsed = JSON.parse(writes[writes.length - 1]);
      expect(lastParsed.type).toBe('assistant');
    });
  });

  // 【補足】ツール実行の承認要求（control_request, subtype: can_use_tool）と、その応答（control_response）の
  // JSON 形を検証する。外部クライアントはこの形に依存して承認 UI を出すので、フィールド名・既定値の変化は互換性破壊になる。
  describe('emitPermissionRequest / emitControlResponse', () => {
    // 【補足】引数（request_id、ツール名、tool_use_id、入力、ブロックされたパス）がそのまま request に載り、
    // 提案（permission_suggestions）を渡さなければ null になることを確認する。
    // stdoutWriteSpy.mockClear() は、コンストラクタ等による過去の呼び出し記録を消して 1 回分だけを見るため。
    it('emits a control_request with subtype can_use_tool', () => {
      const adapter = new StreamJsonOutputAdapter(mockConfig, false);
      stdoutWriteSpy.mockClear();

      adapter.emitPermissionRequest(
        'req-1',
        'run_shell_command',
        'tool-use-1',
        { command: 'ls' },
        '/etc/passwd',
      );

      expect(stdoutWriteSpy).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(stdoutWriteSpy.mock.calls[0][0] as string);
      expect(parsed).toEqual({
        type: 'control_request',
        request_id: 'req-1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'run_shell_command',
          tool_use_id: 'tool-use-1',
          input: { command: 'ls' },
          permission_suggestions: null,
          blocked_path: '/etc/passwd',
        },
      });
    });

    // 【補足】呼び出し側が渡した承認の提案（例: 「1 回限りの承認が必要」という警告付きの allow）が、
    // 加工されずにそのまま permission_suggestions に出力されることを確認する。
    it('emits supplied warning-aware permission suggestions', () => {
      const adapter = new StreamJsonOutputAdapter(mockConfig, false);
      stdoutWriteSpy.mockClear();
      const suggestions = [
        {
          type: 'allow' as const,
          label: 'Allow Command',
          description: 'Exact one-off approval required',
        },
      ];

      adapter.emitPermissionRequest(
        'req-warning',
        'run_shell_command',
        'tool-warning',
        { command: "python -c 'print(1)'" },
        null,
        suggestions,
      );

      const parsed = JSON.parse(stdoutWriteSpy.mock.calls[0][0] as string);
      expect(parsed.request.permission_suggestions).toEqual(suggestions);
    });

    // 【補足】承認結果を control_response（subtype: success、response.allowed）として出力することを確認する。
    it('emits a control_response with the supplied request_id and allowed flag', () => {
      const adapter = new StreamJsonOutputAdapter(mockConfig, false);
      stdoutWriteSpy.mockClear();

      adapter.emitControlResponse('req-1', true);

      expect(stdoutWriteSpy).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(stdoutWriteSpy.mock.calls[0][0] as string);
      expect(parsed).toEqual({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-1',
          response: { allowed: true },
        },
      });
    });

    // 【補足】blocked_path を省略すると undefined ではなく null が出ることを確認する（JSON では undefined のキーは消えるため、
    // 読み手が「キーがある前提」で処理できるよう null に正規化している）。
    it('defaults blocked_path to null when omitted', () => {
      const adapter = new StreamJsonOutputAdapter(mockConfig, false);
      stdoutWriteSpy.mockClear();

      adapter.emitPermissionRequest('req-2', 'read_file', 'tool-use-2', {
        path: 'README.md',
      });

      const parsed = JSON.parse(stdoutWriteSpy.mock.calls[0][0] as string);
      expect(parsed.request.blocked_path).toBeNull();
    });

    // 【補足】未知の request_id などで処理できない場合、subtype: error と error メッセージ付きの control_response になることを確認する。
    it('emitControlError produces a control_response with subtype error', () => {
      const adapter = new StreamJsonOutputAdapter(mockConfig, false);
      stdoutWriteSpy.mockClear();

      adapter.emitControlError('req-x', 'unknown request_id');

      expect(stdoutWriteSpy).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(stdoutWriteSpy.mock.calls[0][0] as string);
      expect(parsed).toEqual({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: 'req-x',
          error: 'unknown request_id',
        },
      });
    });
  });
});
