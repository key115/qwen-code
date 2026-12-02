/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ToolCallEmitter（./tool-call-emitter.ts）の単体テスト。
// ToolCallEmitter はツール呼び出しのライフサイクル（準備中 preparing → 開始 → 結果/エラー、
// 進捗、ライフサイクルメタデータ）を ACP の `tool_call` / `tool_call_update` フレームに変換して送る。
// ライブ実行（Session.ts の runTool 経路）、履歴リプレイ（history-replayer.ts）、
// サブエージェント追跡（SubAgentTracker.ts）の 3 経路すべてがこのクラスを共有する。
// テストでは ctx.sendUpdate をモックし、ツールレジストリ（ToolRegistry）も最小限のモックにして、
// (1) フレームの形、(2) TodoWrite ツールの特別扱い（tool_call ではなく plan を送る）、
// (3) 出自（provenance: builtin / mcp / subagent）の判定、(4) ツール種別（kind）の変換、
// (5) 端末制御文字の無害化（sanitize）などを確認する。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ToolCallEmitter } from './tool-call-emitter.js';
import type {
  SessionContext,
  SessionEmitterContext,
  SubagentMeta,
} from '../types.js';
import type {
  AgentResultDisplay,
  Config,
  ToolRegistry,
  AnyDeclarativeTool,
  AnyToolInvocation,
} from '@qwen-code/qwen-code-core';
import { Kind, ToolNames } from '@qwen-code/qwen-code-core';
import type { Part } from '@google/genai';

// Helper to create mock message parts for tests
// テスト用のメッセージパーツ（Part[]）を作るヘルパー。
// 【補足】Part は @google/genai の型で、ツール結果は functionResponse パーツとしてモデルへ返される。
// emitResult はこのパーツから ACP の content（表示用テキスト）を組み立てる。
const createMockMessage = (text?: string): Part[] =>
  text
    ? [{ functionResponse: { name: 'test', response: { output: text } } }]
    : [];

