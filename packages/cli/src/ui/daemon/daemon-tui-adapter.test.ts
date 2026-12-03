/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  ContentBlock,
  RequestPermissionRequest,
} from '@agentclientprotocol/sdk';
import {
  createDaemonTuiReducerState,
  DaemonTuiAdapter,
  reduceDaemonEventToTuiUpdates,
  type DaemonTuiEvent,
  type DaemonTuiSessionClient,
} from './daemon-tui-adapter.js';
import { SUPERSEDED_FINDINGS_MESSAGE } from '../utils/findings-coalescing.js';
import { ToolCallStatus } from '../types.js';

// 【補足】このファイルの役割: daemon-tui-adapter.ts のユニットテスト。
// デーモン（バックグラウンドで動くエージェント本体）から ACP 形式で届くイベントを、
// Ink TUI の履歴アイテム・ツールカード・権限要求などの UI 更新に変換する部分を検証する。
// 大きく 2 部構成:
// 1. reduceDaemonEventToTuiUpdates（純粋な変換関数）: 各イベント種別の変換結果と、
//    信頼境界の外から来る文字列のサニタイズ（ANSI エスケープ '\x1b[..'、OSC '\x1b]..\x07'、
//    C1 制御文字 '\x9b'、双方向制御文字 '\u202e'、'\r' や NUL など）を確認する。
// 2. DaemonTuiAdapter（イベント購読ループ + RPC 送信）: 偽のイベントキューと偽のセッションを使って
//    購読開始・停止・再接続位置（lastEventId）・各 RPC の転送とエラー報告を確認する。

// 【補足】テスト用の非同期イベントキュー。AsyncGenerator を手書きで実装しており、
// `for await` で読む側（アダプターのイベントポンプ）に対し、テストから push/close/fail で
// イベント投入・正常終了・異常終了を任意のタイミングで起こせる。
// next() はキューが空なら Promise を返して待機し（waiters に積む）、push() で起こされる。
// Java でいうと BlockingQueue を Iterator として包んだものに近い。
class EventQueue implements AsyncGenerator<DaemonTuiEvent> {
  private events: DaemonTuiEvent[] = [];
  private waiters: Array<{
    resolve: (value: IteratorResult<DaemonTuiEvent>) => void;
    reject: (error: unknown) => void;
  }> = [];
  private closed = false;
  private failure: unknown;

  async next(): Promise<IteratorResult<DaemonTuiEvent>> {
    if (this.failure) {
      throw this.failure;
    }
    const event = this.events.shift();
    if (event) {
      return { done: false, value: event };
    }
    if (this.closed) {
      return { done: true, value: undefined };
    }
    return await new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  async return(): Promise<IteratorResult<DaemonTuiEvent>> {
    this.close();
    return { done: true, value: undefined };
  }

  async throw(error?: unknown): Promise<IteratorResult<DaemonTuiEvent>> {
    this.close();
    throw error;
  }

  [Symbol.asyncIterator](): AsyncGenerator<DaemonTuiEvent> {
    return this;
  }

  push(event: DaemonTuiEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value: event });
      return;
    }
    this.events.push(event);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ done: true, value: undefined });
    }
  }

  fail(error: unknown): void {
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error);
    }
  }
}

// 【補足】アダプターが使うセッションクライアント（DaemonTuiSessionClient）の偽物。
// 各 RPC を vi.fn にして、呼び出し引数の検証や失敗の注入ができるようにしている。
interface FakeSession extends DaemonTuiSessionClient {
  prompt: ReturnType<typeof vi.fn>;
  events: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  setModel: ReturnType<typeof vi.fn>;
  respondToPermission: ReturnType<typeof vi.fn>;
}

// 【補足】偽セッションを作る。events() は渡された中断シグナル（AbortSignal）が abort されたら
// キューを閉じるよう登録し、アダプターの stop() でイベントループが終わる本物の挙動を再現する。
function createFakeSession(events: EventQueue): FakeSession {
  return {
    sessionId: 'session-1',
    workspaceCwd: '/repo',
    lastEventId: undefined,
    prompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
    events: vi.fn((opts?: { signal?: AbortSignal }) => {
      opts?.signal?.addEventListener('abort', () => events.close(), {
        once: true,
      });
      return events;
    }),
    cancel: vi.fn().mockResolvedValue(undefined),
    setModel: vi.fn().mockResolvedValue({}),
    respondToPermission: vi.fn().mockResolvedValue(true),
  };
}

