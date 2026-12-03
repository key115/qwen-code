/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: large-pipe-frame-observer.ts のユニットテスト。
// デーモンと ACP 子プロセス（`qwen --acp`）間の NDJSON パイプを流れる巨大な JSON-RPC フレーム
// （閾値 LARGE_PIPE_FRAME_THRESHOLD_BYTES = 256 KiB 以上）を検知し、中身を要約したメタ情報を
// ログ/テレメトリに出す仕組みを検証する。主な観点:
// - classifyLargePipeFrame(): フレームの種類（リクエスト/通知/レスポンス）と出所（sourceClass）の分類、
//   機密情報（sessionId 等）を含めないこと、文字列長・走査量・概算サイズに上限があること。
// - createLargePipeFrameObserver(): 閾値判定、ログのレート制限、ログ失敗を外に漏らさないこと。
// 実際のバイト数は bytes 引数で渡すので、テストでは巨大なメッセージを本当に作る必要はない。
import { describe, expect, it, vi } from 'vitest';
import { LOAD_REPLAY_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  classifyLargePipeFrame,
  createLargePipeFrameObserver,
  LARGE_PIPE_FRAME_EVENT_NAME,
  LARGE_PIPE_FRAME_THRESHOLD_BYTES,
} from './large-pipe-frame-observer.js';