describe('ToolCallEmitter', () => {
  let mockContext: SessionContext;
  let sendUpdateSpy: ReturnType<typeof vi.fn>;
  let mockToolRegistry: ToolRegistry;
  let emitter: ToolCallEmitter;

  // Helper to create mock tool
  // モックのツール定義（AnyDeclarativeTool）を作るヘルパー。
  // 【補足】build(args) が返す「呼び出し（invocation）」の getDescription() / toolLocations() が、
  // tool_call フレームの title（"ツール名: 説明"）と locations（関係ファイル位置）の元になる。
  // `Partial<T>` は T の全プロパティを省略可能にした型で、テストごとの上書き値を受け取るのに使う。
  const createMockTool = (
    overrides: Partial<AnyDeclarativeTool> = {},
  ): AnyDeclarativeTool =>
    ({
      name: 'test_tool',
      kind: Kind.Other,
      build: vi.fn().mockReturnValue({
        getDescription: () => 'Test tool description',
        toolLocations: () => [{ path: '/test/file.ts', line: 10 }],
      } as unknown as AnyToolInvocation),
      ...overrides,
    }) as unknown as AnyDeclarativeTool;

  beforeEach(() => {
    sendUpdateSpy = vi.fn().mockResolvedValue(undefined);
    // 【補足】既定ではレジストリにツールが無い（getTool が null）＝ title はツール名そのまま、
    // kind は 'other' になる。レジストリ解決を試したいテストだけが mockReturnValue で上書きする。
    mockToolRegistry = {
      getTool: vi.fn().mockReturnValue(null),
    } as unknown as ToolRegistry;

    // 【補足】config を持つ「完全な」SessionContext（hasFullSessionContext が true になる）。
    // これに対し後半の 'with a SessionEmitterContext (no config)' では config 無しの軽量コンテキストを使う。
    mockContext = {
      sessionId: 'test-session-id',
      config: {
        getToolRegistry: () => mockToolRegistry,
        getSessionId: () => 'test-session-id',
        getChatRecordingService: () => undefined,
      } as unknown as Config,
      sendUpdate: sendUpdateSpy,
    };

    emitter = new ToolCallEmitter(mockContext);
  });

  // 【補足】emitLifecycle: ツール実行のライフサイクルイベント（開始時刻・実行 ID 等）を
  // `_meta.toolLifecycle` だけに載せた tool_call_update を送る。status や content を含めないので、
  // クライアント側のツールカードの表示内容・状態を上書きしない（メタデータだけを追記する）ことを確認する。
  it('emits lifecycle without overwriting card content or status', async () => {
    await emitter.emitLifecycle({
      v: 1,
      kind: 'tool',
      sessionId: 'owner',
      executionId: 'e',
      callId: 'c',
      toolName: 'shell',
      phase: 'started',
      executionStatus: 'running',
      startedAt: 100,
    });
    expect(sendUpdateSpy).toHaveBeenCalledWith({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c',
      _meta: {
        toolLifecycle: expect.objectContaining({
          executionId: 'e',
          startedAt: 100,
        }),
      },
    });
  });

  // 【補足】準備中（preparing）のツール呼び出しが実行前に破棄されたとき、まずライフサイクル終了フレーム
  // （cancelled / not_started）を送り、続けて status: 'failed' の終端フレームを送る。
  // 1 通目の送信が失敗（reject）しても、例外を外へ投げずに 2 通目の終端フレームを必ず送ることを検証する。
  // 終端フレームが届かないと、クライアントのツールカードが「準備中」のまま残ってしまう。
  it('still closes a discarded preparation when lifecycle delivery fails', async () => {
    await emitter.emitStart({
      callId: 'discard',
      toolName: 'read_file',
      args: {},
      phase: 'preparing',
    });
    sendUpdateSpy.mockClear();
    sendUpdateSpy.mockRejectedValueOnce(
      new Error('metadata transport failure'),
    );
    await expect(
      emitter.emitPreparationDiscarded('discard', 'read_file'),
    ).resolves.toBeUndefined();
    expect(sendUpdateSpy).toHaveBeenCalledTimes(2);
    expect(sendUpdateSpy.mock.calls[0][0]).toMatchObject({
      _meta: {
        toolLifecycle: {
          phase: 'ended',
          executionStatus: 'not_started',
          outcome: 'cancelled',
        },
      },
    });
    expect(sendUpdateSpy.mock.calls[1][0]).toMatchObject({
      status: 'failed',
      _meta: { preparationDiscarded: true },
    });
  });

  // 【補足】開始・結果・エラーの各フレームの `_meta.startedAt / durationMs` には、呼び出し元が
  // 記録した時刻をそのまま使い、送信時点の現在時刻で置き換えないことを検証する
  // （履歴リプレイでも元の実行時刻・所要時間を再現するため）。
  it('emits recorded timing on starts, results and errors without using send time', async () => {
    const startedAt = 1_760_000_000_000;
    await emitter.emitStart({
      toolName: 'test_tool',
      callId: 'timed',
      startedAt,
    });
    await emitter.emitResult({
      toolName: 'test_tool',
      callId: 'timed',
      success: true,
      message: [],
      startedAt,
      durationMs: 4000,
    });
    await emitter.emitError(
      'failed',
      'test_tool',
      new Error('failed'),
      undefined,
      { startedAt: startedAt + 10_000, durationMs: 20 },
    );
    expect(
      sendUpdateSpy.mock.calls.map(([update]) => ({
        status: update.status,
        startedAt: update._meta?.startedAt,
        durationMs: update._meta?.durationMs,
      })),
    ).toEqual([
      { status: 'pending', startedAt, durationMs: undefined },
      { status: 'completed', startedAt, durationMs: 4000 },
      { status: 'failed', startedAt: startedAt + 10_000, durationMs: 20 },
    ]);
  });

  // 【補足】emitStart: ツール呼び出し開始の `tool_call` フレーム。戻り値 true/false は
  // 「実際に送ったか」を表し、TodoWrite（plan で表現する）や重複した preparing では false になる。
  describe('emitStart', () => {
    // 【補足】it.each は同じテストを引数違いで繰り返す vitest の仕組み（JUnit の @ParameterizedTest 相当）。
    // Agent ツール（サブエージェント起動）の開始フレームには `subagentSessionReady: false` を付け、
    // 子セッションがまだ参照可能でないことをクライアントへ伝える。
    it.each([undefined, 'preparing'] as const)(
      'marks agent launch frames unavailable during %s',
      async (phase) => {
        await emitter.emitStart({
          toolName: ToolNames.AGENT,
          callId: 'agent-1',
          phase,
        });
        expect(sendUpdateSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            _meta: expect.objectContaining({ subagentSessionReady: false }),
          }),
        );
      },
    );

    // 【補足】subagentMeta 付き（＝サブエージェント内部から入れ子で起動された Agent ツール）の場合は、
    // 従来のインライン子ストリーム形式との互換のため subagentSessionReady キーを付けない。
    it('leaves legacy inline child streams without a readiness lifecycle compatible', async () => {
      await emitter.emitStart({
        toolName: ToolNames.AGENT,
        callId: 'nested',
        subagentMeta: {
          parentToolCallId: 'parent',
          subagentType: 'general-purpose',
        },
      });
      expect(sendUpdateSpy.mock.calls[0][0]._meta).not.toHaveProperty(
        'subagentSessionReady',
      );
    });

    it('should emit tool_call update with basic params when tool not in registry', async () => {
      const result = await emitter.emitStart({
        toolName: 'unknown_tool',
        callId: 'call-123',
        args: { arg1: 'value1' },
      });

      expect(result).toBe(true);
      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-123',
        status: 'pending',
        title: 'unknown_tool', // Falls back to tool name （ツール名にフォールバック）
        content: [],
        locations: [],
        kind: 'other',
        rawInput: { arg1: 'value1' },
        _meta: { toolName: 'unknown_tool', provenance: 'builtin' },
      });
    });

    // 【補足】レジストリにツールがあれば build(args) で呼び出しを組み立て、title・locations を解決し、
    // コアの Kind.Edit を ACP の 'edit' へ変換することを確認する。
    it('should emit tool_call with resolved metadata when tool is in registry', async () => {
      const mockTool = createMockTool({ kind: Kind.Edit });
      vi.mocked(mockToolRegistry.getTool).mockReturnValue(mockTool);

      const result = await emitter.emitStart({
        toolName: 'edit_file',
        callId: 'call-456',
        args: { path: '/test.ts' },
      });

      expect(result).toBe(true);
      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-456',
        status: 'pending',
        title: 'edit_file: Test tool description',
        content: [],
        locations: [{ path: '/test/file.ts', line: 10 }],
        kind: 'edit',
        rawInput: { path: '/test.ts' },
        _meta: { toolName: 'edit_file', provenance: 'builtin' },
      });
    });

    // 【補足】TodoWrite は tool_call カードではなく、結果時の plan 更新だけで表現するため開始フレームを送らない。
    it('should skip emit for TodoWriteTool and return false', async () => {
      const result = await emitter.emitStart({
        toolName: ToolNames.TODO_WRITE,
        callId: 'call-todo',
        args: { todos: [] },
      });

      expect(result).toBe(false);
      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('should handle empty args', async () => {
      await emitter.emitStart({
        toolName: 'test_tool',
        callId: 'call-empty',
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          rawInput: {},
          _meta: { toolName: 'test_tool', provenance: 'builtin' },
        }),
      );
    });

    // 【補足】引数が不正などで build() が例外を投げても、送出自体は失敗させずに既定値で
    // フレームを送ること（UI が壊れないこと）を検証する。
    it('should fall back gracefully when tool build fails', async () => {
      const mockTool = createMockTool();
      vi.mocked(mockTool.build).mockImplementation(() => {
        throw new Error('Build failed');
      });
      vi.mocked(mockToolRegistry.getTool).mockReturnValue(mockTool);

      await emitter.emitStart({
        toolName: 'failing_tool',
        callId: 'call-fail',
        args: { invalid: true },
      });

      // Should use fallback values
      // フォールバック値が使われるべき
      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-fail',
        status: 'pending',
        title: 'failing_tool', // Fallback to tool name （ツール名にフォールバック）
        content: [],
        locations: [], // Fallback to empty （空配列にフォールバック）
        kind: 'other', // Fallback to other （'other' にフォールバック）
        rawInput: { invalid: true },
        _meta: { toolName: 'failing_tool', provenance: 'builtin' },
      });
    });
  });

  // 【補足】ツール準備（preparation）ライフサイクル: モデルがストリーミングでツール呼び出しを
  // 生成している途中（引数がまだ確定していない段階）に、先に「準備中」カードを出しておく仕組み。
  //   1. emitStart(phase: 'preparing') → `tool_call` を送り、callId を preparedCallIds に記録
  //   2. 実行開始時の emitStart(phase なし) → 同じ callId なら新規 `tool_call` ではなく `tool_call_update` で更新
  //   3. 結果/エラーで記録を消す。実行されずに破棄されたら emitPreparationDiscarded で failed 終端を送る
  describe('tool preparation lifecycle', () => {
    it('emits a preparing tool call without partial input', async () => {
      await emitter.emitStart({
        callId: 'call-1',
        toolName: 'read_file',
        args: {},
        status: 'pending',
        phase: 'preparing',
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          status: 'pending',
          rawInput: {},
          _meta: expect.objectContaining({
            toolName: 'read_file',
            phase: 'preparing',
          }),
        }),
      );
    });

    // 【補足】ストリーミング中に同じ callId の preparing が複数回届いても、カードは 1 枚だけ作る。
    it('suppresses duplicate preparing frames for the same call ID', async () => {
      const params = {
        callId: 'call-1',
        toolName: 'read_file',
        args: {},
        status: 'pending' as const,
        phase: 'preparing' as const,
      };

      const first = await emitter.emitStart(params);
      const duplicate = await emitter.emitStart(params);

      expect(first).toBe(true);
      expect(duplicate).toBe(false);
      expect(sendUpdateSpy).toHaveBeenCalledTimes(1);
    });

    // 【補足】準備済みの呼び出しが実行開始したら、2 通目は `tool_call_update`（既存カードの更新）になり、
    // 確定した引数（rawInput）と in_progress 状態が反映されることを確認する。
    // ACP では同じ toolCallId で `tool_call` を 2 回送るとカードが重複するおそれがあるため。
    it('updates the prepared tool call when execution starts', async () => {
      await emitter.emitStart({
        callId: 'call-1',
        toolName: 'read_file',
        args: {},
        status: 'pending',
        phase: 'preparing',
      });
      await emitter.emitStart({
        callId: 'call-1',
        toolName: 'read_file',
        args: { file_path: 'README.md' },
        status: 'in_progress',
      });

      expect(sendUpdateSpy.mock.calls.map(([update]) => update)).toEqual([
        expect.objectContaining({
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          _meta: expect.objectContaining({ phase: 'preparing' }),
        }),
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          status: 'in_progress',
          rawInput: { file_path: 'README.md' },
        }),
      ]);
    });

    // 【補足】破棄された準備中呼び出しの終端フレーム。ACP の status には "cancelled" 相当が無いため
    // 'failed' を使い、`_meta.preparationDiscarded: true` で「失敗ではなく破棄」と区別する。
    // ツール名が `mcp__<server>__<tool>` 形式なら provenance: 'mcp' と serverId も付く。
    it('emits a protocol-valid discarded preparation terminal update', async () => {
      await emitter.emitPreparationDiscarded(
        'call-1',
        'mcp__filesystem__read_file',
      );

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        status: 'failed',
        content: [],
        _meta: {
          toolName: 'mcp__filesystem__read_file',
          phase: 'preparing',
          preparationDiscarded: true,
          provenance: 'mcp',
          serverId: 'filesystem',
        },
      });
    });

    // 【補足】結果・エラーで終了した後は準備済み状態が消えるので、同じ callId で再び preparing を送ると
    // 重複扱いされず新しい `tool_call` が送られる（callId が再利用されても状態が漏れない）ことを確認する。
    it.each(['result', 'error'] as const)(
      'clears prepared state after terminal %s',
      async (terminal) => {
        const preparation = {
          callId: 'call-1',
          toolName: 'read_file',
          args: {},
          status: 'pending' as const,
          phase: 'preparing' as const,
        };
        await emitter.emitStart(preparation);

        if (terminal === 'result') {
          await emitter.emitResult({
            callId: 'call-1',
            toolName: 'read_file',
            success: true,
            message: [],
          });
        } else {
          await emitter.emitError('call-1', 'read_file', new Error('failed'));
        }
        sendUpdateSpy.mockClear();

        const emitted = await emitter.emitStart(preparation);

        expect(emitted).toBe(true);
        expect(sendUpdateSpy).toHaveBeenCalledOnce();
        expect(sendUpdateSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            _meta: expect.objectContaining({ phase: 'preparing' }),
          }),
        );
      },
    );

    // 【補足】TodoWrite は準備中・破棄のどちらのフレームも出さない（plan 更新だけで表現するため）。
    it('suppresses preparation lifecycle frames for TodoWrite', async () => {
      const emitted = await emitter.emitStart({
        callId: 'call-todo',
        toolName: ToolNames.TODO_WRITE,
        args: {},
        status: 'pending',
        phase: 'preparing',
      });
      await emitter.emitPreparationDiscarded('call-todo', ToolNames.TODO_WRITE);

      expect(emitted).toBe(false);
      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });
  });

  // 【補足】emitResult: ツール結果を `tool_call_update`（completed / failed）として送る。
  // content（クライアントに表示するテキストや diff）と rawOutput（resultDisplay の生データ）を組み立てる。
  // 変換本体は @qwen-code/acp-bridge/transcriptReplay の createTranscriptToolCallResultUpdate。
  describe('emitResult', () => {
    it('should emit tool_call_update with completed status on success', async () => {
      await emitter.emitResult({
        toolName: 'test_tool',
        callId: 'call-123',
        success: true,
        message: createMockMessage('Tool completed successfully'),
        resultDisplay: 'Tool completed successfully',
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-123',
          status: 'completed',
          rawOutput: 'Tool completed successfully',
          _meta: { toolName: 'test_tool', provenance: 'builtin' },
        }),
      );
    });

    // 【補足】ビジョンブリッジ（vision bridge）: テキスト専用モデルで PDF/画像を読むため、画像を
    // 別のビジョンモデル（例: qwen3-vl-plus）へ送って文字起こしする仕組み。外部サービスへデータを
    // 送ったことをユーザーへ開示する必要があるので、その通知（summary + notice）を content の先頭に置く。
    it('places the vision bridge disclosure in ACP content on success', async () => {
      const resultDisplay = {
        type: 'vision_bridge_notice' as const,
        summary: 'Transcribed PDF pages 20-23; remaining pages 24-25',
        notice:
          'Converted 4 images via qwen3-vl-plus (dashscope.aliyuncs.com).',
      };

      await emitter.emitResult({
        toolName: 'read_file',
        callId: 'call-pdf-success',
        success: true,
        message: createMockMessage('Page 20: transcribed content'),
        resultDisplay,
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'completed',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: `${resultDisplay.summary}\n${resultDisplay.notice}`,
              },
            },
            {
              type: 'content',
              content: {
                type: 'text',
                text: 'Page 20: transcribed content',
              },
            },
          ],
          rawOutput: resultDisplay,
        }),
      );
    });

    // 【補足】セキュリティ: ファイル名などに埋め込まれた端末制御シーケンス（ESC `\x1b`、OSC 52 による
    // クリップボード書き換え、BEL `\x07`）や Unicode の右から左上書き（U+202E、表示偽装に使われる）を
    // 開示テキストから除去し、通常の文字（"evil"）は残すことを検証する。
    it('sanitizes terminal controls in the ACP vision bridge disclosure', async () => {
      const resultDisplay = {
        type: 'vision_bridge_notice' as const,
        summary: 'Transcribed evil\x1b]52;c;ZXZpbA==\x07\u202E.pdf pages 20-23',
        notice: 'Converted via qwen3-vl-plus.',
      };

      await emitter.emitResult({
        toolName: 'read_file',
        callId: 'call-pdf-unsafe-name',
        success: true,
        message: createMockMessage('Page 20: transcribed content'),
        resultDisplay,
      });

      const update = sendUpdateSpy.mock.calls[0][0] as {
        content: Array<{ content?: { text?: string } }>;
      };
      const disclosure = update.content[0].content?.text;
      expect(disclosure).toContain('evil');
      expect(disclosure).not.toContain('\x1b');
      expect(disclosure).not.toContain('\x07');
      expect(disclosure).not.toContain('\u202e');
    });

    // 【補足】失敗時でも、画像が既に外部へ送られた事実は開示し続ける。開示の後にエラーメッセージが続く。
    it('keeps the vision bridge disclosure in ACP content on failure', async () => {
      const resultDisplay = {
        type: 'vision_bridge_notice' as const,
        summary: 'Failed to read PDF after rendering pages 20-23',
        notice:
          'Vision bridge (qwen3-vl-plus) failed after sending images to dashscope.aliyuncs.com.',
      };

      await emitter.emitResult({
        toolName: 'read_file',
        callId: 'call-pdf-failure',
        success: false,
        message: createMockMessage('Cannot extract text from PDF'),
        resultDisplay,
        error: new Error('No extractable text layer.'),
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'failed',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: `${resultDisplay.summary}\n${resultDisplay.notice}`,
              },
            },
            {
              type: 'content',
              content: {
                type: 'text',
                text: 'No extractable text layer.',
              },
            },
          ],
          rawOutput: resultDisplay,
        }),
      );
    });

    // 【補足】成果物（artifacts: 公開 HTML 等）は `_meta.artifacts` で送る。ただし「信頼済み発行元」を示す
    // マーカー（artifactsTrustedPublisher）は通信路上に出さない。信頼判定は受信側で行うべきで、
    // フレームに書かれた自己申告を信用させないため【推測】。
    it('emits structured artifacts without a wire trust marker', async () => {
      await emitter.emitResult({
        toolName: ToolNames.ARTIFACT,
        callId: 'call-artifact',
        success: true,
        message: createMockMessage('Published'),
        artifacts: [
          {
            kind: 'html',
            storage: 'published',
            title: 'Dashboard',
            url: 'file:///tmp/dashboard.html',
            managedId: 'managed-1',
          },
        ],
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-artifact',
          status: 'completed',
          _meta: expect.objectContaining({
            toolName: ToolNames.ARTIFACT,
            artifacts: [
              expect.objectContaining({
                title: 'Dashboard',
                storage: 'published',
              }),
            ],
          }),
        }),
      );
      expect(
        (
          sendUpdateSpy.mock.calls[0]?.[0] as {
            _meta?: Record<string, unknown>;
          }
        )._meta,
      ).not.toHaveProperty('artifactsTrustedPublisher');
    });

    // 【補足】失敗時はエラーメッセージを content のテキストとして表示する。
    it('should emit tool_call_update with failed status on failure', async () => {
      await emitter.emitResult({
        toolName: 'test_tool',
        callId: 'call-123',
        success: false,
        message: [],
        error: new Error('Something went wrong'),
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-123',
        status: 'failed',
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Something went wrong' },
          },
        ],
        _meta: { toolName: 'test_tool', provenance: 'builtin' },
      });
    });

    // 【補足】ツールが失敗しても、途中で生成された成果物（失敗レポート等）は捨てずに送る。
    it('emits structured artifacts from failed tool results', async () => {
      await emitter.emitResult({
        toolName: ToolNames.RECORD_ARTIFACT,
        callId: 'call-failed-artifact',
        success: false,
        message: [],
        error: new Error('record failed'),
        artifacts: [
          { title: 'Failure report', url: 'https://example.com/drop' },
        ],
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-failed-artifact',
          status: 'failed',
          _meta: expect.objectContaining({
            artifacts: [
              expect.objectContaining({
                title: 'Failure report',
                url: 'https://example.com/drop',
              }),
            ],
          }),
        }),
      );
    });

    // 【補足】編集系ツールの resultDisplay（fileName / originalContent / newContent）は、
    // ACP の `diff` コンテンツ（path / oldText / newText）に変換され、クライアントが差分表示できる。
    it('should handle diff display format', async () => {
      await emitter.emitResult({
        toolName: 'edit_file',
        callId: 'call-edit',
        success: true,
        message: [],
        resultDisplay: {
          fileName: '/test/file.ts',
          originalContent: 'old content',
          newContent: 'new content',
        },
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-edit',
          status: 'completed',
          content: [
            {
              type: 'diff',
              path: '/test/file.ts',
              oldText: 'old content',
              newText: 'new content',
            },
          ],
          _meta: { toolName: 'edit_file', provenance: 'builtin' },
        }),
      );
      expect(sendUpdateSpy.mock.calls[0][0].rawOutput).toEqual({
        fileName: '/test/file.ts',
        originalContent: 'old content',
        newContent: 'new content',
      });
    });

    // 【補足】セッション保存時にサイズ制限で切り詰められた差分（truncatedForSession）は、本物の全体差分と
    // 誤解されないよう diff としては再生せず、「全体差分は省略された」旨のテキストに置き換える。
    // rawOutput も出さない（不完全なプレビュー本文を正規データのように見せないため）。
    it('should not replay truncated session previews as full diffs', async () => {
      await emitter.emitResult({
        toolName: 'edit_file',
        callId: 'call-edit',
        success: true,
        message: [],
        resultDisplay: {
          fileName: '/test/file.ts',
          originalContent: 'old preview',
          newContent: 'new preview',
          truncatedForSession: true,
          fileDiffLength: 200000,
          fileDiffTruncated: true,
        },
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-edit',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: 'Full diff omitted from saved session history for /test/file.ts. Original fileDiff length: 200000 chars.',
              },
            },
          ],
          _meta: { toolName: 'edit_file', provenance: 'builtin' },
        }),
      );
      expect(sendUpdateSpy.mock.calls[0][0].rawOutput).toBeUndefined();
    });

    // 【補足】ファイル本文は切り詰められていても、パッチ（fileDiff）自体が完全に保存されている
    // （fileDiffTruncated: false）なら、rawOutput には fileName と fileDiff だけを残し、
    // 切り詰められた本文プレビューは含めず、diff コンテンツも作らないことを確認する。
    it('should replay an intact saved patch without truncated file bodies', async () => {
      const fileDiff = '--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+new';

      await emitter.emitResult({
        toolName: 'edit_file',
        callId: 'call-edit',
        success: true,
        message: [],
        resultDisplay: {
          fileName: '/test/file.ts',
          originalContent: 'old preview',
          newContent: 'new preview',
          fileDiff,
          truncatedForSession: true,
          fileDiffTruncated: false,
        },
      });

      expect(sendUpdateSpy.mock.calls[0][0].rawOutput).toEqual({
        fileName: '/test/file.ts',
        fileDiff,
      });
      expect(sendUpdateSpy.mock.calls[0][0].content).not.toContainEqual(
        expect.objectContaining({ type: 'diff' }),
      );
    });

    // 【補足】モデルへ返すメッセージパーツ（text）が ACP の content テキストになり、
    // resultDisplay は rawOutput にそのまま入る、という役割分担を確認する。
    it('should transform message parts to content', async () => {
      await emitter.emitResult({
        toolName: 'test_tool',
        callId: 'call-123',
        success: true,
        message: [{ text: 'Some text output' }],
        resultDisplay: 'raw output',
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-123',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: { type: 'text', text: 'Some text output' },
            },
          ],
          rawOutput: 'raw output',
          _meta: { toolName: 'test_tool', provenance: 'builtin' },
        }),
      );
    });

    it('should handle empty message parts', async () => {
      await emitter.emitResult({
        toolName: 'test_tool',
        callId: 'call-empty',
        success: true,
        message: [],
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-empty',
        status: 'completed',
        content: [],
        _meta: { toolName: 'test_tool', provenance: 'builtin' },
      });
    });

    // 【補足】TodoWrite の結果は tool_call_update ではなく PlanEmitter 経由の `plan` 更新として送る。
    // ただし (a) 失敗時、(b) サブエージェント由来、(c) TODO を抽出できない、(d) 空で args.todos も無い、
    // の場合は何も送らない。
    describe('TodoWriteTool handling', () => {
      it('should emit plan update instead of tool_call_update for TodoWriteTool', async () => {
        await emitter.emitResult({
          toolName: ToolNames.TODO_WRITE,
          callId: 'call-todo',
          success: true,
          message: [],
          resultDisplay: {
            type: 'todo_list',
            planId: 'plan-1',
            todos: [
              { id: '1', content: 'Task 1', status: 'pending' },
              {
                id: '2',
                content: 'Task 2',
                status: 'in_progress',
                blockedBy: ['1'],
              },
            ],
          },
        });

        expect(sendUpdateSpy).toHaveBeenCalledTimes(1);
        expect(sendUpdateSpy).toHaveBeenCalledWith({
          sessionUpdate: 'plan',
          entries: [
            {
              content: 'Task 1',
              priority: 'medium',
              status: 'pending',
              _meta: { qwenTodo: { id: '1' } },
            },
            {
              content: 'Task 2',
              priority: 'medium',
              status: 'in_progress',
              _meta: { qwenTodo: { id: '2', blockedBy: ['1'] } },
            },
          ],
          _meta: {
            qwenTodoPlan: { id: 'plan-1' },
            qwenTranscript: { planToolCallId: 'call-todo' },
          },
        });
      });

      it('should use args as fallback for TodoWriteTool todos', async () => {
        await emitter.emitResult({
          toolName: ToolNames.TODO_WRITE,
          callId: 'call-todo',
          success: true,
          message: [],
          resultDisplay: null,
          args: {
            todos: [{ id: '1', content: 'From args', status: 'completed' }],
          },
        });

        expect(sendUpdateSpy).toHaveBeenCalledWith({
          sessionUpdate: 'plan',
          entries: [
            {
              content: 'From args',
              priority: 'medium',
              status: 'completed',
              _meta: { qwenTodo: { id: '1' } },
            },
          ],
          _meta: { qwenTranscript: { planToolCallId: 'call-todo' } },
        });
      });

      // 【補足】resultDisplay の TODO が空で args.todos も無いときは送らない。
      // （args.todos が配列で渡されていれば、全 TODO 削除を UI に反映するため空でも送る実装になっている）
      it('should not emit anything for TodoWriteTool with empty todos', async () => {
        await emitter.emitResult({
          toolName: ToolNames.TODO_WRITE,
          callId: 'call-todo',
          success: true,
          message: [],
          resultDisplay: { type: 'todo_list', todos: [] },
        });

        expect(sendUpdateSpy).not.toHaveBeenCalled();
      });

      it('should not emit anything for TodoWriteTool with no extractable todos', async () => {
        await emitter.emitResult({
          toolName: ToolNames.TODO_WRITE,
          callId: 'call-todo',
          success: true,
          message: [],
          resultDisplay: 'Some string result',
        });

        expect(sendUpdateSpy).not.toHaveBeenCalled();
      });

      // 【補足】success: true でも resultDisplay がエラー文字列（依存関係の循環で拒否された等）なら、
      // args.todos へフォールバックせず、拒否された内容をプランとして公開しない。
      it('should not publish rejected TodoWrite arguments as a plan', async () => {
        await emitter.emitResult({
          toolName: ToolNames.TODO_WRITE,
          callId: 'call-invalid-todo',
          success: true,
          message: [],
          resultDisplay:
            'Error writing todos: dependency graph contains a cycle',
          args: {
            todos: [
              {
                id: 'a',
                content: 'Invalid cycle',
                status: 'pending',
                blockedBy: ['a'],
              },
            ],
          },
        });

        expect(sendUpdateSpy).not.toHaveBeenCalled();
      });

      // 【補足】サブエージェント内部の TODO は親セッションのプランではないので、plan として送らない。
      it('does not promote a subagent TodoWrite as the session plan', async () => {
        await emitter.emitResult({
          toolName: ToolNames.TODO_WRITE,
          callId: 'call-subagent-todo',
          success: true,
          message: [],
          resultDisplay: {
            type: 'todo_list',
            todos: [{ id: '1', content: 'Child task', status: 'pending' }],
          },
          subagentMeta: {
            parentToolCallId: 'parent-agent',
            subagentType: 'explore',
          },
        });

        expect(sendUpdateSpy).not.toHaveBeenCalled();
      });
    });
  });

  // 【補足】emitError: emitResult を使わない明示的なエラー経路（例外発生時など）。failed 状態と
  // エラーメッセージを持つ tool_call_update を送る。
  describe('emitError', () => {
    it('should emit tool_call_update with failed status and error message', async () => {
      const error = new Error('Connection timeout');

      await emitter.emitError('call-123', 'test_tool', error);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-123',
        status: 'failed',
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Connection timeout' },
          },
        ],
        _meta: { toolName: 'test_tool', provenance: 'builtin' },
      });
    });
  });

  // 【補足】emitProgressUpdate: サブエージェント実行中の進捗を、親ツール（Agent ツール）のカードへ
  // in_progress の tool_call_update として流し込む。入れ子のツール呼び出しを表示できない標準 ACP
  // クライアントでも、親カード内で進捗が見えるようにするための橋渡し（SubAgentTracker.ts から呼ばれる）。
  describe('emitProgressUpdate', () => {
    it('should emit tool_call_update with in_progress status and text content', async () => {
      await emitter.emitProgressUpdate(
        'parent-call-1',
        'Explore',
        'Searching files...',
      );

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'parent-call-1',
        status: 'in_progress',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: 'Searching files...',
            },
          },
        ],
        _meta: {
          subagentType: 'Explore',
          provenance: 'subagent',
          subagentProgress: true,
        },
      });
    });

    // 【補足】サブエージェントのシェル出力などに含まれる ANSI エスケープ（色指定 `\x1b[31m` 等）を除去し、
    // 本文の文字列は残すことを確認する（クライアント表示の崩れ・端末インジェクション防止）。
    it('should sanitizes terminal controls in the progress message', async () => {
      await emitter.emitProgressUpdate(
        'parent-call-2',
        'Coder',
        'Running command\x1b[31mred text\x1b[0m',
      );

      const call = sendUpdateSpy.mock.calls[0][0] as {
        content: Array<{ content?: { text?: string } }>;
      };

      const progressText = call.content[0].content?.text;

      expect(progressText).toContain('Running command');
      expect(progressText).toContain('red text');
      expect(progressText).not.toContain('\x1b');
    });
  });

  // 【補足】isTodoWriteTool: ツール名が TodoWrite かを判定する公開ユーティリティ（Session.ts 等でも使う）。
  describe('isTodoWriteTool', () => {
    it('should return true for ToolNames.TODO_WRITE', () => {
      expect(emitter.isTodoWriteTool(ToolNames.TODO_WRITE)).toBe(true);
    });

    it('should return false for other tool names', () => {
      expect(emitter.isTodoWriteTool('read_file')).toBe(false);
      expect(emitter.isTodoWriteTool('edit_file')).toBe(false);
      expect(emitter.isTodoWriteTool('')).toBe(false);
    });
  });

  // 【補足】mapToolKind: コアの Kind 列挙（enum）を ACP の ToolKind 文字列リテラルへ変換する。
  // クライアントはこの kind でアイコンや表示方法を切り替える。
  describe('mapToolKind', () => {
    it('should map all Kind values correctly', () => {
      expect(emitter.mapToolKind(Kind.Read)).toBe('read');
      expect(emitter.mapToolKind(Kind.Edit)).toBe('edit');
      expect(emitter.mapToolKind(Kind.Delete)).toBe('delete');
      expect(emitter.mapToolKind(Kind.Move)).toBe('move');
      expect(emitter.mapToolKind(Kind.Search)).toBe('search');
      expect(emitter.mapToolKind(Kind.Execute)).toBe('execute');
      expect(emitter.mapToolKind(Kind.Think)).toBe('think');
      expect(emitter.mapToolKind(Kind.Fetch)).toBe('fetch');
      // Kind.Agent maps to 'other' on the wire: ACP has no 'agent' ToolKind,
      // so emitting it would be Zod-rejected at the daemon's ACP boundary.
      // Kind.Agent は通信路上では 'other' に変換される: ACP には 'agent' という ToolKind が無いので、
      // そのまま送るとデーモンの ACP 境界での Zod スキーマ検証で拒否されてしまう。
      expect(emitter.mapToolKind(Kind.Agent)).toBe('other');
      expect(emitter.mapToolKind(Kind.Other)).toBe('other');
    });

    it('should map exit_plan_mode tool to switch_mode kind', () => {
      // exit_plan_mode uses Kind.Think internally, but should map to switch_mode per ACP spec
      // exit_plan_mode は内部的には Kind.Think だが、ACP 仕様に従い switch_mode（モード切替）に変換されるべき
      expect(emitter.mapToolKind(Kind.Think, 'exit_plan_mode')).toBe(
        'switch_mode',
      );
    });

    it('should map enter_plan_mode tool to switch_mode kind', () => {
      expect(emitter.mapToolKind(Kind.Think, 'enter_plan_mode')).toBe(
        'switch_mode',
      );
    });

    it('should not affect other tools with Kind.Think', () => {
      // Other tools with Kind.Think should still map to think
      // Kind.Think を持つその他のツールは、引き続き think に変換されるべき
      expect(emitter.mapToolKind(Kind.Think, 'todo_write')).toBe('think');
      expect(emitter.mapToolKind(Kind.Think, 'some_other_tool')).toBe('think');
    });
  });

  describe('isExitPlanModeTool', () => {
    it('should return true for exit_plan_mode tool name', () => {
      expect(emitter.isExitPlanModeTool('exit_plan_mode')).toBe(true);
    });

    it('should return false for other tool names', () => {
      expect(emitter.isExitPlanModeTool('read_file')).toBe(false);
      expect(emitter.isExitPlanModeTool('edit_file')).toBe(false);
      expect(emitter.isExitPlanModeTool('todo_write')).toBe(false);
      expect(emitter.isExitPlanModeTool('')).toBe(false);
    });
  });

  // 【補足】resolveToolMetadata: tool_call の title / locations / kind をツールレジストリから解決する。
  describe('resolveToolMetadata', () => {
    // 【補足】config を持たない SessionEmitterContext（保存済みセッションを直接リプレイする経路）では、
    // ツールレジストリを使えず、また信頼されていないプロジェクトのツールを build() で実行するのも避けたい。
    // そのため永続化された引数の description だけで title を作り、locations は空・kind は 'other' にする。
    it('uses persisted metadata without a Config in direct replay', () => {
      const context: SessionEmitterContext = {
        sessionId: 'persisted-session',
        sendUpdate: vi.fn().mockResolvedValue(undefined),
      };
      const configless = new ToolCallEmitter(context);

      expect(
        configless.resolveToolMetadata('read_file', {
          description: 'Read the persisted file',
          path: '/untrusted/project/file.ts',
        }),
      ).toEqual({
        title: 'read_file: Read the persisted file',
        locations: [],
        kind: 'other',
      });
    });

    it('should return defaults when tool not found', () => {
      const metadata = emitter.resolveToolMetadata('unknown_tool', {
        arg: 'value',
      });

      expect(metadata).toEqual({
        title: 'unknown_tool',
        locations: [],
        kind: 'other',
      });
    });

    it('should return tool metadata when tool found and built successfully', () => {
      const mockTool = createMockTool({ kind: Kind.Search });
      vi.mocked(mockToolRegistry.getTool).mockReturnValue(mockTool);

      const metadata = emitter.resolveToolMetadata('search_tool', {
        query: 'test',
      });

      expect(metadata).toEqual({
        title: 'search_tool: Test tool description',
        locations: [{ path: '/test/file.ts', line: 10 }],
        kind: 'search',
      });
    });
  });

  describe('integration: consistent behavior across flows', () => {
    it('should handle the same params consistently regardless of source', async () => {
      // This test verifies that the emitter produces consistent output
      // whether called from normal flow, replay, or subagent
      //
      // 日本語
      // このテストは、通常フロー・リプレイ・サブエージェントのどこから呼ばれても
      // エミッターが同じ出力を生成することを検証する。

      const params = {
        toolName: 'read_file',
        callId: 'consistent-call',
        args: { path: '/test.ts' },
      };

      // First call (e.g., from normal flow)
      // 1 回目の呼び出し（例: 通常フローから）
      await emitter.emitStart(params);
      const firstCall = sendUpdateSpy.mock.calls[0][0];

      // Reset and call again (e.g., from replay)
      // リセットしてもう一度呼ぶ（例: リプレイから）
      sendUpdateSpy.mockClear();
      await emitter.emitStart(params);
      const secondCall = sendUpdateSpy.mock.calls[0][0];

      // Both should produce identical output
      // 両者は同一の出力になるべき
      expect(firstCall).toEqual(secondCall);
    });
  });

  // 【補足】過去の不具合修正（Fix 2/3/5/6）が後退していないことを確認する回帰テスト群。
  describe('fixes verification', () => {
    // 【補足】functionResponse パーツの response.output が表示テキストとして取り出されること。
    describe('Fix 2: functionResponse parts are stringified', () => {
      it('should stringify functionResponse parts in message', async () => {
        await emitter.emitResult({
          toolName: 'test_tool',
          callId: 'call-func',
          success: true,
          message: [
            {
              functionResponse: {
                name: 'test',
                response: { output: 'test output' },
              },
            },
          ],
          resultDisplay: { unknownField: 'value', nested: { data: 123 } },
        });

        expect(sendUpdateSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-func',
            status: 'completed',
            content: [
              {
                type: 'content',
                content: {
                  type: 'text',
                  text: 'test output',
                },
              },
            ],
            rawOutput: { unknownField: 'value', nested: { data: 123 } },
            _meta: { toolName: 'test_tool', provenance: 'builtin' },
          }),
        );
      });
    });

    // 【補足】resultDisplay があるときだけ rawOutput が付くこと、また診断用の情報が除かれること。
    describe('Fix 3: rawOutput is included in emitResult', () => {
      it('should include rawOutput when resultDisplay is provided', async () => {
        await emitter.emitResult({
          toolName: 'test_tool',
          callId: 'call-extra',
          success: true,
          message: [{ text: 'Result text' }],
          resultDisplay: 'Result text',
        });

        expect(sendUpdateSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-extra',
            status: 'completed',
            rawOutput: 'Result text',
            _meta: { toolName: 'test_tool', provenance: 'builtin' },
          }),
        );
      });

      it('should not include rawOutput when resultDisplay is undefined', async () => {
        await emitter.emitResult({
          toolName: 'test_tool',
          callId: 'call-null',
          success: true,
          message: [],
        });

        const call = sendUpdateSpy.mock.calls[0][0];
        expect(call.rawOutput).toBeUndefined();
        expect(call._meta).toEqual({
          toolName: 'test_tool',
          provenance: 'builtin',
        });
      });

      // 【補足】サブエージェント実行結果（type: 'task_execution'）の子ツール呼び出しに付く
      // boundaryArtifact（ツール結果境界の診断情報）は rawOutput から取り除く。ただし元の
      // resultDisplay オブジェクトは書き換えない（コピーして削除する）ことも最後に確認している。
      it('should omit diagnostic artifact summaries from rawOutput', async () => {
        const resultDisplay: AgentResultDisplay = {
          type: 'task_execution',
          subagentName: 'test-agent',
          taskDescription: 'Test task',
          taskPrompt: 'Test prompt',
          status: 'completed',
          toolCalls: [
            {
              callId: 'child-call',
              name: 'read_file',
              status: 'success',
              resultDisplay: 'done',
              boundaryArtifact: { state: 'reusable', kinds: ['file'] },
            },
          ],
        };

        await emitter.emitResult({
          toolName: 'task',
          callId: 'parent-call',
          success: true,
          message: [],
          resultDisplay,
        });

        expect(sendUpdateSpy.mock.calls[0][0].rawOutput).toEqual({
          ...resultDisplay,
          toolCalls: [
            {
              callId: 'child-call',
              name: 'read_file',
              status: 'success',
              resultDisplay: 'done',
            },
          ],
        });
        expect(resultDisplay.toolCalls?.[0].boundaryArtifact).toEqual({
          state: 'reusable',
          kinds: ['file'],
        });
      });
    });

    // 【補足】ACP の location.line は「数値または null」なので、undefined や欠落を null に正規化すること。
    // （JSON 化すると undefined のキーは消えるため、明示的な null にして形を揃える）
    describe('Fix 5: Line null mapping in resolveToolMetadata', () => {
      it('should map undefined line to null in locations', () => {
        const mockTool = createMockTool();
        // Override toolLocations to return undefined line
        // toolLocations を上書きし、line が undefined の位置を返させる
        vi.mocked(mockTool.build).mockReturnValue({
          getDescription: () => 'Description',
          toolLocations: () => [
            { path: '/file1.ts', line: 10 },
            { path: '/file2.ts', line: undefined },
            { path: '/file3.ts' }, // no line property （line プロパティ自体が無い）
          ],
        } as unknown as AnyToolInvocation);
        vi.mocked(mockToolRegistry.getTool).mockReturnValue(mockTool);

        const metadata = emitter.resolveToolMetadata('test_tool', {
          arg: 'value',
        });

        expect(metadata.locations).toEqual([
          { path: '/file1.ts', line: 10 },
          { path: '/file2.ts', line: null },
          { path: '/file3.ts', line: null },
        ]);
      });
    });

    // 【補足】TODO をすべて削除したとき、UI 上のプランも空にする必要があるので、args.todos が配列で
    // 渡されていれば TODO が 0 件でも空の plan を送ること。
    describe('Fix 6: Empty plan emission when args has todos', () => {
      it('should emit empty plan when args had todos but result has none', async () => {
        await emitter.emitResult({
          toolName: ToolNames.TODO_WRITE,
          callId: 'call-todo-empty',
          success: true,
          message: [],
          resultDisplay: null, // No result display （結果表示なし）
          args: {
            todos: [], // Empty array in args （引数には空配列）
          },
        });

        expect(sendUpdateSpy).toHaveBeenCalledWith({
          sessionUpdate: 'plan',
          entries: [],
          _meta: {
            qwenTranscript: { planToolCallId: 'call-todo-empty' },
          },
        });
      });

      it('should emit empty plan when result todos is empty but args had todos', async () => {
        await emitter.emitResult({
          toolName: ToolNames.TODO_WRITE,
          callId: 'call-todo-cleared',
          success: true,
          message: [],
          resultDisplay: {
            type: 'todo_list',
            todos: [], // Empty result （結果は空）
          },
          args: {
            todos: [{ id: '1', content: 'Was here', status: 'pending' }],
          },
        });

        // Should still emit empty plan (result takes precedence but we emit empty)
        // それでも空のプランを送るべき（結果表示が優先されるが、空であっても送る）
        expect(sendUpdateSpy).toHaveBeenCalledWith({
          sessionUpdate: 'plan',
          entries: [],
          _meta: {
            qwenTranscript: { planToolCallId: 'call-todo-cleared' },
          },
        });
      });
    });

    // 【補足】メッセージパーツ（text / functionResponse）から content への変換を個別に確認する。
    describe('Message transformation', () => {
      it('should transform text parts from message', async () => {
        await emitter.emitResult({
          toolName: 'test_tool',
          callId: 'call-text',
          success: true,
          message: [{ text: 'Text content from message' }],
        });

        expect(sendUpdateSpy).toHaveBeenCalledWith({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-text',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: { type: 'text', text: 'Text content from message' },
            },
          ],
          _meta: { toolName: 'test_tool', provenance: 'builtin' },
        });
      });

      it('should transform functionResponse parts from message', async () => {
        await emitter.emitResult({
          toolName: 'test_tool',
          callId: 'call-func-resp',
          success: true,
          message: [
            {
              functionResponse: {
                name: 'test_tool',
                response: { output: 'Function output' },
              },
            },
          ],
          resultDisplay: 'raw result',
        });

        expect(sendUpdateSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-func-resp',
            status: 'completed',
            content: [
              {
                type: 'content',
                content: { type: 'text', text: 'Function output' },
              },
            ],
            rawOutput: 'raw result',
            _meta: { toolName: 'test_tool', provenance: 'builtin' },
          }),
        );
      });
    });
  });

  // 【補足】resolveToolProvenance: ツールの出自（builtin / mcp / subagent）を判定する static メソッド。
  // SDK / Web UI は `_meta.provenance` と `_meta.serverId` を見て、組み込みツール・MCP サーバーのバッジ付き・
  // サブエージェントブロックを描き分ける。判定規則は
  //   subagentMeta あり → 'subagent' ／ `mcp__<server>__<tool>` → 'mcp' + serverId ／ それ以外 → 'builtin'。
  describe('resolveToolProvenance (#4175 F4 prereq, chiga0 #19 P0)', () => {
    // Pure static utility — exercise without an emitter instance.
    // 副作用の無い static ユーティリティなので、エミッターのインスタンス無しで検証する。
    it('classifies a plain tool name as builtin (no serverId)', () => {
      const out = ToolCallEmitter.resolveToolProvenance('shell');
      expect(out).toEqual({ provenance: 'builtin' });
    });

    it('classifies a tool name without mcp__ prefix as builtin', () => {
      const out = ToolCallEmitter.resolveToolProvenance('read_file');
      expect(out).toEqual({ provenance: 'builtin' });
    });

    it('classifies mcp__<server>__<tool> as mcp with serverId', () => {
      const out = ToolCallEmitter.resolveToolProvenance(
        'mcp__filesystem__read',
      );
      expect(out).toEqual({ provenance: 'mcp', serverId: 'filesystem' });
    });

    it('preserves underscores in the tool segment', () => {
      // Server segment is `playwright`; tool segment is `take_screenshot`
      // (with underscore inside the tool name — `split("__")` handles
      // this because we split on the double-underscore delimiter).
      //
      // 日本語
      // サーバー部分は `playwright`、ツール部分は `take_screenshot`
      // （ツール名の中にアンダースコアがある — 二重アンダースコアの区切りで分割するので
      // `split("__")` で正しく扱える）。
      const out = ToolCallEmitter.resolveToolProvenance(
        'mcp__playwright__take_screenshot',
      );
      expect(out).toEqual({ provenance: 'mcp', serverId: 'playwright' });
    });

    it('classifies malformed mcp__ prefix (only one segment) as builtin', () => {
      // No double-underscore delimiter past the prefix → not a valid
      // mcp tool name; fall back to builtin rather than stamping
      // garbage serverId.
      //
      // 日本語
      // プレフィックスの後に二重アンダースコアの区切りが無い → 正しい MCP ツール名ではない。
      // 不正な serverId を刻印するのではなく builtin にフォールバックする。
      const out = ToolCallEmitter.resolveToolProvenance('mcp__just_one');
      expect(out).toEqual({ provenance: 'builtin' });
    });

    it('classifies mcp__<empty>__<tool> as builtin (empty server segment)', () => {
      const out = ToolCallEmitter.resolveToolProvenance('mcp____read');
      expect(out).toEqual({ provenance: 'builtin' });
    });

    it('classifies any tool as subagent when subagentMeta is present', () => {
      // subagent takes precedence over mcp__ naming — a sub-agent
      // calling an MCP tool is rendered as "subagent block" not
      // "MCP block" in the UI.
      //
      // 日本語
      // mcp__ の命名より subagent が優先される — サブエージェントが MCP ツールを呼んだ場合、
      // UI では「MCP ブロック」ではなく「サブエージェントブロック」として描画される。
      const out = ToolCallEmitter.resolveToolProvenance('mcp__fs__read', {
        agentType: 'researcher',
      } as unknown as SubagentMeta);
      expect(out).toEqual({ provenance: 'subagent' });
    });

    it('classifies a plain builtin tool with subagentMeta as subagent', () => {
      const out = ToolCallEmitter.resolveToolProvenance('shell', {
        agentType: 'coder',
      } as unknown as SubagentMeta);
      expect(out).toEqual({ provenance: 'subagent' });
    });
  });

  // 【補足】判定した provenance が開始・結果・エラーの各フレームの `_meta` に実際に刻印されることの確認。
  // 結果フレームにも付けるのは、途中から再接続したクライアントが開始フレームを見ていなくても
  // 出自を再導出できるようにするため。
  describe('provenance stamping on emit (#4175 F4 prereq)', () => {
    it('stamps provenance:mcp + serverId on emitStart for mcp__ tools', async () => {
      await emitter.emitStart({
        toolName: 'mcp__github__create_issue',
        callId: 'call-mcp',
        args: { title: 'bug' },
      });
      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call',
          _meta: expect.objectContaining({
            toolName: 'mcp__github__create_issue',
            provenance: 'mcp',
            serverId: 'github',
          }),
        }),
      );
    });

    it('stamps provenance:subagent (no serverId) when subagentMeta present', async () => {
      await emitter.emitStart({
        toolName: 'shell',
        callId: 'call-sub',
        args: {},
        subagentMeta: { agentType: 'researcher' } as unknown as SubagentMeta,
      });
      const call = sendUpdateSpy.mock.calls[0][0];
      expect(call._meta.provenance).toBe('subagent');
      expect(call._meta.serverId).toBeUndefined();
    });

    it('stamps provenance on emitResult so reconnecting clients can re-derive it', async () => {
      await emitter.emitResult({
        toolName: 'mcp__db__query',
        callId: 'call-r',
        success: true,
        message: [],
      });
      const call = sendUpdateSpy.mock.calls[0][0];
      expect(call._meta.provenance).toBe('mcp');
      expect(call._meta.serverId).toBe('db');
    });

    it('stamps provenance on emitError as well', async () => {
      await emitter.emitError('call-e', 'mcp__fs__write', new Error('boom'));
      const call = sendUpdateSpy.mock.calls[0][0];
      expect(call._meta.provenance).toBe('mcp');
      expect(call._meta.serverId).toBe('fs');
    });
  });
});