// 【補足】非同期のイベントポンプが追いつくまで、アサーションを最大 20 回リトライする簡易ヘルパー。
// 毎回 setTimeout(0) でイベントループを 1 周回してから再評価する。
async function waitFor(assertion: () => void): Promise<void> {
  let lastError: unknown;
  for (let i = 0; i < 20; i += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  throw lastError;
}

// 【補足】イベント 1 件 → UI 更新の配列、という変換関数のテスト群。
// 第 2 引数 state（createDaemonTuiReducerState）はツール呼び出しの蓄積状態で、省略時は毎回新規。
describe('reduceDaemonEventToTuiUpdates', () => {
  // 【補足】ライフサイクル情報（_meta.toolLifecycle）だけの更新で、未知の toolCallId のツールカードを
  // 勝手に作らない（親のない「孤児」カードが表示されない）ことを確認する。
  it('does not create orphan tool cards for lifecycle-only updates', () => {
    const state = createDaemonTuiReducerState();
    const updates = reduceDaemonEventToTuiUpdates(
      {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 's',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'orphan',
            _meta: { toolLifecycle: { v: 1, phase: 'ended' } },
          },
        },
      },
      state,
    );
    expect(updates).toEqual([]);
    expect(state.toolCallsById.size).toBe(0);
  });

  // 【補足】Advisor（レビュー助言ツール）の構造化結果は文字列化せず構造のまま渡しつつ、
  // 各フィールドから OSC エスケープ（端末タイトル書き換え）を除去することを確認する。
  it('preserves a sanitized Advisor review as structured output', () => {
    const updates = reduceDaemonEventToTuiUpdates({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tool-advisor',
          kind: 'advisor',
          title: 'Consult Advisor',
          status: 'completed',
          rawOutput: {
            type: 'advisor_review',
            verdict: 'Check\x1b]0;bad\x07 the edge case.',
            risks: 'Retries may be missing.',
            missingEvidence: 'No failing test output.',
            recommendation: 'Add a regression test.',
          },
        },
      },
    });

    expect(updates).toMatchObject([
      {
        type: 'tool_group_update',
        item: {
          tools: [
            {
              resultDisplay: {
                type: 'advisor_review',
                verdict: 'Check the edge case.',
                risks: 'Retries may be missing.',
                missingEvidence: 'No failing test output.',
                recommendation: 'Add a regression test.',
              },
            },
          ],
        },
      },
    ]);
  });

  // 【補足】シェル実行結果（shell_result）は表示用の text だけを使い（生の output では置き換えない）、
  // ANSI カラーコードを除去した文字列として表示することを確認する。
  it('renders structured shell results as sanitized display text', () => {
    const updates = reduceDaemonEventToTuiUpdates({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'shell-1',
          status: 'completed',
          rawOutput: {
            type: 'shell_result',
            version: 1,
            text: '\x1b[32mHealth check complete\x1b[0m',
            output: 'raw stdout must not replace display text',
            directory: '/workspace',
            exitCode: 0,
            signal: null,
            pid: 42,
            error: null,
            outcome: 'completed',
            notices: [],
            truncated: false,
            outputFiles: [],
          },
        },
      },
    });
    expect(updates).toMatchObject([
      {
        type: 'tool_group_update',
        item: { tools: [{ resultDisplay: 'Health check complete' }] },
      },
    ]);
  });

  // 【補足】ユーザーへの質問ツールの回答も text を表示文字列として使い、エスケープを除去する。
  it('renders structured question answers as sanitized display text', () => {
    const updates = reduceDaemonEventToTuiUpdates({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'ask-1',
          status: 'completed',
          rawOutput: {
            type: 'ask_user_question_answers',
            text: '\x1b[31mSelected Staging\x1b[0m',
            answers: [{ question: 'Deploy where?', answer: 'Staging' }],
          },
        },
      },
    });

    expect(updates).toMatchObject([
      {
        type: 'tool_group_update',
        item: { tools: [{ resultDisplay: 'Selected Staging' }] },
      },
    ]);
  });

  // 【補足】vision bridge（画像/PDF を視覚モデルで文字起こしする仕組み）の通知は構造のまま渡し、
  // OSC エスケープや双方向制御文字（\u202e: 右から左への上書き。表示偽装に悪用される）を除去する。
  it('preserves a sanitized vision bridge notice as structured output', () => {
    const updates = reduceDaemonEventToTuiUpdates({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tool-pdf',
          kind: 'read_file',
          title: 'Read PDF',
          status: 'completed',
          rawOutput: {
            type: 'vision_bridge_notice',
            summary: 'Transcribed\x1b]0;bad\x07 PDF pages 1-4',
            notice: 'Converted via qwen-vl-max.\u202e',
          },
        },
      },
    });

    expect(updates).toMatchObject([
      {
        type: 'tool_group_update',
        item: {
          tools: [
            {
              resultDisplay: {
                type: 'vision_bridge_notice',
                summary: 'Transcribed PDF pages 1-4',
                notice: 'Converted via qwen-vl-max.',
              },
            },
          ],
        },
      },
    ]);
  });

  // 【補足】ReportFindings ツールの指摘一覧（findings_list）は、形が正しければ構造化表示のまま渡す。
  it('preserves a findings_list result as structured output', () => {
    const updates = reduceDaemonEventToTuiUpdates({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tool-findings',
          kind: 'think',
          title: 'ReportFindings',
          status: 'completed',
          rawOutput: {
            type: 'findings_list',
            level: 'high',
            // Compaction's eviction count is part of the trusted shape and
            // must pass the boundary, or a compacted re-report degrades to
            // text exactly where the omission matters.
            // 圧縮（compaction）で省いた件数も信頼できる形の一部であり、境界を通過させる必要がある。
            // さもないと、圧縮後の再報告が、まさに省略が重要な場面でテキスト表示に劣化してしまう。
            omittedFindings: 3,
            findings: [
              {
                id: 'R1-1',
                severity: 'Critical',
                confidence: 'high',
                file: 'src/foo.ts',
                line: 42,
                summary: 'wrong return value on cold cache',
                shortSummary: 'wrong return value on cold cache',
                failureScenario: 'first call after start returns undefined',
              },
            ],
          },
        },
      },
    });

    expect(updates).toMatchObject([
      {
        type: 'tool_group_update',
        item: {
          tools: [
            {
              resultDisplay: {
                type: 'findings_list',
                level: 'high',
                omittedFindings: 3,
                findings: [
                  {
                    id: 'R1-1',
                    severity: 'Critical',
                    file: 'src/foo.ts',
                    line: 42,
                    shortSummary: 'wrong return value on cold cache',
                  },
                ],
              },
            },
          ],
        },
      },
    ]);
  });

  it('replaces the previous findings list in the projection when a new one arrives', () => {
    // The daemon reducer holds one logical report: a delivered findings list
    // supersedes the earlier call's list instead of rendering beside it.
    // デーモン用の reducer は論理的に 1 つのレポートだけを保持する。新しく届いた指摘一覧は、
    // 以前の呼び出しの一覧と並べて表示するのではなく、それを置き換える（古い方は「置き換え済み」メッセージになる）。
    const state = createDaemonTuiReducerState();
    const findingsEvent = (toolCallId: string, outcome?: string) => ({
      id: 1,
      v: 1 as const,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          kind: 'think',
          title: 'ReportFindings',
          status: 'completed',
          rawOutput: {
            type: 'findings_list',
            level: 'high',
            findings: [
              {
                id: 'R1-1',
                severity: 'Critical',
                confidence: 'high',
                file: 'src/foo.ts',
                line: 42,
                summary: 'wrong return value on cold cache',
                shortSummary: 'wrong return value on cold cache',
                failureScenario: 'first call after start returns undefined',
                ...(outcome ? { outcome } : {}),
              },
            ],
          },
        },
      },
    });

    reduceDaemonEventToTuiUpdates(findingsEvent('tool-report-1'), state);
    const updates = reduceDaemonEventToTuiUpdates(
      findingsEvent('tool-report-2', 'fixed'),
      state,
    );

    const group = updates.find((u) => u.type === 'tool_group_update');
    expect(group).toBeDefined();
    if (!group || group.type !== 'tool_group_update') return;
    expect(group.item.tools).toHaveLength(2);
    const byId = Object.fromEntries(
      group.item.tools.map((tool) => [tool.callId, tool]),
    );
    expect(byId['tool-report-1'].resultDisplay).toBe(
      SUPERSEDED_FINDINGS_MESSAGE,
    );
    expect(byId['tool-report-2'].resultDisplay).toMatchObject({
      type: 'findings_list',
      findings: [{ id: 'R1-1', outcome: 'fixed' }],
    });
  });

  it('falls back to text for findings_list payloads that fail the shape check', () => {
    // The daemon boundary must not hand FindingsDisplay a payload it would
    // read `findings.length` off — a discriminator-only shape used to crash
    // the TUI.
    // デーモンとの境界では、FindingsDisplay が `findings.length` を読みに行くような不正なペイロードを
    // 渡してはならない。type 判別子だけの形のデータで、かつて TUI がクラッシュしていた。
    // 【補足】下の各ペイロード（findings 欠落・必須項目欠落・配列でない・未知の level・未知の outcome）は
    // すべて構造化表示ではなく文字列（JSON 文字列化）にフォールバックすることを確認する。
    const payloads: unknown[] = [
      { type: 'findings_list' },
      { type: 'findings_list', findings: [{ severity: 'Critical' }] },
      { type: 'findings_list', findings: 'not-an-array' },
      { type: 'findings_list', level: 'ultra', findings: [] },
      {
        type: 'findings_list',
        findings: [
          {
            severity: 'Critical',
            file: 'a.ts',
            summary: 's',
            shortSummary: 's',
            failureScenario: 'f',
            outcome: 'wontfix',
          },
        ],
      },
    ];
    for (const rawOutput of payloads) {
      const updates = reduceDaemonEventToTuiUpdates({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-findings-bad',
            kind: 'think',
            title: 'ReportFindings',
            status: 'completed',
            rawOutput,
          },
        },
      });
      const resultDisplay = (
        updates[0] as {
          item: { tools: Array<{ resultDisplay: unknown }> };
        }
      ).item.tools[0].resultDisplay;
      expect(typeof resultDisplay).toBe('string');
      expect(resultDisplay as string).toContain('findings_list');
    }
  });

  it('falls back to text for malformed findings_list payloads even when permissive keys are present', () => {
    // A `findings_list` record must be judged by its full shape BEFORE the
    // permissive display arms run: `ansiOutput`/`fileDiff` keys used to
    // short-circuit the OR chain and smuggle an unvalidated payload through
    // as structured output, which then crashed FindingsDisplay.
    // `findings_list` レコードは、判定の緩い他の表示形式の分岐が動く「前に」、完全な形で検証しなければならない。
    // 以前は `ansiOutput`/`fileDiff` キーがあると OR 条件が短絡評価で真になり、未検証のペイロードが
    // 構造化出力としてすり抜け、FindingsDisplay をクラッシュさせていた。
    const payloads: unknown[] = [
      {
        type: 'findings_list',
        ansiOutput: '',
        findings: [{ severity: 'bogus' }],
      },
      { type: 'findings_list', fileDiff: '--- a\n+++ b', findings: null },
      { type: 'findings_list', ansiOutput: 'x' },
    ];
    for (const rawOutput of payloads) {
      const updates = reduceDaemonEventToTuiUpdates({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tool-findings-bypass',
            kind: 'think',
            title: 'ReportFindings',
            status: 'completed',
            rawOutput,
          },
        },
      });
      const resultDisplay = (
        updates[0] as {
          item: { tools: Array<{ resultDisplay: unknown }> };
        }
      ).item.tools[0].resultDisplay;
      expect(typeof resultDisplay).toBe('string');
      expect(resultDisplay as string).toContain('findings_list');
    }
  });

  // 【補足】主要イベントの変換をまとめて確認する大きなテスト:
  // - user_message_chunk（ユーザー発話のエコー）は表示しない
  // - agent_message_chunk はサニタイズして gemini_content（モデル応答）履歴に
  // - agent_thought_chunk（モデルの思考過程）は履歴に出さない
  // - plan は番号付きの info テキストに
  // - tool_call_update はツールカード（tool_group_update）に。mcp_app の HTML 本体は TUI に流さず fallbackText を表示
  // - model_switched は状態更新 + info メッセージ、session_died / client_evicted / stream_error は切断通知 + エラー履歴
  it('maps assistant, tool, model, and disconnect daemon events while suppressing thought history', () => {
    expect(
      reduceDaemonEventToTuiUpdates({
        id: 0,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'hello' },
          },
        },
      }),
    ).toEqual([]);

    expect(
      reduceDaemonEventToTuiUpdates({
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '\u202e\x9b31mhe\rllo\x00' },
          },
        },
      }),
    ).toEqual([
      {
        type: 'history',
        item: { type: 'gemini_content', text: 'hello' },
        daemonEventId: 1,
      },
    ]);

    expect(
      reduceDaemonEventToTuiUpdates({
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'thinking' },
          },
        },
      }),
    ).toEqual([]);

    expect(
      reduceDaemonEventToTuiUpdates({
        id: 20,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'session-1',
          update: {
            sessionUpdate: 'plan',
            entries: [
              {
                status: '\x1b]0;bad\x07pending',
                content: '\x1b[31mfinish this\x1b[0m',
              },
            ],
          },
        },
      }),
    ).toEqual([
      {
        type: 'history',
        item: { type: 'info', text: '1. [pending] finish this' },
        daemonEventId: 20,
      },
    ]);

    const toolUpdates = reduceDaemonEventToTuiUpdates({
      id: 3,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tool-1',
          kind: '\x1b]0;bad\x07read_file',
          title: '\x1b[31mRead file\x1b[0m',
          status: 'completed',
          rawOutput: '\x1b[31m3 lines\x1b[0m',
        },
      },
    });
    expect(toolUpdates).toHaveLength(1);
    expect(toolUpdates[0]).toMatchObject({
      type: 'tool_group_update',
      item: {
        type: 'tool_group',
        tools: [
          {
            callId: 'tool-1',
            name: 'read_file',
            description: 'Read file',
            status: ToolCallStatus.Success,
            resultDisplay: '3 lines',
          },
        ],
      },
      daemonEventId: 3,
    });

    const mcpAppHtml = `<main>PROBE_MCP_APP_HTML${'x'.repeat(200)}</main>`;
    const mcpAppUpdates = reduceDaemonEventToTuiUpdates({
      id: 31,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tool-app',
          kind: 'mcp',
          title: 'Show dashboard',
          status: 'completed',
          rawOutput: {
            type: 'mcp_app',
            serverName: 'demo',
            resourceUri: 'ui://demo/dashboard',
            html: mcpAppHtml,
            toolResult: {
              content: [{ type: 'text', text: 'Dashboard ready' }],
            },
            toolArguments: {},
            fallbackText: 'Dashboard ready',
          },
        },
      },
    });
    expect(mcpAppUpdates).toHaveLength(1);
    expect(mcpAppUpdates[0]).toMatchObject({
      type: 'tool_group_update',
      item: {
        tools: [
          {
            resultDisplay: 'Dashboard ready',
          },
        ],
      },
    });
    expect(JSON.stringify(mcpAppUpdates)).not.toContain('PROBE_MCP_APP_HTML');

    expect(
      reduceDaemonEventToTuiUpdates({
        id: 4,
        v: 1,
        type: 'model_switched',
        data: {
          sessionId: 'session-1',
          modelId: '\x1b]0;bad\x07qwen3-coder-plus',
        },
      }),
    ).toEqual([
      {
        type: 'model_switched',
        modelId: 'qwen3-coder-plus',
        daemonEventId: 4,
      },
      {
        type: 'history',
        item: {
          type: 'info',
          text: 'Model switched to qwen3-coder-plus',
        },
        daemonEventId: 4,
      },
    ]);

    expect(
      reduceDaemonEventToTuiUpdates({
        id: 5,
        v: 1,
        type: 'session_died',
        data: {
          sessionId: 'session-1',
          reason: '\x1b]0;bad title\x07\x1b[31magent exited\x1b[0m',
        },
      }),
    ).toEqual([
      { type: 'disconnected', reason: 'agent exited', daemonEventId: 5 },
      {
        type: 'history',
        item: {
          type: 'error',
          text: 'Daemon session disconnected: agent exited',
        },
        daemonEventId: 5,
      },
    ]);

    expect(
      reduceDaemonEventToTuiUpdates({
        id: 6,
        v: 1,
        type: 'client_evicted',
        data: { reason: 'queue_overflow' },
      }),
    ).toEqual([
      { type: 'disconnected', reason: 'queue_overflow', daemonEventId: 6 },
      {
        type: 'history',
        item: {
          type: 'error',
          text: 'Daemon session disconnected: queue_overflow',
        },
        daemonEventId: 6,
      },
    ]);

    expect(
      reduceDaemonEventToTuiUpdates({
        id: 7,
        v: 1,
        type: 'stream_error',
        data: { error: '\x1bPignored\x1b\\\x1b[31mstream failed\x1b[0m' },
      }),
    ).toEqual([
      { type: 'disconnected', reason: 'stream failed', daemonEventId: 7 },
      {
        type: 'history',
        item: {
          type: 'error',
          text: 'Daemon session disconnected: stream failed',
        },
        daemonEventId: 7,
      },
    ]);
  });

  // 【補足】同じ toolCallId への複数の更新が state に蓄積されて 1 枚のカードとして更新されること、
  // fileDiff などの構造化表示が各フィールドのサニタイズ後に保持されること、
  // そして保持するツール数が上限（MAX_TOOL_CALLS = 128）を超えると古いものから捨てられること（メモリ肥大防止）を確認する。
  it('accumulates tool updates and preserves structured result displays', () => {
    const state = createDaemonTuiReducerState();
    const fileDiff = {
      fileDiff: '\x1b[31m--- a\n+++ b\x1b[0m',
      fileName: '\u202ea.txt',
      originalContent: 'a\r',
      newContent: 'b\x9b31m',
    };
    const sanitizedFileDiff = {
      fileDiff: '--- a\n+++ b',
      fileName: 'a.txt',
      originalContent: 'a',
      newContent: 'b',
    };

    expect(
      reduceDaemonEventToTuiUpdates(
        {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tool-1',
              kind: 'read_file',
              title: 'Read file',
              status: 'running',
            },
          },
        },
        state,
      ),
    ).toMatchObject([
      {
        type: 'tool_group_update',
        item: {
          type: 'tool_group',
          tools: [{ callId: 'tool-1', status: ToolCallStatus.Executing }],
        },
      },
    ]);

    expect(
      reduceDaemonEventToTuiUpdates(
        {
          id: 2,
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tool-1',
              status: 'completed',
              rawOutput: fileDiff,
            },
          },
        },
        state,
      ),
    ).toMatchObject([
      {
        type: 'tool_group_update',
        item: {
          type: 'tool_group',
          tools: [
            {
              callId: 'tool-1',
              name: 'read_file',
              description: 'Read file',
              status: ToolCallStatus.Success,
              resultDisplay: sanitizedFileDiff,
            },
          ],
        },
      },
    ]);

    expect(
      reduceDaemonEventToTuiUpdates(
        {
          id: 3,
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tool-2',
              kind: 'shell',
              status: 'unexpected',
            },
          },
        },
        state,
      ),
    ).toMatchObject([
      {
        type: 'tool_group_update',
        item: {
          type: 'tool_group',
          tools: [
            { callId: 'tool-1' },
            { callId: 'tool-2', status: ToolCallStatus.Error },
          ],
        },
      },
    ]);

    expect(
      reduceDaemonEventToTuiUpdates(
        {
          id: 4,
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tool-3',
              kind: 'shell',
              status: 'failed',
              content: [{ content: { text: 'command failed' } }],
            },
          },
        },
        state,
      ),
    ).toMatchObject([
      {
        type: 'tool_group_update',
        item: {
          type: 'tool_group',
          tools: [
            { callId: 'tool-1' },
            { callId: 'tool-2' },
            {
              callId: 'tool-3',
              status: ToolCallStatus.Error,
              resultDisplay: 'command failed',
            },
          ],
        },
      },
    ]);

    for (let i = 0; i < 130; i += 1) {
      reduceDaemonEventToTuiUpdates(
        {
          id: 100 + i,
          v: 1,
          type: 'session_update',
          data: {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: `evict-${i}`,
              kind: 'shell',
              status: 'completed',
            },
          },
        },
        state,
      );
    }
    expect(state.toolCallsById.size).toBe(128);
    expect(state.toolCallsById.has('tool-1')).toBe(false);
    expect(state.toolCallsById.has('evict-129')).toBe(true);
  });

  // 【補足】権限要求（permission_request）と解決（permission_resolved）を UI 更新に変換するだけで、
  // アダプターが勝手に許可/拒否の投票をしないことを確認する（承認はユーザーの操作でのみ行う）。
  // タイトルや選択肢名・optionId もサニタイズされ、optionId が欠けた結果は outcome: undefined、
  // requestId 以外が欠けた不正な要求は無視される。
  it('maps permission lifecycle events without auto-voting', () => {
    const request: RequestPermissionRequest & { requestId: string } = {
      requestId: 'req-1',
      sessionId: 'session-1',
      toolCall: {
        toolCallId: 'tool-1',
        title: '\x1b[31mEdit file\x1b[0m',
        kind: 'edit',
        rawInput: {},
      },
      options: [
        {
          optionId: 'proceed_once',
          kind: 'allow_once',
          name: '\x1b]0;bad\x07Allow',
        },
      ],
    } as RequestPermissionRequest & { requestId: string };
    const sanitizedRequest = {
      ...request,
      toolCall: { ...request.toolCall, title: 'Edit file' },
      options: [
        { optionId: 'proceed_once', kind: 'allow_once', name: 'Allow' },
      ],
    };

    expect(
      reduceDaemonEventToTuiUpdates({
        id: 6,
        v: 1,
        type: 'permission_request',
        data: request,
      }),
    ).toEqual([
      {
        type: 'permission_request',
        requestId: 'req-1',
        request: sanitizedRequest,
        daemonEventId: 6,
      },
    ]);

    expect(
      reduceDaemonEventToTuiUpdates({
        id: 7,
        v: 1,
        type: 'permission_resolved',
        data: {
          requestId: 'req-1',
          outcome: { outcome: 'selected', optionId: '\x1b[31mproceed_once' },
        },
      }),
    ).toEqual([
      {
        type: 'permission_resolved',
        requestId: 'req-1',
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        daemonEventId: 7,
      },
    ]);

    expect(
      reduceDaemonEventToTuiUpdates({
        id: 8,
        v: 1,
        type: 'permission_resolved',
        data: { requestId: 'req-1', outcome: { outcome: 'selected' } },
      }),
    ).toEqual([
      {
        type: 'permission_resolved',
        requestId: 'req-1',
        outcome: undefined,
        daemonEventId: 8,
      },
    ]);

    expect(
      reduceDaemonEventToTuiUpdates({
        id: 9,
        v: 1,
        type: 'permission_request',
        data: { requestId: 'req-bad' },
      }),
    ).toEqual([]);
  });

  // 【補足】将来追加される未知のイベント種別は（繰り返し来ても）UI 更新を生まず、安全に無視される。
  it('returns no UI updates for unknown daemon event types', () => {
    expect(
      reduceDaemonEventToTuiUpdates({
        id: 99,
        v: 1,
        type: 'new_daemon_event',
        data: {},
      }),
    ).toEqual([]);
    expect(
      reduceDaemonEventToTuiUpdates({
        id: 100,
        v: 1,
        type: 'new_daemon_event',
        data: {},
      }),
    ).toEqual([]);
  });
});

