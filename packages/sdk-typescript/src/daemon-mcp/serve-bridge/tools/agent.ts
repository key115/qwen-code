/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントにプロンプトを送る `prompt` ツールと、実行中のプロンプトを
// 止める `prompt_cancel` ツールを定義する。tools/index.ts の allTools() から呼ばれる。
// 応答テキストは HTTP の戻り値ではなく、sse.ts が常時購読している SSE から PromptCollector に集まる。
// そのため「プロンプト送信 → HTTP 応答 → SSE の最終チャンク待ち」という 2 段階で完了を判定する。
import { z } from 'zod';
import { tool } from '../../tool.js';
import { formatJsonResult } from '../../formatters.js';
import type { BridgeState } from '../types.js';
import { createPromptCollector } from '../sse.js';
import { handler, resolveSessionId } from '../helpers.js';

// 【補足】tool() の戻り値はスキーマ型がツールごとに違うため any[] で返す（下の eslint 特殊コメントで警告を抑止）。
/* eslint-disable @typescript-eslint/no-explicit-any */
export function agentTools(state: BridgeState): any[] {
  return [
    tool(
      'prompt',
      // 【補足】第 2 引数の説明文は LLM（MCP クライアント側のモデル）が読むツール説明。
      // 「完了までブロックする」「HTTP 応答後に 30 秒の収集タイムアウトがある」「クライアント側で
      // 短いタイムアウトを設定しないこと」を伝えている。第 3 引数は Zod による入力スキーマで、
      // .describe() の文字列も引数説明として LLM に渡る。
      'Send a prompt to the qwen-code agent and wait for the full response. This tool blocks until the agent completes processing, which may take minutes for complex tasks. After the HTTP response returns, a 30s collection timeout guards against missing completion signals — if the SSE completion event is not received within 30s, partial text is returned with an error. Do not set a short client-side timeout.',
      {
        prompt: z.string().describe('The prompt text to send to the agent.'),
        session_id: z
          .string()
          .optional()
          .describe('Session ID. Uses default session if omitted.'),
      },
      handler(async (args) => {
        // 【補足】処理の流れ:
        // 1. セッション ID を決め、そのセッションの常時 SSE ストリームを取得する。
        // 2. 同時実行チェック後、新しい PromptCollector をストリームにセットする。
        // 3. daemon にプロンプトを送る（HTTP 応答はターン終了時に返る）。
        // 4. SSE の最終チャンクで収集器が解決されるのを最大 30 秒待つ。
        // 5. タイムアウト／中断／正常の 3 通りで結果を組み立てる。最後に必ず収集器を外す。
        const sessionId = resolveSessionId(state, args.session_id);

        // Use the persistent SSE stream established at session_create.
        // session_create で確立した常時 SSE ストリームを使う。
        const stream = state.eventStreams.get(sessionId);
        if (!stream) {
          throw new Error(
            'No SSE stream for session. Was the session created via session_create?',
          );
        }

        // Guard against concurrent prompts on the same session
        // 同じセッションでプロンプトが同時に実行されるのを防ぐ
        // 【補足】収集器は 1 ストリームに 1 つしか持てないため、2 本目を許すと応答テキストが混ざる。
        if (stream.activeCollector) {
          throw new Error(
            'Another prompt is already in progress for this session. Wait for it to complete or call prompt_cancel first.',
          );
        }

        // Install a new collector to capture this prompt's response chunks.
        // このプロンプトの応答チャンクを受け取るための新しい収集器をセットする。
        stream.lastActivityMs = Date.now();
        const collector = createPromptCollector();
        stream.activeCollector = collector;

        try {
          // Send prompt — response text arrives via the persistent SSE stream.
          // プロンプトを送信する — 応答テキストは常時 SSE ストリーム経由で届く。
          // 【補足】ここで await している間にも、SSE 側では collector.texts にテキストが溜まっていく。
          const result = await state.client.prompt(sessionId, {
            prompt: [{ type: 'text', text: args.prompt }],
          });

          // Wait for the collector to be resolved by _meta event (with timeout).
          // _meta イベントで収集器が解決されるのを待つ（タイムアウト付き）。
          // 【補足】Promise.race は先に決着した方を採用する。収集器の完了と 30 秒タイマーを競争させ、
          // どちらが勝ったかは timedOut フラグで判断する。
          const COLLECT_TIMEOUT_MS = 30000;
          let timedOut = false;
          let timeoutId: ReturnType<typeof setTimeout>;
          await Promise.race([
            collector.promise,
            new Promise<void>((r) => {
              timeoutId = setTimeout(() => {
                timedOut = true;
                r();
              }, COLLECT_TIMEOUT_MS);
            }),
          ]);
          clearTimeout(timeoutId!);

          // Guard against Promise.race microtask race: only treat as timeout
          // if collector was NOT already resolved by _meta
          //
          // 日本語
          // Promise.race のマイクロタスク（microtask）の競合対策: 収集器が _meta によって
          // すでに解決されていない場合に限りタイムアウトとして扱う。
          // 【補足】タイマー発火と収集器の解決がほぼ同時だと、timedOut が true でも収集器は完了済みのことがある。
          // その場合は正常完了として扱う。タイムアウト時はエージェントを cancel して途中テキストを isError で返す。
          if (timedOut && !collector.resolved) {
            try {
              await state.client.cancel(sessionId);
            } catch {
              /* best-effort （ベストエフォート: キャンセル失敗は無視する） */
            }
            const partialText = collector.texts.join('');
            return {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify(
                    {
                      session_id: sessionId,
                      stop_reason: 'timeout',
                      response: partialText || '(no text received)',
                      warning:
                        'Agent response may be incomplete. _meta event not received within 30s.',
                    },
                    null,
                    2,
                  ),
                },
              ],
              isError: true,
            };
          }

          // SSE disconnect or stopEventStream resolved the collector
          // SSE の切断または stopEventStream によって収集器が解決された
          if (collector.interrupted) {
            return {
              content: [
                {
                  type: 'text' as const,
                  text: JSON.stringify(
                    {
                      session_id: sessionId,
                      stop_reason: 'interrupted',
                      response:
                        collector.texts.join('') || '(no text received)',
                      warning:
                        'SSE stream was closed before the response completed.',
                    },
                    null,
                    2,
                  ),
                },
              ],
              isError: true,
            };
          }

          const responseText =
            collector.texts.join('') || '(task completed, no text output)';
          return formatJsonResult({
            session_id: sessionId,
            stop_reason: result.stopReason,
            response: responseText,
          });
        } finally {
          // Clear the collector regardless of outcome.
          // 結果がどうであれ収集器を外す。
          // 【補足】外し忘れると、次の prompt 呼び出しが「別のプロンプトが実行中」エラーになってしまう。
          stream.activeCollector = null;
        }
      }),
    ),

    tool(
      'prompt_cancel',
      'Cancel the currently active prompt in a session.',
      {
        session_id: z
          .string()
          .optional()
          .describe('Session ID. Uses default session if omitted.'),
      },
      handler(async (args) => {
        const sessionId = resolveSessionId(state, args.session_id);
        const stream = state.eventStreams.get(sessionId);
        // Best-effort cancel — must not prevent collector resolution
        // ベストエフォートのキャンセル — 収集器の解決を妨げてはならない
        try {
          await state.client.cancel(sessionId);
        } catch {
          /* best-effort （ベストエフォート） */
        }
        // Resolve active collector so the prompt handler returns immediately
        // 動作中の収集器を解決し、待機中の prompt ハンドラーがすぐ返るようにする
        if (stream?.activeCollector) {
          stream.activeCollector.interrupted = true;
          stream.activeCollector.resolve();
        }
        return formatJsonResult({ ok: true, sessionId });
      }),
    ),
  ];
}
