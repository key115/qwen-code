/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Live-turn regression tests (R2): the prompt reaches the client as a full
 * PartListUnion (multimodal included) and the per-turn modelOverride travels
 * through SendMessageOptions. Plus the two hops Batch 8 added: text drained at
 * a tool boundary is resolved like an idle submission (`@path` expansion under
 * a read deadline, with a queue restore when the turn dies mid-read), and an
 * image reaching the model goes through the prompt-side vision bridge.
 *
 * 日本語
 * ライブターン（live turn）の回帰テスト（R2）: プロンプトは完全な PartListUnion
 * （マルチモーダルを含む）としてクライアントへ届き、ターン単位の modelOverride は
 * SendMessageOptions を通って伝わる。さらに Batch 8 で追加された 2 つの経路も検証する:
 * ツール境界（tool boundary）で取り出したテキストは、アイドル時の送信と同じように解決される
 * （読み込み期限付きの `@path` 展開。読み込み中にターンが死んだらキューへ戻す）。
 * また、モデルへ届く画像はプロンプト側の vision ブリッジを通る。
 */
// 【補足】このファイルの役割: live-session.ts（OpenTUI バックエンドのライブ会話の中核）の単体テスト。
// 主な対象は livePromptEvents()（1 ターン分の送信・ツール実行・継続送信を行う非同期ジェネレータ）、
// ensureConfigInitialized()（Config 初期化の共有と失敗の伝搬）、nextLivePromptId()（promptId 採番）、
// nextApprovalMode()/selectAutoApprovals()（承認モードの切替と自動承認）など。
// 本物の LLM 通信は行わず、Config のフェイク（createFakeConfig）と、sendMessageStream を
// ジェネレータ関数で差し替えて「モデルが返すイベント列」を台本どおりに再現する。
// ツールスケジューラ（CoreToolScheduler）も下の vi.mock で FakeScheduler に置き換え、
// ツール引数に埋め込んだ `__xxx` フラグで承認待ち・キャンセル・失敗などの振る舞いを切り替える。
// 呼び出し元の本番コード: live-turn.ts（React フック）が livePromptEvents() を for await で消費する。

import { makeFakeConfig } from '@qwen-code/qwen-code-core/test-utils/config.js';
import { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { LlmClient } from '@qwen-code/qwen-code-core/core/client.js';
import { LlmChat } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { FileReadCache } from '@qwen-code/qwen-code-core/services/fileReadCache.js';
import { createRestoreToolResponseBinding } from '../utils/restore-tool-response.js';
import { buildResumedHistoryItems } from '../utils/resumeHistoryUtils.js';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { runAgentLoop } from '@qwen-code/qwen-code-core/core/agent-loop.js';
import * as agentLoopRollout from '@qwen-code/qwen-code-core/config/agent-loop-rollout.js';
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  foldLiveEvent,
  snapshotCanonicalHistory,
  type LiveHistoryItem,
} from './live-session-model.js';

import {
  ApprovalMode,
  CoreToolScheduler,
  LlmEventType,
  MockTool,
  getUnsupportedImageFormatWarning,
  SendMessageType,
} from '@qwen-code/qwen-code-core';
import type {
  ServerLlmStreamEvent,
  SendMessageOptions,
  ToolCallConfirmationDetails,
  VisionBridgeModelSelection,
} from '@qwen-code/qwen-code-core';
import {
  ensureConfigInitialized,
  livePromptEvents,
  nextApprovalMode,
  nextLivePromptId,
  resetPromptCountForTesting,
  selectAutoApprovals,
  STARTUP_CHAT_WAIT_MS,
  type OpenTuiSteeringSubmission,
  type WaitingCallInfo,
} from './live-session.js';
import type { ChatRecordingService } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import { goalToolResultProvenance } from '@qwen-code/qwen-code-core/goals/goal-tool-result-provenance.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';
import type { DualOutputBridge } from '../../dualOutput/DualOutputBridge.js';
import type { HandleAtCommandResult } from '../hooks/atCommandProcessor.js';
import { ToolCallStatus, type IndividualToolCallDisplay } from '../types.js';
import type { Part } from '@google/genai';
import { getToolCallFingerprint } from '@qwen-code/qwen-code-core/core/toolCallIdUtils.js';
import { promptIdContext } from '@qwen-code/qwen-code-core/utils/promptIdContext.js';
import * as sessionTracing from '@qwen-code/qwen-code-core/telemetry/session-tracing.js';

// 【補足】テスト用ヘルパー: 文字列群を、ステアリング（ターン実行中にユーザーが追加入力した
// メッセージ）の送信形式 OpenTuiSteeringSubmission[] に変換する。
function steering(...texts: string[]): OpenTuiSteeringSubmission[] {
  return texts.map((text) => ({ text, content: text }));
}

// `runVisionBridge` is the one bridge collaborator that would reach a real
// provider, so it is recorded here; every other core export (including the
// bridge's gates and formatters) stays real.
// 日本語
// `runVisionBridge` は本物のプロバイダーへ到達しうる唯一のブリッジ協調部品なので、ここで
// 記録用モックにする。それ以外のコアのエクスポート（ブリッジのゲート判定やフォーマッタを含む）は本物のまま。
// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作るための仕組み。
// vi.mock はファイル先頭へ巻き上げ（hoist）られるため、通常の const はファクトリ内から参照できない。
const visionMocks = vi.hoisted(() => ({
  run: vi.fn(),
}));

// 【補足】modMocks: Mod（プラグイン的な拡張）セッション取得 getInteractiveModSession のモック。
// checkpointControl: チェックポイント（ファイル編集前のスナップショット）系テストで、
// スケジューラの承認待ちを止めたり（held/release）、fs の書き込み直後にフックを差し込んだりする制御口。
const modMocks = vi.hoisted(() => ({ get: vi.fn() }));
const checkpointControl = vi.hoisted(() => ({
  held: false,
  release: null as (() => void) | null,
  update: null as
    | ((phase: 'resolved' | 'reentered' | 'repeated') => void)
    | null,
  afterWrite: null as (() => Promise<void>) | null,
  afterMkdir: null as (() => Promise<void>) | null,
}));
// 【補足】node:fs/promises の mkdir/writeFile を包み、実処理の後に checkpointControl のフックを
// 呼べるようにする。チェックポイント書き込み途中で承認完了や中断が起きる競合を再現するため。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      const result = await actual.mkdir(...args);
      await checkpointControl.afterMkdir?.();
      return result;
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      await actual.writeFile(...args);
      await checkpointControl.afterWrite?.();
    },
  };
});
// 【補足】schedulerControl.finish: `__deferred`/`__heldMod` のツールで、スケジューラの完了通知を
// テスト側の任意のタイミングまで遅らせるための関数を受け取る置き場。
const schedulerControl = vi.hoisted(() => ({
  finish: null as (() => Promise<void>) | null,
}));
vi.mock('../../services/interactive-mod-session.js', () => ({
  getInteractiveModSession: modMocks.get,
}));

// The round-trip tests also replace the tool scheduler with a stub that
// completes the pending calls immediately.
// 日本語
// 往復（round-trip）系のテストでは、ツールスケジューラも、保留中の呼び出しを即座に完了させる
// スタブに置き換える。
// 【補足】runAgentLoop は本物の実装を vi.fn で包むだけ（呼び出しの監視用）。
// FakeScheduler.schedule() はツール引数のフラグで分岐する:
//   __foreground: シェル実行中（pid 付き executing）を経て成功
//   checkpointControl.held: 承認待ちのまま release されるまで止める
//   __scheduleFailure: schedule() 自体を失敗させる（cancelled なら AbortError）
//   __deferred / __heldMod: 完了を schedulerControl.finish 呼び出しまで遅延
//   __bounceApproval / __queuedApproval / __cancelApproval: 承認フローの各種遷移
//   それ以外: awaiting_approval を 2 回通知（重複排除の検証用）してから成功で完了
vi.mock(
  '@qwen-code/qwen-code-core/core/agent-loop.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/core/agent-loop.js')
      >();
    return { ...actual, runAgentLoop: vi.fn(actual.runAgentLoop) };
  },
);
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    runVisionBridge: (params: unknown) => visionMocks.run(params),
    CoreToolScheduler: class FakeScheduler {
      private readonly opts: {
        onAllToolCallsComplete: (calls: unknown[]) => unknown;
        onNativeAttempt?: (call: unknown) => unknown;
        onToolCallsUpdate?: (calls: unknown[]) => unknown;
        outputUpdateHandler?: (callId: string, chunk: unknown) => unknown;
      };
      constructor(opts: {
        onAllToolCallsComplete: (calls: unknown[]) => unknown;
        onNativeAttempt?: (call: unknown) => unknown;
        onToolCallsUpdate?: (calls: unknown[]) => unknown;
        outputUpdateHandler?: (callId: string, chunk: unknown) => unknown;
      }) {
        this.opts = opts;
      }
      async schedule(
        calls: Array<{ callId: string; name?: string; args?: unknown }>,
      ): Promise<void> {
        if (
          calls.some(
            (call) => (call.args as { __foreground?: boolean })?.__foreground,
          )
        ) {
          await this.opts.onToolCallsUpdate?.(
            calls.map((request) => ({ status: 'scheduled', request })),
          );
          await this.opts.onToolCallsUpdate?.(
            calls.map((request, index) => ({
              status: 'executing',
              request,
              pid: 4300 + index,
              promoteAbortController: new AbortController(),
            })),
          );
          await this.opts.onToolCallsUpdate?.(
            calls.map((request) => ({ status: 'success', request })),
          );
        } else if (checkpointControl.held) {
          const waiting = () =>
            calls.map((request) => ({
              status: 'awaiting_approval',
              request,
              confirmationDetails: {
                type: 'info',
                title: 'Edit a',
                onConfirm: async () => {},
              },
            }));
          const publish = () => this.opts.onToolCallsUpdate?.(waiting());
          checkpointControl.update = (phase) => {
            if (phase === 'repeated') {
              publish();
              return;
            }
            this.opts.onToolCallsUpdate?.(
              calls.map((request) => ({ status: 'scheduled', request })),
            );
            if (phase === 'reentered') publish();
          };
          const released = new Promise<void>((resolve) => {
            checkpointControl.release = resolve;
          });
          publish();
          await released;
          this.opts.onToolCallsUpdate?.(
            calls.map((request) => ({ status: 'scheduled', request })),
          );
          await this.opts.onAllToolCallsComplete(
            calls.map((request) => ({
              status: 'success',
              request,
              response: {
                resultDisplay: 'done',
                responseParts: [
                  {
                    functionResponse: {
                      name: request.name,
                      id: request.callId,
                      response: { ok: true },
                    },
                  },
                ],
              },
            })),
          );
          return;
        }
        const failure = calls.find(
          (c) => (c.args as { __scheduleFailure?: string })?.__scheduleFailure,
        )?.args as { __scheduleFailure: string } | undefined;
        if (failure) {
          this.opts.onToolCallsUpdate?.(
            calls.map((request) => ({ status: 'scheduled', request })),
          );
          if (failure.__scheduleFailure === 'cancelled')
            throw new DOMException('Mod generation revoked', 'AbortError');
          throw new Error('Scheduler failed');
        }
        if (
          calls.some((c) => (c.args as { __deferred?: boolean })?.__deferred)
        ) {
          schedulerControl.finish = () =>
            this.schedule(calls.map((c) => ({ ...c, args: {} })));
          return;
        }
        if (calls.some((c) => (c.args as { __heldMod?: boolean })?.__heldMod)) {
          for (const call of calls) {
            const chunks = (call.args as { __liveChunks?: unknown[] })
              .__liveChunks;
            for (const chunk of chunks ?? [])
              this.opts.outputUpdateHandler?.(call.callId, chunk);
          }
          schedulerControl.finish = async () => {
            const request = calls[0];
            const completed = {
              status: 'success',
              request,
              response: { executionStatus: 'success', responseParts: [] },
              nativeAttemptsObserved: true,
            };
            await this.opts.onNativeAttempt?.(completed);
            await this.opts.onAllToolCallsComplete([completed]);
          };
          return;
        }
        const bounce = calls.some(
          (c) =>
            (c.args as { __bounceApproval?: boolean } | undefined)
              ?.__bounceApproval,
        );
        if (bounce) {
          // PreToolUse 'ask' bounce shape: awaiting → executing → back to
          // awaiting_approval under the same callId with fresh details.
          // PreToolUse フックの "ask" による差し戻し（bounce）の形: awaiting → executing → 同じ callId のまま
          // 新しい確認情報（confirmationDetails）で awaiting_approval に戻る。
          const waiting = (title: string) =>
            calls.map((c) => ({
              status: 'awaiting_approval',
              request: c,
              confirmationDetails: {
                type: 'ask_user_question',
                title,
                questions: [],
                onConfirm: async () => {},
              },
            }));
          const executing = calls.map((c) => ({
            status: 'executing',
            request: c,
          }));
          await this.opts.onToolCallsUpdate?.(waiting('original'));
          await this.opts.onToolCallsUpdate?.(executing);
          await this.opts.onToolCallsUpdate?.(
            waiting('Hook requested confirmation to run'),
          );
        } else if (
          calls.some(
            (c) =>
              (c.args as { __queuedApproval?: boolean } | undefined)
                ?.__queuedApproval,
          )
        ) {
          // Two-call batch where approving the first does not start it: the
          // scheduler holds it in 'scheduled' until the sibling's approval
          // lands, and only then moves it to 'executing'.
          // 2 件の呼び出しのバッチで、1 件目を承認してもすぐには開始しない形: スケジューラは
          // もう 1 件の承認が来るまで 1 件目を "scheduled" に留め、その後で "executing" に移す。
          const awaiting = calls.map((c) => ({
            status: 'awaiting_approval',
            request: c,
            confirmationDetails: {
              type: 'info',
              title: 'original',
              onConfirm: async () => {},
            },
          }));
          const firstMoved = (status: string) =>
            calls.map((c, i) =>
              i === 0 ? { status, request: c } : awaiting[i],
            );
          await this.opts.onToolCallsUpdate?.(awaiting);
          await this.opts.onToolCallsUpdate?.(firstMoved('scheduled'));
          await this.opts.onToolCallsUpdate?.(firstMoved('executing'));
        } else if (
          calls.some(
            (c) =>
              (c.args as { __cancelApproval?: boolean } | undefined)
                ?.__cancelApproval,
          )
        ) {
          // No/Esc outcome shape: the scheduler cancels the call, so it
          // leaves awaiting_approval with status 'cancelled'.
          // No/Esc で拒否した結果の形: スケジューラは呼び出しをキャンセルするので、
          // awaiting_approval から status "cancelled" へ遷移する。
          const cancelled = calls.map((c) => ({
            status: 'cancelled',
            request: c,
          }));
          await this.opts.onToolCallsUpdate?.(
            calls.map((c) => ({
              status: 'awaiting_approval',
              request: c,
              confirmationDetails: {
                type: 'info',
                title: 'original',
                onConfirm: async () => {},
              },
            })),
          );
          await this.opts.onToolCallsUpdate?.(cancelled);
        } else {
          // Emit one awaiting_approval update per call (twice, to prove the
          // live-session dedupe). A call with `__invocationDesc` args also
          // carries a scheduler-style invocation whose getDescription feeds
          // the tool-description event (R1-104).
          // 日本語
          // 呼び出しごとに awaiting_approval の更新を 1 回ずつ通知する（live-session 側の重複排除を
          // 確かめるため 2 回繰り返す）。`__invocationDesc` 引数を持つ呼び出しは、スケジューラ風の
          // invocation も持ち、その getDescription がツール説明イベントの元になる（R1-104）。
          // 【補足】`__resolvedName` があると、モデルが呼んだ名前（modelFacingName）とは別の
          // 実ツール名（例: Advisor）へ解決された状態を再現する。
          for (let i = 0; i < 2; i++) {
            await this.opts.onToolCallsUpdate?.(
              calls.map((c) => {
                const { __invocationDesc: desc, __resolvedName: resolvedName } =
                  (c.args ?? {}) as {
                    __invocationDesc?: string;
                    __resolvedName?: string;
                  };
                return {
                  status: 'awaiting_approval',
                  request: resolvedName
                    ? {
                        ...c,
                        name: resolvedName,
                        modelFacingName: c.name,
                      }
                    : c,
                  ...(resolvedName
                    ? {
                        tool: {
                          name: resolvedName,
                          displayName: 'Advisor',
                        },
                      }
                    : {}),
                  ...(desc
                    ? { invocation: { getDescription: () => desc } }
                    : {}),
                  confirmationDetails: {
                    type: 'ask_user_question',
                    title: '',
                    questions: [],
                    onConfirm: async () => {},
                  },
                };
              }),
            );
          }
        }
        // Live output bridge: one chunk per call before completion (the
        // shape is chosen by the individual tests via the call args).
        // ライブ出力のブリッジ: 完了前に呼び出しごとに 1 チャンクを流す（チャンクの形は
        // 各テストが呼び出し引数で選ぶ）。
        // 【補足】outputUpdateHandler は実行中のツール出力を UI へ逐次届けるコールバック。
        for (const c of calls) {
          const chunks = ((c.args ?? {}) as { __liveChunks?: unknown[] })
            .__liveChunks ?? ['live output\n'];
          for (const chunk of chunks) {
            this.opts.outputUpdateHandler?.(c.callId, chunk);
          }
        }
        await this.opts.onAllToolCallsComplete(
          calls.map((c) => {
            const a = (c.args ?? {}) as {
              __cancelled?: boolean;
              __cancelApproval?: boolean;
              __modOutput?: string;
              __restoreResult?: Record<string, unknown>;
              __rewritten?: boolean;
              __terminate?: boolean;
              __hookStop?: string;
            };
            return {
              nativeAttemptsObserved: a.__modOutput !== undefined,
              request: {
                ...c,
                callId: c.callId,
                name: c.name ?? 'test_tool',
                args: a.__rewritten
                  ? { ...a, modified_by_user: true }
                  : (c.args ?? {}),
              },
              // A No/Esc cancellation leaves the scheduler with a cancelled
              // call — the send loop must see it as terminal to stop.
              // No/Esc によるキャンセルはスケジューラにキャンセル済みの呼び出しを残す。
              // 送信ループはそれを終端状態とみなして停止しなければならない。
              status:
                a.__cancelled === true || a.__cancelApproval === true
                  ? 'cancelled'
                  : 'success',
              response: {
                responseParts: [
                  {
                    functionResponse: {
                      name: c.name ?? 'test_tool',
                      id: c.callId,
                      response:
                        a.__restoreResult ??
                        (a.__modOutput !== undefined
                          ? { output: a.__modOutput }
                          : { ok: true }),
                    },
                  },
                ],
                resultDisplay: 'done',
                persistedOutputFiles:
                  a.__modOutput !== undefined ? [] : undefined,
                executionStatus:
                  a.__modOutput !== undefined ? 'not_started' : undefined,
                ...(a.__terminate ? { terminateTurn: true } : {}),
                ...(a.__hookStop ? { hookStopReason: a.__hookStop } : {}),
              },
            };
          }),
        );
        if (
          calls.some(
            (call) => (call.args as { __foreground?: boolean })?.__foreground,
          )
        ) {
          await this.opts.onToolCallsUpdate?.(
            calls.map((request) => ({
              status: 'executing',
              request,
              pid: 9999,
            })),
          );
        }
      }
    },
  };
});

// The `@`-mention expander reads files through Config; record the queries it
// receives and answer with the configured result. live-session owns the
// expansion (ink expands in processQuery / resolveSteeredMessages, never at the
// composer), so this is where the behaviour is pinned.
// 日本語
// `@` メンションの展開処理（expander）は Config 経由でファイルを読む。受け取ったクエリを記録し、
// 設定済みの結果を返す。展開は live-session が担当する（ink では processQuery /
// resolveSteeredMessages で展開し、入力欄（composer）では行わない）ので、挙動はここで固定する。
// 【補足】handleAtCommand（atCommandProcessor.js）を下の vi.mock で差し替え、atMocks の値で応答を制御する。
const atMocks = vi.hoisted(() => ({
  calls: [] as string[],
  result: {
    processedQuery: null,
    shouldProceed: true,
  } as HandleAtCommandResult,
  /**
   * Set to hang the expander forever — a read that ignores its signal. The hook
   * runs first, so a test can abort the turn from inside the read.
   *
   * 日本語
   * 設定すると展開処理が永久に止まる（シグナルを無視する読み込みを模す）。このフックが先に
   * 実行されるので、テストは読み込みの最中からターンを中断できる。
   */
  hang: null as (() => void) | null,
  /**
   * Set to abort the turn inside the read but still resolve it. Queued two
   * microtasks deep so the abort lands after the race has delivered the read's
   * result but before the steering hop returns — the "hop resolved cleanly,
   * abort right behind it" window.
   *
   * 日本語
   * 設定すると、読み込みの中でターンを中断しつつ、読み込み自体は resolve させる。
   * マイクロタスク 2 段ぶん遅らせてキューに積むので、中断はレース（race）が読み込み結果を
   * 届けた後、かつステアリング処理（steering hop）が戻る前に起きる。
   * つまり「処理は綺麗に resolve したが、直後に中断が来た」という時間窓を再現する。
   */
  abortAfter: null as (() => void) | null,
}));

// 【補足】Mod 用のツールスケジューラも、上でモック化した CoreToolScheduler（FakeScheduler）を使わせる。
vi.mock('../../services/interactive-mod-tool-scheduler.js', async () => {
  const core = await import('@qwen-code/qwen-code-core');
  return { InteractiveModToolScheduler: core.CoreToolScheduler };
});

vi.mock('../hooks/atCommandProcessor.js', () => ({
  handleAtCommand: async ({ query }: { query: string }) => {
    atMocks.calls.push(query);
    if (atMocks.hang) {
      atMocks.hang();
      return new Promise<HandleAtCommandResult>(() => {});
    }
    if (atMocks.abortAfter) {
      queueMicrotask(() => queueMicrotask(atMocks.abortAfter!));
    }
    return atMocks.result;
  },
}));

// 【補足】テスト用の Config フェイクを作る。livePromptEvents() が実際に呼ぶメソッドだけを持つ。
//   sendMessageStream: モデル応答を模すジェネレータ関数（テストごとに台本を書く）
//   bridgeModel: 指定すると vision ブリッジ（画像をテキスト化する経路）が有効になる
//   isInitialized: クライアントの初期化状態（起動待ちのテストで false にする）
//   recorder: チャット記録サービス（ChatRecordingService）のモック。記録内容の検証用
// `as unknown as Config` は TypeScript の型を強制的に合わせる書き方（Java のキャストに近いが実行時チェックはない）。
function createFakeConfig(
  sendMessageStream: (...args: unknown[]) => unknown,
  bridgeModel?: VisionBridgeModelSelection,
  isInitialized: () => boolean = () => true,
  recorder?: {
    recordMidTurnUserMessage: (...args: unknown[]) => void;
    recordToolResult?: ChatRecordingService['recordToolResult'];
    flush?: ChatRecordingService['flush'];
  },
) {
  const chatRecorder = recorder
    ? { recordToolResult: vi.fn(), ...recorder }
    : undefined;
  // One stable client object: tests spy on its addHistory through
  // getGeminiClient() (R5-4/R6-5).
  // クライアントオブジェクトは 1 つに固定する: テストは getGeminiClient() 経由でその
  // addHistory をスパイする（R5-4/R6-5）。
  const addHistory = vi.fn(async () => {});
  const chat = {
    addHistory,
    getCompletedToolCallIds: () => [],
    setCompletedToolCallIds: vi.fn(),
    // The startup flight's setTools() has completed.
    // 起動時の初期化処理の setTools() は完了済み（tools があるのでチャットは準備完了とみなされる）。
    getGenerationConfig: () => ({ tools: [{ functionDeclarations: [] }] }),
  };
  const client = {
    sendMessageStream,
    isInitialized,
    // R5-4/R6-5: an abort at the sampling boundary still writes the
    // completed batch's function responses to history before returning.
    // R5-4/R6-5: サンプリング境界での中断でも、完了したバッチの関数応答（function response）は
    // 戻る前に履歴へ書き込まれる。
    addHistory,
    getChat: () => chat,
  };
  return {
    initialize: vi.fn(async () => {}),
    getGeminiClient: () => client,
    getSessionId: () => 'session-1',
    getModel: () => 'test-model',
    getMaxSessionTurns: () => 10,
    getContentGeneratorConfig: () => ({ authType: 'qwen-oauth' }),
    // Pinning a bridge model is what turns `shouldRunVisionBridge` on; every
    // other test leaves it undefined and the prompt rides through untouched.
    // ブリッジ用モデルを固定することが `shouldRunVisionBridge` を有効にする条件。他のテストは
    // undefined のままにし、プロンプトはそのまま素通りする。
    getDefaultVisionBridgeModel: () => bridgeModel,
    getChatRecordingService: () => chatRecorder,
    getDebugLogger: () => ({
      debug: () => {},
      warn: () => {},
      error: () => {},
    }),
  } as unknown as Config;
}

/** One tool batch on call 1, plain finish on the continuation call. */
// 1 回目の呼び出しでツールのバッチを 1 つ返し、継続（2 回目）の呼び出しでは普通に終了する。
// 【補足】args[3] は SendMessageOptions。steerInput.accept() はステアリング入力を受理したことを
// コアに伝えるコールバックで、2 回目の送信でそれを呼んで本番の挙動を模している。
function oneToolBatchStream(request: {
  goalContext?: ToolCallRequestInfo['goalContext'];
  callId: string;
  name: string;
  args?: unknown;
}) {
  let calls = 0;
  return vi.fn(function* (...args: unknown[]): Generator<{
    type: string;
    value?: unknown;
  }> {
    calls += 1;
    if (calls === 1) {
      yield { type: 'tool_call_request', value: request };
      return;
    }
    (args[3] as SendMessageOptions | undefined)?.steerInput?.accept();
    yield { type: 'finished', value: {} };
  });
}

// 【補足】非同期ジェネレータを最後まで回し、得られたイベントを配列で返すヘルパー。
async function drain<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const events = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