// 【補足】DaemonTuiAdapter クラスのテスト群。start() でイベントポンプ（events() を for await で読み続ける
// 非同期ループ）を開始し、受け取ったイベントを reducer で変換して onUpdate に流す。
// stop() はポンプを中断して終了を待つ。各 RPC（sendPrompt/cancel/setModel/権限応答）はセッションへ転送する。
describe('DaemonTuiAdapter', () => {
  // 【補足】イベントが onUpdate に届くこと、処理済みイベント ID が lastEventId に記録されること、
  // さらに購読開始時にセッションの既存 lastEventId（3）を渡して resume: true で再開（取りこぼし分の再送）を
  // 要求することを確認する。Object.defineProperty は読み取り専用プロパティの値を上書きするための手段。
  it('pumps daemon events into TUI updates and tracks replay state', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    Object.defineProperty(session, 'lastEventId', { value: 3 });
    const onUpdate = vi.fn();
    const adapter = new DaemonTuiAdapter({ session, onUpdate });

    adapter.start();
    events.push({
      id: 10,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hello' },
        },
      },
    });

    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith({
        type: 'history',
        item: { type: 'gemini_content', text: 'hello' },
        daemonEventId: 10,
      }),
    );
    expect(adapter.lastEventId).toBe(10);
    expect(session.events).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
      lastEventId: 3,
      resume: true,
    });

    await adapter.stop();
  });

  // 【補足】3 つのケースを確認する:
  // 1. ストリームが正常終了 → 'event stream ended' で切断通知
  // 2. ストリームが例外 → エラーメッセージ（サニタイズ済み）で切断通知
  // 3. onUpdate 自体が例外を投げても、stop() が reject せず正常に終わる（ポンプが壊れない）
  it('emits disconnected when the event stream ends or fails', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const onUpdate = vi.fn();
    const adapter = new DaemonTuiAdapter({ session, onUpdate });

    adapter.start();
    events.close();
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith({
        type: 'disconnected',
        reason: 'event stream ended',
      }),
    );

    const failingEvents = new EventQueue();
    failingEvents.fail(new Error('\x1b[31mboom\x1b[0m'));
    const failingSession = createFakeSession(failingEvents);
    const onFailingUpdate = vi.fn();
    const failingAdapter = new DaemonTuiAdapter({
      session: failingSession,
      onUpdate: onFailingUpdate,
    });

    failingAdapter.start();
    await waitFor(() =>
      expect(onFailingUpdate).toHaveBeenCalledWith({
        type: 'disconnected',
        reason: 'boom',
      }),
    );

    const throwingEvents = new EventQueue();
    const throwingSession = createFakeSession(throwingEvents);
    const throwingAdapter = new DaemonTuiAdapter({
      session: throwingSession,
      onUpdate: () => {
        throw new Error('\x1b]0;bad\x07render failed');
      },
    });
    throwingAdapter.start();
    throwingEvents.close();
    await expect(throwingAdapter.stop()).resolves.toBeUndefined();
  });

  // 【補足】未対応のプロトコルバージョン（v: 2）のイベントは、エラー表示を 1 回だけ出し（連続で出してスパムにしない）、
  // それでも lastEventId は進める（再接続時に同じイベントを延々と再送されないように）。
  // `2 as 1` は型上は v: 1 しか許されないため、わざと型を偽って不正値を入れている。
  it('reports unsupported daemon protocol versions once and advances replay state', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const onUpdate = vi.fn();
    const adapter = new DaemonTuiAdapter({ session, onUpdate });

    adapter.start();
    events.push({ id: 41, v: 2 as 1, type: 'future_event', data: {} });
    events.push({ id: 42, v: 2 as 1, type: 'future_event', data: {} });

    await waitFor(() => expect(adapter.lastEventId).toBe(42));
    const unsupportedUpdates = onUpdate.mock.calls.filter(
      ([update]) =>
        update.type === 'history' &&
        update.item.type === 'error' &&
        update.item.text.includes('Unsupported daemon protocol version'),
    );
    expect(unsupportedUpdates).toHaveLength(1);

    events.close();
    await adapter.stop();
  });

  // 【補足】各 RPC がセッションへ正しい形で転送されることを確認する:
  // 文字列プロンプトは text ブロック 1 つに包まれ、ContentBlock 配列はそのまま渡る。
  // sendPrompt の完了だけで turn_complete を捏造しない（完了はデーモンのイベントで知らせる）。
  // 承認は selected + optionId、拒否は cancelled として送る。
  it('forwards prompt, cancel, model switch, and permission votes', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const onUpdate = vi.fn();
    const adapter = new DaemonTuiAdapter({ session, onUpdate });

    adapter.start();
    await adapter.sendPrompt('hello daemon');
    expect(session.prompt).toHaveBeenCalledWith(
      {
        prompt: [{ type: 'text', text: 'hello daemon' }],
      },
      expect.any(AbortSignal),
    );
    expect(onUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'turn_complete' }),
    );

    const blocks: ContentBlock[] = [{ type: 'text', text: 'structured' }];
    await adapter.sendPrompt(blocks);
    expect(session.prompt).toHaveBeenLastCalledWith(
      { prompt: blocks },
      expect.any(AbortSignal),
    );

    await adapter.cancel();
    await adapter.setModel('qwen3-coder-plus');
    await adapter.approvePermission('req-1', 'proceed_once');
    await adapter.rejectPermission('req-2');

    expect(session.cancel).toHaveBeenCalledOnce();
    expect(session.setModel).toHaveBeenCalledWith('qwen3-coder-plus');
    expect(session.respondToPermission).toHaveBeenNthCalledWith(1, 'req-1', {
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    expect(session.respondToPermission).toHaveBeenNthCalledWith(2, 'req-2', {
      outcome: { outcome: 'cancelled' },
    });

    await adapter.stop();
  });

  // 【補足】プロンプト送信の失敗は呼び出し元に reject で伝え、切断通知（サニタイズ済みメッセージ）を出すが、
  // ターン完了（turn_complete）はでっち上げない。
  it('reports prompt failures without fabricating turn completion', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    session.prompt.mockRejectedValue(new Error('\x1b[31mdaemon down\x1b[0m'));
    const onUpdate = vi.fn();
    const adapter = new DaemonTuiAdapter({ session, onUpdate });

    adapter.start();
    await expect(adapter.sendPrompt('hello daemon')).rejects.toThrow(
      'daemon down',
    );
    expect(onUpdate).toHaveBeenCalledWith({
      type: 'disconnected',
      reason: 'daemon down',
    });
    expect(onUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'turn_complete' }),
    );

    events.close();
  });

  // 【補足】start() 前に RPC を呼ぶとエラーになる。イベントを受信していない状態で操作すると
  // 結果のイベントを取りこぼすため【推測】。
  it('requires a running event pump before sending control RPCs', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const adapter = new DaemonTuiAdapter({ session, onUpdate: vi.fn() });

    await expect(adapter.sendPrompt('hello')).rejects.toThrow(
      'Daemon TUI adapter is not running',
    );
    await expect(adapter.cancel()).rejects.toThrow(
      'Daemon TUI adapter is not running',
    );

    events.close();
  });

  // 【補足】競合状態のテスト: stop() の完了待ち中に start() が呼ばれても、stop 完了後に
  // ポンプが再起動し、events() が 2 回目も呼ばれることを確認する。
  it('restarts after start is requested while stop is draining the pump', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const onUpdate = vi.fn();
    const adapter = new DaemonTuiAdapter({ session, onUpdate });

    adapter.start();
    const stopPromise = adapter.stop();
    adapter.start();
    await stopPromise;

    await waitFor(() => expect(session.events).toHaveBeenCalledTimes(2));
    await adapter.stop();
  });

  // 【補足】中断シグナルを無視して永遠に next() が返らないイベント源（hangingEvents）でも、
  // stop() はタイムアウト（偽タイマーで 5 秒進める）後に強制的にアイドル扱いにして完了し、
  // その後の start() で再購読できることを確認する。vi.useFakeTimers() で setTimeout を仮想時間にしている。
  it('forces idle when the event pump ignores abort during stop', async () => {
    vi.useFakeTimers();
    const events = new EventQueue();
    const session = createFakeSession(events);
    const hangingEvents: AsyncGenerator<DaemonTuiEvent> = {
      next: vi.fn(() => new Promise<IteratorResult<DaemonTuiEvent>>(() => {})),
      return: vi.fn(async () => ({ done: true as const, value: undefined })),
      throw: vi.fn(async (error?: unknown) => {
        throw error;
      }),
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    session.events.mockReturnValue(hangingEvents);
    const onUpdate = vi.fn();
    const adapter = new DaemonTuiAdapter({ session, onUpdate });

    adapter.start();
    const stopPromise = adapter.stop();
    adapter.start();
    await vi.advanceTimersByTimeAsync(5_000);
    await stopPromise;

    expect(session.events).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  // 【補足】新しいプロンプトを送る前にツール蓄積状態をクリアし、次のターンのツールカードに
  // 前ターンのツール（old-tool）が混ざらないことを確認する。
  it('clears accumulated tool state before each prompt', async () => {
    const events = new EventQueue();
    const session = createFakeSession(events);
    const onUpdate = vi.fn();
    const adapter = new DaemonTuiAdapter({ session, onUpdate });

    adapter.start();
    events.push({
      id: 1,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'old-tool',
          kind: 'shell',
          status: 'completed',
        },
      },
    });
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'tool_group_update',
          item: expect.objectContaining({
            tools: [expect.objectContaining({ callId: 'old-tool' })],
          }),
        }),
      ),
    );

    await adapter.sendPrompt('next turn');
    events.push({
      id: 2,
      v: 1,
      type: 'session_update',
      data: {
        sessionId: 'session-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'new-tool',
          kind: 'grep',
          status: 'running',
        },
      },
    });

    await waitFor(() => {
      const lastToolUpdate = onUpdate.mock.calls
        .map(([update]) => update)
        .filter((update) => update.type === 'tool_group_update')
        .at(-1);
      expect(lastToolUpdate).toMatchObject({
        item: {
          tools: [expect.objectContaining({ callId: 'new-tool' })],
        },
      });
      expect(lastToolUpdate?.item.tools).toHaveLength(1);
    });

    await adapter.stop();
  });

  // 【補足】cancel / setModel / 権限応答の RPC 失敗は、エラー履歴（'Daemon RPC failed: ...'）を出して
  // 呼び出し元に reject するが、イベントストリーム自体は切断扱いにしない（プロンプト失敗とは扱いが異なる）。
  it('reports daemon control failures without dropping the event stream', async () => {
    const cancelEvents = new EventQueue();
    const cancelSession = createFakeSession(cancelEvents);
    const cancelUpdates = vi.fn();
    const cancelAdapter = new DaemonTuiAdapter({
      session: cancelSession,
      onUpdate: cancelUpdates,
    });
    cancelAdapter.start();
    cancelSession.cancel.mockRejectedValueOnce(
      new Error('\x1b[31mcancel down\x1b[0m'),
    );
    await expect(cancelAdapter.cancel()).rejects.toThrow('cancel down');
    expect(cancelUpdates).toHaveBeenCalledWith({
      type: 'history',
      item: { type: 'error', text: 'Daemon RPC failed: cancel down' },
    });
    expect(cancelUpdates).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'disconnected' }),
    );

    const modelEvents = new EventQueue();
    const modelSession = createFakeSession(modelEvents);
    const modelUpdates = vi.fn();
    const modelAdapter = new DaemonTuiAdapter({
      session: modelSession,
      onUpdate: modelUpdates,
    });
    modelAdapter.start();
    modelSession.setModel.mockRejectedValueOnce(new Error('model down'));
    await expect(modelAdapter.setModel('qwen3-coder-plus')).rejects.toThrow(
      'model down',
    );
    expect(modelUpdates).toHaveBeenCalledWith({
      type: 'history',
      item: { type: 'error', text: 'Daemon RPC failed: model down' },
    });
    expect(modelUpdates).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'disconnected' }),
    );

    const voteEvents = new EventQueue();
    const voteSession = createFakeSession(voteEvents);
    const voteUpdates = vi.fn();
    const voteAdapter = new DaemonTuiAdapter({
      session: voteSession,
      onUpdate: voteUpdates,
    });
    voteAdapter.start();
    voteSession.respondToPermission.mockRejectedValueOnce(
      new Error('vote down'),
    );
    await expect(
      voteAdapter.approvePermission('req-1', 'proceed_once'),
    ).rejects.toThrow('vote down');
    expect(voteUpdates).toHaveBeenCalledWith({
      type: 'history',
      item: { type: 'error', text: 'Daemon RPC failed: vote down' },
    });
    expect(voteUpdates).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'disconnected' }),
    );

    cancelEvents.close();
    modelEvents.close();
    voteEvents.close();
  });
});