describe('large pipe frame observer', () => {
  // 【補足】閾値より 1 バイト小さいフレームは分類結果が undefined で、ログもテレメトリも出ない。
  // 全メッセージに対して呼ばれる観測器なので、通常サイズでは何もしない（オーバーヘッドを抑える）ことが重要。
  it('does not classify or log frames below the large-frame threshold', () => {
    const daemonLog = { warn: vi.fn() };
    const emitTelemetryLog = vi.fn();
    const observe = createLargePipeFrameObserver({
      daemonLog,
      emitTelemetryLog,
    });

    observe({
      direction: 'inbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES - 1,
      message: { jsonrpc: '2.0', method: 'session/update' },
    });

    expect(
      classifyLargePipeFrame({
        direction: 'inbound',
        bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES - 1,
        message: { jsonrpc: '2.0', method: 'session/update' },
      }),
    ).toBeUndefined();
    expect(daemonLog.warn).not.toHaveBeenCalled();
    expect(emitTelemetryLog).not.toHaveBeenCalled();
  });

  // 【補足】ツール実行結果の更新通知（session/update の tool_call_update）を分類する代表ケース。
  // - 本文テキストや rawOutput は中身ではなくバイト数（maxContentTextBytes 等）だけを記録する。
  // - 長いツール名は 128 文字に切り詰める（ログ属性の肥大化防止）。
  // - sessionId のような識別子はログに含めない（機密保護）。
  it('classifies large session/update tool_call_update frames without sensitive identifiers', () => {
    const contentText = 'x'.repeat(64);
    const rawOutput = 'y'.repeat(96);
    const longToolName = 'tool-'.padEnd(160, 'n');

    const context = classifyLargePipeFrame({
      direction: 'inbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message: {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'secret-session',
          update: {
            sessionUpdate: 'tool_call_update',
            content: [
              {
                type: 'content',
                content: { type: 'text', text: contentText },
              },
            ],
            rawOutput,
            _meta: {
              toolName: longToolName,
              provenance: 'mcp',
            },
          },
        },
      },
    });

    expect(context).toMatchObject({
      direction: 'inbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      thresholdBytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      messageKind: 'notification',
      method: 'session/update',
      sourceClass: 'session_update_notification',
      sessionUpdate: 'tool_call_update',
      toolProvenance: 'mcp',
      maxContentTextBytes: Buffer.byteLength(contentText, 'utf8'),
      maxRawOutputTextBytes: Buffer.byteLength(rawOutput, 'utf8'),
      rawOutputKind: 'string',
    });
    expect(context?.['toolName']).toHaveLength(128);
    expect(context).not.toHaveProperty('sessionId');
  });

  // 【補足】session/load の応答に、過去の会話履歴（updates）が _meta[LOAD_REPLAY_META_KEY] として
  // 一括で埋め込まれている場合、sourceClass='load_session_bulk_replay_response' と分類し、更新件数を数える。
  // 長い会話を復元するときにフレームが巨大化しやすいため、専用の分類がある。
  it('classifies loadSession bulk replay responses from response metadata', () => {
    const contentText = 'loaded answer';

    const context = classifyLargePipeFrame({
      direction: 'outbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message: {
        jsonrpc: '2.0',
        id: 1,
        result: {
          _meta: {
            [LOAD_REPLAY_META_KEY]: {
              v: 1,
              partial: false,
              updates: [
                {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: contentText },
                },
              ],
            },
          },
        },
      },
    });

    expect(context).toMatchObject({
      direction: 'outbound',
      messageKind: 'response',
      sourceClass: 'load_session_bulk_replay_response',
      updateCount: 1,
      maxContentTextBytes: Buffer.byteLength(contentText, 'utf8'),
    });
  });

  // 【補足】特別な形を持たない一般的なレスポンスは、成功（result）でもエラー（error）でも
  // 'jsonrpc_response' に分類される。id があり method が無いものがレスポンス、という JSON-RPC の規約による。
  it('classifies generic JSON-RPC result and error responses', () => {
    expect(
      classifyLargePipeFrame({
        direction: 'outbound',
        bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
        message: { jsonrpc: '2.0', id: 1, result: { ok: true } },
      }),
    ).toMatchObject({
      messageKind: 'response',
      sourceClass: 'jsonrpc_response',
    });
    expect(
      classifyLargePipeFrame({
        direction: 'outbound',
        bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
        message: {
          jsonrpc: '2.0',
          id: 2,
          error: { code: -32000, message: 'failed' },
        },
      }),
    ).toMatchObject({
      messageKind: 'response',
      sourceClass: 'jsonrpc_response',
    });
  });

  // 【補足】リクエスト（id と method がある）の method 名が異常に長くても、ログ属性は 128 文字に切り詰める。
  // 外部から来た値をそのままログに出すとログが膨れるため。
  it('bounds string attribution fields from generic JSON-RPC requests', () => {
    const context = classifyLargePipeFrame({
      direction: 'inbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message: {
        jsonrpc: '2.0',
        id: 1,
        method: 'x'.repeat(512),
      },
    });

    expect(context).toMatchObject({
      messageKind: 'request',
      sourceClass: 'jsonrpc_request',
    });
    expect(context?.['method']).toHaveLength(128);
  });

  // 【補足】method が 'session/update' でも id が付いていればリクエストであり通知ではない。
  // 通知（id なし）だけを 'session_update_notification' と分類する、という境界の確認。
  it('does not classify session/update requests as notifications', () => {
    const context = classifyLargePipeFrame({
      direction: 'inbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message: {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/update',
        params: { update: { sessionUpdate: 'agent_message_chunk' } },
      },
    });

    expect(context).toMatchObject({
      messageKind: 'request',
      method: 'session/update',
      sourceClass: 'jsonrpc_request',
    });
  });

  // 【補足】qwen/session/loadUpdates（更新履歴を取得する独自メソッド）の応答は、result 直下に
  // updates 配列と startTime を持つ形で判別し、'load_updates_response' と分類する。
  // rawOutput がオブジェクトの場合は JSON 化した概算バイト数（maxRawOutputApproxBytes）を記録する。
  it('classifies qwen/session/loadUpdates responses', () => {
    const context = classifyLargePipeFrame({
      direction: 'outbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message: {
        jsonrpc: '2.0',
        id: 2,
        result: {
          updates: [
            {
              sessionUpdate: 'tool_call_update',
              rawOutput: { type: 'task_execution' },
            },
            { sessionUpdate: 'agent_message_chunk' },
          ],
          startTime: '2026-07-05T00:00:00.000Z',
        },
      },
    });

    expect(context).toMatchObject({
      messageKind: 'response',
      sourceClass: 'load_updates_response',
      updateCount: 2,
      maxRawOutputApproxBytes: Buffer.byteLength(
        JSON.stringify({ type: 'task_execution' }),
        'utf8',
      ),
      rawOutputKind: 'object',
    });
  });

  // 【補足】巨大なオブジェクトの rawOutput でも、JSON.stringify で全体を文字列化せず、
  // 予算（閾値と同じバイト数）に達した時点で打ち切って Capped=true を付ける。
  // toJSON が呼ばれたら例外を投げる仕掛けで、「stringify を使っていない」ことを検証している。
  // 観測のために巨大な文字列を作るとメモリと CPU を浪費するため。
  it('caps object rawOutput byte approximation without full stringification', () => {
    const rawOutput = {
      payload: 'x'.repeat(LARGE_PIPE_FRAME_THRESHOLD_BYTES * 2),
      toJSON: () => {
        throw new Error('rawOutput should not be stringified');
      },
    };

    const context = classifyLargePipeFrame({
      direction: 'outbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message: {
        jsonrpc: '2.0',
        id: 3,
        result: {
          updates: [
            {
              sessionUpdate: 'tool_call_update',
              rawOutput,
            },
          ],
          startTime: '2026-07-05T00:00:00.000Z',
        },
      },
    });

    expect(context).toMatchObject({
      sourceClass: 'load_updates_response',
      maxRawOutputApproxBytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      maxRawOutputApproxBytesCapped: true,
      rawOutputKind: 'object',
    });
  });

  // 【補足】自分自身を参照する循環オブジェクトでも、無限再帰や例外にならず、深さ上限で打ち切って
  // Capped=true になることを確認する。JSON.stringify なら循環参照で例外になるケース。
  it('handles cyclic object rawOutput without throwing from attribution', () => {
    const rawOutput: Record<string, unknown> = {};
    rawOutput['self'] = rawOutput;
    let context: ReturnType<typeof classifyLargePipeFrame> = undefined;

    expect(
      () =>
        (context = classifyLargePipeFrame({
          direction: 'outbound',
          bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
          message: {
            jsonrpc: '2.0',
            id: 4,
            result: {
              updates: [
                {
                  sessionUpdate: 'tool_call_update',
                  rawOutput,
                },
              ],
              startTime: '2026-07-05T00:00:00.000Z',
            },
          },
        })),
    ).not.toThrow();

    expect(context).toMatchObject({
      sourceClass: 'load_updates_response',
      maxRawOutputApproxBytesCapped: true,
      rawOutputKind: 'object',
    });
  });

  // 【補足】種類の違う更新が混在する場合（mixedSessionUpdate=true）、代表として記録する
  // sessionUpdate/toolName は「最もバイト数が大きい更新」のものを採用する。
  // ここでは小さなテキストより 256 バイトの shell 出力が支配的なので、そちらが選ばれる。
  it('uses byte-dominant update attribution for mixed bulk updates', () => {
    const rawOutput = 'r'.repeat(256);
    const context = classifyLargePipeFrame({
      direction: 'outbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message: {
        jsonrpc: '2.0',
        id: 3,
        result: {
          _meta: {
            [LOAD_REPLAY_META_KEY]: {
              updates: [
                {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'small' },
                },
                {
                  sessionUpdate: 'tool_call_update',
                  rawOutput,
                  _meta: { toolName: 'shell', provenance: 'builtin' },
                },
              ],
            },
          },
        },
      },
    });

    expect(context).toMatchObject({
      sourceClass: 'load_session_bulk_replay_response',
      updateCount: 2,
      mixedSessionUpdate: true,
      sessionUpdate: 'tool_call_update',
      toolName: 'shell',
      toolProvenance: 'builtin',
      maxRawOutputTextBytes: Buffer.byteLength(rawOutput, 'utf8'),
      rawOutputKind: 'string',
    });
  });

  // 【補足】より大きい更新が sessionUpdate やツール名を持っていない場合、先に得た情報（shell / builtin）を
  // 消さずに残す。サイズの最大値だけは大きい方に更新される。
  it('preserves existing attribution when a larger update omits it', () => {
    const largerRawOutput = 'r'.repeat(256);
    const context = classifyLargePipeFrame({
      direction: 'outbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message: {
        jsonrpc: '2.0',
        id: 4,
        result: {
          _meta: {
            [LOAD_REPLAY_META_KEY]: {
              updates: [
                {
                  sessionUpdate: 'tool_call_update',
                  rawOutput: 'small',
                  _meta: { toolName: 'shell', provenance: 'builtin' },
                },
                {
                  rawOutput: largerRawOutput,
                },
              ],
            },
          },
        },
      },
    });

    expect(context).toMatchObject({
      sourceClass: 'load_session_bulk_replay_response',
      updateCount: 2,
      sessionUpdate: 'tool_call_update',
      toolName: 'shell',
      toolProvenance: 'builtin',
      maxRawOutputTextBytes: Buffer.byteLength(largerRawOutput, 'utf8'),
      rawOutputKind: 'string',
    });
  });

  // 【補足】走査量の上限を確認する:
  // - updates が 501 件あっても要約するのは 500 件（先頭と末尾から半分ずつ = 'prefix_and_suffix'）。
  // - content が 64 段の入れ子でも深さ上限で打ち切るので、奥の 'too-deep' は計測されず、
  //   先頭の 'sampled' のサイズだけが maxContentTextBytes になる。
  it('caps shallow update and content traversal work', () => {
    let nestedContent: unknown = { type: 'text', text: 'too-deep' };
    for (let i = 0; i < 64; i += 1) {
      nestedContent = { content: nestedContent };
    }
    const updates = Array.from({ length: 501 }, (_, index) => ({
      sessionUpdate: 'agent_message_chunk',
      content: index === 0 ? { type: 'text', text: 'sampled' } : nestedContent,
    }));

    const context = classifyLargePipeFrame({
      direction: 'outbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message: {
        jsonrpc: '2.0',
        id: 5,
        result: {
          _meta: {
            [LOAD_REPLAY_META_KEY]: {
              updates,
            },
          },
        },
      },
    });

    expect(context).toMatchObject({
      updateCount: 501,
      summarizedUpdateCount: 500,
      summarizedUpdateStrategy: 'prefix_and_suffix',
      maxContentTextBytes: Buffer.byteLength('sampled', 'utf8'),
    });
  });

  // 【補足】先頭だけを見る実装だと、末尾にある巨大な出力（300 KiB の shell 出力）を見逃す。
  // 末尾側もサンプリングしているので、最後の tool_call_update が原因として記録されることを確認する。
  it('samples suffix updates so late large payloads are attributed', () => {
    const rawOutput = 'r'.repeat(300 * 1024);
    const updates = [
      ...Array.from({ length: 500 }, () => ({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'x' },
      })),
      {
        sessionUpdate: 'tool_call_update',
        rawOutput,
        _meta: { toolName: 'shell', provenance: 'builtin' },
      },
    ];

    const context = classifyLargePipeFrame({
      direction: 'outbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message: {
        jsonrpc: '2.0',
        id: 6,
        result: {
          _meta: {
            [LOAD_REPLAY_META_KEY]: {
              updates,
            },
          },
        },
      },
    });

    expect(context).toMatchObject({
      sourceClass: 'load_session_bulk_replay_response',
      updateCount: 501,
      summarizedUpdateCount: 500,
      summarizedUpdateStrategy: 'prefix_and_suffix',
      sessionUpdate: 'tool_call_update',
      toolName: 'shell',
      toolProvenance: 'builtin',
      maxRawOutputTextBytes: Buffer.byteLength(rawOutput, 'utf8'),
      rawOutputKind: 'string',
    });
  });

  // 【補足】ログのレート制限。logLimit=2、windowMs=1000 に設定し、時刻は now 変数で手動制御する。
  // 1. 時刻 0 で 3 回観測 → 2 回だけログ出力し、3 回目は抑制（suppressed）される。
  // 2. 時刻 1001（次のウィンドウ）で観測 → ログが出て、前ウィンドウで抑制した件数（1）と
  //    そのウィンドウ開始時刻（0）が添えられる。テレメトリにも同じ情報が送られる。
  // 巨大フレームが連発してもログが洪水にならず、かつ抑制した事実は失われないことを保証する。
  it('rate limits large-frame logs and reports suppressed samples on the next log', () => {
    let now = 0;
    const daemonLog = { warn: vi.fn() };
    const emitTelemetryLog = vi.fn();
    const observe = createLargePipeFrameObserver({
      daemonLog,
      emitTelemetryLog,
      logLimit: 2,
      now: () => now,
      windowMs: 1_000,
    });
    const message = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk' } },
    };

    observe({
      direction: 'inbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message,
    });
    observe({
      direction: 'inbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message,
    });
    observe({
      direction: 'inbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message,
    });
    now = 1_001;
    observe({
      direction: 'inbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message,
    });

    expect(daemonLog.warn).toHaveBeenCalledTimes(3);
    expect(daemonLog.warn.mock.calls[2]?.[1]).toMatchObject({
      suppressedCount: 1,
      suppressedWindowStartMs: 0,
    });
    expect(emitTelemetryLog).toHaveBeenCalledWith(
      'Large ACP pipe frame observed.',
      expect.objectContaining({
        suppressedCount: 1,
        suppressedWindowStartMs: 0,
      }),
      expect.objectContaining({ eventName: LARGE_PIPE_FRAME_EVENT_NAME }),
    );
  });

  // 【補足】テレメトリ送信関数（emitTelemetryLog）は省略可能。無くてもデーモンログには出力される。
  it('logs without a telemetry hook', () => {
    const daemonLog = { warn: vi.fn() };
    const observe = createLargePipeFrameObserver({ daemonLog });

    observe({
      direction: 'inbound',
      bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
      message: {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { update: { sessionUpdate: 'agent_message_chunk' } },
      },
    });

    expect(daemonLog.warn).toHaveBeenCalledWith(
      'large ACP pipe frame observed',
      expect.objectContaining({
        sourceClass: 'session_update_notification',
      }),
    );
  });

  // 【補足】ログやテレメトリが例外を投げても観測器の外には漏らさない。
  // 観測器はパイプの送受信処理の途中で呼ばれるため、ここで例外が漏れると ACP 通信そのものが壊れてしまう。
  it('does not let logging failures escape the observer', () => {
    const observe = createLargePipeFrameObserver({
      daemonLog: {
        warn: () => {
          throw new Error('log failed');
        },
      },
      emitTelemetryLog: () => {
        throw new Error('telemetry failed');
      },
    });

    expect(() =>
      observe({
        direction: 'inbound',
        bytes: LARGE_PIPE_FRAME_THRESHOLD_BYTES,
        message: {
          jsonrpc: '2.0',
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk' } },
        },
      }),
    ).not.toThrow();
  });
});