// 【補足】livePromptEvents() のメインのテスト群。送信オプションの受け渡し、初期化待ち、
// @ メンション展開、ステアリング、vision ブリッジ、ツール承認、ライブ出力などを検証する。
describe('livePromptEvents', () => {
  // 【補足】ネイティブ（モデル発の）ツール結果は 1 回だけ記録され、記録内容が 2 回目の送信で
  // モデルへ送った応答パーツと完全に一致することを検証。記録と送信がずれると再開時に履歴が食い違う。
  it('records a native model result once using the same finalized response sent to the model', async () => {
    const request = { callId: 'native-recorded', name: 'read_file', args: {} };
    const stream = oneToolBatchStream(request);
    const recordToolResult = vi.fn();
    const config = createFakeConfig(stream, undefined, () => true, {
      recordMidTurnUserMessage: vi.fn(),
      recordToolResult,
    } as Parameters<typeof createFakeConfig>[3]);
    await drain(livePromptEvents(config, 'read', new AbortController().signal));
    expect(stream).toHaveBeenCalledTimes(2);
    expect(recordToolResult).toHaveBeenCalledOnce();
    const [parts, metadata] = recordToolResult.mock.calls[0];
    expect(parts).toEqual(stream.mock.calls[1][0]);
    expect(metadata.callId).toBe(request.callId);
    expect(metadata.status).toBe('success');
    expect(parts).toEqual([
      {
        functionResponse: {
          id: request.callId,
          name: request.name,
          response: { ok: true },
        },
      },
    ]);
  });

  // 【補足】ツール完了の描画中にターンが古くなった（isCurrentTurn が false）、またはセッション ID が
  // 変わった場合、古い所有者の結果を記録しないことを検証。別セッションへ混入するのを防ぐ。
  it.each(['turn', 'session'] as const)(
    'does not record an old model result after the %s changes while rendering completion',
    async (scope) => {
      const stream = oneToolBatchStream({
        callId: 'old-owner-result',
        name: 'read_file',
        args: {},
      });
      const recordToolResult = vi.fn();
      const config = createFakeConfig(stream, undefined, () => true, {
        recordMidTurnUserMessage: vi.fn(),
        recordToolResult,
      } as Parameters<typeof createFakeConfig>[3]);
      let current = true;
      let sessionId = 'session-1';
      Object.assign(config, { getSessionId: () => sessionId });
      let invalidated = false;
      for await (const event of livePromptEvents(config, 'read', undefined, {
        isCurrentTurn: () => current,
      })) {
        if (event.type === 'tool-end' && event.id === 'old-owner-result') {
          invalidated = true;
          if (scope === 'turn') current = false;
          else sessionId = 'session-2';
        }
      }
      expect(invalidated).toBe(true);
      expect(recordToolResult).not.toHaveBeenCalled();
    },
  );

  // 【補足】ゴール（/goal）機能の文脈（goalContext）付きツール結果の記録時に、本物の
  // goalToolResultProvenance() と同じ出自情報（provenance）が付くことを検証。get_goal のときだけ
  // 'goal_runtime' が付く。goalContext はコピーされ、元オブジェクトと同一参照ではないことも確認する。
  it.each(['read_file', 'get_goal'])(
    'retains real Goal provenance options for native %s result',
    async (name) => {
      const permit = {
        goalId: 'goal-native',
        revision: 2,
        turnId: 'turn-native',
      };
      const request = {
        callId: 'goal-call',
        name,
        args: {},
        goalContext: permit,
      };
      const stream = oneToolBatchStream(request);
      const recordToolResult = vi.fn();
      const config = createFakeConfig(stream, undefined, () => true, {
        recordMidTurnUserMessage: vi.fn(),
        recordToolResult,
      });
      await drain(livePromptEvents(config, 'go', new AbortController().signal));
      expect(recordToolResult).toHaveBeenCalledOnce();
      const [parts, metadata, options] = recordToolResult.mock.calls[0];
      expect(parts).toEqual(stream.mock.calls[1][0]);
      expect(metadata).toMatchObject({
        callId: request.callId,
        status: 'success',
      });
      expect(options).toEqual(goalToolResultProvenance(request, parts));
      expect(options).toEqual(
        name === 'get_goal'
          ? { goalContext: permit, provenance: 'goal_runtime' }
          : { goalContext: permit },
      );
      expect(options.goalContext).not.toBe(permit);
    },
  );
  // 【補足】Retry / ModelFallback イベントで失敗した試行が破棄された場合、破棄前に要求された
  // ツールは実行せず、新しい試行のツールだけを実行することを検証。古い要求を実行すると二重実行になる。
  // `satisfies` は「型に適合するか検査しつつ、推論された具体的な型は保つ」TypeScript の演算子。
  it.each([
    { type: LlmEventType.Retry },
    {
      type: LlmEventType.ModelFallback,
      fromModel: 'primary-model',
      toModel: 'fallback-model',
      fallbackIndex: 1,
    },
  ] satisfies ServerLlmStreamEvent[])(
    'executes only fresh tools after $type discards a failed attempt',
    async (boundary) => {
      const oldRequest: ToolCallRequestInfo = {
        callId: 'discarded-attempt-tool',
        name: 'test_tool',
        args: { attempt: 'discarded' },
        isClientInitiated: false,
        prompt_id: 'same-prompt',
      };
      const freshRequest: ToolCallRequestInfo = {
        ...oldRequest,
        callId: 'fresh-attempt-tool',
        args: { attempt: 'fresh' },
      };
      let sends = 0;
      const sendMessageStream = vi.fn(
        function* (): Generator<ServerLlmStreamEvent> {
          sends += 1;
          if (sends === 1) {
            yield { type: LlmEventType.ToolCallRequest, value: oldRequest };
            yield boundary;
            yield { type: LlmEventType.ToolCallRequest, value: freshRequest };
          }
        },
      );
      const schedule = vi.spyOn(CoreToolScheduler.prototype, 'schedule');
      try {
        await drain(livePromptEvents(createFakeConfig(sendMessageStream), 'q'));

        expect(schedule).toHaveBeenCalledExactlyOnceWith(
          [freshRequest],
          expect.any(AbortSignal),
        );
        expect(sendMessageStream).toHaveBeenCalledTimes(2);
        expect(sendMessageStream.mock.calls[1]).toEqual([
          [
            {
              functionResponse: {
                name: freshRequest.name,
                id: freshRequest.callId,
                response: { ok: true },
              },
            },
          ],
          expect.any(AbortSignal),
          expect.any(String),
          { type: SendMessageType.ToolResult },
        ]);
      } finally {
        schedule.mockRestore();
      }
    },
  );

  // 【補足】明示的な Retry（再試行）では、準備済みのパーツ（展開済みの @ メンションや画像）を
  // そのまま再送し、ファイルの再読込や vision ブリッジの再実行をしないことを検証。
  it('explicit Retry reuses prepared parts without rereading mentions or rebridging media', async () => {
    const sendMessageStream = vi.fn(function* () {
      yield { type: 'finished', value: {} };
    });
    const config = createFakeConfig(sendMessageStream);
    const content = [{ text: '@owned.txt already expanded' }, imagePart];
    await drain(
      livePromptEvents(config, 'unused draft', undefined, {
        promptId: 'same-id',
        submittedPrompt: '@owned.txt',
        humanInput: { text: 'original' },
        workflowModeEligible: true,
        retry: {
          content,
          modelOverride: 'skill-model',
          inlineModelOverride: false,
        },
      }),
    );
    expect(sendMessageStream).toHaveBeenCalledExactlyOnceWith(
      content,
      expect.any(AbortSignal),
      'same-id',
      { type: SendMessageType.Retry, modelOverride: 'skill-model' },
    );
    expect(atMocks.calls).toHaveLength(0);
    expect(visionMocks.run).not.toHaveBeenCalled();
  });

  /** A `@path` read as the expander reports it (ink's tool_group entry). */
  // expander が報告する形の `@path` 読み込み結果（ink の tool_group 項目）を作るヘルパー。
  const readDisplay = (
    overrides: Partial<IndividualToolCallDisplay> = {},
  ): IndividualToolCallDisplay => ({
    callId: 'client-read-1',
    name: 'Read File(s)',
    description: 'src/a.ts',
    resultDisplay: 'FILE BODY',
    status: ToolCallStatus.Success,
    confirmationDetails: undefined,
    ...overrides,
  });

  // 【補足】@ メンション読み込みのカード（tool-start/result/end の 3 イベント）が、すべて同じ
  // 正規の履歴項目（canonicalHistoryItem、負の ID を持つ tool_group）を共有していることを確認するヘルパー。
  function expectMentionCanonicalSource(events: readonly OpenTuiStreamEvent[]) {
    const cards = events.filter(
      (event) => 'id' in event && event.id === 'client-read-1',
    );
    expect(cards).toHaveLength(3);
    const source = cards[0].canonicalHistoryItem;
    expect(source).toEqual({
      id: expect.any(Number),
      type: 'tool_group',
      tools: atMocks.result.toolDisplays,
    });
    expect(source!.id).toBeLessThan(0);
    for (const event of cards) {
      expect(event.historyId).toBe(source!.id);
      expect(event.canonicalHistoryItem).toBe(source);
    }
    return { historyId: source!.id, canonicalHistoryItem: source! };
  }

  /** An attached image, as the composer hands it to the stream. */
  // 添付画像（入力欄からストリームへ渡される形）。
  const imagePart = {
    inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' },
  };

  // 【補足】各テスト前にモジュール単位の共有状態（promptId カウンタ、各モックの設定）を初期化し、
  // テスト間の干渉を防ぐ。
  beforeEach(() => {
    resetPromptCountForTesting();
    atMocks.calls.length = 0;
    atMocks.result = { processedQuery: null, shouldProceed: true };
    atMocks.hang = null;
    atMocks.abortAfter = null;
    visionMocks.run.mockReset();
    modMocks.get.mockReset();
    schedulerControl.finish = null;
    checkpointControl.held = false;
    checkpointControl.release = null;
    checkpointControl.update = null;
    checkpointControl.afterWrite = null;
    checkpointControl.afterMkdir = null;
  });

  // 【補足】セッション再開時、再開した記録にある promptId（########0〜2）より後の番号（3）から
  // 採番を始めることを検証。番号が重複するとチェックポイントのキーが衝突する。
  it('seeds prompt ids past claims in the resumed transcript', () => {
    const messages = [0, 1, 2].map((turn) => ({
      type: 'user' as const,
      sessionId: 'session-1',
      promptId: `session-1########${turn}`,
      message: { parts: [{ text: `prompt ${turn}` }] },
    }));
    const config = {
      getSessionId: () => 'session-1',
      getResumedSessionData: () => ({ conversation: { messages } }),
    } as unknown as Config;

    expect(nextLivePromptId(config)).toBe('session-1########3');
  });

  // 【補足】Mod が合成した read_file 結果が巨大な場合、バッチ予算（getToolOutputBatchBudget）で
  // 切り詰めた「最終形」だけが記録・送信され、再開時の復元表示（buildResumedHistoryItems）にも
  // 生の巨大出力が出ないことを検証。
  it('records and restores only the finalized synthetic read response under a small batch budget', async () => {
    const output = 'RAW-MOD-RESULT:'.repeat(2000);
    const request = {
      callId: 'synthetic-read',
      name: 'read_file',
      args: { __modOutput: output },
    };
    const stream = oneToolBatchStream(request);
    const recordToolResult = vi.fn();
    const config = createFakeConfig(stream, undefined, () => true, {
      recordMidTurnUserMessage: vi.fn(),
      recordToolResult,
    } as Parameters<typeof createFakeConfig>[3]);
    Object.assign(config, { getToolOutputBatchBudget: () => 1000 });
    await drain(livePromptEvents(config, 'read', new AbortController().signal));
    expect(recordToolResult).toHaveBeenCalledOnce();
    const [parts, metadata] = recordToolResult.mock.calls[0];
    expect(metadata.responseParts).toBeUndefined();
    expect(metadata.executionStatus).toBe('not_started');
    expect(JSON.stringify(parts)).not.toContain(output);
    expect(JSON.stringify(parts).length).toBeLessThan(1500);
    expect(stream.mock.calls[1][0]).toEqual(parts);
    const restored = buildResumedHistoryItems(
      {
        conversation: {
          messages: [
            {
              type: 'assistant',
              timestamp: new Date().toISOString(),
              message: {
                parts: [
                  {
                    functionCall: {
                      id: request.callId,
                      name: request.name,
                      args: {},
                    },
                  },
                ],
              },
            },
            {
              type: 'tool_result',
              toolCallResult: metadata,
              message: { parts },
            },
          ],
        },
      } as unknown as import('@qwen-code/qwen-code-core').ResumedSessionData,
      {
        getToolRegistry: () => ({
          getTool: () =>
            new MockTool({ name: 'read_file', displayName: 'Read File' }),
        }),
      } as unknown as Config,
    );
    const group = restored.find((item) => item.type === 'tool_group');
    expect(group?.type).toBe('tool_group');
    if (group?.type !== 'tool_group') throw new Error('missing restored read');
    expect(group.tools[0].detailedDisplay).toBeDefined();
    expect(group.tools[0].detailedDisplay?.length).toBeLessThan(1500);
    expect(group.tools[0].detailedDisplay).not.toContain(output);
  });

  // 【補足】文字列プロンプトが SendMessageType.UserQuery として、渡した AbortSignal とともに送られることを検証。
  it('forwards string prompts as an explicit UserQuery send', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream);
    const signal = new AbortController().signal;

    await drain(livePromptEvents(config, 'hello', signal));

    expect(config.initialize).toHaveBeenCalled();
    expect(sendMessageStream).toHaveBeenCalledTimes(1);
    const [prompt, passedSignal, , options] = sendMessageStream.mock
      .calls[0] as unknown[];
    expect(prompt).toBe('hello');
    expect(passedSignal).toBe(signal);
    expect(options).toEqual({ type: SendMessageType.UserQuery });
  });

  // 【補足】オプションのフック onPromptAdmitted（プロンプト受理）と onStreamEvent（全ストリームイベント）が
  // 正しく呼ばれることを検証。
  it('hands the turn hooks the admission and every event of its streams', async () => {
    const events = [
      { type: 'content', value: 'hi' },
      {
        type: 'finished',
        value: { reason: undefined, usageMetadata: undefined },
      },
    ];
    const sendMessageStream = vi.fn(function* (...args: unknown[]) {
      (args[3] as { onPromptAdmitted?: () => void }).onPromptAdmitted?.();
      yield* events;
    });
    const config = createFakeConfig(sendMessageStream);
    const onPromptAdmitted = vi.fn();
    const onStreamEvent = vi.fn();

    await drain(
      livePromptEvents(config, 'hello', new AbortController().signal, {
        onPromptAdmitted,
        onStreamEvent,
      }),
    );

    expect(onPromptAdmitted).toHaveBeenCalledOnce();
    expect(onStreamEvent.mock.calls.map(([event]) => event)).toEqual(events);
  });

  // 【補足】同時に呼ばれても initialize() は 1 回だけ（Promise を共有）であることを検証。
  it('shares one initialization promise across callers', async () => {
    const initialize = vi.fn(async () => {});
    const config = { initialize } as unknown as Config;

    await Promise.all([
      ensureConfigInitialized(config),
      ensureConfigInitialized(config),
    ]);

    expect(initialize).toHaveBeenCalledTimes(1);
  });

  // 【補足】Mod の初期化が失敗したら、ネイティブクライアントが初期化済みでもモデルへの送信を止めることを検証。
  it('blocks model sends on Mod failure even when the native client is initialized', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = {
      ...createFakeConfig(sendMessageStream),
      getGeminiClient: () => ({ isInitialized: () => true }),
    } as unknown as Config;
    const initializeMods = vi
      .fn()
      .mockRejectedValue(new Error('Unsupported terminal tool.call'));
    modMocks.get.mockReturnValue({ initialize: initializeMods });

    await expect(ensureConfigInitialized(config)).rejects.toThrow(
      'terminal tool.call',
    );
    await expect(drain(livePromptEvents(config, 'hello'))).rejects.toThrow(
      'terminal tool.call',
    );
    expect(sendMessageStream).not.toHaveBeenCalled();
    // OpenTUI offers the band and transcript rows, raises prompt.submit and runs
    // the prompts the Mods submit.
    // OpenTUI はバンド（入力欄上の領域）とトランスクリプト行を提供し、prompt.submit を発火し、
    // Mod が投稿したプロンプトを実行する。
    expect(initializeMods).toHaveBeenCalledExactlyOnceWith(
      ['AbovePrompt', 'AssistantMessage', 'Thinking'],
      {
        prompts: true,
        runsPrompts: true,
      },
    );
  });

  // 【補足】共有の初期化が終わるまで最初の送信を待つことを検証（待たないと "Chat not initialized" で失敗する）。
  it('waits for the shared initialization before the first send', async () => {
    let resolveInitialize!: () => void;
    const initialize = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveInitialize = resolve;
        }),
    );
    const sendMessageStream = vi.fn(function* () {
      yield { type: 'finished', value: {} };
    });
    const config = {
      ...createFakeConfig(sendMessageStream),
      initialize,
    } as unknown as Config;

    const gen = livePromptEvents(config, 'hello');
    const drained = drain(gen);

    // The registry loader's initialize is still in flight; the turn must not
    // send while it runs (the pre-fix behavior died with "Chat not
    // initialized" here).
    // レジストリ読み込み側の initialize はまだ実行中。その間ターンは送信してはならない
    // （修正前の挙動ではここで "Chat not initialized" で失敗していた）。
    // 【補足】setTimeout(0) を 2 回待ってイベントループを進め、送信されていないことを確かめる。
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sendMessageStream).not.toHaveBeenCalled();

    resolveInitialize();
    await drained;

    expect(initialize).toHaveBeenCalledTimes(1);
    expect(sendMessageStream).toHaveBeenCalledTimes(1);
  });

  // 【補足】別の呼び出し元が既に初期化済み（"already initialized" エラー）でも送信へ進むことを検証。
  it('proceeds when another caller already initialized the config', async () => {
    const sendMessageStream = vi.fn(function* () {
      yield { type: 'finished', value: {} };
    });
    const config = {
      ...createFakeConfig(sendMessageStream),
      initialize: vi.fn(async () => {
        throw new Error('Config was already initialized');
      }),
    } as unknown as Config;

    await drain(livePromptEvents(config, 'hello'));

    expect(sendMessageStream).toHaveBeenCalledTimes(1);
  });

  // 【補足】初期化が本当に失敗した場合、その本当のエラー（auth exploded）を表面化させ、
  // 紛らわしい "Chat not initialized" に化けさせないことを検証。
  it('surfaces a failed initialization instead of "Chat not initialized"', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = {
      ...createFakeConfig(sendMessageStream),
      initialize: vi.fn(async () => {
        throw new Error('auth exploded');
      }),
      getGeminiClient: () => ({
        sendMessageStream,
        isInitialized: () => false,
      }),
    } as unknown as Config;

    await expect(drain(livePromptEvents(config, 'hello'))).rejects.toThrow(
      'auth exploded',
    );
  });

  // 【補足】ホスト側の初期化が失敗したら、待機中の Mod の ready Promise を failStartup() で reject し、
  // Mod の初期化は行わないことを検証。2 回目の呼び出しでもキャッシュされた同じエラーが返る。
  it('rejects pending Mod readiness when host initialization fails', async () => {
    const error = new Error('Transcript restore failed');
    let rejectReady!: (reason: unknown) => void;
    const ready = new Promise<void>((_, reject) => {
      rejectReady = reject;
    });
    const failed = vi.fn();
    void ready.catch(failed);
    const failStartup = vi.fn(rejectReady);
    const initializeMods = vi.fn();
    modMocks.get.mockReturnValue({
      ready,
      failStartup,
      initialize: initializeMods,
    });
    const config = {
      initialize: vi.fn().mockRejectedValue(error),
      getGeminiClient: () => ({ isInitialized: () => false }),
    } as unknown as Config;

    await expect(ensureConfigInitialized(config)).rejects.toBe(error);
    expect(failed).toHaveBeenCalledExactlyOnceWith(error);
    await expect(ready).rejects.toBe(error);
    await expect(ensureConfigInitialized(config)).rejects.toBe(error);
    expect(failStartup).toHaveBeenCalledExactlyOnceWith(error);
    expect(initializeMods).not.toHaveBeenCalled();
    expect(config.initialize).toHaveBeenCalledOnce();
  });

  // 【補足】再入（re-entry）エラーのうち、「既に初期化済み」だけを成功扱いにすることを検証。
  // クライアントが ready でも、別のエラー文言（Background recovery failed）は失敗として扱う。
  it.each(['already initialized', 'client ready'])(
    'accepts only successful host re-entry: %s',
    async (state) => {
      const initializeMods = vi.fn().mockResolvedValue(undefined);
      const failStartup = vi.fn();
      modMocks.get.mockReturnValue({ initialize: initializeMods, failStartup });
      const config = {
        initialize: vi
          .fn()
          .mockRejectedValue(
            new Error(
              state === 'already initialized'
                ? 'Config was already initialized'
                : 'Background recovery failed',
            ),
          ),
        getGeminiClient: () => ({
          isInitialized: () => state === 'client ready',
        }),
      } as unknown as Config;

      if (state === 'already initialized') {
        await expect(ensureConfigInitialized(config)).resolves.toBeUndefined();
        expect(initializeMods).toHaveBeenCalledOnce();
        expect(failStartup).not.toHaveBeenCalled();
      } else {
        await expect(ensureConfigInitialized(config)).rejects.toThrow(
          'Background recovery failed',
        );
        expect(initializeMods).not.toHaveBeenCalled();
        expect(failStartup).toHaveBeenCalledOnce();
      }
    },
  );

  // 【補足】本物の Config を使い、Workflow モードが使えない環境での起動結果を保持することを検証。
  // 初期化を誰が行ったか（このヘルパー自身／他所で失敗／他所で成功）に関わらず、同じ結果が
  // 共有 Promise から返り、失敗時は送信せず failStartup() が 1 回だけ呼ばれる。
  it.each(['helper', 'failed elsewhere', 'succeeded elsewhere'])(
    'preserves the real staged Workflow mode startup outcome: %s',
    async (owner) => {
      const root = await mkdtemp(path.join(tmpdir(), 'opentui-startup-'));
      vi.stubEnv('QWEN_CODE_MODELS_DEV', 'off');
      vi.stubEnv('QWEN_CODE_DISABLE_WORKFLOWS', '1');
      const initializeMods = vi.fn();
      const failStartup = vi.fn();
      modMocks.get.mockReturnValue({ initialize: initializeMods, failStartup });
      try {
        await Storage.runWithRuntimeBaseDir(root, undefined, async () => {
          const config = new Config({
            cwd: root,
            targetDir: root,
            debugMode: false,
            model: 'test-model',
            chatRecording: true,
            workflowsEnabled: false,
            workflowMode: owner !== 'succeeded elsewhere',
            usageStatisticsEnabled: false,
            overrideExtensions: [],
            bareMode: true,
            safeMode: true,
            trustedFolder: true,
            disableAllHooks: true,
          });
          const send = vi.spyOn(config.getGeminiClient(), 'sendMessageStream');
          try {
            let failure: unknown;
            if (owner !== 'helper') {
              failure = await config
                .initialize()
                .catch((error: unknown) => error);
            }
            const startup = ensureConfigInitialized(config);
            expect(ensureConfigInitialized(config)).toBe(startup);
            if (owner === 'succeeded elsewhere') {
              await expect(startup).resolves.toBeUndefined();
              expect(initializeMods).toHaveBeenCalledOnce();
              expect(failStartup).not.toHaveBeenCalled();
            } else {
              failure ??= await startup.catch((error: unknown) => error);
              expect(failure).toMatchObject({
                message: 'Workflow mode is unavailable in this session',
              });
              await expect(startup).rejects.toBe(failure);
              await expect(ensureConfigInitialized(config)).rejects.toBe(
                failure,
              );
              await expect(
                drain(livePromptEvents(config, 'hello')),
              ).rejects.toBe(failure);
              expect(initializeMods).not.toHaveBeenCalled();
              expect(failStartup).toHaveBeenCalledExactlyOnceWith(failure);
            }
            expect(config.getGeminiClient().isInitialized()).toBe(true);
            expect(send).not.toHaveBeenCalled();
          } finally {
            await config.shutdown({ shutdownTelemetry: false });
          }
        });
      } finally {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('keeps surfacing the real initialization failure on later submits', async () => {
    // Core never retries a settled initialization, so the rejected shared
    // promise stays cached: every submit sees "auth exploded", not the
    // masked re-entry error that degrades into "Chat not initialized".
    // 日本語
    // コアは確定した初期化を再試行しないので、reject された共有 Promise はキャッシュされたまま残る:
    // どの送信でも "auth exploded" が見え、"Chat not initialized" に劣化する再入エラーで隠されない。
    const sendMessageStream = vi.fn(function* () {});
    const config = {
      ...createFakeConfig(sendMessageStream),
      initialize: vi.fn(async () => {
        throw new Error('auth exploded');
      }),
      getGeminiClient: () => ({
        sendMessageStream,
        isInitialized: () => false,
      }),
    } as unknown as Config;

    await expect(drain(livePromptEvents(config, 'hello'))).rejects.toThrow(
      'auth exploded',
    );
    await expect(drain(livePromptEvents(config, 'hello'))).rejects.toThrow(
      'auth exploded',
    );
  });

  it('keeps the rejected initialization cached across direct re-entries', async () => {
    // Core flips `initialized` before awaiting the flight, so a re-entry after
    // a settled failure throws the re-entry error, not the real one: only the
    // cached rejected promise keeps surfacing the real cause. The submit-path
    // test above cannot see this — its mock rejects identically on every call,
    // so re-entering after an evicted cache entry looks the same.
    // 日本語
    // コアは初期化処理を await する前に `initialized` を立てるので、失敗確定後に再入すると本当の
    // エラーではなく再入エラーが投げられる。キャッシュされた reject 済み Promise だけが本当の原因を
    // 出し続ける。上の送信経路のテストではこれを検出できない（そのモックは毎回同じ内容で reject するので、
    // キャッシュが消えた後の再入でも同じに見える）。
    let calls = 0;
    const initialize = vi.fn(async () => {
      calls += 1;
      throw new Error(
        calls === 1 ? 'auth exploded' : 'Config was already initialized',
      );
    });
    const config = {
      initialize,
      getGeminiClient: () => ({ isInitialized: () => false }),
    } as unknown as Config;

    await expect(ensureConfigInitialized(config)).rejects.toThrow(
      'auth exploded',
    );
    await expect(ensureConfigInitialized(config)).rejects.toThrow(
      'auth exploded',
    );
    expect(initialize).toHaveBeenCalledTimes(1);
  });

  it('waits for the chat an in-flight startup initialization creates', async () => {
    // The boot-time command-registry load owns the initialize() flight, so the
    // turn's own call throws "already initialized" and its catch proceeds
    // while startChat() has not run yet. The real client then throws from
    // getChat(); the stand-in throws the same way, so the wait is what keeps
    // the turn alive.
    // 日本語
    // 起動時のコマンドレジストリ読み込みが initialize() を担っているので、ターン自身の呼び出しは
    // "already initialized" を投げ、その catch は startChat() 実行前に先へ進む。本物のクライアントは
    // そこで getChat() から例外を投げる。代役も同様に投げるので、待機があることでターンが生き残る。
    // 【補足】250ms 後に chatReady を true にし、ポーリング待機で送信が成功することを確かめる。
    let chatReady = false;
    const sendMessageStream = vi.fn(function* () {
      if (!chatReady) throw new Error('Chat not initialized');
      yield { type: 'finished', value: {} };
    });
    const config = {
      ...createFakeConfig(sendMessageStream, undefined, () => chatReady),
      initialize: vi.fn(async () => {
        throw new Error('Config was already initialized');
      }),
    } as unknown as Config;
    setTimeout(() => {
      chatReady = true;
    }, 250);

    await drain(livePromptEvents(config, 'hello'));

    expect(sendMessageStream).toHaveBeenCalledTimes(1);
  });

  it('holds the first send until the startup chat has tool declarations', async () => {
    // `startChat()` assigns the chat (client.ts:2261) and only then awaits the
    // SessionStart hook, the session-start context and `setTools()`. A wait
    // that releases on chat existence alone sends the first prompt of the
    // session with no tool declarations at all.
    // 日本語
    // `startChat()` はチャットを代入し（client.ts:2261）、その後で SessionStart フック、
    // セッション開始時のコンテキスト、`setTools()` を await する。チャットの存在だけで待機を解くと、
    // セッション最初のプロンプトがツール宣言なしで送られてしまう。
    // 【補足】vi.useFakeTimers() で時間を仮想化し、advanceTimersByTimeAsync() で時計を進める。
    let chatExists = false;
    let tools: unknown[] | undefined;
    let toolsAtSend: unknown[] | undefined;
    const sendMessageStream = vi.fn(function* () {
      toolsAtSend = tools;
      yield { type: 'finished', value: {} };
    });
    const config = {
      ...createFakeConfig(sendMessageStream),
      initialize: vi.fn(async () => {
        throw new Error('Config was already initialized');
      }),
      getGeminiClient: () => ({
        sendMessageStream,
        isInitialized: () => chatExists,
        getChat: () => ({ getGenerationConfig: () => ({ tools }) }),
      }),
    } as unknown as Config;

    vi.useFakeTimers();
    try {
      chatExists = true;
      const pending = drain(livePromptEvents(config, 'hello'));
      // The chat exists while the startup flight is still inside setTools().
      // チャットは存在するが、起動処理はまだ setTools() の中にいる状態。
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sendMessageStream).not.toHaveBeenCalled();
      tools = [{ functionDeclarations: [] }];
      await vi.advanceTimersByTimeAsync(1_000);
      await pending;
    } finally {
      vi.useRealTimers();
    }

    expect(sendMessageStream).toHaveBeenCalledTimes(1);
    // A literal, not the mutable `tools`, so a send that observed no tools
    // cannot pass by comparing two undefined values.
    // 可変の `tools` ではなくリテラルと比べる。そうしないと、ツールなしで送った場合でも
    // undefined 同士の比較で通ってしまう。
    expect(toolsAtSend).toEqual([{ functionDeclarations: [] }]);
  });

  it('reports the client error once the startup chat wait is spent', async () => {
    // The bound is what keeps a config that never finishes initializing from
    // polling forever: the turn falls through to the send and surfaces the
    // client's own error instead of hanging the prompt.
    // 日本語
    // この上限があるので、初期化が終わらない Config でも永遠にポーリングし続けない: ターンは送信へ
    // 進み、プロンプトを宙づりにせずクライアント自身のエラーを表面化させる。
    const sendMessageStream = vi.fn(function* () {
      throw new Error('Chat not initialized');
      yield { type: 'finished', value: {} };
    });
    const config = {
      ...createFakeConfig(sendMessageStream),
      initialize: vi.fn(async () => {
        throw new Error('Config was already initialized');
      }),
      getGeminiClient: () => ({
        sendMessageStream,
        isInitialized: () => false,
        getChat: () => {
          throw new Error('Chat not initialized');
        },
      }),
    } as unknown as Config;

    vi.useFakeTimers();
    try {
      const pending = drain(livePromptEvents(config, 'hello'));
      // The wait expires deep inside the virtual-time run, so keep the
      // rejection handled until the assertion below can claim it.
      // 待機は仮想時間の進行の奥深くで期限切れになるので、下のアサーションが受け取るまで
      // reject を「処理済み」にしておく（未処理の Promise reject 警告を避けるため）。
      void pending.catch(() => {});
      await vi.advanceTimersByTimeAsync(STARTUP_CHAT_WAIT_MS + 1_000);
      await expect(pending).rejects.toThrow('Chat not initialized');
    } finally {
      vi.useRealTimers();
    }

    expect(sendMessageStream).toHaveBeenCalledTimes(1);
  });

  it('settles an Esc pressed during the startup wait without sending', async () => {
    // Releasing the wait is not enough: a text-only prompt has no abort gate
    // between the loop and `sendMessageStream`, so falling through would fire
    // the UserPromptSubmit hooks and push history for a cancelled prompt.
    // 日本語
    // 待機を解くだけでは不十分: テキストのみのプロンプトには、ループと `sendMessageStream` の間に
    // 中断チェックがないので、そのまま進むとキャンセル済みのプロンプトについて UserPromptSubmit フックが
    // 発火し、履歴にも積まれてしまう。
    const controller = new AbortController();
    const sendMessageStream = vi.fn(function* () {
      yield { type: 'finished', value: {} };
    });
    // A startup flight that never creates the chat, so the wait is still
    // running when the abort lands.
    // チャットを決して作らない起動処理。中断が届いた時点で待機がまだ続いているようにする。
    const config = createFakeConfig(sendMessageStream, undefined, () => false);

    vi.useFakeTimers();
    try {
      const pending = drain(
        livePromptEvents(config, 'hello', controller.signal),
      );
      let settled = false;
      const markSettled = () => {
        settled = true;
      };
      void pending.then(markSettled, markSettled);
      await vi.advanceTimersByTimeAsync(500);
      controller.abort();
      // Poll ticks, not the budget: the abort must release the wait at once.
      // 予算全体ではなくポーリング数回ぶんだけ進める: 中断は即座に待機を解かなければならない。
      await vi.advanceTimersByTimeAsync(500);
      expect(settled).toBe(true);
      await expect(pending).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }

    expect(sendMessageStream).not.toHaveBeenCalled();
  });

  it('fails the turn when the startup wait expires on a chat with no tools', async () => {
    // `startChat()` assigns the chat before the SessionStart hook and
    // `setTools()`, so a flight still inside that gap — or one that died in
    // it — leaves a chat that is not ready: a send against it declares zero
    // tools, silently.
    // 日本語
    // `startChat()` は SessionStart フックと `setTools()` より前にチャットを代入するので、その隙間に
    // いる（あるいはそこで死んだ）初期化処理は準備未完了のチャットを残す: それに対して送信すると、
    // ツールを 1 つも宣言しないまま黙って送られる。
    // 【補足】そのため期限切れ時は送信せず "Timed out ..." でターンを失敗させることを検証する。
    const sendMessageStream = vi.fn(function* () {
      yield { type: 'finished', value: {} };
    });
    const config = {
      ...createFakeConfig(sendMessageStream),
      initialize: vi.fn(async () => {
        throw new Error('Config was already initialized');
      }),
      getGeminiClient: () => ({
        sendMessageStream,
        isInitialized: () => true,
        getChat: () => ({ getGenerationConfig: () => ({ tools: undefined }) }),
      }),
    } as unknown as Config;

    vi.useFakeTimers();
    try {
      const pending = drain(livePromptEvents(config, 'hello'));
      // The wait expires deep inside the virtual-time run, so keep the
      // rejection handled until the assertion below can claim it.
      // 待機は仮想時間の進行の奥深くで期限切れになるので、下のアサーションが受け取るまで
      // reject を処理済みにしておく。
      void pending.catch(() => {});
      await vi.advanceTimersByTimeAsync(STARTUP_CHAT_WAIT_MS + 1_000);
      await expect(pending).rejects.toThrow(
        `Timed out after ${STARTUP_CHAT_WAIT_MS}ms`,
      );
    } finally {
      vi.useRealTimers();
    }

    expect(sendMessageStream).not.toHaveBeenCalled();
  });

  // 【補足】promptId が ink と同じ形式（sessionId########連番）で、ターンごとに連番が増えることを検証。
  it('uses the ink promptId format and increments promptCount per turn', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream);

    await drain(livePromptEvents(config, 'one'));
    await drain(livePromptEvents(config, 'two'));

    // ink parity: sessionId + '########' + promptCount (useGeminiStream:3287)
    // ink と同じ: sessionId + "########" + promptCount（useGeminiStream:3287）
    expect((sendMessageStream.mock.calls[0] as unknown[])[2]).toBe(
      'session-1########0',
    );
    expect((sendMessageStream.mock.calls[1] as unknown[])[2]).toBe(
      'session-1########1',
    );
  });

  // 【補足】ツール結果を返す継続送信でも、同じターン内では promptId が変わらないことを検証。
  it('keeps one promptId across the tool-continuation loop of a turn', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);

    await drain(livePromptEvents(config, 'go'));

    expect(sendMessageStream).toHaveBeenCalledTimes(2);
    expect((sendMessageStream.mock.calls[0] as unknown[])[2]).toBe(
      (sendMessageStream.mock.calls[1] as unknown[])[2],
    );
  });

  // 【補足】呼び出し元が発行した promptId があれば、モジュール内カウンタより優先することを検証（R1-16）。
  it('prefers the caller-minted promptId over the module counter (R1-16)', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream);

    await drain(
      livePromptEvents(config, 'go', undefined, {
        promptId: 'session-9########7',
      }),
    );

    expect((sendMessageStream.mock.calls[0] as unknown[])[2]).toBe(
      'session-9########7',
    );
  });

  // 【補足】workflowModeEligible は最初の送信にだけ付き、継続送信には付かないこと、
  // また人間の入力であるという出自（humanInput）を勝手に付け足さないことを検証。
  it('forwards fresh-mode eligibility once without inventing human provenance', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 'mode-tool',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);
    await drain(
      livePromptEvents(config, 'ordinary recalled input', undefined, {
        workflowModeEligible: true,
      }),
    );
    expect((sendMessageStream.mock.calls[0] as unknown[])[3]).toMatchObject({
      workflowModeEligible: true,
    });
    expect(
      (sendMessageStream.mock.calls[0] as unknown[])[3],
    ).not.toHaveProperty('humanInput');
    expect(
      (sendMessageStream.mock.calls[1] as unknown[])[3],
    ).not.toHaveProperty('workflowModeEligible');
  });

  // 【補足】マルチモーダルなパーツ配列（テキスト＋画像）が同一参照のまま送られることを検証。
  it('forwards multimodal part lists unchanged', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream);
    const parts = [
      { text: 'describe this: ' },
      { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
    ];

    // Production always reaches this seam with provenance set (the composer
    // submit passes `submittedPrompt`), so the options here are what force the
    // non-mention check — not the provenance short-circuit — to decide.
    // 日本語
    // 本番ではこの境界に必ず出自（provenance）付きで到達する（入力欄の送信は `submittedPrompt` を渡す）。
    // そのためここでのオプションは、出自による早期判定ではなく「メンションを含まないか」の判定に
    // 結論を出させるためのもの。
    await drain(
      livePromptEvents(config, parts, undefined, {
        submittedPrompt: 'describe this: ',
      }),
    );

    const [prompt] = sendMessageStream.mock.calls[0] as unknown[];
    expect(prompt).toBe(parts);
    // No mention occurs in the typed text, so the attachment payload stays intact.
    // 入力テキストにメンションがないので、添付のペイロードはそのまま保たれる。
    expect(atMocks.calls).toEqual([]);
  });

  // 【補足】復元（restore）されたクライアント起点のツール（toolCall オプション）を実行するとき、
  // モデルへの継続送信を始めず、記録もしないことを検証。ツールカードの描画イベントだけが出る。
  it('runs a restored client tool without starting a model continuation', async () => {
    const sendMessageStream = vi.fn(function* () {
      yield { type: 'finished', value: {} };
    });
    const recordToolResult = vi.fn();
    const config = createFakeConfig(sendMessageStream, undefined, () => true, {
      recordMidTurnUserMessage: vi.fn(),
      recordToolResult,
    });
    const events = await drain(
      livePromptEvents(config, [], undefined, {
        promptId: 'restored-tool',
        toolCall: { name: 'test_tool', args: { owned: true } },
      }),
    );
    expect(recordToolResult).not.toHaveBeenCalled();
    expect(sendMessageStream).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === 'tool-start')).toHaveLength(
      1,
    );
    expect(events.filter((event) => event.type === 'tool-result')).toEqual([
      expect.objectContaining({ display: 'done' }),
    ]);
    expect(events.filter((event) => event.type === 'tool-end')).toEqual([
      expect.objectContaining({ success: true }),
    ]);
    expect(events.some((event) => event.type === 'user')).toBe(false);
  });

  // 【補足】キャンセルされたクライアントツールは、モデル履歴（addHistory）にも、キュー中の
  // ステアリング入力の取り出し（drainSteering）にも影響しないことを検証。
  it('keeps cancelled client tools out of model history and queued input', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const recordToolResult = vi.fn();
    const config = createFakeConfig(sendMessageStream, undefined, () => true, {
      recordMidTurnUserMessage: vi.fn(),
      recordToolResult,
    });
    const drainSteering = vi.fn(() => steering('next user turn'));
    const events = await drain(
      livePromptEvents(config, [], undefined, {
        toolCall: { name: 'test_tool', args: { __cancelled: true } },
        drainSteering,
      }),
    );

    expect(recordToolResult).not.toHaveBeenCalled();
    expect(sendMessageStream).not.toHaveBeenCalled();
    expect(config.getGeminiClient().addHistory).not.toHaveBeenCalled();
    expect(drainSteering).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === 'tool-end')).toEqual([
      expect.objectContaining({ success: false, summary: 'cancelled' }),
    ]);
  });

  // 【補足】本物の LlmClient/LlmChat を使い、復元用バインディング（createRestoreToolResponseBinding）で
  // 捕まえた元の functionCall にだけ実行結果を対応づけて履歴へ書くことを検証。
  //   success/cancelled/rewritten: 元の呼び出し ID（original-call）に結果が対応づく
  //   successor: 完了時にターンが古くなったら履歴に書かない
  // いずれもモデルへの送信や記録は行わない。
  it.each(['success', 'cancelled', 'successor', 'rewritten'] as const)(
    'pairs an actual initialTool completion only with its captured restore owner: %s',
    async (mode) => {
      const directory = await mkdtemp(
        path.join(tmpdir(), 'restore-live-caller-'),
      );
      const config = makeFakeConfig({
        targetDir: directory,
        cwd: directory,
        usageStatisticsEnabled: false,
        disableAllHooks: true,
      });
      const client = new LlmClient(config);
      const chat = new LlmChat(config);
      chat.setTools([]);
      vi.spyOn(client, 'getChat').mockReturnValue(chat);
      vi.spyOn(client, 'isInitialized').mockReturnValue(true);
      vi.spyOn(config, 'getLlmClient').mockReturnValue(client);
      vi.spyOn(config, 'getGeminiClient').mockReturnValue(client);
      vi.spyOn(config, 'initialize').mockResolvedValue();
      const sends = vi.spyOn(client, 'sendMessageStream');
      const recordToolResult = vi.fn();
      vi.spyOn(config, 'getChatRecordingService').mockReturnValue({
        recordToolResult,
      } as unknown as ChatRecordingService);
      const args = {
        __cancelled: mode === 'cancelled',
        __rewritten: mode === 'rewritten',
        __restoreResult:
          mode === 'cancelled'
            ? { error: 'ACTUAL_CANCELLED_RESULT' }
            : { output: 'ACTUAL_LOCAL_REPLAY_RESULT' },
      };
      client.setHistory([
        {
          role: 'model',
          parts: [
            { functionCall: { id: 'original-call', name: 'test_tool', args } },
          ],
        },
      ]);
      const binding = createRestoreToolResponseBinding(
        config,
        'test_tool',
        args,
      )!;
      let current = true;
      try {
        for await (const event of livePromptEvents(config, [], undefined, {
          toolCall: {
            name: 'test_tool',
            args,
            restoreResponseBinding: binding,
          },
          isCurrentTurn: () => current,
        })) {
          if (mode === 'successor' && event.type === 'tool-end')
            current = false;
        }
        const history = client.getHistoryShallow();
        if (mode === 'successor') expect(history).toHaveLength(1);
        else {
          expect(binding.executionCallId).toMatch(/^test_tool-/);
          expect(history).toHaveLength(2);
          expect(history[0].parts?.[0].functionCall?.args).toEqual(args);
          expect(history[1].parts).toEqual([
            {
              functionResponse: {
                id: 'original-call',
                name: 'test_tool',
                response: args.__restoreResult,
              },
            },
          ]);
        }
        expect(sends).not.toHaveBeenCalled();
        expect(recordToolResult).not.toHaveBeenCalled();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  // 【補足】復元結果の永続化（restoreToolBranch）を途中で止めている間に、本物の中断シグナルで
  // 中断した場合（aborted）は公開も履歴追加もせず、中断しなければ（healthy）両方行うことを検証。
  // ポイントは「isCurrentTurn は true のままでも、AbortSignal を見て判断する」こと。
  it.each(['healthy', 'aborted'] as const)(
    'checks the actual abort signal during a held restore publication: %s',
    async (mode) => {
      const directory = await mkdtemp(
        path.join(tmpdir(), 'restore-abort-owner-'),
      );
      const config = makeFakeConfig({
        targetDir: directory,
        cwd: directory,
        usageStatisticsEnabled: false,
        disableAllHooks: true,
      });
      const client = new LlmClient(config);
      const chat = new LlmChat(config);
      chat.setTools([]);
      vi.spyOn(client, 'getChat').mockReturnValue(chat);
      vi.spyOn(client, 'isInitialized').mockReturnValue(true);
      vi.spyOn(config, 'getLlmClient').mockReturnValue(client);
      vi.spyOn(config, 'getGeminiClient').mockReturnValue(client);
      vi.spyOn(config, 'initialize').mockResolvedValue();
      const sends = vi.spyOn(client, 'sendMessageStream');
      const args = { __restoreResult: { output: 'ACTUAL_NEW_LOCAL_RESULT' } };
      client.setHistory([
        {
          role: 'model',
          parts: [
            { functionCall: { id: 'logical-old', name: 'test_tool', args } },
          ],
        },
      ]);
      const tail = chat.peekLastHistoryEntry();
      const revision = chat.getHistoryReplacementRevision();
      const addHistory = vi.spyOn(client, 'addHistory');
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const publish = vi.fn();
      const restoreToolBranch = vi.fn(
        async (
          input: Parameters<ChatRecordingService['restoreToolBranch']>[0],
        ) => {
          enter();
          await held;
          if (!input.isCurrent()) return false;
          publish(input);
          return true;
        },
      );
      const recorder = {
        restoreToolBranch,
        recordToolResult: vi.fn(),
      } as unknown as ChatRecordingService;
      vi.spyOn(config, 'getChatRecordingService').mockReturnValue(recorder);
      const binding = createRestoreToolResponseBinding(
        config,
        'test_tool',
        args,
        {
          recorder,
          truncatedCount: 0,
        },
      )!;
      const controller = new AbortController();
      let run: Promise<OpenTuiStreamEvent[]> | undefined;
      try {
        // A real interrupt aborts the signal while this turn's seq stays current.
        // Do not emulate it by returning false from isCurrentTurn.
        // 本物の割り込みは、このターンの通番（seq）が現在のままでもシグナルを中断する。
        // isCurrentTurn から false を返すことでそれを模倣してはいけない。
        run = drain(
          livePromptEvents(config, [], controller.signal, {
            toolCall: {
              name: 'test_tool',
              args,
              restoreResponseBinding: binding,
            },
            isCurrentTurn: () => true,
          }),
        );
        await Promise.race([
          entered,
          run.then(() => {
            throw new Error('Restore did not enter held durable publication');
          }),
        ]);
        expect(restoreToolBranch).toHaveBeenCalledOnce();
        expect(restoreToolBranch.mock.calls[0][0].isCurrent()).toBe(true);
        expect(addHistory).not.toHaveBeenCalled();
        if (mode === 'aborted') controller.abort();
        expect(controller.signal.aborted).toBe(mode === 'aborted');
        expect(chat.peekLastHistoryEntry()).toBe(tail);
        expect(chat.getHistoryReplacementRevision()).toBe(revision);
        release();
        await run;
        expect(sends).not.toHaveBeenCalled();
        expect(recorder.recordToolResult).not.toHaveBeenCalled();
        if (mode === 'aborted') {
          expect(publish).not.toHaveBeenCalled();
          expect(addHistory).not.toHaveBeenCalled();
          expect(client.getHistoryShallow()).toHaveLength(1);
        } else {
          expect(publish).toHaveBeenCalledOnce();
          expect(addHistory).toHaveBeenCalledOnce();
          expect(client.getHistoryShallow()[1].parts).toEqual([
            {
              functionResponse: {
                id: 'logical-old',
                name: 'test_tool',
                response: args.__restoreResult,
              },
            },
          ]);
        }
      } finally {
        release();
        try {
          if (run) await run;
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
    },
  );

  // 【補足】ターン単位の modelOverride が送信オプションにそのまま載ることを検証。
  it('passes the per-turn modelOverride through send options', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream);

    await drain(
      livePromptEvents(config, 'go', undefined, { modelOverride: 'fast-x' }),
    );

    const [, , , options] = sendMessageStream.mock.calls[0] as unknown[];
    expect(options).toEqual({
      type: SendMessageType.UserQuery,
      modelOverride: 'fast-x',
    });
  });

  // 【補足】submittedPrompt（入力欄に打った生テキスト）は最初の送信にだけ載り、ツール結果の
  // 継続送信（ToolResult）では外れることを検証。
  it('rides submittedPrompt on the first send and drops it on continuation', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);

    await drain(
      livePromptEvents(config, 'expanded payload', undefined, {
        submittedPrompt: '@file.txt raw composer text',
      }),
    );

    expect(sendMessageStream).toHaveBeenCalledTimes(2);
    const [firstOptions, secondOptions] = sendMessageStream.mock.calls.map(
      (call) => (call as unknown[])[3],
    );
    expect(firstOptions).toEqual({
      type: SendMessageType.UserQuery,
      submittedPrompt: '@file.txt raw composer text',
    });
    expect(secondOptions).toEqual({ type: SendMessageType.ToolResult });
  });

  // 【補足】Mod が与えるプロンプト用コンテキスト（promptContext）も最初の送信だけに載ることを検証。
  it("rides the Mods' prompt context on the first send only", async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 'ctx-tool',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);
    await drain(
      livePromptEvents(config, 'payload', undefined, {
        submittedPrompt: 'payload',
        promptContext: ['Mod context'],
      }),
    );
    const [first, second] = sendMessageStream.mock.calls.map(
      (call) => (call as unknown[])[3],
    );
    expect(first).toEqual({
      type: SendMessageType.UserQuery,
      submittedPrompt: 'payload',
      promptContext: ['Mod context'],
    });
    expect(second).toEqual({ type: SendMessageType.ToolResult });
  });

  // 【補足】Mod が投稿したプロンプトは Mod 発として送られ（submittedByMod）、その中の @path は
  // 展開しない（atMocks.calls が空）ことを検証。サイドカー（dualOutput: 外部へ同じ会話を流すブリッジ）には
  // 枠付きの本文ではなく Mod のテキストと送信者が通知される。
  // Proxy は任意のプロパティアクセスに vi.fn を返す万能モックを作るための JS 標準機能。
  it.each([false, true])(
    "sends a Mod's prompt as the Mod's, reading no @path in it (asUser %s)",
    async (asUser) => {
      const sendMessageStream = oneToolBatchStream({
        callId: 'mod-tool',
        name: 'test_tool',
        args: {},
      });
      const config = createFakeConfig(sendMessageStream);
      const calls = new Map<string, ReturnType<typeof vi.fn>>();
      const dualOutput = new Proxy(
        {},
        {
          get: (_target, key: string) => {
            if (key === 'isConnected') return true;
            if (!calls.has(key)) calls.set(key, vi.fn());
            return calls.get(key);
          },
        },
      ) as Record<string, ReturnType<typeof vi.fn>>;
      const modPrompt = {
        plugin: 'followup-mod',
        text: 'Summarize @src/a.ts',
        ...(asUser && { asUser: true as const }),
      };
      await drain(
        livePromptEvents(config, 'framed @src/a.ts', undefined, {
          submittedPrompt: modPrompt.text,
          modPrompt,
          dualOutput: dualOutput as unknown as DualOutputBridge,
        }),
      );
      expect(atMocks.calls).toEqual([]);
      const [first, second] = sendMessageStream.mock.calls.map(
        (call) => call as unknown[],
      );
      expect(first[0]).toBe('framed @src/a.ts');
      expect(first[3]).toEqual({
        type: SendMessageType.UserQuery,
        submittedPrompt: 'Summarize @src/a.ts',
        submittedByMod: 'followup-mod',
        ...(asUser && { submittedAsUser: true }),
        memoryRecallQuery: 'Summarize @src/a.ts',
      });
      expect(second[3]).toEqual({ type: SendMessageType.ToolResult });
      // The sidecar sees the Mod's text, not the frame, and who sent it.
      // サイドカーには枠（frame）ではなく Mod のテキストと、誰が送ったかが見える。
      expect(dualOutput['emitUserMessage']).toHaveBeenCalledTimes(1);
      expect(dualOutput['emitUserMessage']).toHaveBeenCalledWith([
        { text: 'Summarize @src/a.ts' },
      ]);
      expect(dualOutput['emitSystemMessage']).toHaveBeenCalledWith(
        'mod_prompt',
        {
          mod: 'followup-mod',
        },
      );
    },
  );

  // 【補足】Mod のプロンプトを Retry した場合も、サイドカーへは枠付き本文ではなく Mod のテキストが
  // 通知されることを検証。
  it("tells the sidecar a retried Mod's prompt is the Mod's, not the frame", async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 'mod-tool',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);
    const calls = new Map<string, ReturnType<typeof vi.fn>>();
    const dualOutput = new Proxy(
      {},
      {
        get: (_target, key: string) => {
          if (key === 'isConnected') return true;
          if (!calls.has(key)) calls.set(key, vi.fn());
          return calls.get(key);
        },
      },
    ) as Record<string, ReturnType<typeof vi.fn>>;
    const modPrompt = { plugin: 'followup-mod', text: 'Summarize it' };
    await drain(
      livePromptEvents(config, 'unused', undefined, {
        submittedPrompt: modPrompt.text,
        modPrompt,
        dualOutput: dualOutput as unknown as DualOutputBridge,
        retry: {
          content: 'framed: Summarize it',
          inlineModelOverride: false,
        },
      }),
    );
    expect(dualOutput['emitUserMessage']).toHaveBeenCalledExactlyOnceWith([
      { text: 'Summarize it' },
    ]);
    expect(dualOutput['emitSystemMessage']).toHaveBeenCalledWith('mod_prompt', {
      mod: 'followup-mod',
    });
  });

  // 【補足】人間による入力の宣言（humanInput）は submittedPrompt とは独立に、最初の送信だけに載ることを検証。
  it('forwards a human declaration only on the initial send, independently from submittedPrompt', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 'intent-tool',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);
    const humanInput = { text: 'ultracode inspect @notes' };
    await drain(
      livePromptEvents(config, 'expanded payload', undefined, { humanInput }),
    );
    expect((sendMessageStream.mock.calls[0] as unknown[])[3]).toMatchObject({
      type: SendMessageType.UserQuery,
      humanInput,
    });
    expect(
      (sendMessageStream.mock.calls[0] as unknown[])[3],
    ).not.toHaveProperty('submittedPrompt');
    expect(
      (sendMessageStream.mock.calls[1] as unknown[])[3],
    ).not.toHaveProperty('humanInput');
  });

  // 【補足】プロンプトがストリームに入る箇所で @ メンションが展開され、展開済みパーツがモデルへ、
  // 生テキストが submittedPrompt へ渡ること、読み込みが完了済みのツールカードとして出ることを検証。
  it('expands an @-mention where the prompt enters the stream', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream);
    const expanded = [
      { text: 'summarize @src/a.ts' },
      { text: '--- Content from src/a.ts ---\nFILE BODY' },
    ];
    atMocks.result = {
      processedQuery: expanded,
      shouldProceed: true,
      toolDisplays: [readDisplay()],
    };

    const events = await drain(
      livePromptEvents(config, 'summarize @src/a.ts', undefined, {
        submittedPrompt: 'summarize @src/a.ts',
      }),
    );

    expect(atMocks.calls).toEqual(['summarize @src/a.ts']);
    const [prompt, , , options] = sendMessageStream.mock.calls[0] as unknown[];
    expect(prompt).toEqual(expanded);
    // The transcript item (applied by the caller) keeps the typed text; the
    // expanded payload is for the model, and provenance stays raw.
    // トランスクリプトの項目（呼び出し側が適用）は入力したテキストのまま。展開後のペイロードは
    // モデル向けで、出自（provenance）は生のまま保たれる。
    expect(options).toEqual({
      type: SendMessageType.UserQuery,
      submittedPrompt: 'summarize @src/a.ts',
    });
    // ink renders the read through handleAtCommand's addItem as a tool_group;
    // here it is the same card, already settled.
    // ink は handleAtCommand の addItem で読み込みを tool_group として描画する。ここでも同じカードを
    // 完了済みの状態で出す。
    const canonical = expectMentionCanonicalSource(events);
    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: 'tool-start',
          id: 'client-read-1',
          ...canonical,
          tool: 'Read File(s)',
          title: 'src/a.ts',
        },
        {
          type: 'tool-result',
          id: 'client-read-1',
          ...canonical,
          display: 'FILE BODY',
        },
        {
          type: 'tool-end',
          id: 'client-read-1',
          ...canonical,
          success: true,
          summary: 'ok',
        },
      ]),
    );
  });

  // 【補足】@ メンションの読み込みに失敗したら、未展開のテキストを送らずにエラーとして報告することを検証。
  it('reports a failed @-mention read instead of sending the unexpanded text', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream);
    atMocks.result = {
      processedQuery: null,
      shouldProceed: false,
      toolDisplays: [
        readDisplay({
          description: 'Error attempting to read files',
          status: ToolCallStatus.Error,
          resultDisplay: 'Error reading files (missing.ts): no such file',
        }),
      ],
    };

    const events = await drain(
      livePromptEvents(config, 'read @missing.ts', undefined, {
        submittedPrompt: 'read @missing.ts',
      }),
    );

    expect(sendMessageStream).not.toHaveBeenCalled();
    const canonical = expectMentionCanonicalSource(events);
    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: 'tool-result',
          id: 'client-read-1',
          ...canonical,
          display: 'Error reading files (missing.ts): no such file',
        },
        {
          type: 'tool-end',
          id: 'client-read-1',
          ...canonical,
          success: false,
          summary: 'error',
        },
      ]),
    );
  });

  // 【補足】モデルや Mod が生成したプロンプト（submittedPrompt なし）に @ が含まれていても展開しないことを
  // 検証（R1-6）。展開の対象は人間が入力欄で打ったテキストだけ。
  it('leaves a generated prompt carrying an @-mention unexpanded (R1-6)', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream);
    // Decline-shaped: were the gate keyed on the prompt's shape alone, a
    // `/remember my friend @alice …` payload would drop the turn here.
    // 拒否（decline）を返す設定: もし判定がプロンプトの形だけで決まっていたら、
    // `/remember my friend @alice …` のようなペイロードはここでターンごと捨てられてしまう。
    atMocks.result = { processedQuery: null, shouldProceed: false };

    await drain(livePromptEvents(config, 'remember that @alice reviews PRs'));

    expect(atMocks.calls).toEqual([]);
    expect(sendMessageStream).toHaveBeenCalledTimes(1);
    const [prompt] = sendMessageStream.mock.calls[0] as unknown[];
    expect(prompt).toBe('remember that @alice reviews PRs');
  });

  // 【補足】入力したテキスト内のメンションは展開しつつ、別に添付した画像パーツのバイト列は
  // そのまま末尾に残すことを検証。
  it('expands typed mentions while retaining the separately attached image bytes', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream);
    const image = {
      inlineData: {
        mimeType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      },
    };
    atMocks.result = {
      processedQuery: [{ text: 'look @notes.md' }, { text: 'NOTES CONTENT' }],
      shouldProceed: true,
    };
    await drain(
      livePromptEvents(config, [{ text: 'look @notes.md' }, image], undefined, {
        submittedPrompt: 'look @notes.md',
      }),
    );
    expect(atMocks.calls).toEqual(['look @notes.md']);
    expect(sendMessageStream).toHaveBeenCalledOnce();
    expect((sendMessageStream.mock.calls[0] as unknown[])[0]).toEqual([
      { text: 'look @notes.md' },
      { text: 'NOTES CONTENT' },
      image,
    ]);
  });

  // 【補足】構造化ステアリング（テキスト＋画像＋@メンション）が、ツール応答の後ろに展開済みで
  // 1 回だけ送られ、記録（recordMidTurnUserMessage）とユーザー行のエコーもそれぞれ 1 回であることを検証。
  // エコーの sentToModel: false は「モデル送信済みのユーザー行とは別扱いの表示行」を意味する。
  it('sends and records structured steering with mentions and exact image parts once', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const recordMidTurnUserMessage = vi.fn();
    const config = createFakeConfig(sendMessageStream, undefined, undefined, {
      recordMidTurnUserMessage,
    });
    const image = { inlineData: { mimeType: 'image/png', data: 'AAECA//+' } };
    const entry = {
      text: 'compare @notes.md',
      submittedPrompt: 'raw compare @notes.md',
      imagePaths: ['/owned/image.png'],
      content: [{ text: 'compare @notes.md' }, image],
    };
    atMocks.result = {
      processedQuery: [{ text: 'expanded notes' }],
      shouldProceed: true,
    };
    const events = await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering: () => [entry],
      }),
    );
    expect(atMocks.calls).toEqual(['compare @notes.md']);
    expect(sendMessageStream.mock.calls[1][0]).toEqual([
      {
        functionResponse: {
          name: 'test_tool',
          id: 't1',
          response: { ok: true },
        },
      },
      { text: 'expanded notes' },
      image,
    ]);
    expect(recordMidTurnUserMessage).toHaveBeenCalledExactlyOnceWith(
      [{ text: 'expanded notes' }, image],
      'compare @notes.md',
    );
    expect(events.filter((event) => event.type === 'user')).toEqual([
      { type: 'user', text: 'compare @notes.md', sentToModel: false },
    ]);
  });

  // 【補足】メンション解決（ファイル読み込み）の最中に中断されたら、取り出したステアリングを
  // 同じオブジェクトのままキューへ戻し（restoreSteering）、継続送信もエコーもしないことを検証。
  it('restores the same structured batch when cancelled inside mention resolution', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);
    const controller = new AbortController();
    const entry: OpenTuiSteeringSubmission = {
      text: 'look @notes.md',
      submittedPrompt: 'raw look',
      imagePaths: ['/owned/image.png'],
      content: [
        { text: 'look @notes.md' },
        {
          inlineData: { mimeType: 'image/png', data: 'AAECAw==' },
        },
      ],
    };
    const restoreSteering = vi.fn();
    atMocks.hang = () => controller.abort();
    const events = await drain(
      livePromptEvents(config, 'start', controller.signal, {
        drainSteering: () => [entry],
        restoreSteering,
      }),
    );
    expect(restoreSteering).toHaveBeenCalledOnce();
    expect(restoreSteering.mock.calls[0][0][0]).toBe(entry);
    expect(sendMessageStream).toHaveBeenCalledOnce();
    expect(events.filter((event) => event.type === 'user')).toEqual([]);
  });

  // 【補足】継続送信が失敗した場合（呼び出し時に例外 / ストリームの反復中に失敗）、ステアリングを
  // キューへ戻し、エコーも記録もしないことを検証。UserPromptSubmit フックの結果（promptHook）は
  // エントリに残り、フック自体は 1 回しか呼ばれない（再送時に二重実行しないため）。
  it.each(['call', 'iteration'])(
    'restores structured steering without echo or recording when continuation fails during %s',
    async (failure) => {
      const first = oneToolBatchStream({
        callId: 't1',
        name: 'test_tool',
        args: {},
      });
      let sends = 0;
      const sendMessageStream = vi.fn((...args: unknown[]) => {
        if (++sends === 1) return first();
        if (failure === 'call') throw new Error('not delivered');
        return (async function* () {
          try {
            yield await Promise.reject(new Error('not delivered'));
          } finally {
            (args[3] as SendMessageOptions).steerInput?.restore();
          }
        })();
      });
      const recordMidTurnUserMessage = vi.fn();
      const config = createFakeConfig(sendMessageStream, undefined, undefined, {
        recordMidTurnUserMessage,
      });
      const request = vi.fn().mockResolvedValue({
        output: { hookSpecificOutput: { additionalContext: 'steer context' } },
      });
      config.getMessageBus = vi.fn().mockReturnValue({ request });
      config.hasHooksForEvent = vi.fn((event) => event === 'UserPromptSubmit');
      const entry: OpenTuiSteeringSubmission = {
        text: 'steered image',
        imagePaths: ['/owned/image.png'],
        submittedPrompt: 'raw steered image',
        content: [
          { text: 'steered image' },
          {
            inlineData: { mimeType: 'image/png', data: 'AAECAw==' },
          },
        ],
      };
      const restoreSteering = vi.fn();
      const events: OpenTuiStreamEvent[] = [];
      await expect(
        (async () => {
          for await (const event of livePromptEvents(
            config,
            'start',
            undefined,
            {
              drainSteering: () => [entry],
              restoreSteering,
            },
          ))
            events.push(event);
        })(),
      ).rejects.toThrow('not delivered');
      expect(restoreSteering).toHaveBeenCalledOnce();
      expect(restoreSteering.mock.calls[0][0][0]).toBe(entry);
      expect(entry.promptHook).toEqual({ additionalContext: 'steer context' });
      expect(request).toHaveBeenCalledOnce();
      expect(recordMidTurnUserMessage).not.toHaveBeenCalled();
      expect(events.filter((event) => event.type === 'user')).toEqual([]);
    },
  );

  // 【補足】コアがステアリングを受理（accept）した後でストリームが失敗した場合、ステアリングは
  // 送信済みとして 1 回だけ確定（記録・エコー）し、キューへは戻さないことを検証。
  it('commits steering once when core accepts before a later stream failure', async () => {
    let sends = 0;
    const sendMessageStream = vi.fn(function* (...args: unknown[]) {
      if (++sends === 1) {
        yield {
          type: 'tool_call_request',
          value: {
            callId: 't1',
            name: 'test_tool',
            args: {},
          },
        };
        return;
      }
      (args[3] as SendMessageOptions).steerInput?.accept();
      yield { type: 'content', value: 'delivered' };
      throw new Error('failed after delivery');
    });
    const recordMidTurnUserMessage = vi.fn();
    const config = createFakeConfig(sendMessageStream, undefined, undefined, {
      recordMidTurnUserMessage,
    });
    const restoreSteering = vi.fn();
    const events: OpenTuiStreamEvent[] = [];
    await expect(
      (async () => {
        for await (const event of livePromptEvents(config, 'start', undefined, {
          drainSteering: () => steering('send exactly once'),
          restoreSteering,
        }))
          events.push(event);
      })(),
    ).rejects.toThrow('failed after delivery');
    expect(recordMidTurnUserMessage).toHaveBeenCalledExactlyOnceWith(
      [{ text: 'send exactly once' }],
      'send exactly once',
    );
    expect(events.filter((event) => event.type === 'user')).toEqual([
      { type: 'user', text: 'send exactly once', sentToModel: false },
    ]);
    expect(restoreSteering).not.toHaveBeenCalled();
  });

  // 【補足】履歴へ積む前（pre-push）に継続送信が終わる各種イベント（ターン上限、トークン上限、
  // ループ検出、イベントなし終了）では、エラーがなくてもステアリングをキューへ戻すことを検証。
  // restore() を 2 回、accept() を後から呼んでも、最初の restore だけが有効になることも確かめている。
  // `$type` は it.each のオブジェクト引数のプロパティをテスト名に埋め込む vitest の記法。
  it.each([
    { type: 'max_session_turns' },
    {
      type: 'session_token_limit_exceeded',
      value: { currentTokens: 20, limit: 10 },
    },
    { type: 'loop_detected' },
    { type: 'zero-event exit' },
  ])(
    'restores a pre-push $type continuation even without an error',
    async (event) => {
      const entry = {
        text: 'keep this image',
        imagePaths: ['/owned/image.png'],
        content: [
          { text: 'keep this image' },
          { inlineData: { mimeType: 'image/png', data: 'AAECAw==' } },
        ],
      };
      let sends = 0;
      const sendMessageStream = vi.fn(function* (...args: unknown[]) {
        if (++sends === 1) {
          yield {
            type: 'tool_call_request',
            value: { callId: 't1', name: 'test_tool', args: {} },
          };
          return;
        }
        const carrier = (args[3] as SendMessageOptions).steerInput;
        expect(carrier?.parts).toEqual(entry.content);
        try {
          if (event.type !== 'zero-event exit') yield event;
        } finally {
          carrier?.restore();
          carrier?.restore();
          carrier?.accept();
        }
      });
      const recordMidTurnUserMessage = vi.fn();
      const config = createFakeConfig(sendMessageStream, undefined, undefined, {
        recordMidTurnUserMessage,
      });
      const restoreSteering = vi.fn();
      const onAcceptedSteering = vi.fn();
      const events = await drain(
        livePromptEvents(config, 'start', undefined, {
          drainSteering: () => [entry],
          restoreSteering,
          onAcceptedSteering,
        }),
      );
      expect(sendMessageStream).toHaveBeenCalledTimes(2);
      expect(sendMessageStream.mock.calls[1][0]).toEqual([
        toolResponse,
        ...entry.content,
      ]);
      expect(restoreSteering).toHaveBeenCalledOnce();
      expect(restoreSteering.mock.calls[0][0][0]).toBe(entry);
      expect(recordMidTurnUserMessage).not.toHaveBeenCalled();
      expect(onAcceptedSteering).not.toHaveBeenCalled();
      expect(events.filter((item) => item.type === 'user')).toEqual([]);
    },
  );

  // 【補足】逆に、コアが受理（accept）した後なら、イベントなし終了・例外・ループ検出のどれでも
  // ステアリングは 1 回だけ確定し、onAcceptedSteering が 1 回呼ばれることを検証。
  it.each(['zero-event exit', 'throw before an event', 'loop_detected'])(
    'commits core-accepted history once on %s',
    async (outcome) => {
      const entry = {
        text: 'accepted image',
        content: [
          { text: 'accepted image' },
          { inlineData: { mimeType: 'image/png', data: 'AAECAw==' } },
        ],
      };
      let sends = 0;
      const sendMessageStream = vi.fn(function* (...args: unknown[]) {
        if (++sends === 1) {
          yield {
            type: 'tool_call_request',
            value: { callId: 't1', name: 'test_tool', args: {} },
          };
          return;
        }
        const carrier = (args[3] as SendMessageOptions).steerInput;
        expect(carrier?.parts).toEqual(entry.content);
        carrier?.accept();
        carrier?.accept();
        carrier?.restore();
        if (outcome === 'throw before an event') {
          throw new Error('provider failed after history push');
        }
        if (outcome === 'loop_detected') yield { type: 'loop_detected' };
      });
      const recordMidTurnUserMessage = vi.fn();
      const config = createFakeConfig(sendMessageStream, undefined, undefined, {
        recordMidTurnUserMessage,
      });
      const restoreSteering = vi.fn();
      const onAcceptedSteering = vi.fn();
      const events: OpenTuiStreamEvent[] = [];
      const pending = (async () => {
        for await (const event of livePromptEvents(config, 'start', undefined, {
          drainSteering: () => [entry],
          restoreSteering,
          onAcceptedSteering,
        })) {
          events.push(event);
        }
      })();
      if (outcome === 'throw before an event') {
        await expect(pending).rejects.toThrow(
          'provider failed after history push',
        );
      } else {
        await pending;
      }
      expect(sendMessageStream).toHaveBeenCalledTimes(2);
      expect(sendMessageStream.mock.calls[1][0]).toEqual([
        toolResponse,
        ...entry.content,
      ]);
      expect(recordMidTurnUserMessage).toHaveBeenCalledExactlyOnceWith(
        entry.content,
        entry.text,
      );
      expect(events.filter((event) => event.type === 'user')).toEqual([
        { type: 'user', text: entry.text, sentToModel: false },
      ]);
      expect(restoreSteering).not.toHaveBeenCalled();
      expect(onAcceptedSteering).toHaveBeenCalledExactlyOnceWith([entry.text]);
    },
  );

  // 【補足】ツール境界で取り出したステアリングのテキストが、ツール応答の後ろに付いて送られることを検証。
  it('appends drained steering texts after tool responses at the boundary', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);

    await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering: () => steering('steer me'),
      }),
    );

    expect(sendMessageStream).toHaveBeenCalledTimes(2);
    const [secondPrompt] = sendMessageStream.mock.calls[1] as unknown[];
    expect(secondPrompt).toEqual([
      {
        functionResponse: {
          name: 'test_tool',
          id: 't1',
          response: { ok: true },
        },
      },
      { text: 'steer me' },
    ]);
  });

  // 【補足】遅れて届いた受理（accept）を有効とするかは、中断状態ではなくターンの世代
  // （isCurrentTurn）で判断することを検証。中断済みでも現在のターンなら記録・エコーし、
  // 後続ターンに置き換わっていたら（invalidated）何もしない（後続セッションの記録に混入させない）。
  it.each([false, true])(
    'gates late acceptance by turn generation, not abort state (invalidated=%s)',
    async (invalidated) => {
      let current = true;
      let sends = 0;
      const controller = new AbortController();
      const originalRecording = vi.fn();
      const successorRecording = vi.fn();
      const sendMessageStream = vi.fn(async function* (...args: unknown[]) {
        if (++sends === 1) {
          yield {
            type: 'tool_call_request',
            value: { callId: 't1', name: 'test_tool', args: {} },
          };
          return;
        }
        controller.abort();
        current = !invalidated;
        if (invalidated) {
          vi.spyOn(config, 'getChatRecordingService').mockReturnValue({
            recordMidTurnUserMessage: successorRecording,
          } as unknown as ReturnType<Config['getChatRecordingService']>);
        }
        await Promise.resolve();
        (args[3] as SendMessageOptions).steerInput?.accept();
      });
      const config = createFakeConfig(sendMessageStream, undefined, undefined, {
        recordMidTurnUserMessage: originalRecording,
      });
      const restoreSteering = vi.fn();
      const events = await drain(
        livePromptEvents(config, 'start', controller.signal, {
          drainSteering: () => steering('owned by the old turn'),
          restoreSteering,
          isCurrentTurn: () => current,
        }),
      );
      expect(successorRecording).not.toHaveBeenCalled();
      expect(originalRecording).toHaveBeenCalledTimes(invalidated ? 0 : 1);
      expect(events.filter((event) => event.type === 'user')).toHaveLength(
        invalidated ? 0 : 1,
      );
      expect(restoreSteering).not.toHaveBeenCalled();
    },
  );

  // 【補足】コアが継続送信を restore した場合でも、既に消費された @ メンションの拒否（読み込み失敗）は
  // 報告されることを検証。mixed=true では、有効なエントリだけがキューへ戻される。
  it.each([false, true])(
    'reports consumed mention declines even when core restores the continuation (mixed=%s)',
    async (mixed) => {
      let sends = 0;
      const sendMessageStream = vi.fn(function* (...args: unknown[]) {
        if (++sends === 1) {
          yield {
            type: 'tool_call_request',
            value: { callId: 't1', name: 'test_tool', args: {} },
          };
          return;
        }
        (args[3] as SendMessageOptions).steerInput?.restore();
        yield { type: 'max_session_turns' };
      });
      const recordMidTurnUserMessage = vi.fn();
      const config = createFakeConfig(sendMessageStream, undefined, undefined, {
        recordMidTurnUserMessage,
      });
      const valid = {
        text: 'keep image',
        content: [{ text: 'keep image' }, imagePart],
      };
      atMocks.result = {
        processedQuery: null,
        shouldProceed: false,
        toolDisplays: [
          readDisplay({
            status: ToolCallStatus.Error,
            resultDisplay: 'missing.ts could not be read',
          }),
        ],
      };
      const restoreSteering = vi.fn();
      const events = await drain(
        livePromptEvents(config, 'start', undefined, {
          drainSteering: () => [
            ...steering('@missing.ts'),
            ...(mixed ? [valid] : []),
          ],
          restoreSteering,
        }),
      );
      expect(sendMessageStream.mock.calls[1][0]).toEqual([
        toolResponse,
        ...(mixed ? valid.content : []),
      ]);
      expect(restoreSteering.mock.calls).toEqual(mixed ? [[[valid]]] : []);
      const canonical = expectMentionCanonicalSource(events);
      expect(events).toContainEqual({
        type: 'tool-result',
        id: 'client-read-1',
        ...canonical,
        display: 'missing.ts could not be read',
      });
      expect(events.filter((event) => event.type === 'user')).toEqual([]);
      expect(recordMidTurnUserMessage).not.toHaveBeenCalled();
    },
  );

  // 【補足】ターンが中断されたらステアリングを取り出さない（drainSteering を呼ばない）ことを検証。
  it('skips steering when the turn is aborted', async () => {
    const drainSteering = vi.fn(() => steering('never'));
    const controller = new AbortController();
    const batch = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    // Esc reaches the generator mid-turn, not before it: the abort lands on
    // the tool-response boundary, which is where a real cancel arrives.
    // Esc は開始前ではなくターンの途中でジェネレータに届く: 中断はツール応答の境界で起きる。
    // そこが本物のキャンセルが届く場所だから。
    const sendMessageStream = vi.fn(() => {
      controller.abort();
      return batch();
    });
    const config = createFakeConfig(sendMessageStream);

    await drain(
      livePromptEvents(config, 'start', controller.signal, { drainSteering }),
    );

    expect(drainSteering).not.toHaveBeenCalled();
  });

  // --- The steering hop resolves the way an idle submission does (U-21) ----
  // --- ステアリングの処理は、アイドル時の送信と同じ方法で解決される（U-21） ---

  // 【補足】FakeScheduler が test_tool（callId t1）に返す標準のツール応答パーツ。
  // `const` だが describe 内で巻き上げ前に参照されるテストもある（it の実行時には初期化済みなので問題ない）。
  const toolResponse = {
    functionResponse: { name: 'test_tool', id: 't1', response: { ok: true } },
  };

  // 【補足】ステアリングのテキスト内の @ メンションも、境界での送信前に展開されることを検証。
  it('expands an @-mention in drained steering text before the boundary send', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);
    atMocks.result = {
      processedQuery: [
        { text: 'look @src/a.ts' },
        { text: '--- Content from src/a.ts ---\nFILE BODY' },
      ],
      shouldProceed: true,
      toolDisplays: [readDisplay()],
    };

    const events = (await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering: () => steering('look @src/a.ts'),
      }),
    )) as OpenTuiStreamEvent[];

    expect(atMocks.calls).toEqual(['look @src/a.ts']);
    const [secondPrompt] = sendMessageStream.mock.calls[1] as unknown[];
    expect(secondPrompt).toEqual([
      toolResponse,
      { text: 'look @src/a.ts' },
      { text: '--- Content from src/a.ts ---\nFILE BODY' },
    ]);
    // The read the model received shows up as the settled card ink renders.
    // モデルが受け取った読み込みは、ink が描画するのと同じ完了済みカードとして表示される。
    const canonical = expectMentionCanonicalSource(events);
    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: 'tool-start',
          id: 'client-read-1',
          ...canonical,
          tool: 'Read File(s)',
          title: 'src/a.ts',
        },
        {
          type: 'tool-result',
          id: 'client-read-1',
          ...canonical,
          display: 'FILE BODY',
        },
        {
          type: 'tool-end',
          id: 'client-read-1',
          ...canonical,
          success: true,
          summary: 'ok',
        },
      ]),
    );
  });

  // 【補足】複数のステアリングメッセージは、間に空行（\n\n のテキストパーツ）を挟んで連結されることを検証。
  it('joins drained steering texts with a blank line between messages', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);

    await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering: () => steering('first', 'second'),
      }),
    );

    const [secondPrompt] = sendMessageStream.mock.calls[1] as unknown[];
    expect(secondPrompt).toEqual([
      toolResponse,
      { text: 'first' },
      { text: '\n\n' },
      { text: 'second' },
    ]);
    expect(atMocks.calls).toEqual([]);
  });

  // 【補足】ステアリングの読み込み中にターンが死んだら、取り出したバッチ全体をキューへ戻すことを検証。
  it('restores the whole drained batch when the turn dies inside a steering read', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);
    const controller = new AbortController();
    const restoreSteering = vi.fn();
    atMocks.hang = () => controller.abort();

    const events = (await drain(
      livePromptEvents(config, 'start', controller.signal, {
        drainSteering: () => steering('read @a.ts', 'then @b.ts'),
        restoreSteering,
      }),
    )) as OpenTuiStreamEvent[];

    // All-or-nothing: the resolved hop dies with the turn, so every text comes
    // back instead of a half-built message reaching the model.
    // オール・オア・ナッシング: 解決済みの処理もターンと一緒に死ぬので、作りかけのメッセージが
    // モデルへ届くのではなく、すべてのテキストがキューへ戻る。
    expect(restoreSteering).toHaveBeenCalledWith(
      steering('read @a.ts', 'then @b.ts'),
    );
    // R6-5: the dead signal never sends the continuation — the completed
    // batch's responses reach history instead (the R5-4 shape, pinned below).
    // R6-5: 死んだシグナルでは継続送信を行わない。代わりに完了済みバッチの応答が履歴へ入る
    // （R5-4 の形。下のテストで固定）。
    expect(sendMessageStream).toHaveBeenCalledTimes(1);
    // And nothing the restored hop produced reaches the transcript: the echo
    // belongs to ink's accept step (U-12), which an aborted hop never gets to.
    // また、キューへ戻された処理が生んだものはトランスクリプトに一切出ない: エコーは ink の
    // accept ステップ（U-12）に属し、中断された処理はそこへ到達しない。
    expect(events.filter((e) => e.type === 'user')).toEqual([]);
  });

  // --- U-32: a steer is recorded for /resume (ink accept() :3352-3358) -----
  // --- U-32: ステアリングは /resume のために記録される（ink の accept() :3352-3358） ---

  // 【補足】残ったステアリングメッセージは、連結後の 1 件ではなく各メッセージ単位で、
  // それぞれのパーツとともに記録されることを検証（U-32）。
  it('records each surviving steered message with its own parts (U-32)', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const recordMidTurnUserMessage = vi.fn();
    const config = createFakeConfig(sendMessageStream, undefined, undefined, {
      recordMidTurnUserMessage,
    });

    await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering: () => steering('first', 'second'),
      }),
    );

    // Per message, in ink accept() order — each with its own parts, not the
    // joined hop (a resumed session replays the same shape).
    // メッセージごとに ink の accept() と同じ順序で、連結後の処理単位ではなく各自のパーツで記録する
    // （再開したセッションが同じ形で再生するため）。
    expect(recordMidTurnUserMessage.mock.calls).toEqual([
      [[{ text: 'first' }], 'first'],
      [[{ text: 'second' }], 'second'],
    ]);
  });

  // 【補足】ステアリング処理がキューへ戻された場合は何も記録しないが、完了済みバッチのツール応答は
  // 履歴（addHistory）へ書かれ、継続送信は行われないことを検証（U-32 / R6-5）。
  it('records nothing when the steering hop is restored (U-32)', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const recordMidTurnUserMessage = vi.fn();
    const config = createFakeConfig(sendMessageStream, undefined, undefined, {
      recordMidTurnUserMessage,
    });
    const controller = new AbortController();
    atMocks.hang = () => controller.abort();

    await drain(
      livePromptEvents(config, 'start', controller.signal, {
        drainSteering: () => steering('read @a.ts'),
      }),
    );

    expect(recordMidTurnUserMessage).not.toHaveBeenCalled();
    // R6-5: the abort inside the hop is the same dead-signal window as an
    // abort after the hop — the completed batch's responses still reach
    // history, and no continuation send rides the aborted signal.
    // 日本語
    // R6-5: 処理の中での中断は、処理の後の中断と同じ「死んだシグナル」の時間窓である。
    // 完了済みバッチの応答は履歴へ入り、中断済みシグナルに乗った継続送信は行われない。
    const addHistory = vi.mocked(config.getGeminiClient().addHistory);
    expect(addHistory).toHaveBeenCalledTimes(1);
    const content = addHistory.mock.calls[0][0] as {
      role: string;
      parts: Array<{ functionResponse?: { id?: string } }>;
    };
    expect(content.role).toBe('user');
    expect(content.parts.some((p) => p.functionResponse?.id === 't1')).toBe(
      true,
    );
    expect(sendMessageStream).toHaveBeenCalledTimes(1);
  });

  // 【補足】ステアリング処理が解決した直後に中断が来た場合（atMocks.abortAfter）でも、
  // 記録せずにキューへ戻し、ツール応答は履歴へ書くことを検証（U-32）。
  it('restores the steer when the abort lands after the hop resolves (U-32)', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const recordMidTurnUserMessage = vi.fn();
    const addHistory = vi.fn();
    const config = {
      ...createFakeConfig(sendMessageStream, undefined, undefined, {
        recordMidTurnUserMessage,
      }),
      getGeminiClient: () => ({
        sendMessageStream,
        addHistory,
        isInitialized: () => true,
        getChat: () => ({
          getGenerationConfig: () => ({
            tools: [{ functionDeclarations: [] }],
          }),
        }),
      }),
    } as unknown as Config;
    const controller = new AbortController();
    const restoreSteering = vi.fn();
    atMocks.abortAfter = () => controller.abort();
    atMocks.result = {
      processedQuery: [{ text: 'resolved @a.ts' }],
      shouldProceed: true,
    };

    const events = (await drain(
      livePromptEvents(config, 'start', controller.signal, {
        drainSteering: () => steering('read @a.ts'),
        restoreSteering,
      }),
    )) as OpenTuiStreamEvent[];

    // The hop resolved cleanly, but the continuation send will never run on
    // the aborted signal — ink re-checks the signal after accept() and so must
    // the recording: writing it here would commit a mid-turn user message the
    // model never saw, and /resume would replay it as the user's words.
    // 日本語
    // 処理は綺麗に解決したが、継続送信は中断済みシグナルでは決して実行されない。ink は accept() の後で
    // シグナルを再確認しており、記録も同じでなければならない: ここで書くと、モデルが見ていない
    // ターン途中のユーザーメッセージが確定し、/resume でそれがユーザーの発言として再生されてしまう。
    expect(recordMidTurnUserMessage).not.toHaveBeenCalled();
    expect(restoreSteering).toHaveBeenCalledWith(steering('read @a.ts'));
    expect(events.filter((e) => e.type === 'user')).toEqual([]);
    // The resolved hop does not ride the dead signal: no continuation send.
    // 解決済みの処理は死んだシグナルに乗らない: 継続送信はない。
    expect(sendMessageStream).toHaveBeenCalledTimes(1);
    // The batch itself completed before the abort, so its responses must
    // still be paired with their calls (R5-4): without the history write the
    // next send's orphan repair tells the model the successful tool failed
    // and invites a retry.
    // 日本語
    // バッチ自体は中断前に完了しているので、その応答は呼び出しと対応づけられなければならない（R5-4）:
    // 履歴へ書かないと、次の送信時の孤立修復（orphan repair）が「成功したツールが失敗した」と
    // モデルへ伝え、再試行を誘ってしまう。
    expect(addHistory).toHaveBeenCalledTimes(1);
    const content = addHistory.mock.calls[0][0] as {
      role: string;
      parts: Array<{ functionResponse?: { id?: string } }>;
    };
    expect(content.role).toBe('user');
    expect(content.parts.some((p) => p.functionResponse?.id === 't1')).toBe(
      true,
    );
  });

  // 【補足】継続送信自体が例外（429 レート制限）を投げた場合、ステアリングを生のテキストのまま
  // キューへ戻し、記録しないことを検証（R6-7）。
  it('restores the steer and records nothing when the continuation send throws (R6-7)', async () => {
    let calls = 0;
    const sendMessageStream = vi.fn(function* (): Generator<{
      type: string;
      value?: unknown;
    }> {
      calls += 1;
      if (calls === 1) {
        yield {
          type: 'tool_call_request',
          value: { callId: 't1', name: 'test_tool', args: {} },
        };
        return;
      }
      throw new Error('429 rate limited');
    });
    const recordMidTurnUserMessage = vi.fn();
    const config = createFakeConfig(sendMessageStream, undefined, undefined, {
      recordMidTurnUserMessage,
    });
    const restoreSteering = vi.fn();

    await expect(
      drain(
        livePromptEvents(config, 'start', undefined, {
          drainSteering: () => steering('also check the tests'),
          restoreSteering,
        }),
      ),
    ).rejects.toThrow('429 rate limited');

    // The steer reached the send but the send died before delivering it: no
    // mid-turn recording for content the model never saw, and the drained
    // text goes back raw so the retried turn re-expands it.
    // 日本語
    // ステアリングは送信まで届いたが、送信は配信前に死んだ: モデルが見ていない内容についてターン途中の
    // 記録はせず、取り出したテキストは生のまま戻されるので、再試行したターンで再展開される。
    expect(sendMessageStream).toHaveBeenCalledTimes(2);
    expect(recordMidTurnUserMessage).not.toHaveBeenCalled();
    expect(restoreSteering).toHaveBeenCalledWith(
      steering('also check the tests'),
    );
  });

  // 【補足】ターン途中の @ メンション読み込みが応答しなくなっても、期限（10 秒）で諦めて警告を出し、
  // ツール境界を止めたままにしない（テキストは捨ててツール応答だけ送る）ことを検証。
  it('gives up on a hung mid-turn read instead of parking the boundary', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);
    const restoreSteering = vi.fn();
    // Empty hook: nothing aborts, so only the read deadline frees the boundary.
    // 空のフック: 何も中断しないので、読み込み期限だけが境界を解放する。
    atMocks.hang = () => {};

    vi.useFakeTimers();
    try {
      const pending = drain(
        livePromptEvents(config, 'start', undefined, {
          drainSteering: () => steering('read @hanging.ts'),
          restoreSteering,
        }),
      );
      // The turn reaches the boundary through several microtask hops; pump
      // until the read deadline is armed.
      // ターンは何段かのマイクロタスクを経て境界に到達する。読み込み期限のタイマーが
      // セットされるまで（getTimerCount() > 0）時計を少しずつ進める。
      let armed = false;
      for (let i = 0; i < 40 && !armed; i++) {
        await vi.advanceTimersByTimeAsync(1);
        armed = vi.getTimerCount() > 0;
      }
      expect(armed).toBe(true);
      // ink's MID_TURN_AT_COMMAND_RESOLVE_TIMEOUT_MS is 10 s.
      // ink の MID_TURN_AT_COMMAND_RESOLVE_TIMEOUT_MS は 10 秒。
      await vi.advanceTimersByTimeAsync(10_500);
      const events = (await pending) as OpenTuiStreamEvent[];

      expect(events.filter((e) => e.type === 'warning')).toEqual([
        {
          type: 'warning',
          text: 'Could not attach file: Mid-turn @ command resolution timed out',
        },
      ]);
      // A timeout is the read's failure, not the turn's: the text is dropped
      // like any declined expansion rather than requeued forever.
      // タイムアウトはターンではなく読み込みの失敗: テキストは、永遠に再キューするのではなく、
      // 他の拒否された展開と同じように捨てられる。
      expect(restoreSteering).not.toHaveBeenCalled();
      const [secondPrompt] = sendMessageStream.mock.calls[1] as unknown[];
      expect(secondPrompt).toEqual([toolResponse]);
    } finally {
      vi.useRealTimers();
    }
  });

  // --- U-12: the steer shows up as an unsent user row (ink accept()) -------
  // --- U-12: ステアリングは未送信のユーザー行として表示される（ink の accept()） ---

  // 【補足】残った各ステアリングのテキストが sentToModel: false のユーザー行としてエコーされることを検証。
  it('echoes each surviving steered text as an unsent user row', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);

    const events = (await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering: () => steering('first', 'second'),
      }),
    )) as OpenTuiStreamEvent[];

    expect(events.filter((e) => e.type === 'user')).toEqual([
      { type: 'user', text: 'first', sentToModel: false },
      { type: 'user', text: 'second', sentToModel: false },
    ]);
  });

  // 【補足】エコーは、解決済みの読み込みカードの後に出る（ink の accept() と同じ順序）ことを検証。
  it('echoes the steer after the resolved read cards, like ink accept()', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);
    atMocks.result = {
      processedQuery: [
        { text: 'look @src/a.ts' },
        { text: '--- Content from src/a.ts ---\nFILE BODY' },
      ],
      shouldProceed: true,
      toolDisplays: [readDisplay()],
    };

    const events = (await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering: () => steering('look @src/a.ts'),
      }),
    )) as OpenTuiStreamEvent[];

    // accept() order: the read cards first, then the USER row at grant.
    // accept() の順序: まず読み込みカード、次に許可時点でのユーザー行。
    const cardIndex = events.findIndex(
      (e) => e.type === 'tool-end' && e.id === 'client-read-1',
    );
    const echoIndex = events.findIndex(
      (e) => e.type === 'user' && e.text === 'look @src/a.ts',
    );
    expect(cardIndex).toBeGreaterThan(-1);
    expect(echoIndex).toBeGreaterThan(cardIndex);
    expect(events[echoIndex]).toEqual({
      type: 'user',
      text: 'look @src/a.ts',
      sentToModel: false,
    });
  });

  // 【補足】複数メッセージの場合、各メッセージの「カード → エコー」が交互に並ぶことを検証。
  it('renders each steered message with its own cards before its own echo', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);
    atMocks.result = {
      processedQuery: [{ text: 'expanded' }],
      shouldProceed: true,
      toolDisplays: [readDisplay()],
    };

    const events = (await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering: () => steering('one @src/a.ts', 'two @src/b.ts'),
      }),
    )) as OpenTuiStreamEvent[];

    // ink accept() runs each message's side effects and then adds its USER row,
    // so the pairs interleave rather than grouping all cards before all rows.
    // ink の accept() は各メッセージの副作用を実行してからそのユーザー行を追加するので、
    // 全カード → 全行とまとめるのではなく、ペアが交互に並ぶ。
    expect(
      events
        .filter(
          (e) =>
            e.type === 'user' ||
            (e.type === 'tool-end' && e.id === 'client-read-1'),
        )
        .map((e) => (e.type === 'user' ? `echo:${e.text}` : 'card')),
    ).toEqual(['card', 'echo:one @src/a.ts', 'card', 'echo:two @src/b.ts']);
  });

  // 【補足】展開処理が拒否（shouldProceed: false）したステアリングはエコーしないことを検証。
  it('does not echo a steer the expander declined', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);
    atMocks.result = { processedQuery: null, shouldProceed: false };

    const events = (await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering: () => steering('@declined.ts'),
      }),
    )) as OpenTuiStreamEvent[];

    expect(events.filter((e) => e.type === 'user')).toEqual([]);
  });

  // 【補足】メンションと画像が混在したステアリングで読み込みが失敗した場合、画像だけを部分的に
  // 送ったり、キューへ戻して再試行したりせず、エラーカードを出して捨てることを検証。
  it('reports a declined mixed mention and image without partial delivery or retry', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const recordMidTurnUserMessage = vi.fn();
    const config = createFakeConfig(sendMessageStream, undefined, undefined, {
      recordMidTurnUserMessage,
    });
    const restoreSteering = vi.fn();
    const drainSteering = vi.fn(() => [
      {
        text: 'read @missing.ts',
        submittedPrompt: 'read @missing.ts',
        imagePaths: ['/attached.png'],
        content: [
          { text: 'read @missing.ts' },
          { inlineData: { mimeType: 'image/png', data: 'AAECAw==' } },
        ],
      },
    ]);
    atMocks.result = {
      processedQuery: null,
      shouldProceed: false,
      toolDisplays: [
        readDisplay({
          description: 'Error attempting to read files',
          status: ToolCallStatus.Error,
          resultDisplay: 'Error reading files (missing.ts): no such file',
        }),
      ],
    };

    const events = (await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering,
        restoreSteering,
      }),
    )) as OpenTuiStreamEvent[];

    expect(atMocks.calls).toHaveLength(1);
    expect(drainSteering).toHaveBeenCalledOnce();
    expect(sendMessageStream).toHaveBeenCalledTimes(2);
    expect(sendMessageStream.mock.calls[1][0]).toEqual([toolResponse]);
    expect(restoreSteering).not.toHaveBeenCalled();
    expect(recordMidTurnUserMessage).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === 'user')).toEqual([]);
    const canonical = expectMentionCanonicalSource(events);
    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: 'tool-result',
          id: 'client-read-1',
          ...canonical,
          display: 'Error reading files (missing.ts): no such file',
        },
        {
          type: 'tool-end',
          id: 'client-read-1',
          ...canonical,
          success: false,
          summary: 'error',
        },
      ]),
    );
  });

  // 【補足】展開結果が空（パーツなし）でも、ステアリングはエコーされることを検証（ink との意図的な差異）。
  it('echoes a steer whose expansion resolved to no parts', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);
    // Proceeded, but nothing came back. The echo is deliberately decoupled from
    // this message's own parts, which over-shows against ink in the all-empty
    // hop — its caller drops the whole hop (use-llm-stream.ts:3394), so accept()
    // never runs there. That is the divergence Decision 4 of the batch-9 design
    // doc records, not a parity claim.
    // 日本語
    // 処理は進めたが何も返ってこなかった場合。エコーは意図的にこのメッセージ自身のパーツと
    // 切り離している。そのため全部空の処理では ink より多く表示する — ink の呼び出し元は処理全体を
    // 捨てるので（use-llm-stream.ts:3394）、そこでは accept() が走らない。これは batch-9 の設計文書の
    // Decision 4 が記録している差異であり、ink と同等だという主張ではない。
    atMocks.result = { processedQuery: [], shouldProceed: true };

    const events = (await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering: () => steering('@empty.ts'),
      }),
    )) as OpenTuiStreamEvent[];

    expect(events.filter((e) => e.type === 'user')).toEqual([
      { type: 'user', text: '@empty.ts', sentToModel: false },
    ]);
  });

  // --- The prompt-side vision bridge (U-25) --------------------------------
  // --- プロンプト側の vision ブリッジ（U-25） ---
  // 【補足】vision ブリッジ: 画像を扱えないメインモデルの代わりに、vision モデル（例: qwen3-vl）で
  // 画像をテキストへ変換してから送る仕組み。画像が外部モデルへ送られる（egress）ことはユーザーに通知する。

  const bridgeModel: VisionBridgeModelSelection = { id: 'qwen3-vl' };

  // 【補足】入力欄で添付した画像がブリッジでテキストへ変換されて送られ、外部送信の通知（info）が出ることを検証。
  it('converts a composer image through the bridge and discloses the egress', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream, bridgeModel);
    visionMocks.run.mockResolvedValue({
      applied: true,
      status: 'ok',
      parts: [{ text: 'what is this?' }, { text: 'IMAGE TRANSCRIPT' }],
      convertedCount: 1,
      omittedCount: 0,
      modelId: 'qwen3-vl',
      egressOccurred: true,
    });
    const parts = [{ text: 'what is this?' }, imagePart];

    const events = (await drain(
      livePromptEvents(config, parts, undefined, {
        submittedPrompt: 'what is this?',
      }),
    )) as OpenTuiStreamEvent[];

    const [prompt] = sendMessageStream.mock.calls[0] as unknown[];
    expect(prompt).toEqual([
      { text: 'what is this?' },
      { text: 'IMAGE TRANSCRIPT' },
    ]);
    expect(visionMocks.run).toHaveBeenCalledWith(
      expect.objectContaining({ config, parts }),
    );
    const notice = events.find((e) => e.type === 'info');
    expect(notice?.text).toContain('Converted 1 image(s) to text via qwen3-vl');
    expect(notice?.text).toContain('sent to that model');
  });

  // 【補足】ブリッジが失敗したら、生の画像をそのまま送らずに捨て、エラーを出すことを検証。
  it('drops the image rather than forwarding it when the bridge yields nothing', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream, bridgeModel);
    visionMocks.run.mockResolvedValue({
      applied: false,
      status: 'failed',
      convertedCount: 0,
      omittedCount: 1,
      modelId: 'qwen3-vl',
      error: 'the vision model request failed',
    });

    const events = (await drain(
      livePromptEvents(config, [{ text: 'look' }, imagePart]),
    )) as OpenTuiStreamEvent[];

    // A text-only model must never receive raw inlineData.
    // テキスト専用のモデルが生の inlineData を受け取ることがあってはならない。
    const [prompt] = sendMessageStream.mock.calls[0] as unknown[];
    expect(prompt).toEqual([{ text: 'look' }]);
    expect(events.some((e) => e.type === 'error')).toBe(true);
  });

  // 【補足】vision モデルがエージェント動作（ツール呼び出し）に対応している（agentCapable）場合は、
  // 変換せずにターン全体をそのモデルへ切り替えることを検証。継続送信も同じモデルに留まる。
  it('routes the whole turn onto an agent-capable vision model without bridging', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream, {
      id: 'qwen3-vl',
      agentCapable: true,
    });
    atMocks.result = {
      processedQuery: [{ text: 'read @shot.png' }, imagePart],
      shouldProceed: true,
    };

    const events = (await drain(
      livePromptEvents(config, [{ text: 'look' }, imagePart], undefined, {
        drainSteering: () => steering('read @shot.png'),
      }),
    )) as OpenTuiStreamEvent[];

    expect(visionMocks.run).not.toHaveBeenCalled();
    // The images stay: the model reading them can see them.
    // 画像はそのまま残る: それを読むモデルは画像を見られるから。
    const [firstPrompt, secondPrompt] = sendMessageStream.mock.calls.map(
      (call) => (call as unknown[])[0],
    );
    expect(firstPrompt).toEqual([{ text: 'look' }, imagePart]);
    expect(secondPrompt).toEqual([
      toolResponse,
      { text: 'read @shot.png' },
      imagePart,
    ]);
    // The pick is a trailing-NUL selector, and it holds for the continuation.
    // このモデル選択は末尾に NUL 文字（\0）を付けたセレクタで表され、継続送信でも維持される。
    // 末尾の \0 は vision ブリッジ自身がターン全体用に選んだモデルの印（live-session.ts の turnModel 参照）。
    const overrides = sendMessageStream.mock.calls.map(
      (call) =>
        (call as unknown[])[3] as { modelOverride?: string } | undefined,
    );
    expect(overrides.map((o) => o?.modelOverride)).toEqual([
      'qwen3-vl\0',
      'qwen3-vl\0',
    ]);
    expect(events.filter((e) => e.type === 'info').map((e) => e.text)).toEqual([
      'Routing this image turn to qwen3-vl; retries and tool continuations will stay on that model until the turn ends.',
    ]);
  });

  // 【補足】ターンの途中（ステアリングの @ メンションで画像が入った時点）でモデルを切り替えた場合も、
  // 以降の継続送信と通知がその新しいモデルを使うことを検証。
  it('carries a full-turn pick made mid-turn into the rest of the turn', async () => {
    // Here the image arrives only through the steered `@` mention, so the pick
    // happens at the boundary — after the first send already went out on the
    // primary model. A per-turn override read once would leave both the
    // continuation call and the model named in its own notice on the old one.
    // 日本語
    // ここでは画像がステアリングの `@` メンション経由でしか届かないので、選択は境界で起きる —
    // 最初の送信は既にメインモデルで出た後。ターン単位の上書き値を 1 回だけ読む実装だと、
    // 継続送信と、通知に書かれるモデル名の両方が古いモデルのままになってしまう。
    let calls = 0;
    const sendMessageStream = vi.fn(function* (...args: unknown[]): Generator<{
      type: string;
      value?: unknown;
    }> {
      calls += 1;
      if (calls === 1) {
        yield {
          type: 'tool_call_request',
          value: { callId: 't1', name: 'test_tool', args: {} },
        };
        return;
      }
      (args[3] as SendMessageOptions).steerInput?.accept();
      yield { type: 'chat_compressed', value: {} };
      yield { type: 'finished', value: {} };
    });
    const config = createFakeConfig(sendMessageStream, {
      id: 'qwen3-vl',
      agentCapable: true,
    });
    atMocks.result = {
      processedQuery: [{ text: 'read @shot.png' }, imagePart],
      shouldProceed: true,
    };

    const events = (await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering: () => steering('read @shot.png'),
      }),
    )) as OpenTuiStreamEvent[];

    const readOptions = (call: unknown[]) =>
      call[3] as { modelOverride?: string } | undefined;
    expect(readOptions(sendMessageStream.mock.calls[0])).toEqual({
      type: SendMessageType.UserQuery,
    });
    const [secondPrompt] = sendMessageStream.mock.calls[1] as unknown[];
    expect(secondPrompt).toEqual([
      toolResponse,
      { text: 'read @shot.png' },
      imagePart,
    ]);
    expect(readOptions(sendMessageStream.mock.calls[1])?.modelOverride).toBe(
      'qwen3-vl\0',
    );
    expect(events.filter((e) => e.type === 'info').map((e) => e.text)).toEqual([
      'Routing this image turn to qwen3-vl; retries and tool continuations will stay on that model until the turn ends.',
      expect.stringContaining('input token limit for qwen3-vl'),
    ]);
  });

  // 【補足】submit_prompt 由来のインラインのモデル上書き（modelOverride）がある場合は、
  // vision ブリッジを通さず、そのまま送ることを検証（インライン指定がブリッジより優先される）。
  it('leaves an inline submit_prompt override off the bridge', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream, bridgeModel);
    const parts = [{ text: 'look' }, imagePart];

    const events = (await drain(
      livePromptEvents(config, parts, undefined, {
        modelOverride: 'fast-x',
        submittedPrompt: 'look',
      }),
    )) as OpenTuiStreamEvent[];

    expect(visionMocks.run).not.toHaveBeenCalled();
    const [prompt, , , options] = sendMessageStream.mock.calls[0] as unknown[];
    expect(prompt).toBe(parts);
    expect(options).toEqual({
      type: SendMessageType.UserQuery,
      modelOverride: 'fast-x',
      submittedPrompt: 'look',
    });
    expect(events.filter((e) => e.type === 'info')).toEqual([]);
  });

  // 【補足】ステアリングの @ メンションで取り込まれた画像も、ブリッジでテキストへ変換されることを検証。
  it('converts an image a steered @-mention pulled into the message', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream, bridgeModel);
    atMocks.result = {
      processedQuery: [{ text: 'read @shot.png' }, imagePart],
      shouldProceed: true,
    };
    visionMocks.run.mockResolvedValue({
      applied: true,
      status: 'ok',
      parts: [{ text: 'read @shot.png' }, { text: 'BRIDGE TRANSCRIPT' }],
      convertedCount: 1,
      omittedCount: 0,
      modelId: 'qwen3-vl',
      egressOccurred: true,
    });

    await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering: () => steering('read @shot.png'),
      }),
    );

    const [secondPrompt] = sendMessageStream.mock.calls[1] as unknown[];
    expect(secondPrompt).toEqual([
      toolResponse,
      { text: 'read @shot.png' },
      { text: 'BRIDGE TRANSCRIPT' },
    ]);
  });

  // 【補足】ブリッジが画像を外部へ送った後でキャンセルされた場合も、送信済みである旨の通知を出すことを検証。
  it('discloses the egress when the bridge is cancelled after sending', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream, bridgeModel);
    const controller = new AbortController();
    visionMocks.run.mockImplementation(async () => {
      controller.abort();
      return {
        applied: false,
        status: 'skipped',
        convertedCount: 0,
        omittedCount: 0,
        modelId: 'qwen3-vl',
        egressOccurred: true,
      };
    });

    const events = (await drain(
      livePromptEvents(
        config,
        [{ text: 'look' }, imagePart],
        controller.signal,
      ),
    )) as OpenTuiStreamEvent[];

    // Esc stops the send, but the images already left: the notice survives.
    // Esc で送信は止まるが、画像は既に送られている: 通知は残る。
    expect(sendMessageStream).not.toHaveBeenCalled();
    const notice = events.find((e) => e.type === 'info');
    expect(notice?.text).toContain('Vision bridge cancelled.');
    expect(notice?.text).toContain('were sent to qwen3-vl');
  });

  // --- U-27: unsupported image formats are disclosed on both hops ----------
  // --- U-27: 未対応の画像形式は両方の経路（最初の送信とステアリング）で通知する ---

  // 【補足】未対応の画像形式（avif）は、最初の送信より前に 1 回だけ警告（info）を出すこと、
  // 画像自体はそのまま送ることを検証（ink と同じ挙動）。
  it('discloses an unsupported image format once before the first send', async () => {
    const yielded: OpenTuiStreamEvent[] = [];
    let disclosedAtSend: boolean | undefined;
    // Captured in the call body, not in a generator body: the request goes out
    // when the client is called, and a generator's body would only run at the
    // first `next()`. A check moved after the send leaves `yielded` empty here.
    // 日本語
    // ジェネレータ本体ではなく呼び出し本体で捕捉する: リクエストはクライアントが呼ばれた時点で
    // 出ていくが、ジェネレータの本体は最初の `next()` まで実行されない。もしチェックが送信の後へ
    // 移動していたら、ここで `yielded` は空のままになる。
    const sendMessageStream = vi.fn(() => {
      disclosedAtSend = yielded.some(
        (e) =>
          e.type === 'info' && e.text === getUnsupportedImageFormatWarning(),
      );
      return (function* () {})();
    });
    const config = createFakeConfig(sendMessageStream);
    const avif = { inlineData: { mimeType: 'image/avif', data: 'aGk=' } };

    for await (const ev of livePromptEvents(config, [{ text: 'look' }, avif])) {
      yielded.push(ev);
    }

    expect(disclosedAtSend).toBe(true);
    // Exactly one notice, with ink's own text naming the supported set.
    // 通知はちょうど 1 件で、ink 自身の文言（対応形式を列挙したもの）を使う。
    expect(yielded.filter((e) => e.type === 'info')).toEqual([
      { type: 'info', text: getUnsupportedImageFormatWarning() },
    ]);
    // ink forwards the image anyway; only the disclosure is added.
    // ink は画像をそのまま転送する。追加されるのは通知だけ。
    const [prompt] = sendMessageStream.mock.calls[0] as unknown[];
    expect(prompt).toEqual([{ text: 'look' }, avif]);
  });

  // 【補足】対応形式（png）の場合は通知を出さないことを検証。
  it('does not disclose an accepted format (png rides through silently)', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream);

    const events = (await drain(
      livePromptEvents(config, [{ text: 'look' }, imagePart]),
    )) as OpenTuiStreamEvent[];

    expect(events.filter((e) => e.type === 'info')).toEqual([]);
  });

  // 【補足】inlineData だけでなく fileData（URI 参照）で渡された未対応形式も通知することを検証。
  it('discloses an unsupported format carried as fileData', async () => {
    const sendMessageStream = vi.fn(function* () {});
    const config = createFakeConfig(sendMessageStream);
    const avif = {
      fileData: { mimeType: 'image/avif', fileUri: 'gs://bucket/shot.avif' },
    };

    const events = (await drain(
      livePromptEvents(config, [{ text: 'look' }, avif]),
    )) as OpenTuiStreamEvent[];

    expect(events.filter((e) => e.type === 'info')).toEqual([
      { type: 'info', text: getUnsupportedImageFormatWarning() },
    ]);
    // ink forwards the part anyway — the disclosure is the only addition.
    // ink はパーツをそのまま転送する — 追加されるのは通知だけ。
    const [prompt] = sendMessageStream.mock.calls[0] as unknown[];
    expect(prompt).toEqual([{ text: 'look' }, avif]);
  });

  // 【補足】ステアリング経由の未対応画像形式の警告は、そのメッセージのエコーより前に出ることを検証。
  it('discloses the format warning on the steering hop before the echo', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);
    const avif = { inlineData: { mimeType: 'image/avif', data: 'aGk=' } };
    atMocks.result = {
      processedQuery: [{ text: 'see @shot.avif' }, avif],
      shouldProceed: true,
      toolDisplays: [readDisplay()],
    };

    const events = (await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering: () => steering('see @shot.avif'),
      }),
    )) as OpenTuiStreamEvent[];

    const warnIndex = events.findIndex(
      (e) => e.type === 'info' && e.text === getUnsupportedImageFormatWarning(),
    );
    const echoIndex = events.findIndex(
      (e) => e.type === 'user' && e.text === 'see @shot.avif',
    );
    expect(warnIndex).toBeGreaterThan(-1);
    expect(echoIndex).toBeGreaterThan(warnIndex);
  });

  // 【補足】複数のステアリングのうち、画像を含むメッセージの位置（1 件目のエコーの後、
  // 2 件目のエコーの前）に警告が出ることを検証。
  it('attributes the steering disclosure to the message that carries the image', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 't1',
      name: 'test_tool',
      args: {},
    });
    const config = createFakeConfig(sendMessageStream);
    const avif = { inlineData: { mimeType: 'image/avif', data: 'aGk=' } };
    atMocks.result = {
      processedQuery: [{ text: 'see @shot.avif' }, avif],
      shouldProceed: true,
      toolDisplays: [readDisplay()],
    };

    const events = (await drain(
      livePromptEvents(config, 'start', undefined, {
        drainSteering: () => steering('plain steer', 'see @shot.avif'),
      }),
    )) as OpenTuiStreamEvent[];

    const indexOf = (match: (e: OpenTuiStreamEvent) => boolean): number =>
      events.findIndex(match);
    const firstEcho = indexOf(
      (e) => e.type === 'user' && e.text === 'plain steer',
    );
    const warn = indexOf(
      (e) => e.type === 'info' && e.text === getUnsupportedImageFormatWarning(),
    );
    const secondEcho = indexOf(
      (e) => e.type === 'user' && e.text === 'see @shot.avif',
    );

    // One warning for the drain, and it sits inside the second message's
    // window: a check hoisted above the loop lands after both echoes.
    // 取り出し 1 回につき警告は 1 件で、2 件目のメッセージの範囲内に位置する:
    // もしチェックがループの外（前）へ移されていたら、警告は両方のエコーの後ろに来てしまう。
    expect(events.filter((e) => e.type === 'info')).toHaveLength(1);
    expect(firstEcho).toBeGreaterThan(-1);
    expect(warn).toBeGreaterThan(firstEcho);
    expect(secondEcho).toBeGreaterThan(warn);
  });

  // 【補足】実行中（executing）のシェルコマンドの PID と昇格用 AbortController を onExecutingShells で
  // 通知することを検証。シェル以外のツールや、完了後の executing 通知（pid 9999）は含めず、
  // 最後は空配列で所有を解除する。【推測】UI がフォアグラウンドのシェルをバックグラウンドへ
  // 昇格（promote）させる操作に使う情報。
  it('publishes actual executing shell PID/controllers, excluding queued and non-shell calls, then clears the owner', async () => {
    let requests = 0;
    const send = vi.fn(function* (): Generator<{
      type: string;
      value?: unknown;
    }> {
      if (++requests === 1) {
        yield {
          type: 'tool_call_request',
          value: {
            callId: 'shell-owner',
            name: 'run_shell_command',
            args: { __foreground: true },
          },
        };
        yield {
          type: 'tool_call_request',
          value: { callId: 'not-shell', name: 'read_file', args: {} },
        };
      } else yield { type: 'finished', value: {} };
    });
    const onExecutingShells = vi.fn();
    await drain(
      livePromptEvents(createFakeConfig(send), 'q', undefined, {
        onExecutingShells,
      }),
    );
    const snapshots = onExecutingShells.mock.calls.map(([calls]) => calls);
    expect(snapshots[0]).toEqual([]);
    expect(snapshots).toContainEqual([
      {
        callId: 'shell-owner',
        pid: 4300,
        promoteAbortController: expect.any(AbortController),
      },
    ]);
    expect(snapshots.at(-1)).toEqual([]);
    expect(snapshots.flat().some((call) => call.pid === 9999)).toBe(false);
    expect(snapshots.flat().some((call) => call.callId === 'not-shell')).toBe(
      false,
    );
  });

  // 【補足】承認待ち（awaiting_approval）の呼び出しは、callId ごとに 1 回だけ onWaitingCall へ渡すことを検証。
  it('forwards awaiting_approval calls to onWaitingCall exactly once per callId', async () => {
    let calls = 0;
    const sendMessageStream = vi.fn(function* (): Generator<{
      type: string;
      value?: unknown;
    }> {
      calls += 1;
      if (calls === 1) {
        yield {
          type: 'tool_call_request',
          value: { callId: 'w1', name: 'ask_user_question', args: {} },
        };
        return;
      }
      yield { type: 'finished', value: {} };
    });
    const config = createFakeConfig(sendMessageStream);
    const onWaitingCall = vi.fn();

    await drain(livePromptEvents(config, 'q', undefined, { onWaitingCall }));

    // The fake scheduler reports the waiting call twice; dedupe must surface it once.
    // フェイクのスケジューラは待機中の呼び出しを 2 回報告する。重複排除で 1 回だけ表に出さなければならない。
    expect(onWaitingCall).toHaveBeenCalledTimes(1);
    expect(onWaitingCall.mock.calls[0][0]).toMatchObject({
      callId: 'w1',
      name: 'ask_user_question',
    });
  });

  // 【補足】一度承認待ちを抜けた呼び出しが、同じ callId で再び承認待ちに戻った場合（PreToolUse フックの
  // 差し戻し）は、もう一度ダイアログを出すことを検証（R1-102）。
  it('re-surfaces a call that bounces back to awaiting_approval (R1-102)', async () => {
    let calls = 0;
    const sendMessageStream = vi.fn(function* (): Generator<{
      type: string;
      value?: unknown;
    }> {
      calls += 1;
      if (calls === 1) {
        yield {
          type: 'tool_call_request',
          value: {
            callId: 'b1',
            name: 'run_shell_command',
            args: { __bounceApproval: true },
          },
        };
        return;
      }
      yield { type: 'finished', value: {} };
    });
    const config = createFakeConfig(sendMessageStream);
    const onWaitingCall = vi.fn();

    await drain(livePromptEvents(config, 'q', undefined, { onWaitingCall }));

    // The call left awaiting_approval (executing) and re-entered it via a
    // PreToolUse 'ask' bounce under the same callId — the second waiting
    // state must surface its dialog again, with the bounced details.
    // 日本語
    // この呼び出しは awaiting_approval を抜け（executing）、同じ callId のまま PreToolUse の "ask" による
    // 差し戻しで再び入った — 2 回目の待機状態でも、差し戻し後の詳細でダイアログを再表示しなければならない。
    expect(onWaitingCall).toHaveBeenCalledTimes(2);
    expect(onWaitingCall.mock.calls[0][0]).toMatchObject({ callId: 'b1' });
    expect(onWaitingCall.mock.calls[1][0]).toMatchObject({
      callId: 'b1',
      confirmationDetails: {
        title: 'Hook requested confirmation to run',
      },
    });
  });

  // 【補足】承認待ちに入るたびに confirm イベント（トランスクリプト上の「保留中」マーカー）を出し、
  // 抜けるときに confirm-resolved を出すことを検証。
  it('yields a confirm event per awaiting_approval entrance (transcript pending marker)', async () => {
    let calls = 0;
    const sendMessageStream = vi.fn(function* (): Generator<{
      type: string;
      value?: unknown;
    }> {
      calls += 1;
      if (calls === 1) {
        yield {
          type: 'tool_call_request',
          value: {
            callId: 'b2',
            name: 'run_shell_command',
            args: { __bounceApproval: true },
          },
        };
        return;
      }
      yield { type: 'finished', value: {} };
    });
    const config = createFakeConfig(sendMessageStream);

    const events = (await drain(
      livePromptEvents(config, 'q'),
    )) as OpenTuiStreamEvent[];

    // One event per entrance: the initial parking and the PreToolUse 'ask'
    // bounce back under the same callId, with the pending marker released
    // in between (the executing update drops the call from awaiting).
    // 日本語
    // 入るたびに 1 イベント: 最初の待機と、同じ callId での PreToolUse "ask" による差し戻し。
    // その間で保留マーカーは解放される（executing の更新で呼び出しが待機一覧から外れるため）。
    const confirms = events.filter(
      (e) => e.type === 'confirm' || e.type === 'confirm-resolved',
    );
    expect(confirms).toEqual([
      {
        type: 'confirm',
        id: 'b2',
        tool: 'run_shell_command',
        title: 'original',
      },
      { type: 'confirm-resolved', id: 'b2', outcome: 'approved' },
      {
        type: 'confirm',
        id: 'b2',
        tool: 'run_shell_command',
        title: 'Hook requested confirmation to run',
      },
    ]);
  });

  // 【補足】2 件のうち 1 件目を承認しても、もう 1 件が承認待ちの間は「キュー中（tool-queued）」として
  // 報告し、実行が始まったら queued: false にすることを検証。
  it('reports an approved call as queued while its sibling still awaits', async () => {
    let requests = 0;
    const queuedArgs = { __queuedApproval: true };
    const sendMessageStream = vi.fn(function* (): Generator<{
      type: string;
      value?: unknown;
    }> {
      requests += 1;
      if (requests === 1) {
        yield {
          type: 'tool_call_request',
          value: { callId: 'q1', name: 'run_shell_command', args: queuedArgs },
        };
        yield {
          type: 'tool_call_request',
          value: { callId: 'q2', name: 'run_shell_command', args: queuedArgs },
        };
        return;
      }
      yield { type: 'finished', value: {} };
    });
    const config = createFakeConfig(sendMessageStream);

    const events = (await drain(
      livePromptEvents(config, 'q'),
    )) as OpenTuiStreamEvent[];

    // Approving the first call does not start it while the second still
    // awaits: ink shows it as queued, not running, for exactly that span. The
    // call that never left awaiting_approval carries no event at all.
    // 日本語
    // 1 件目を承認しても、2 件目が待機中の間は開始しない: ink はちょうどその間、実行中ではなく
    // キュー中として表示する。一度も awaiting_approval を抜けなかった呼び出しにはイベントが一切出ない。
    expect(events.filter((e) => e.type === 'tool-queued')).toEqual([
      { type: 'tool-queued', id: 'q1', queued: true },
      { type: 'tool-queued', id: 'q1', queued: false },
    ]);
  });

  // 【補足】1 ラウンドのツールがすべて拒否されたら onToolsCancelled でターンへ伝え、
  // 継続送信を行わないことを検証。
  it('tells the turn when every tool of a round was declined', async () => {
    const sendMessageStream = vi.fn(function* (): Generator<{
      type: string;
      value?: unknown;
    }> {
      yield {
        type: 'tool_call_request',
        value: {
          callId: 'c9',
          name: 'run_shell_command',
          args: { __cancelApproval: true },
        },
      };
      yield { type: 'finished', value: {} };
    });
    const config = {
      ...createFakeConfig(sendMessageStream),
      getGeminiClient: () => ({
        sendMessageStream,
        addHistory: vi.fn(),
        isInitialized: () => true,
        getChat: () => ({ getGenerationConfig: () => ({ tools: [] }) }),
      }),
    } as unknown as Config;
    const onToolsCancelled = vi.fn();

    await drain(livePromptEvents(config, 'q', undefined, { onToolsCancelled }));

    expect(onToolsCancelled).toHaveBeenCalledOnce();
    expect(sendMessageStream).toHaveBeenCalledOnce();
  });

  // 【補足】No/Esc によるキャンセルは confirm-resolved の outcome を "rejected" として記録することを検証（R1-18）。
  it('records the No/Esc cancellation as a rejected resolution (R1-18)', async () => {
    const sendMessageStream = vi.fn(function* (): Generator<{
      type: string;
      value?: unknown;
    }> {
      yield {
        type: 'tool_call_request',
        value: {
          callId: 'c9',
          name: 'run_shell_command',
          args: { __cancelApproval: true },
        },
      };
      yield { type: 'finished', value: {} };
    });
    const config = {
      ...createFakeConfig(sendMessageStream),
      getGeminiClient: () => ({
        sendMessageStream,
        addHistory: vi.fn(),
        isInitialized: () => true,
        getChat: () => ({ getGenerationConfig: () => ({ tools: [] }) }),
      }),
    } as unknown as Config;

    const events = (await drain(
      livePromptEvents(config, 'q'),
    )) as OpenTuiStreamEvent[];

    // coreToolScheduler sets status 'cancelled' when the user picks
    // No/Esc — the resolved event must carry 'rejected', not blanket
    // 'approved', or the transcript mislabels a declined tool.
    // 日本語
    // coreToolScheduler はユーザーが No/Esc を選ぶと status を "cancelled" にする — 確定イベントは
    // 一律の "approved" ではなく "rejected" を運ばなければならない。そうでないとトランスクリプトが
    // 拒否されたツールを誤ってラベル付けする。
    const resolved = events.find((e) => e.type === 'confirm-resolved');
    expect(resolved).toEqual({
      type: 'confirm-resolved',
      id: 'c9',
      outcome: 'rejected',
    });
  });

  // 【補足】スケジューラの invocation が持つ本当の説明文（getDescription）を、callId ごとに
  // 1 回だけ tool-description イベントとして流すことを検証（R1-104）。
  it('pushes the real invocation description once per callId (R1-104)', async () => {
    let calls = 0;
    const sendMessageStream = vi.fn(function* (): Generator<{
      type: string;
      value?: unknown;
    }> {
      calls += 1;
      if (calls === 1) {
        yield {
          type: 'tool_call_request',
          value: {
            callId: 'd1',
            name: 'run_shell_command',
            args: { __invocationDesc: 'Running `npm test` in ./pkg' },
          },
        };
        return;
      }
      yield { type: 'finished', value: {} };
    });
    const config = createFakeConfig(sendMessageStream);

    const events = (await drain(
      livePromptEvents(config, 'run'),
    )) as OpenTuiStreamEvent[];

    // The fake scheduler reports the waiting call twice; the invocation
    // description rides the stream exactly once per callId (descriptionSeen
    // dedupe, ink mapToDisplay parity).
    // 日本語
    // フェイクのスケジューラは待機中の呼び出しを 2 回報告する。invocation の説明は callId ごとに
    // ちょうど 1 回だけストリームに乗る（descriptionSeen による重複排除。ink の mapToDisplay と同等）。
    const descs = events.filter((e) => e.type === 'tool-description');
    expect(descs).toEqual([
      {
        type: 'tool-description',
        id: 'd1',
        description: 'Running `npm test` in ./pkg',
      },
    ]);
  });

  // 【補足】モデルが汎用の tool_call で呼んだ相談（consultation）を、スケジューラが Advisor へ解決した場合、
  // ツールカードの表示名・ツール名を解決後のもの（advisor / Advisor）に付け替えることを検証。
  it('relabels a deferred consultation with the scheduler-resolved Advisor', async () => {
    let calls = 0;
    const sendMessageStream = vi.fn(function* () {
      if (++calls === 1) {
        yield {
          type: 'tool_call_request',
          value: {
            callId: 'advisor-bridge',
            name: 'tool_call',
            args: {
              __resolvedName: 'advisor',
              __invocationDesc: 'advisor-model',
            },
          },
        };
        return;
      }
      yield { type: 'finished', value: {} };
    });
    const events = await drain(
      livePromptEvents(createFakeConfig(sendMessageStream), 'review'),
    );
    expect(events).toContainEqual({
      type: 'tool-start',
      id: 'advisor-bridge',
      tool: 'advisor',
      title: 'Advisor',
    });
  });

  // 【補足】invocation（説明文の出どころ）がない呼び出しでは tool-description イベントを出さないことを検証（R1-104）。
  it('emits no tool-description without an invocation (R1-104)', async () => {
    let calls = 0;
    const sendMessageStream = vi.fn(function* (): Generator<{
      type: string;
      value?: unknown;
    }> {
      calls += 1;
      if (calls === 1) {
        yield {
          type: 'tool_call_request',
          value: { callId: 'p1', name: 'run_shell_command', args: {} },
        };
        return;
      }
      yield { type: 'finished', value: {} };
    });
    const config = createFakeConfig(sendMessageStream);

    const events = (await drain(
      livePromptEvents(config, 'run'),
    )) as OpenTuiStreamEvent[];

    expect(events.some((e) => e.type === 'tool-description')).toBe(false);
  });

  // 【補足】スケジューラ自体が失敗（キャンセル / エラー）したバッチは、UI 用の終端状態（tool-end、
  // queued: false、confirm-resolved: rejected）を出し切ってから例外で終わり、結果は履歴にも記録にも
  // 確定させないことを検証。UI にカードが「実行中」のまま残るのを防ぐ。
  it.each(['cancelled', 'error'])(
    'rejects a %s batch after draining UI-only terminal states without committing results',
    async (summary) => {
      const send = oneToolBatchStream({
        callId: 'revoked',
        name: 'test_tool',
        args: { __scheduleFailure: summary },
      });
      const recordToolResult = vi.fn();
      const config = {
        ...createFakeConfig(send),
        getChatRecordingService: () => ({ recordToolResult }),
      } as unknown as Config;
      const events: OpenTuiStreamEvent[] = [];
      const run = (async () => {
        for await (const event of livePromptEvents(config, 'run'))
          events.push(event);
      })();
      await expect(run).rejects.toThrow(
        summary === 'cancelled' ? 'Mod generation revoked' : 'Scheduler failed',
      );
      expect(events).toContainEqual({
        type: 'tool-end',
        id: 'revoked',
        success: false,
        summary,
      });
      expect(events).toContainEqual({
        type: 'tool-queued',
        id: 'revoked',
        queued: false,
      });
      expect(events).toContainEqual({
        type: 'confirm-resolved',
        id: 'revoked',
        outcome: 'rejected',
      });
      expect(events.some((event) => event.type === 'error')).toBe(false);
      expect(send).toHaveBeenCalledOnce();
      expect(config.getGeminiClient().addHistory).not.toHaveBeenCalled();
      expect(recordToolResult).not.toHaveBeenCalled();
    },
  );

  // 【補足】schedule() が完了通知より先に resolve しても（__deferred）、完了通知が届くまでターンを
  // 終わらせず、継続送信も待つことを検証。【補足】vi.waitFor は条件が満たされるまで再試行する vitest のヘルパー。
  it('keeps the native queue open when schedule resolves before completion', async () => {
    const send = oneToolBatchStream({
      callId: 'deferred',
      name: 'test_tool',
      args: { __deferred: true },
    });
    let settled = false;
    const run = drain(livePromptEvents(createFakeConfig(send), 'run')).then(
      (events) => {
        settled = true;
        return events;
      },
    );
    await vi.waitFor(() => expect(schedulerControl.finish).not.toBeNull());
    expect(settled).toBe(false);
    expect(send).toHaveBeenCalledOnce();
    await schedulerControl.finish!();
    expect(await run).toContainEqual({
      type: 'tool-end',
      id: 'deferred',
      success: true,
      summary: 'ok',
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  // 【補足】バッチ全体がキャンセルされたら、キャンセルの応答を履歴にだけ書き、モデルへの継続送信はしないことを検証。
  it('ends the turn without a follow-up request when the whole batch was cancelled', async () => {
    const sendMessageStream = oneToolBatchStream({
      callId: 'c1',
      name: 'test_tool',
      args: { __cancelled: true },
    });
    const addHistory = vi.fn();
    const config = {
      ...createFakeConfig(sendMessageStream),
      getGeminiClient: () => ({
        sendMessageStream,
        addHistory,
        isInitialized: () => true,
        getChat: () => ({ getGenerationConfig: () => ({ tools: [] }) }),
      }),
    } as unknown as Config;

    await drain(livePromptEvents(config, 'run'));

    // ink use-llm-stream parity: cancelled responses go to history only,
    // so the model is never asked to continue the turn.
    // ink の use-llm-stream と同じ: キャンセルされた応答は履歴にだけ入るので、
    // モデルにターンの続きを求めることはない。
    expect(sendMessageStream).toHaveBeenCalledTimes(1);
    expect(addHistory).toHaveBeenCalledTimes(1);
    const content = addHistory.mock.calls[0][0] as {
      role: string;
      parts: Array<{ functionResponse?: { id?: string } }>;
    };
    expect(content.role).toBe('user');
    expect(content.parts.some((p) => p.functionResponse?.id === 'c1')).toBe(
      true,
    );
  });

  // 【補足】ツール実行中のライブ出力（outputUpdateHandler 経由のチャンク）をイベントへ変換する処理のテスト群。
  describe('tool execution live output (outputUpdateHandler)', () => {
    // 【補足】実行中の出力チャンクが tool-output イベントとして、tool-end より前に流れることを検証。
    it('streams tool-output events while the tool executes', async () => {
      const sendMessageStream = oneToolBatchStream({
        callId: 't1',
        name: 'run_shell_command',
      });
      const config = createFakeConfig(sendMessageStream);

      const events = (await drain(
        livePromptEvents(config, 'run'),
      )) as OpenTuiStreamEvent[];

      const outputIdx = events.findIndex((e) => e.type === 'tool-output');
      expect(outputIdx).toBeGreaterThanOrEqual(0);
      expect(events[outputIdx]).toEqual({
        type: 'tool-output',
        id: 't1',
        output: 'live output\n',
      });
      // Live output arrives before the tool-end settlement.
      // ライブ出力は tool-end による確定より前に届く。
      const endIdx = events.findIndex((e) => e.type === 'tool-end');
      expect(outputIdx).toBeLessThan(endIdx);
    });

    // 【補足】シェルの進捗ハートビート（shell_progress）は出力として扱わないことを検証。
    it('ignores shell_progress heartbeats', async () => {
      const sendMessageStream = oneToolBatchStream({
        callId: 't1',
        name: 'run_shell_command',
        args: { __liveChunks: [{ type: 'shell_progress', elapsedMs: 5 }] },
      });
      const config = createFakeConfig(sendMessageStream);

      const events = (await drain(
        livePromptEvents(config, 'run'),
      )) as OpenTuiStreamEvent[];

      expect(events.some((e) => e.type === 'tool-output')).toBe(false);
    });

    // 【補足】サブエージェント（agent ツール）の task_execution チャンクが、タスクカード用の
    // task-start / task-progress / task-end イベントへ変換されることを検証。
    it('maps task_execution chunks to task card events', async () => {
      const running = {
        type: 'task_execution',
        subagentName: 'researcher',
        taskDescription: 'benchmark renders',
        status: 'running',
        toolCalls: [{ callId: 'x1', name: 'grep_search', status: 'executing' }],
      };
      const completed = {
        ...running,
        status: 'completed',
        toolCalls: [
          { callId: 'x1', name: 'grep_search', status: 'success' },
          {
            callId: 'x2',
            name: 'read_file',
            status: 'success',
            description: 'Read app.tsx',
          },
        ],
        executionSummary: {
          totalToolCalls: 2,
          totalDurationMs: 12400,
          totalTokens: 2100,
        },
      };
      const sendMessageStream = oneToolBatchStream({
        callId: 'agent1',
        name: 'agent',
        args: { __liveChunks: [running, completed] },
      });
      const config = createFakeConfig(sendMessageStream);

      const events = (await drain(
        livePromptEvents(config, 'delegate'),
      )) as OpenTuiStreamEvent[];

      expect(events).toContainEqual({
        type: 'task-start',
        id: 'agent1',
        name: 'researcher',
        description: 'benchmark renders',
      });
      expect(events).toContainEqual({
        type: 'task-progress',
        id: 'agent1',
        line: '↳ grep_search',
      });
      expect(events).toContainEqual({
        type: 'task-progress',
        id: 'agent1',
        line: '↳ Read app.tsx',
      });
      expect(events).toContainEqual({
        type: 'task-end',
        id: 'agent1',
      });
      // Progress for already-seen subagent tool calls is not repeated.
      // 既に表示したサブエージェントのツール呼び出しの進捗は繰り返さない。
      expect(
        events.filter(
          (e) => e.type === 'task-progress' && e.line === '↳ grep_search',
        ),
      ).toHaveLength(1);
    });
  });
});

// 【補足】承認モード（ApprovalMode）関連のヘルパーのテスト。Shift+Tab などでのモード切替と、
// モード切替時に既に承認待ちの呼び出しを自動承認する対象の選定を検証する。
describe('approval-mode helpers', () => {
  // 【補足】モードの巡回順が PLAN → DEFAULT → AUTO_EDIT → AUTO → YOLO → PLAN であることを検証。
  // 未設定（undefined）は DEFAULT 扱いで次は AUTO_EDIT。
  it('cycles through the core order including PLAN', () => {
    expect(nextApprovalMode(ApprovalMode.PLAN)).toBe(ApprovalMode.DEFAULT);
    expect(nextApprovalMode(ApprovalMode.DEFAULT)).toBe(ApprovalMode.AUTO_EDIT);
    expect(nextApprovalMode(ApprovalMode.AUTO_EDIT)).toBe(ApprovalMode.AUTO);
    expect(nextApprovalMode(ApprovalMode.AUTO)).toBe(ApprovalMode.YOLO);
    expect(nextApprovalMode(ApprovalMode.YOLO)).toBe(ApprovalMode.PLAN);
    expect(nextApprovalMode(undefined)).toBe(ApprovalMode.AUTO_EDIT);
  });

  // 【補足】承認待ちの呼び出し情報（WaitingCallInfo）を作るテスト用ファクトリ。
  const waitingCall = (
    callId: string,
    name: string,
    extra?: Partial<{ hideAlwaysAllow: boolean }>,
  ): WaitingCallInfo => ({
    callId,
    name,
    confirmationDetails: {
      type: 'exec',
      title: name,
      command: 'ls',
      rootCommand: 'ls',
      onConfirm: async () => {},
      ...extra,
    } as ToolCallConfirmationDetails,
  });

  // 【補足】YOLO モードではすべての待機中の呼び出しを自動承認するが、hideAlwaysAllow
  // （常に許可を出せない確認）が付いたものは除くことを検証。
  it('YOLO auto-approves every waiting call except hideAlwaysAllow', () => {
    const waiting = [
      waitingCall('a', 'run_shell_command'),
      waitingCall('b', 'ask_user_question'),
      waitingCall('c', 'edit', { hideAlwaysAllow: true }),
    ];
    const approved = selectAutoApprovals(ApprovalMode.YOLO, waiting);
    expect(approved.map((c) => c.callId)).toEqual(['a', 'b']);
  });

  // 【補足】AUTO_EDIT モードでは編集系ツール（edit / write_file / notebook_edit / replace）だけを自動承認することを検証。
  it('AUTO_EDIT auto-approves only edit tools', () => {
    const waiting = [
      waitingCall('a', 'run_shell_command'),
      waitingCall('b', 'edit'),
      waitingCall('c', 'write_file'),
      waitingCall('d', 'notebook_edit'),
      waitingCall('e', 'replace'),
    ];
    const approved = selectAutoApprovals(ApprovalMode.AUTO_EDIT, waiting);
    expect(approved.map((c) => c.callId)).toEqual(['b', 'c', 'd', 'e']);
  });

  // 【補足】それ以外のモード（DEFAULT / AUTO / PLAN）への切替では何も自動承認しないことを検証。
  it('other mode switches auto-approve nothing', () => {
    const waiting = [waitingCall('a', 'edit')];
    expect(selectAutoApprovals(ApprovalMode.DEFAULT, waiting)).toEqual([]);
    expect(selectAutoApprovals(ApprovalMode.AUTO, waiting)).toEqual([]);
    expect(selectAutoApprovals(ApprovalMode.PLAN, waiting)).toEqual([]);
  });
});

// 【補足】ライブのチェックポイント生成（ファイル編集ツールの承認待ち時点で、復元用スナップショットを
// 一時ファイルへ書く処理）と、承認の所有権（書き込み中に状態が変わった場合に公開しないこと）のテスト群。
describe('live checkpoint producer and approval ownership', () => {
  beforeEach(() => {
    resetPromptCountForTesting();
    atMocks.calls.length = 0;
    atMocks.result = { processedQuery: null, shouldProceed: true };
    atMocks.hang = null;
    atMocks.abortAfter = null;
    visionMocks.run.mockReset();
    modMocks.get.mockReset();
  });
  // 【補足】外から resolve できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };

  // 【補足】共通シナリオ。replace（編集）ツールの承認待ちまでジェネレータを手動で進め、
  // その時点でチェックポイント書き込みを mkdir/writeFile の直後で一時停止させる。
  // 停止中に invalidate の種類に応じて状態を変え（承認確定、同じ呼び出しの再入、セッション変更、
  // ターン変更、中断）、再開後に一時ディレクトリへ JSON が残ったかどうかを確認する。
  //   enabled=false / clientInitiated / port=false の場合は、そもそもスナップショットも書き込みもしない。
  async function scenario(options: {
    enabled?: boolean;
    clientInitiated?: boolean;
    port?: boolean;
    boundary?: 'mkdir' | 'write';
    invalidate?:
      | 'approval resolved'
      | 'same call reentered'
      | 'session changed'
      | 'turn changed'
      | 'aborted';
  }) {
    const directory = await mkdtemp(
      path.join(tmpdir(), 'qwen-live-checkpoint-'),
    );
    const abort = new AbortController();
    let session = 'session-1';
    let current = true;
    const stream = oneToolBatchStream({
      callId: 'edit-1',
      name: 'replace',
      args: { file_path: '/owned/a.ts', old_string: 'A', new_string: 'B' },
      ...{
        isClientInitiated: options.clientInitiated ?? false,
        prompt_id: 'session-1########0',
      },
    });
    const config = createFakeConfig(stream);
    const storageRead = vi.fn(() => directory);
    Object.assign(config, {
      getSessionId: () => session,
      getProjectRoot: () => directory,
      getFileCheckpointingEnabled: () => options.enabled !== false,
      storage: { getProjectTempCheckpointsDir: storageRead },
    });
    Object.assign(config.getGeminiClient(), {
      getHistoryShallow: () => [{ role: 'user', parts: [{ text: 'edit' }] }],
    });
    let items: readonly LiveHistoryItem[] = [];
    const observed: OpenTuiStreamEvent[] = [];
    const snapshot = vi.fn(() => {
      expect(observed.at(-1)?.type).toBe('confirm');
      const cards = items.filter((item) => item.kind === 'tool');
      expect(cards).toHaveLength(1);
      expect(cards[0].canonicalHistoryItem).toMatchObject({
        type: 'tool_group',
        tools: [
          {
            args: {
              file_path: '/owned/a.ts',
              old_string: 'A',
              new_string: 'B',
            },
          },
        ],
      });
      expect(cards[0].canonicalPending).toBe(true);
      return snapshotCanonicalHistory(
        items.filter((item) => !item.canonicalPending),
      );
    });
    const enteredWrite = deferred();
    const releaseWrite = deferred();
    checkpointControl.held = true;
    const expectedWrite =
      options.enabled !== false &&
      !options.clientInitiated &&
      options.port !== false;
    if (expectedWrite) {
      const atBoundary = async () => {
        enteredWrite.resolve();
        await releaseWrite.promise;
      };
      if (options.boundary === 'mkdir')
        checkpointControl.afterMkdir = atBoundary;
      else checkpointControl.afterWrite = atBoundary;
    }
    const gen = livePromptEvents(config, 'edit', abort.signal, {
      isCurrentTurn: () => current,
      ...(options.port === false
        ? {}
        : { checkpointHistory: { allocateId: () => -1, snapshot } }),
    });
    const fold = (event: OpenTuiStreamEvent) => {
      observed.push(event);
      items = foldLiveEvent(items, event);
    };
    let resumed: Promise<IteratorResult<OpenTuiStreamEvent>> | undefined;
    try {
      for (;;) {
        const step = await gen.next();
        expect(step.done).toBe(false);
        if (step.done) throw new Error('Scheduler never reached approval');
        fold(step.value);
        if (step.value.type === 'confirm') break;
      }
      // Exactly the real for-await contract: all prior source events and
      // confirm are folded before the generator resumes its writer.
      // 本物の for-await と同じ契約: ジェネレータが書き込み処理を再開する前に、それまでの
      // すべてのイベントと confirm が畳み込まれ（fold）ている。
      resumed = gen.next();
      if (expectedWrite) {
        checkpointControl.update?.('repeated');
        await Promise.race([
          enteredWrite.promise,
          resumed.then(() => {
            throw new Error(
              'Writer did not reach the actual async write boundary',
            );
          }),
        ]);
        switch (options.invalidate) {
          case 'approval resolved':
            checkpointControl.update?.('resolved');
            break;
          case 'same call reentered':
            checkpointControl.update?.('reentered');
            break;
          case 'session changed':
            session = 'session-2';
            break;
          case 'turn changed':
            current = false;
            break;
          case 'aborted':
            abort.abort();
            break;
          default:
            break;
        }
        releaseWrite.resolve();
      }
      // A no-write route can otherwise be waiting for the next scheduler event.
      // 書き込みのない経路では、そのままだと次のスケジューライベントを待ち続けることがある。
      if (!expectedWrite) checkpointControl.release?.();
      const next = await resumed;
      if (!next.done) fold(next.value);
      const filesBeforeCleanup = await readdir(directory);
      const json = filesBeforeCleanup.filter((name) => name.endsWith('.json'));
      if (
        options.enabled === false ||
        options.clientInitiated ||
        options.port === false
      ) {
        expect(snapshot).not.toHaveBeenCalled();
        expect(storageRead).not.toHaveBeenCalled();
        expect(filesBeforeCleanup).toEqual([]);
      } else if (
        options.invalidate &&
        options.invalidate !== 'approval resolved'
      ) {
        expect(snapshot).toHaveBeenCalledOnce();
        expect(filesBeforeCleanup).toEqual([]);
      } else {
        expect(snapshot).toHaveBeenCalledOnce();
        expect(json).toHaveLength(1);
        expect(
          JSON.parse(await readFile(path.join(directory, json[0]), 'utf8')),
        ).toMatchObject({
          history: [],
          toolCall: {
            name: 'replace',
            args: { old_string: 'A', new_string: 'B' },
          },
          promptId: 'session-1########0',
          filePath: '/owned/a.ts',
        });
      }
    } finally {
      releaseWrite.resolve();
      checkpointControl.afterWrite = null;
      checkpointControl.afterMkdir = null;
      checkpointControl.release?.();
      // Drain/return the same generator; never start a replacement attempt.
      // 同じジェネレータを最後まで流して閉じる。代わりの試行は決して始めない。
      if (resumed) await resumed.catch(() => {});
      await gen.return(undefined);
      checkpointControl.held = false;
      checkpointControl.update = null;
      await rm(directory, { recursive: true, force: true });
    }
  }

  // 【補足】以下は scenario() の各条件での検証:
  //   キュー中のツールのソースが畳み込まれた後にスナップショットを取る / 無効時はストレージも読まない /
  //   クライアント起点の編集はチェックポイントしない / checkpointHistory を渡さない既存呼び出し元も動く /
  //   書き込み中に承認が確定しても取得済みの復元点は保持する / mkdir 中の中断では公開しない。
  it('captures after the actual queued tool source is folded', () =>
    scenario({}));
  it('does not read storage or capture when disabled', () =>
    scenario({ enabled: false }));
  it('does not checkpoint a client-initiated edit', () =>
    scenario({ clientInitiated: true }));
  it('keeps the pre-existing caller without a checkpoint port working', () =>
    scenario({ port: false }));
  it('retains the captured restore point when approval completes during the write', () =>
    scenario({ invalidate: 'approval resolved' }));
  it('does not publish when aborted while the real mkdir awaits', () =>
    scenario({ invalidate: 'aborted', boundary: 'mkdir' }));
  // 【補足】一時ファイルの非同期書き込み中に状態が変わった場合（再入・セッション変更・ターン変更・中断）は
  // チェックポイントを公開しない（ファイルを残さない）ことを検証。
  it.each([
    'same call reentered',
    'session changed',
    'turn changed',
    'aborted',
  ] as const)(
    'does not publish after async temporary write when %s',
    (invalidate) => scenario({ invalidate }),
  );
});

// 【補足】共有のエージェントループ（runAgentLoop）経由で livePromptEvents を動かした場合のテスト群。
// describe.each で eventBusAgentLoop（イベントバス版のカーネル）の off/on の両方で同じテストを実行し、
// 挙動が一致することを確かめる。リトライ時のツール結果の再生（replay）の扱いなどを検証する。
describe.each([false, true])(
  'livePromptEvents on the shared agent loop (eventBusAgentLoop=%s)',
  (kernel) => {
    beforeEach(() => {
      vi.mocked(runAgentLoop).mockClear();
      atMocks.calls.length = 0;
      atMocks.result = { processedQuery: null, shouldProceed: true };
      atMocks.hang = null;
      atMocks.abortAfter = null;
    });

    /**
     * The config with the setting on. Its client answers the calls `history`
     * holds by provider id and fingerprint, and counts completed calls.
     *
     * 日本語
     * 設定を on にした Config。そのクライアントは `history` が保持する呼び出しに、プロバイダーの ID と
     * フィンガープリント（fingerprint）で応答し、完了した呼び出しを数える。
     * 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。
     */
    const shared = (config: Config, history = new Map<string, string>()) => {
      const client = config.getGeminiClient() as unknown as Record<
        string,
        unknown
      >;
      client['getHistoryToolCallFingerprints'] ??= () => history;
      client['recordCompletedToolCall'] ??= vi.fn();
      return {
        ...config,
        isUnifiedAgentLoopEnabled: vi.fn(() => true),
        isEventBusAgentLoopEnabled: vi.fn(() => kernel),
      } as unknown as Config;
    };
    // Each round of the turn ran as one loop call, on the kernel when it is on.
    // ターンの各ラウンドは 1 回のループ呼び出し（maxRounds: 1）として、カーネルが on ならカーネル上で実行された。
    afterEach(() => {
      for (const [options] of vi.mocked(runAgentLoop).mock.calls) {
        expect(options).toMatchObject({ maxRounds: 1, useEventBus: kernel });
      }
    });
    const call = (callId: string) => ({
      type: 'tool_call_request',
      value: { callId, name: 'test_tool', args: {} },
    });
    /** The ids of the function responses each continuation sent. */
    // 各継続送信が送った関数応答（function response）の ID 一覧。
    const sentResponses = (send: ReturnType<typeof vi.fn>) =>
      send.mock.calls
        .slice(1)
        .map((args) =>
          (args[0] as Part[]).map((part) => part.functionResponse?.id),
        );

    // 【補足】両方のスケジューリング経路で、ツールフック用に promptId が AsyncLocalStorage
    // （promptIdContext）へ束縛されていることを検証。
    it('binds the prompt ID for tool hooks on both scheduling paths', async () => {
      const scheduledPromptIds: Array<string | undefined> = [];
      const schedule = CoreToolScheduler.prototype.schedule;
      const spy = vi
        .spyOn(CoreToolScheduler.prototype, 'schedule')
        .mockImplementation(async function (this: CoreToolScheduler, ...args) {
          await Promise.resolve();
          scheduledPromptIds.push(promptIdContext.getStore());
          return schedule.apply(this, args);
        });
      try {
        for (const onShared of [false, true]) {
          const promptId = onShared ? 'shared-prompt' : 'legacy-prompt';
          const request = {
            ...call('tool-call').value,
            prompt_id: promptId,
          };
          const config = createFakeConfig(oneToolBatchStream(request));
          await drain(
            livePromptEvents(
              onShared ? shared(config) : config,
              'read',
              undefined,
              { promptId },
            ),
          );
        }
        expect(scheduledPromptIds).toEqual(['legacy-prompt', 'shared-prompt']);
        expect(promptIdContext.getStore()).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    });

    // 【補足】従来経路と共有ループ経路で、モデルへ送るリクエストと yield するイベントが完全に一致することを検証。
    // あわせて、ループ入口のログ（logAgentLoopEntry）とモード判定が "opentui" サーフェス向けに呼ばれることも確認する。
    it('sends the same requests and yields the same events as the current path', async () => {
      const entrySpy = vi.spyOn(agentLoopRollout, 'logAgentLoopEntry');
      const runs = [];
      let sharedConfig: Config | undefined;
      for (const onShared of [false, true]) {
        // Assert per arm so the legacy arm losing its entry log is caught,
        // not masked by the shared arm's call in an accumulated spy.
        // 経路（arm）ごとにアサートする: 累積したスパイだと共有経路側の呼び出しに隠れて、
        // 従来経路が入口ログを出さなくなっても気付けないため。
        entrySpy.mockClear();
        const send = oneToolBatchStream({
          callId: 't1',
          name: 'test_tool',
          args: {},
        });
        const config = createFakeConfig(send);
        const effective = onShared ? shared(config) : config;
        if (onShared) sharedConfig = effective;
        const events = await drain(
          livePromptEvents(effective, 'start', undefined, {
            promptId: 'p1',
          }),
        );
        expect(entrySpy).toHaveBeenCalledWith(expect.anything(), 'opentui');
        runs.push({
          events,
          requests: send.mock.calls.map(([parts, , promptId, options]) => ({
            parts,
            promptId,
            options,
          })),
        });
      }
      expect(runs[1].requests).toHaveLength(2);
      expect(runs[1]).toEqual(runs[0]);
      // Only the run on the shared loop ran its two rounds as loop calls.
      // 共有ループで動かした実行だけが、2 ラウンドをループ呼び出しとして実行した。
      expect(vi.mocked(runAgentLoop)).toHaveBeenCalledTimes(2);
      // OpenTUI must resolve both switches for the 'opentui' surface.
      // OpenTUI は両方のスイッチを "opentui" サーフェス向けに解決しなければならない。
      const runtime = sharedConfig as unknown as {
        isUnifiedAgentLoopEnabled: ReturnType<typeof vi.fn>;
        isEventBusAgentLoopEnabled: ReturnType<typeof vi.fn>;
      };
      const loopCalls = runtime.isUnifiedAgentLoopEnabled.mock.calls;
      expect(loopCalls.length).toBeGreaterThan(0);
      expect(loopCalls.every(([surface]) => surface === 'opentui')).toBe(true);
      const kernelCalls = runtime.isEventBusAgentLoopEnabled.mock.calls;
      expect(kernelCalls.length).toBeGreaterThan(0);
      expect(kernelCalls.every(([surface]) => surface === 'opentui')).toBe(
        true,
      );
      entrySpy.mockRestore();
    });

    // 【補足】retry / model_fallback で試行が置き換えられた場合、置き換え後の試行の呼び出し（fresh）だけを
    // 実行することを検証（共有ループ版）。
    it.each(['retry', 'model_fallback'])(
      'runs only the calls of the attempt a %s replaced them with',
      async (type) => {
        let sends = 0;
        const send = vi.fn(function* () {
          if (++sends > 1) return;
          yield call('stale');
          yield { type };
          yield call('fresh');
        });
        await drain(livePromptEvents(shared(createFakeConfig(send)), 'start'));
        expect(sentResponses(send)).toEqual([['fresh']]);
      },
    );

    // 【補足】Retry で既に履歴へ取り込まれたツール結果と同じ呼び出しをモデルが再度要求（replay）した場合、
    // 再実行せず「既に処理済み」と応答することを検証。判定の種にするのは retry で再送した本物の結果だけで、
    // 修復（repair）で合成されたペアや無関係なペアは対象外。
    // 【補足】フィンガープリント: ツール名と引数から作る識別値。同じ呼び出しの重複検出に使う。
    it('suppresses replays of tool results admitted by a retry', async () => {
      const history = new Map<string, string>();
      const ids = ['retried', 'repaired', 'unrelated'];
      const retryResultId = 'retried__qwen_dup_2';
      const incomingCallIds = [
        'retried__qwen_dup_3',
        'repaired__qwen_dup_2',
        'unrelated__qwen_dup_2',
      ];
      let sends = 0;
      const send = vi.fn(function* () {
        if (++sends > 1) return;
        // Only the retried real result should seed replay detection, even
        // when the new history also contains repaired or unrelated pairs.
        // 新しい履歴に修復済みのペアや無関係なペアが含まれていても、再生検出の種にするのは
        // retry で再送した本物の結果だけであるべき。
        for (const id of [...ids, retryResultId])
          history.set(id, getToolCallFingerprint('test_tool', {}));
        for (const [index, id] of ids.entries()) {
          yield {
            type: 'tool_call_request',
            value: {
              ...call(incomingCallIds[index]).value,
              providerCallId: id,
            },
          };
        }
      });
      const config = shared(createFakeConfig(send), history);
      const getHistoryToolCallFingerprints = vi.fn(
        (onlyCallIds?: ReadonlySet<string>) =>
          onlyCallIds
            ? new Map(
                [...history].filter(([id]) =>
                  onlyCallIds.has(id === 'retried' ? retryResultId : id),
                ),
              )
            : history,
      );
      Object.assign(config.getGeminiClient(), {
        getHistoryToolCallFingerprints,
        getSynthesizedRepairCallIds: () => new Set(['repaired']),
      });
      await drain(
        livePromptEvents(config, '', undefined, {
          retry: {
            content: [retryResultId, 'repaired'].map((id) => ({
              functionResponse: {
                id,
                name: 'test_tool',
                response: { output: 'previous result' },
              },
            })),
            inlineModelOverride: false,
          },
        }),
      );
      expect(getHistoryToolCallFingerprints).toHaveBeenLastCalledWith(
        new Set([retryResultId]),
      );
      expect(sentResponses(send)).toEqual([incomingCallIds]);
      const parts = (send.mock.calls[1] as unknown[])[0] as Part[];
      expect(JSON.stringify(parts[0].functionResponse?.response)).toContain(
        'was already handled',
      );
      expect(
        parts.slice(1).map((part) => part.functionResponse?.response),
      ).toEqual([{ ok: true }, { ok: true }]);
    });

    // 【補足】ラウンド内でループ検出（loop_detected）が起きたときもツールカードが確定することを検証。
    // 従来経路ではツールを実行して成功で確定し継続送信する一方、共有ループ経路では実行せず
    // キャンセルとして確定し送信は 1 回だけ（両経路で挙動が異なる点を固定している）。
    it('settles tool cards when a round detects a loop', async () => {
      const runs = [];
      for (const onShared of [false, true]) {
        let sends = 0;
        const send = vi.fn(function* () {
          if (++sends > 1) return;
          yield call('t1');
          yield { type: 'loop_detected' };
        });
        const config = createFakeConfig(send);
        const events = await drain(
          livePromptEvents(onShared ? shared(config) : config, 'start'),
        );
        const items = events.reduce<readonly LiveHistoryItem[]>(
          foldLiveEvent,
          [],
        );
        runs.push({
          sends: send.mock.calls.length,
          card: items.find((item) => item.kind === 'tool' && item.id === 't1'),
        });
      }
      expect(runs).toMatchObject([
        { sends: 2, card: { done: true, success: true } },
        {
          sends: 1,
          card: { done: true, success: false, summary: 'cancelled' },
        },
      ]);
    });

    // 【補足】ループ検出でキャンセルカードを出す前に、サイドカー（dualOutput）へアシスタントメッセージの確定と
    // 各ツール使用の結果（not_started）を先に送り、tool_use と tool_result の対応を崩さないことを検証。
    it('pairs sidecar tool uses before yielding cancelled cards', async () => {
      const send = vi.fn(function* () {
        yield call('t1');
        yield call('t2');
        yield { type: 'loop_detected' };
      });
      const order: string[] = [];
      const dualOutput = {
        emitUserMessage: vi.fn(),
        startAssistantMessage: vi.fn(),
        processEvent: vi.fn(),
        finalizeAssistantMessage: () => order.push('assistant'),
        emitToolResult: vi.fn<DualOutputBridge['emitToolResult']>((request) => {
          order.push(`result:${request.callId}`);
        }),
      };
      for await (const event of livePromptEvents(
        shared(createFakeConfig(send)),
        'start',
        undefined,
        { dualOutput: dualOutput as unknown as DualOutputBridge },
      )) {
        if (event.type === 'tool-end') {
          order.push(`card:${event.id}`);
          break;
        }
      }
      expect(order).toEqual(['assistant', 'result:t1', 'result:t2', 'card:t1']);
      expect(
        dualOutput.emitToolResult.mock.calls.map(([request, response]) => [
          request.callId,
          response.callId,
          response.executionStatus,
        ]),
      ).toEqual([
        ['t1', 't1', 'not_started'],
        ['t2', 't2', 'not_started'],
      ]);
      expect(send).toHaveBeenCalledOnce();
    });

    // 【補足】ターンが現在のものでなくなったら、そのラウンドのストリーム（ジェネレータ）を閉じる
    // （finally が走る）ことを検証。古いターンのストリームを読み続けないため。
    it("closes the round's stream when the turn is no longer current", async () => {
      let current = true;
      let closed = false;
      const send = vi.fn(function* () {
        try {
          yield { type: 'content', value: 'a' };
          current = false;
          yield call('t1');
          yield { type: 'content', value: 'b' };
        } finally {
          closed = true;
        }
      });
      await drain(
        livePromptEvents(shared(createFakeConfig(send)), 'start', undefined, {
          isCurrentTurn: () => current,
        }),
      );
      expect(closed).toBe(true);
      expect(send).toHaveBeenCalledOnce();
    });

    // 【補足】バッチ実行前にターンがキャンセルされたら、再生（replay）呼び出しを確定させない
    // （完了カウント、ツール結果ファイルの書き出し、バイト数の計上をしない）ことを検証。
    it('does not finalize a replay when the turn is cancelled before the batch', async () => {
      const abort = new AbortController();
      const send = vi.fn(function* () {
        yield call('replay');
        abort.abort();
      });
      const config = shared(
        createFakeConfig(send),
        new Map([['replay', getToolCallFingerprint('test_tool', {})]]),
      );
      const dir = await mkdtemp(path.join(tmpdir(), 'opentui-replay-'));
      const trackToolResultBytes = vi.fn();
      Object.assign(config, {
        getToolOutputBatchBudget: () => 100,
        getToolResultBytesWritten: () => 0,
        trackToolResultBytes,
        storage: { getToolResultsDir: () => dir },
      });
      try {
        const events = await drain(
          livePromptEvents(config, 'start', abort.signal),
        );
        await vi.mocked(runAgentLoop).mock.results[0].value;

        expect(events).toContainEqual(
          expect.objectContaining({ type: 'tool-start', id: 'replay' }),
        );
        expect(send).toHaveBeenCalledOnce();
        expect(
          config.getGeminiClient().recordCompletedToolCall,
        ).not.toHaveBeenCalled();
        expect(await readdir(dir)).toEqual([]);
        expect(trackToolResultBytes).not.toHaveBeenCalled();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    // 【補足】ラウンドのストリームが失敗したら、その例外をそのまま呼び出し元へ投げ直すことを検証。
    it("rethrows the round's stream failure", async () => {
      const send = vi.fn(function* () {
        yield { type: 'content', value: 'a' };
        throw new Error('provider failed');
      });
      await expect(
        drain(livePromptEvents(shared(createFakeConfig(send)), 'start')),
      ).rejects.toThrow('provider failed');
    });

    // --- PR 4b: the round's calls as one shared tool batch ---
    // --- PR 4b: ラウンドの呼び出しを 1 つの共有ツールバッチとして扱う ---

    /** A stream that sends `calls` on its first request and ends after. */
    // 最初のリクエストで `calls` を送り、その後は終了するストリーム。
    const batchStream = (calls: Array<Record<string, unknown>>) => {
      let sends = 0;
      return vi.fn(function* () {
        if (++sends > 1) return;
        for (const value of calls) yield { type: 'tool_call_request', value };
      });
    };
    // 【補足】tool-end イベントを "id:summary" の文字列一覧にするヘルパー。
    const toolEnds = (events: OpenTuiStreamEvent[]) =>
      events.flatMap((event) =>
        event.type === 'tool-end' ? [`${event.id}:${event.summary}`] : [],
      );
    // 【補足】チェックポイント用ポート（checkpointHistory）の最小実装。負の ID を順に払い出す。
    const checkpointPort = () => {
      let id = 0;
      return { allocateId: () => --id, snapshot: () => [] };
    };

    // 【補足】同じバッチ内の再生呼び出しはその場で（実行せずに）応答し、新しい呼び出しだけを実行することを検証。
    // 両方のカードが終了し、正規の履歴（tool_group）では再生側が Error、新規側が Success になる。
    it('answers a replayed call in place and runs only the fresh one', async () => {
      const replay = {
        callId: 'r1',
        providerCallId: 'p-old',
        name: 'test_tool',
        args: { a: 1 },
      };
      const send = batchStream([
        replay,
        { callId: 't1', name: 'test_tool', args: {} },
      ]);
      const config = shared(
        createFakeConfig(send),
        new Map([['p-old', getToolCallFingerprint('test_tool', { a: 1 })]]),
      );
      Object.assign(config, { getProjectRoot: () => '/project' });
      const events = await drain(
        livePromptEvents(config, 'start', undefined, {
          checkpointHistory: checkpointPort(),
        }),
      );
      expect(sentResponses(send)).toEqual([['r1', 't1']]);
      const sent = (send.mock.calls[1] as unknown[])[0] as Part[];
      expect(sent[0].functionResponse?.response).not.toEqual({ ok: true });
      expect(sent[1].functionResponse?.response).toEqual({ ok: true });
      // Only the fresh call ran, and both cards end.
      // 新しい呼び出しだけが実行され、両方のカードが終了する。
      const client = config.getGeminiClient() as unknown as {
        recordCompletedToolCall: ReturnType<typeof vi.fn>;
      };
      expect(client.recordCompletedToolCall).toHaveBeenCalledOnce();
      expect(toolEnds(events)).toEqual(['t1:ok', 'r1:error']);
      const history = snapshotCanonicalHistory(
        events.reduce<readonly LiveHistoryItem[]>(foldLiveEvent, []),
      );
      expect(history).toMatchObject([
        {
          type: 'tool_group',
          tools: [
            { callId: 'r1', status: ToolCallStatus.Error },
            { callId: 't1', status: ToolCallStatus.Success },
          ],
        },
      ]);
    });

    // 【補足】ファイル読み込み/書き込み結果がバッチ予算で切り詰められた（clipped）かどうかに応じて、
    // FileReadCache の「読み込み内容が履歴に残っているか（readResidentInHistory）」を更新することを検証。
    // 切り詰められたら履歴に全文がないので false。キャッシュがこれを誤ると、モデルが全文を見ていないのに
    // 再読込を省略してしまう。
    it.each([
      { name: 'read_file', field: 'output', clipped: true, cancelled: false },
      { name: 'read_file', field: 'output', clipped: true, cancelled: true },
      { name: 'read_file', field: 'output', clipped: false, cancelled: false },
      { name: 'read_file', field: 'error', clipped: true, cancelled: false },
      { name: 'read_file', field: 'error', clipped: false, cancelled: false },
      { name: 'write_file', field: 'output', clipped: true, cancelled: false },
      { name: 'edit', field: 'output', clipped: true, cancelled: false },
    ])(
      'updates file residency for retained $name $field (clipped: $clipped, cancelled: $cancelled)',
      async ({ name, field, clipped, cancelled }) => {
        const directory = await mkdtemp(
          path.join(tmpdir(), 'qwen-opentui-read-'),
        );
        try {
          const filePath = path.join(directory, 'fresh.txt');
          const output = 'file contents\n'.repeat(110);
          await writeFile(filePath, output);
          const stats = await stat(filePath);
          const cache = new FileReadCache();
          if (name === 'read_file') {
            cache.recordRead(filePath, stats, { full: true, cacheable: true });
          } else {
            cache.recordWrite(filePath, stats);
          }
          const send = batchStream([
            { ...call('replay').value, providerCallId: 'old' },
            {
              callId: 'fresh',
              name,
              args: {
                file_path: filePath,
                __cancelled: cancelled,
                __restoreResult: { [field]: output },
              },
            },
          ]);
          const config = shared(
            createFakeConfig(send),
            new Map([['old', getToolCallFingerprint('test_tool', {})]]),
          );
          Object.assign(config, {
            getToolOutputBatchBudget: () => (clipped ? 1600 : Infinity),
            getFileReadCache: () => cache,
          });
          await drain(livePromptEvents(config, 'read'));
          const parts = (send.mock.calls[1] as unknown[])[0] as Part[];
          const sentOutput = parts[1].functionResponse?.response?.[field];
          expect(typeof sentOutput).toBe('string');
          expect(sentOutput === output).toBe(!clipped);
          expect(cache.check(stats)).toMatchObject({
            state: 'fresh',
            entry: {
              lastReadWasFull: true,
              lastReadCacheable: true,
              readResidentInHistory: !clipped,
            },
          });
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    );

    // 【補足】skill / exec の出力が切り詰められたら、読み込み済みスキルの追跡をクリア（clearLoadedSkills）して
    // 同期を保つことを検証。モデルが全文を見ていないのに「読み込み済み」と扱わないため。
    it.each([
      { name: 'skill', clipped: true },
      { name: 'skill', clipped: false },
      { name: 'exec', clipped: true },
      { name: 'exec', clipped: false },
    ])(
      'keeps loaded-skill tracking in sync with retained $name output (clipped: $clipped)',
      async ({ name, clipped }) => {
        const output = 'skill instructions\n'.repeat(80);
        const send = batchStream([
          { ...call('replay').value, providerCallId: 'old' },
          {
            callId: 'skill',
            name,
            args: { __restoreResult: { output } },
          },
        ]);
        const config = shared(
          createFakeConfig(send),
          new Map([['old', getToolCallFingerprint('test_tool', {})]]),
        );
        const clearLoadedSkills = vi.fn();
        Object.assign(config, {
          getToolOutputBatchBudget: () => (clipped ? 1600 : Infinity),
          getToolRegistry: () => ({
            getTool: (name: string) =>
              name === 'skill' ? { clearLoadedSkills } : undefined,
          }),
        });

        await drain(livePromptEvents(config, 'load skill'));
        const parts = (send.mock.calls[1] as unknown[])[0] as Part[];
        const sentOutput = parts[1].functionResponse?.response?.['output'];
        expect(typeof sentOutput).toBe('string');
        expect(sentOutput === output).toBe(!clipped);
        expect(clearLoadedSkills).toHaveBeenCalledTimes(clipped ? 1 : 0);
      },
    );

    // 【補足】バッチの確定は schedule() が戻った時点ではなく、スケジューラが完了を通知した時点で行うことを検証。
    it('settles the batch when the scheduler completes it, not when it returns', async () => {
      // A call waiting for approval: `schedule` returns before it completes.
      // 承認待ちの呼び出し: `schedule` は完了前に戻る。
      schedulerControl.finish = null;
      const send = batchStream([
        { callId: 't1', name: 'test_tool', args: { __deferred: true } },
      ]);
      const config = shared(createFakeConfig(send));
      const turn = drain(livePromptEvents(config, 'start'));
      await vi.waitFor(() => expect(schedulerControl.finish).not.toBeNull());
      expect(send).toHaveBeenCalledOnce();
      await schedulerControl.finish!();
      await turn;
      expect(sentResponses(send)).toEqual([['t1']]);
      const client = config.getGeminiClient() as unknown as {
        recordCompletedToolCall: ReturnType<typeof vi.fn>;
      };
      expect(client.recordCompletedToolCall).toHaveBeenCalledOnce();
    });

    // 【補足】ネイティブの完了通知が届いたときにセッションが置き換わっていたら、完了数として
    // 数えない（recordCompletedToolCall を呼ばない）ことを検証。
    it('does not count a native completion against a replacement session', async () => {
      schedulerControl.finish = null;
      let session = 'session-1';
      const send = batchStream([
        { callId: 't1', name: 'test_tool', args: { __deferred: true } },
      ]);
      const config = shared(createFakeConfig(send));
      const recordCompletedToolCall = vi.fn();
      Object.assign(config, { getSessionId: () => session });
      Object.assign(config.getGeminiClient(), { recordCompletedToolCall });
      const turn = drain(livePromptEvents(config, 'start'));
      await vi.waitFor(() => expect(schedulerControl.finish).not.toBeNull());
      const completion = schedulerControl.finish!();
      session = 'session-2';
      await completion;
      await turn;
      expect(recordCompletedToolCall).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
    });

    // 【補足】イベントバス版カーネルのときだけ実行（skipIf）。中断後、キャンセルの待ち上限（10 秒）に達したら、
    // このターンが所有するツールカードとタスク（サブエージェント）をキャンセルとして確定させることを検証。
    // バックグラウンド実行に移ったタスクだけはターンの所有外なので残る。
    it.skipIf(!kernel)(
      'settles tool cards and tasks owned by the turn at the cancellation cap',
      async () => {
        vi.useFakeTimers();
        try {
          schedulerControl.finish = null;
          const abort = new AbortController();
          const running = {
            type: 'task_execution',
            subagentName: 'worker',
            taskDescription: 'Run a task',
            taskPrompt: 'Run a task',
            executionMode: 'foreground',
            status: 'running',
          };
          const send = batchStream([
            {
              callId: 'foreground',
              name: 'agent',
              args: { __heldMod: true, __liveChunks: [running] },
            },
            {
              callId: 'completed',
              name: 'agent',
              args: {
                __liveChunks: [running, { ...running, status: 'completed' }],
              },
            },
            {
              callId: 'background',
              name: 'agent',
              args: {
                __liveChunks: [
                  { ...running, executionMode: 'background' },
                  {
                    ...running,
                    executionMode: 'background',
                    status: 'background',
                  },
                ],
              },
            },
            {
              callId: 'starting-background',
              name: 'agent',
              args: {
                __liveChunks: [{ ...running, executionMode: 'background' }],
              },
            },
            {
              callId: 'starting-teammate',
              name: 'agent',
              args: {
                __liveChunks: [{ ...running, executionMode: undefined }],
              },
            },
          ]);
          const config = shared(createFakeConfig(send));
          const recordCompletedToolCall = vi.fn();
          const client = config.getGeminiClient();
          Object.assign(config, {
            getLlmClient: () => client,
            getProjectRoot: () => '/tmp',
          });
          Object.assign(client, { recordCompletedToolCall });
          const turn = drain(
            livePromptEvents(config, 'start', abort.signal, {
              checkpointHistory: { allocateId: () => 1, snapshot: () => [] },
            }),
          );
          await vi.advanceTimersByTimeAsync(0);
          expect(schedulerControl.finish).not.toBeNull();
          abort.abort();
          await vi.advanceTimersByTimeAsync(10_000);
          const events = await turn;
          const rows = events.reduce<readonly LiveHistoryItem[]>(
            foldLiveEvent,
            [],
          );
          expect(rows.find((row) => row.kind === 'tool')).toMatchObject({
            id: 'foreground',
            done: true,
            success: false,
            summary: 'cancelled',
            canonicalPending: false,
            canonicalHistoryItem: {
              tools: [
                'foreground',
                'completed',
                'background',
                'starting-background',
                'starting-teammate',
              ].map((callId) => ({
                callId,
                status: ToolCallStatus.Canceled,
              })),
            },
          });
          expect(events.filter((ev) => ev.type === 'task-end')).toEqual([
            { type: 'task-end', id: 'completed' },
            { type: 'task-end', id: 'foreground' },
            { type: 'task-end', id: 'starting-background' },
            { type: 'task-end', id: 'starting-teammate' },
          ]);
          expect(
            rows.filter((row) => row.kind === 'task').map((row) => row.id),
          ).toEqual(['background']);
          await schedulerControl.finish!();
          expect(recordCompletedToolCall).not.toHaveBeenCalled();
          expect(send).toHaveBeenCalledOnce();
        } finally {
          vi.useRealTimers();
        }
      },
    );

    /** The calls made to the fake sidecar, by method. */
    // フェイクのサイドカーに対して行われた呼び出し（メソッド名ごと）。
    const calls: Record<string, ReturnType<typeof vi.fn>> = {};
    /** A sidecar that records each call made to it. */
    // 自分への各呼び出しを記録するサイドカー。
    const fakeDualOutput = () =>
      new Proxy(
        {},
        {
          get: (_target, key: string) => {
            if (key === 'isConnected') return true;
            calls[key] ??= vi.fn();
            return calls[key];
          },
        },
      ) as Record<string, ReturnType<typeof vi.fn>>;

    // 【補足】再生（replay）呼び出しと、ユーザーが拒否した新規呼び出しが同じバッチにある場合の扱いを検証。
    //   interrupted=false: 両方の応答を継続送信し、サイドカーにも両方の結果を通知する
    //   interrupted=true（承認待ち中に中断）: 継続送信せず、両方の応答を履歴へ書き、onToolsCancelled を呼ぶ
    it.each([false, true])(
      'handles a replay beside a declined fresh call (interrupted: %s)',
      async (interrupted) => {
        for (const key of Object.keys(calls)) delete calls[key];
        const send = batchStream([
          {
            callId: 'replay',
            providerCallId: 'p-old',
            name: 'test_tool',
            args: {},
          },
          {
            callId: 'fresh',
            name: 'test_tool',
            args: { __cancelApproval: true },
          },
        ]);
        const config = shared(
          createFakeConfig(send),
          new Map([['p-old', getToolCallFingerprint('test_tool', {})]]),
        );
        const dualOutput = fakeDualOutput();
        const onToolsCancelled = vi.fn();
        const controller = new AbortController();
        for await (const event of livePromptEvents(
          config,
          'start',
          controller.signal,
          {
            dualOutput: dualOutput as unknown as DualOutputBridge,
            onToolsCancelled,
          },
        )) {
          if (interrupted && event.type === 'confirm') controller.abort();
        }
        const addHistory = vi.mocked(config.getGeminiClient().addHistory);
        if (interrupted) {
          expect(send).toHaveBeenCalledOnce();
          expect(addHistory).toHaveBeenCalledOnce();
          expect(
            addHistory.mock.calls[0][0].parts?.map(
              (part) => part.functionResponse?.id,
            ),
          ).toEqual(['replay', 'fresh']);
          expect(onToolsCancelled).toHaveBeenCalledOnce();
        } else {
          expect(sentResponses(send)).toEqual([['replay', 'fresh']]);
          expect(addHistory).not.toHaveBeenCalled();
          expect(onToolsCancelled).not.toHaveBeenCalled();
          expect(
            dualOutput['emitToolResult'].mock.calls.map(
              ([request]) => request.callId,
            ),
          ).toEqual(['fresh', 'replay']);
        }
      },
    );

    // 【補足】バッチ内の呼び出しがすべて再生だった場合も、その応答を次のラウンドとして送ることを検証
    // （履歴へ直接書いて終わらせない）。サイドカーへの結果通知も行う。
    it('sends the answers as the next round when every call is a replay', async () => {
      for (const key of Object.keys(calls)) delete calls[key];
      const replay = {
        callId: 'r1',
        providerCallId: 'p-old',
        name: 'test_tool',
        args: {},
      };
      const send = batchStream([replay]);
      const config = shared(
        createFakeConfig(send),
        new Map([['p-old', getToolCallFingerprint('test_tool', {})]]),
      );
      const dualOutput = fakeDualOutput();
      const events = await drain(
        livePromptEvents(config, 'start', undefined, {
          dualOutput: dualOutput as unknown as DualOutputBridge,
        }),
      );
      expect(sentResponses(send)).toEqual([['r1']]);
      expect(config.getGeminiClient().addHistory).not.toHaveBeenCalled();
      expect(toolEnds(events)).toEqual(['r1:error']);
      // The answered call's sidecar result goes out too.
      // 応答済みの呼び出しのサイドカー向け結果も送られる。
      expect(
        dualOutput['emitToolResult'].mock.calls.map(
          ([request]) => request.callId,
        ),
      ).toEqual(['r1']);
    });

    // 【補足】モデルが応答済みの呼び出しを再び再生した場合は、ループとみなしてターンを止めることを検証。
    // 2 回目のラウンドの呼び出しはキャンセル（not_started）として記録・履歴追加され、最後に info と
    // LoopDetected イベントが出る。完了済み ID は実行されていない fresh だけが登録される。
    it('stops the turn as a loop when the model replays an answered call again', async () => {
      for (const key of Object.keys(calls)) delete calls[key];
      const replay = {
        callId: 'r1',
        providerCallId: 'p-old',
        name: 'test_tool',
        args: {},
      };
      let sends = 0;
      const send = vi.fn(function* () {
        sends++;
        if (sends > 2) return;
        yield {
          type: 'tool_call_request',
          value: { ...replay, callId: `r${sends}` },
        };
        if (sends === 2) yield call('fresh');
      });
      const recordToolResult =
        vi.fn<ChatRecordingService['recordToolResult']>();
      const config = shared(
        createFakeConfig(send, undefined, undefined, {
          recordMidTurnUserMessage: vi.fn(),
          recordToolResult,
        }),
        new Map([['p-old', getToolCallFingerprint('test_tool', {})]]),
      );
      const dualOutput = fakeDualOutput();
      const onStreamEvent = vi.fn();
      Object.assign(config, { getProjectRoot: () => '/project' });
      const events = await drain(
        livePromptEvents(config, 'start', undefined, {
          dualOutput: dualOutput as unknown as DualOutputBridge,
          checkpointHistory: checkpointPort(),
          onStreamEvent,
        }),
      );
      expect(send).toHaveBeenCalledTimes(2);
      expect(events.at(-1)).toMatchObject({ type: 'info' });
      expect(toolEnds(events)).toEqual([
        'r1:error',
        'r2:cancelled',
        'fresh:cancelled',
      ]);
      expect(dualOutput['emitToolResult']).toHaveBeenCalledTimes(3);
      expect(onStreamEvent).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: LlmEventType.LoopDetected }),
      );
      expect(
        recordToolResult.mock.calls.map(([, result]) => result?.callId),
      ).toEqual(['r1', 'r2', 'fresh']);
      expect(recordToolResult.mock.calls[1][2]).toBeUndefined();
      expect(recordToolResult).toHaveBeenLastCalledWith(
        expect.any(Array),
        expect.objectContaining({
          callId: 'fresh',
          status: 'cancelled',
          executionStatus: 'not_started',
        }),
        { subtype: 'tool_loop_end' },
      );
      expect(
        config.getGeminiClient().addHistory,
      ).toHaveBeenCalledExactlyOnceWith({
        role: 'user',
        parts: recordToolResult.mock.calls.slice(1).flatMap(([parts]) => parts),
      });
      expect(
        config.getGeminiClient().getChat().setCompletedToolCallIds,
      ).toHaveBeenCalledExactlyOnceWith(['fresh']);
      const history = snapshotCanonicalHistory(
        events.reduce<readonly LiveHistoryItem[]>(foldLiveEvent, []),
      );
      expect(history).toMatchObject([
        {
          type: 'tool_group',
          tools: [{ callId: 'r1', status: ToolCallStatus.Error }],
        },
        {
          type: 'tool_group',
          tools: [
            { callId: 'r2', status: ToolCallStatus.Canceled },
            { callId: 'fresh', status: ToolCallStatus.Canceled },
          ],
        },
        { type: 'info' },
      ]);
    });

    // 【補足】スケジューラ失敗時は、再生呼び出しも含めてすべてのカードを終端状態（cancelled / error）で
    // 記録し、例外を投げ直すことを検証（共有ループ版）。
    it.each(['cancelled', 'error'])(
      'records terminal cards including the replay and rethrows a %s schedule failure',
      async (summary) => {
        const send = batchStream([
          {
            callId: 'replay',
            providerCallId: 'p-old',
            name: 'test_tool',
            args: {},
          },
          {
            callId: 'revoked',
            name: 'test_tool',
            args: { __scheduleFailure: summary },
          },
        ]);
        const config = shared(
          createFakeConfig(send),
          new Map([['p-old', getToolCallFingerprint('test_tool', {})]]),
        );
        Object.assign(config, { getProjectRoot: () => '/project' });
        const events: OpenTuiStreamEvent[] = [];
        await expect(
          (async () => {
            for await (const event of livePromptEvents(
              config,
              'run',
              undefined,
              {
                checkpointHistory: checkpointPort(),
              },
            ))
              events.push(event);
          })(),
        ).rejects.toThrow(
          summary === 'cancelled'
            ? 'Mod generation revoked'
            : 'Scheduler failed',
        );
        expect(toolEnds(events)).toEqual([
          `replay:${summary}`,
          `revoked:${summary}`,
        ]);
        const status =
          summary === 'cancelled'
            ? ToolCallStatus.Canceled
            : ToolCallStatus.Error;
        expect(
          snapshotCanonicalHistory(
            events.reduce<readonly LiveHistoryItem[]>(foldLiveEvent, []),
          ),
        ).toMatchObject([
          {
            type: 'tool_group',
            tools: [
              { callId: 'replay', status },
              { callId: 'revoked', status },
            ],
          },
        ]);
        expect(send).toHaveBeenCalledOnce();
      },
    );

    // 【補足】完了した呼び出しだけをセッションのツール完了数に数え、キャンセルされたものは数えないことを検証。
    it('counts each completed call toward the session, not a cancelled one', async () => {
      const send = batchStream([
        { callId: 't1', name: 'test_tool', args: {} },
        { callId: 't2', name: 'test_tool', args: { __cancelled: true } },
      ]);
      const config = shared(createFakeConfig(send));
      await drain(livePromptEvents(config, 'start'));
      const client = config.getGeminiClient() as unknown as {
        recordCompletedToolCall: ReturnType<typeof vi.fn>;
      };
      expect(client.recordCompletedToolCall).toHaveBeenCalledOnce();
      expect(sentResponses(send)).toEqual([['t1', 't2']]);
    });

    // 【補足】ツールがターン終了を指示した（terminateTurn）場合、継続送信せずに結果を履歴へ書いて終えることを検証。
    it('ends the turn with the results in history when a tool ends it', async () => {
      const send = batchStream([
        { callId: 't1', name: 'test_tool', args: { __terminate: true } },
      ]);
      const config = shared(createFakeConfig(send));
      await drain(livePromptEvents(config, 'start'));
      expect(send).toHaveBeenCalledOnce();
      const [history] = vi.mocked(config.getGeminiClient().addHistory).mock
        .calls[0];
      expect(
        (history.parts as Part[]).map((part) => part.functionResponse?.id),
      ).toEqual(['t1']);
    });

    // 【補足】ツールフックがターンを止めた（hookStopReason）場合も、結果を履歴へ書いて終え、
    // 理由を info で表示することを検証。
    it('ends the turn with the results in history when a tool hook stops it', async () => {
      const send = batchStream([
        { callId: 't1', name: 'test_tool', args: { __hookStop: 'halt' } },
      ]);
      const config = shared(createFakeConfig(send));
      const events = await drain(livePromptEvents(config, 'start'));
      expect(send).toHaveBeenCalledOnce();
      const [history] = vi.mocked(config.getGeminiClient().addHistory).mock
        .calls[0];
      expect(
        (history.parts as Part[]).map((part) => part.functionResponse?.id),
      ).toEqual(['t1']);
      expect(events).toContainEqual({
        type: 'info',
        text: 'A hook stopped the turn: halt',
      });
    });

    // 【補足】ゴール（Goal）のターンがツールフックで止められた場合、ゴールランタイムの finishTurn を
    // 1 回呼んでターンを締めくくることを検証。
    it('finishes the Goal turn a tool hook stops', async () => {
      const permit = { goalId: 'goal', revision: 1, turnId: 'goal-turn' };
      const finishTurn = vi.fn(async () => {});
      const runtime = {
        permitForTurn: () => permit,
        finishTurn,
        dispatch: vi.fn(async () => {}),
        getSnapshot: () => ({ goal: permit, activity: 'verifying' }),
        subscribe: () => () => {},
      };
      const send = batchStream([
        {
          callId: 'read',
          name: 'test_tool',
          args: { __hookStop: 'halt' },
          goalContext: permit,
        },
      ]);
      const config = shared(
        createFakeConfig(send, undefined, undefined, {
          recordMidTurnUserMessage: vi.fn(),
          recordToolResult: vi.fn(),
          flush: vi.fn(async () => {}),
        }),
      );
      Object.assign(config, { getGoalRuntime: () => runtime });

      await drain(livePromptEvents(config, 'start'));

      expect(send).toHaveBeenCalledOnce();
      expect(finishTurn).toHaveBeenCalledExactlyOnceWith(permit);
    });

    // 【補足】終端ツール（update_goal で terminate）が完了したとき、このターンが所有するゴールだけを確定させることを検証。
    //   finish: 記録の flush 後に finishTurn を呼び、トレース用スパンを "ok" で閉じる
    //   interrupt: flush 中に中断 → finishTurn は呼ばず pause を dispatch、スパンは "cancelled"
    //   interrupt verification: finishTurn 中に中断 → finishTurn 後に pause を dispatch
    //   replace: flush 中に別ターンへ置き換わった → 何も確定せず、スパンも閉じない
    it.each([
      'finish',
      'interrupt',
      'interrupt verification',
      'replace',
    ] as const)(
      'settles only the owned Goal when a terminal tool completes (%s)',
      async (outcome) => {
        const controller = new AbortController();
        const permit = { goalId: 'goal', revision: 1, turnId: 'goal-turn' };
        const permitForTurn = vi.fn((): typeof permit | undefined => permit);
        const unsubscribe = vi.fn();
        const finishTurn = vi.fn(async () => {
          if (outcome === 'interrupt verification') {
            permitForTurn.mockReturnValue(undefined);
            controller.abort();
          }
        });
        const dispatch = vi.fn(async () => {});
        const runtime = {
          permitForTurn,
          finishTurn,
          dispatch,
          getSnapshot: () => ({ goal: permit, activity: 'verifying' }),
          subscribe: () => unsubscribe,
        };
        const span = {} as NonNullable<
          ReturnType<typeof sessionTracing.getActiveInteractionSpan>
        >;
        const activeSpan = vi
          .spyOn(sessionTracing, 'getActiveInteractionSpan')
          .mockReturnValue(span);
        const endSpan = vi
          .spyOn(sessionTracing, 'endInteractionSpan')
          .mockImplementation(() => {});
        const recordToolResult = vi.fn();
        const flush = vi.fn(async () => {
          expect(recordToolResult).toHaveBeenCalledOnce();
          if (outcome === 'interrupt') controller.abort();
          if (outcome === 'replace') {
            permitForTurn.mockReturnValue({ ...permit, turnId: 'other-turn' });
            activeSpan.mockReturnValue({ ...span });
          }
        });
        const send = batchStream([
          {
            callId: 'proposal',
            name: 'update_goal',
            args: { __terminate: true },
            goalContext: permit,
          },
        ]);
        const config = shared(
          createFakeConfig(send, undefined, undefined, {
            recordMidTurnUserMessage: vi.fn(),
            recordToolResult,
            flush,
          }),
        );
        Object.assign(config, { getGoalRuntime: () => runtime });
        try {
          await drain(
            livePromptEvents(config, 'start', controller.signal, {
              promptId: 'prompt',
            }),
          );
          if (outcome === 'replace') expect(endSpan).not.toHaveBeenCalled();
          else
            expect(endSpan).toHaveBeenCalledExactlyOnceWith(
              outcome === 'finish' ? 'ok' : 'cancelled',
              { promptId: 'prompt' },
            );
        } finally {
          endSpan.mockRestore();
          activeSpan.mockRestore();
        }
        expect(send).toHaveBeenCalledOnce();
        expect(config.getGeminiClient().addHistory).toHaveBeenCalledOnce();
        expect(permitForTurn).toHaveBeenCalledWith('prompt');
        expect(flush).toHaveBeenCalledOnce();
        expect(unsubscribe).toHaveBeenCalledOnce();
        if (outcome === 'finish' || outcome === 'interrupt verification') {
          expect(finishTurn).toHaveBeenCalledExactlyOnceWith(permit);
          expect(finishTurn.mock.invocationCallOrder[0]).toBeGreaterThan(
            flush.mock.invocationCallOrder[0],
          );
        } else {
          expect(finishTurn).not.toHaveBeenCalled();
        }
        if (outcome === 'interrupt' || outcome === 'interrupt verification') {
          expect(dispatch).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              action: 'pause',
              expectedGoalId: permit.goalId,
              expectedRevision: permit.revision,
            }),
          );
        } else {
          expect(dispatch).not.toHaveBeenCalled();
        }
      },
    );

    // 【補足】ツール結果は 1 回だけ、かつターンがまだ現在のものである場合にのみ記録することを検証。
    it('records each result once, while the turn is current', async () => {
      for (const stillCurrent of [true, false]) {
        let current = true;
        const send = vi.fn(function* () {
          if (send.mock.calls.length > 1) return;
          yield call('t1');
          current = stillCurrent;
        });
        const recordToolResult = vi.fn();
        const config = shared(
          createFakeConfig(send, undefined, undefined, {
            recordMidTurnUserMessage: vi.fn(),
            recordToolResult,
          }),
        );
        await drain(
          livePromptEvents(config, 'start', undefined, {
            isCurrentTurn: () => current,
          }),
        );
        expect(recordToolResult).toHaveBeenCalledTimes(stillCurrent ? 1 : 0);
      }
    });

    // --- The next round takes the steering input queued at the boundary ------
    // --- 次のラウンドは、境界でキューに積まれたステアリング入力を受け取る ---

    /** Each request, with the steering carrier reduced to its parts. */
    // 各リクエスト。ステアリングの運搬オブジェクト（steerInput）はパーツだけに縮めて比較しやすくする。
    const requestsOf = (send: ReturnType<typeof vi.fn>) =>
      send.mock.calls.map(([parts, , promptId, options]) => {
        const sendOptions = options as SendMessageOptions;
        return {
          parts,
          promptId,
          options: {
            ...sendOptions,
            steerInput: sendOptions.steerInput?.parts,
          },
        };
      });

    // 【補足】共有ループ経路でも、従来経路と同じくバッチの後にステアリング入力を送ることを検証
    // （retry の有無の両方）。リクエスト・イベント・記録・受理・復元のすべてが両経路で一致する。
    it.each([false, true])(
      'sends the steering input after the batch as the current path does (retry: %s)',
      async (retry) => {
        const runs = [];
        for (const onShared of [false, true]) {
          const send = oneToolBatchStream({
            callId: 't1',
            name: 'test_tool',
            args: {},
          });
          const recordMidTurnUserMessage = vi.fn();
          const config = createFakeConfig(send, undefined, undefined, {
            recordMidTurnUserMessage,
          });
          const onAcceptedSteering = vi.fn();
          const restoreSteering = vi.fn();
          const events = await drain(
            livePromptEvents(
              onShared ? shared(config) : config,
              'start',
              undefined,
              {
                promptId: 'p1',
                drainSteering: () => steering('steer me'),
                restoreSteering,
                onAcceptedSteering,
                ...(retry && {
                  retry: {
                    content: [{ text: 'start' }],
                    inlineModelOverride: false,
                  },
                }),
              },
            ),
          );
          runs.push({
            events,
            requests: requestsOf(send),
            recorded: recordMidTurnUserMessage.mock.calls,
            accepted: onAcceptedSteering.mock.calls,
            restored: restoreSteering.mock.calls,
          });
        }
        expect(runs[1]).toEqual(runs[0]);
        expect(runs[1].requests).toHaveLength(2);
        expect(runs[1].requests[0].options.type).toBe(
          retry ? SendMessageType.Retry : SendMessageType.UserQuery,
        );
        expect(runs[1].requests[1]).toMatchObject({
          parts: [{ functionResponse: { id: 't1' } }, { text: 'steer me' }],
          options: {
            type: SendMessageType.ToolResult,
            steerInput: [{ text: 'steer me' }],
          },
        });
        expect(runs[1].accepted).toEqual([[['steer me']]]);
        expect(runs[1].recorded).toHaveLength(1);
        expect(runs[1].restored).toEqual([]);
      },
    );

    // 【補足】再生だけのバッチでも、その応答（"was already handled"）の後ろにステアリング入力を付けて送ることを検証。
    it('sends the steering input after the answers of a batch of replays', async () => {
      let sends = 0;
      const send = vi.fn(function* (...args: unknown[]) {
        if (++sends > 1) {
          (args[3] as SendMessageOptions).steerInput?.accept();
          return;
        }
        yield {
          type: 'tool_call_request',
          value: {
            callId: 'r1',
            providerCallId: 'p-old',
            name: 'test_tool',
            args: {},
          },
        };
      });
      const recordMidTurnUserMessage = vi.fn();
      const config = shared(
        createFakeConfig(send, undefined, undefined, {
          recordMidTurnUserMessage,
        }),
        new Map([['p-old', getToolCallFingerprint('test_tool', {})]]),
      );
      const drainSteering = vi.fn(() => steering('after the replay'));
      const restoreSteering = vi.fn();
      await drain(
        livePromptEvents(config, 'start', undefined, {
          drainSteering,
          restoreSteering,
        }),
      );
      expect(drainSteering).toHaveBeenCalledOnce();
      const [next] = requestsOf(send).slice(1);
      expect(next.parts).toEqual([
        expect.objectContaining({
          functionResponse: expect.objectContaining({ id: 'r1' }),
        }),
        { text: 'after the replay' },
      ]);
      expect(JSON.stringify(next.parts)).toContain('was already handled');
      expect(next.options).toMatchObject({
        type: SendMessageType.ToolResult,
        steerInput: [{ text: 'after the replay' }],
      });
      expect(recordMidTurnUserMessage).toHaveBeenCalledOnce();
      expect(restoreSteering).not.toHaveBeenCalled();
    });

    // 【補足】次のラウンドが止まる・キャンセルされる・送信前に restore された場合、実際に運んだ
    // ステアリング（steer me）だけをキューへ戻すことを検証。展開が拒否された @declined.ts は戻さない。
    it.each(['stops', 'is cancelled', 'restores before stopping'])(
      'restores only carried steering input when the next round %s',
      async (outcome) => {
        atMocks.result = { processedQuery: null, shouldProceed: false };
        const controller = new AbortController();
        let sends = 0;
        const send = vi.fn(function* (...args: unknown[]) {
          if (++sends === 1) {
            yield call('t1');
            return;
          }
          if (outcome === 'is cancelled') {
            controller.abort();
            return;
          }
          if (outcome === 'restores before stopping')
            (args[3] as SendMessageOptions).steerInput?.restore();
          yield { type: 'max_session_turns' };
        });
        const recordMidTurnUserMessage = vi.fn();
        const config = shared(
          createFakeConfig(send, undefined, undefined, {
            recordMidTurnUserMessage,
          }),
        );
        const restoreSteering = vi.fn();
        const onAcceptedSteering = vi.fn();
        await drain(
          livePromptEvents(config, 'start', controller.signal, {
            drainSteering: () => steering('steer me', '@declined.ts'),
            restoreSteering,
            onAcceptedSteering,
          }),
        );
        expect(send).toHaveBeenCalledTimes(2);
        expect(atMocks.calls).toEqual(['@declined.ts']);
        expect(requestsOf(send)[1].options.steerInput).toEqual([
          { text: 'steer me' },
        ]);
        expect(restoreSteering).toHaveBeenCalledExactlyOnceWith(
          steering('steer me'),
        );
        expect(onAcceptedSteering).not.toHaveBeenCalled();
        expect(recordMidTurnUserMessage).not.toHaveBeenCalled();
      },
    );

    // 【補足】ツールがターンを終える / Esc でバッチがキャンセルされる場合は、ステアリング入力を取り出さず
    // キューに残したままにする（次のターンで使われる）ことを検証。
    it.each([
      { stop: 'a tool ends the turn', args: { __terminate: true } },
      { stop: 'Esc cancels the batch', args: { __cancelled: true } },
    ])('leaves the steering input queued when $stop', async ({ args }) => {
      const send = batchStream([{ callId: 't1', name: 'test_tool', args }]);
      const config = shared(createFakeConfig(send));
      const drainSteering = vi.fn(() => steering('next turn'));
      await drain(
        livePromptEvents(config, 'start', undefined, { drainSteering }),
      );
      expect(send).toHaveBeenCalledOnce();
      expect(drainSteering).not.toHaveBeenCalled();
      expect(config.getGeminiClient().addHistory).toHaveBeenCalledOnce();
    });

    // 【補足】モデルが応答済みの呼び出しを再び再生してループ停止する場合、2 回目のステアリングは
    // 取り出さずキューに残すことを検証（1 回目のバッチ後に 1 回だけ取り出す）。
    it('leaves the steering input queued when the model replays an answered call again', async () => {
      let sends = 0;
      const send = vi.fn(function* (...args: unknown[]) {
        sends++;
        if (sends > 2) return;
        if (sends === 2) (args[3] as SendMessageOptions).steerInput?.accept();
        yield {
          type: 'tool_call_request',
          value: {
            callId: `r${sends}`,
            providerCallId: 'p-old',
            name: 'test_tool',
            args: {},
          },
        };
      });
      const config = shared(
        createFakeConfig(send, undefined, undefined, {
          recordMidTurnUserMessage: vi.fn(),
        }),
        new Map([['p-old', getToolCallFingerprint('test_tool', {})]]),
      );
      const drainSteering = vi
        .fn()
        .mockReturnValueOnce(steering('with the answer'))
        .mockReturnValue(steering('next turn'));
      const restoreSteering = vi.fn();
      await drain(
        livePromptEvents(config, 'start', undefined, {
          drainSteering,
          restoreSteering,
        }),
      );
      expect(send).toHaveBeenCalledTimes(2);
      // Taken once, after the first batch; the loop stop takes nothing.
      // 取り出しは 1 回だけ（最初のバッチの後）。ループ停止時には何も取り出さない。
      expect(drainSteering).toHaveBeenCalledOnce();
      expect(restoreSteering).not.toHaveBeenCalled();
    });
  },
);