// 【補足】以下 3 つは session_closed イベントの変換テスト（describe の外に置かれている）。
// ワークスペースランタイムが SIGKILL などで止まり、セッション内容の保存が確認できなかった
// （persistenceUnconfirmed）場合は、切断通知に「保存されていない可能性」の警告を含める。
it('stopped session disconnects TUI with persistence warning', () => {
  const updates = reduceDaemonEventToTuiUpdates({
    id: 1,
    v: 1,
    type: 'session_closed',
    data: {
      sessionId: 'session',
      reason: 'client_close',
      cause: 'workspace_runtime_stop',
      persistenceUnconfirmed: true,
      exitCode: null,
      signalCode: 'SIGKILL',
    },
  });
  expect(updates.some((update) => update.type === 'disconnected')).toBe(true);
  expect(JSON.stringify(updates)).toMatch(/persist|sav|record/i);
});

// 【補足】正常停止時は、通信上の内部トークン（workspace_runtime_stop）をそのまま見せず、
// 人が読める文言（'Workspace runtime stopped.'）に置き換える。
it('graceful stop disconnects TUI with friendly copy, not the wire cause token', () => {
  const updates = reduceDaemonEventToTuiUpdates({
    id: 1,
    v: 1,
    type: 'session_closed',
    data: {
      sessionId: 'session',
      reason: 'client_close',
      cause: 'workspace_runtime_stop',
      exitCode: null,
      signalCode: null,
    },
  });
  expect(updates.some((update) => update.type === 'disconnected')).toBe(true);
  expect(JSON.stringify(updates)).toContain('Workspace runtime stopped.');
  expect(JSON.stringify(updates)).not.toContain('workspace_runtime_stop');
});

// 【補足】cause のない通常のクローズも、reason トークン（client_close）ではなく汎用文言で表示する。
it('ordinary close renders generic copy, not the wire reason token', () => {
  const updates = reduceDaemonEventToTuiUpdates({
    id: 1,
    v: 1,
    type: 'session_closed',
    data: {
      sessionId: 'session',
      reason: 'client_close',
      exitCode: null,
      signalCode: null,
    },
  });
  expect(updates.some((update) => update.type === 'disconnected')).toBe(true);
  expect(JSON.stringify(updates)).toContain('Session closed');
  expect(JSON.stringify(updates)).not.toContain('client_close');
});
