/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unit tests for the `BridgeFileSystem` injection seam introduced in
 * #4175 PR F1 step 5. The wider 174-test `httpAcpBridge.test.ts` suite
 * exercises BridgeClient end-to-end via the lifted factory, but none
 * of those tests wire `fileSystem` — they all exercise the inline
 * `fs.writeFile` / `fs.readFile` proxy. These tests close that gap
 * (wenshao #4319 Critical fold-in): they directly assert that
 *
 *   1. when `fileSystem` is provided, both `writeTextFile` and
 *      `readTextFile` delegate every call to it (and the inline
 *      proxy is fully bypassed — no `fs.writeFile` syscall);
 *   2. when `fileSystem` is omitted, the inline proxy runs and
 *      reads / writes real disk (sanity check that the fallback
 *      path the 8-arg constructor's positional slot opt-outs to
 *      still works).
 *
 * Regression guard: the constructor takes 8 positional args; the
 * 6th (`fileSystem`) is optional. A subtle re-ordering (or
 * dropping the arg from `bridge.ts`'s factory
 * `new BridgeClient(..., opts.fileSystem)` call) would silently
 * bypass the adapter in production. Test #1 + #2 catch that
 * because the mock fileSystem would never be called.
 *
 * 日本語
 * #4175 PR F1 step 5 で導入された `BridgeFileSystem` 注入点（injection seam）の単体テスト。
 * より大きな 174 件の `httpAcpBridge.test.ts` スイートは、持ち上げた（lifted）ファクトリ経由で
 * BridgeClient をエンドツーエンドに動かしているが、どのテストも `fileSystem` を渡しておらず、
 * すべてインラインの `fs.writeFile` / `fs.readFile` プロキシを通っている。ここのテストはその穴を
 * 埋める（wenshao #4319 Critical の取り込み）。具体的には次を直接確認する:
 *
 *   1. `fileSystem` が渡された場合、`writeTextFile` と `readTextFile` はすべての呼び出しを
 *      それに委譲し、インラインのプロキシは完全に迂回される（`fs.writeFile` のシステムコールが無い）。
 *   2. `fileSystem` が省略された場合、インラインのプロキシが動いて実ディスクを読み書きする
 *      （8 引数コンストラクタの位置引数を省略したときのフォールバック経路が今も動くことの健全性確認）。
 *
 * 回帰防止: コンストラクタは 8 個の位置引数を取り、6 番目（`fileSystem`）は任意。微妙な並べ替え
 * （あるいは `bridge.ts` のファクトリにある `new BridgeClient(..., opts.fileSystem)` 呼び出しから
 * 引数が落ちること）があると、本番でアダプタが黙って迂回されてしまう。モックの fileSystem が
 * 一度も呼ばれなくなるので、テスト 1・2 がそれを検出する。
 *
 * 【注意: 実装との差異】現在の BridgeClient コンストラクタは 8 個ではなく 29 個の位置引数を取る
 * （6 番目が `fileSystem` である点は同じ）。また `httpAcpBridge.test.ts` は現存せず、BridgeClient を
 * 生成しているのは `bridge.ts` ではなく `packages/acp-bridge/src/session-control-plane.ts` である。
 * さらにこのファイルは現在、FS 注入点以外にも BridgeClient の拡張メソッド全般を検証している（下記参照）。
 */

// 【補足】このファイルの役割: `packages/acp-bridge/src/bridgeClient.ts` の `BridgeClient`
// （ACP = Agent Client Protocol の「クライアント側」実装。子プロセスのエージェントから届く
// 要求・通知をデーモン側で受ける）の単体テスト。対象は主に次のとおり:
//   - readTextFile / writeTextFile（BridgeFileSystem への委譲と FsError の ACP 往復）
//   - requestPermission（権限要求と pending interaction の分類）
//   - extMethod / extNotification（Live 音声、Goal/バックグラウンドターン、外部ツールガード、
//     サブセッション作成、スケジュールタスク、チャネル配信、アーティファクト取り込み、
//     mid-turn キューの drain、client MCP の逆方向チャネルなど Qwen 独自拡張）
//   - sessionUpdate（A2UI、トークン使用量、タイムスタンプ保存、モード昇格）
// 実際の生成元は `session-control-plane.ts` の `new BridgeClient(...)`。ここでは不要な依存を
// `undefined` や「呼ばれたら例外を投げる」スタブで埋め、検証したい引数だけ差し込む方式を取る。
// 【補足】コンストラクタ引数の位置（1 始まり）: 1 resolveEntry, 2 resolvePendingRestoreEvents,
// 3 mediator, 4 permissionTimeoutMs, 5 maxPendingPerSession, 6 fileSystem, 7 onModelPromoted,
// 8 onModePromoted, 9 clientMcpSender, 10 ownsSession, 11 onTokenUsage, 12 onCreateSubSession,
// 13 onGenerationEvent, 14 onWorkspaceGenerationEvent, 15 onChannelDelivery,
// 16 hasSessionSpawnInFlight, 17〜19 Live 系ハンドラ取得関数（screen context / task tool / speak）,
// 20 externalToolGuard, 21 onActiveWork, 22 onSessionCatalogChanged, 23 onAutomaticTurnEnded,
// 24 onCreateCurrentSessionScheduledTask, 25 onBackgroundTurnStart, 26 onGoalTurnStart,
// 27 onWorkflowAncestorTrust, 28 onLastUserPromptRecorded, 29 onResolveSubSessionWorkspace。
// テスト中の長い `undefined` の並びは、この位置を合わせるためのもの。
// 【補足】`as never` は TypeScript の型検査を黙らせるキャスト（never はあらゆる型に代入可能）。
// Java でいう無検査キャストに近く、テスト用の部分的なスタブを本物の型として渡すために使っている。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  ReadTextFileRequest,
  ReadTextFileResponse,
  RequestPermissionRequest,
  SessionNotification,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from '@agentclientprotocol/sdk';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  ClientMcpRegistrar,
  ToolNames,
  type ClientMcpFrame,
} from '@qwen-code/qwen-code-core';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  BridgeClient,
  type BridgeClientDeferredArtifactBatch,
  type BridgeClientSessionEntry,
} from './bridgeClient.js';
import {
  type LiveSpeakToUserHandler,
  MAX_SUB_SESSION_NAME_CHARS,
  MAX_SUB_SESSION_PROMPT_CHARS,
  type ExternalToolGuardHandler,
} from './bridgeOptions.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';
import type { BridgeFileSystem } from './bridgeFileSystem.js';
import type {
  BridgePendingInteraction,
  MidTurnQueueEntry,
  PendingPromptEntry,
} from './bridgeTypes.js';
import {
  MID_TURN_RECONCILIATION_RING_SIZE,
  TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD,
} from './bridgeTypes.js';
import type {
  ClientMcpMessageSender,
  CurrentSessionScheduledTaskCreateInfo,
  CurrentSessionScheduledTaskCreateResult,
} from './bridgeOptions.js';
import { CancelSentinelCollisionError } from './bridgeErrors.js';
import {
  CANCEL_VOTE_SENTINEL,
  MultiClientPermissionMediator,
} from './permissionMediator.js';
import { SessionArtifactStore } from './sessionArtifacts.js';
import {
  SESSION_ATTACHMENT_MAX_ITEM_BYTES,
  SessionAttachmentStore,
} from './sessionAttachments.js';

/**
 * Minimal-stub constructor for a `BridgeClient` whose only purpose is
 * to exercise `writeTextFile` / `readTextFile`. The 5 callback args
 * before `fileSystem` are filled with thrower-defaults so any test
 * that accidentally hits the permission path (instead of the fs path)
 * fails loudly instead of silently. F3 Commit 3 replaced the pre-F3
 * `registerPending` + `rollbackPending` callbacks with a single
 * `MultiClientPermissionMediator` reference; the test stub provides
 * a thrower-Mediator that fails any unexpected `request()` /
 * `vote()` / `forgetSession()` call.
 *
 * 日本語
 * `writeTextFile` / `readTextFile` を動かすことだけが目的の、最小スタブ版 `BridgeClient` を作る。
 * `fileSystem` より前の 5 個のコールバック引数には「呼ばれたら例外を投げる」既定値を入れてあり、
 * 誤って（fs 経路ではなく）権限経路に入ったテストは黙って通らず大きく失敗する。F3 Commit 3 で、
 * F3 以前の `registerPending` + `rollbackPending` コールバックは 1 つの
 * `MultiClientPermissionMediator` 参照に置き換えられた。テスト用スタブは、想定外の `request()` /
 * `vote()` / `forgetSession()` 呼び出しで失敗する「例外を投げる Mediator」を渡す。
 * 【補足】現在は fs 用途に加え、外部ツールガード（managedGuard: 位置 20）と現セッション向け
 * スケジュールタスク（currentSessionTask: 位置 24）の差し込みにも使われる。どちらかが渡されると
 * その `resolveEntry` / `ownsSession` が優先される（`??` は左辺が null/undefined のときだけ右辺を使う演算子）。
 * 【補足】`import('./bridgeOptions.js').BridgeOptions[...]` は型の位置で使う動的 import 型。
 * import 文を増やさずに別モジュールの型を参照できる。`NonNullable<T>` は T から null/undefined を除く。
 */
function makeClient(
  fileSystem?: BridgeFileSystem,
  managedGuard?: {
    resolveEntry: (sessionId?: string) => unknown;
    ownsSession?: (sessionId: string) => boolean;
    handler: ExternalToolGuardHandler;
  },
  currentSessionTask?: {
    resolveEntry: (sessionId?: string) => unknown;
    ownsSession?: (sessionId: string) => boolean;
    handler: NonNullable<
      import('./bridgeOptions.js').BridgeOptions['onCreateCurrentSessionScheduledTask']
    >;
  },
): BridgeClient {
  const noPermissionFlow = () => {
    throw new Error('test: permission flow should not run in fs-path tests');
  };
  // Wenshao review #4335 / 3272581569 — `BridgeClient.mediator` is
  // narrowed to `Pick<PermissionMediator, 'request'>`, so the
  // thrower stub only needs to provide `request`. Eliminates the
  // 5 unused-method placeholders the pre-narrowing version
  // required (policy/vote/forgetSession/peekSessionFor/pendingCount).
  //
  // 日本語
  // Wenshao レビュー #4335 / 3272581569 — `BridgeClient.mediator` は
  // `Pick<PermissionMediator, 'request'>` に絞り込まれているので、例外を投げるスタブは
  // `request` だけ用意すればよい。絞り込み前に必要だった 5 個の未使用メソッドの穴埋め
  // （policy/vote/forgetSession/peekSessionFor/pendingCount）が不要になった。
  // 【注意: 実装との差異】現在の型は `Pick<PermissionMediator, 'policy' | 'request' |
  // 'cancelForPrompt' | 'cancelWorkflowApproval'>`。ここでは `as never` で型検査を回避しているため
  // `request` だけでもコンパイルが通る。
  const throwerMediator = { request: noPermissionFlow } as never;
  return new BridgeClient(
    (managedGuard?.resolveEntry ??
      currentSessionTask?.resolveEntry ??
      noPermissionFlow) as never, // resolveEntry （セッションエントリの解決関数）
    noPermissionFlow as never, // resolvePendingRestoreEvents （復元中セッションの EventBus 解決関数）
    throwerMediator, // mediator (F3 Commit 3) （権限の調整役）
    0, // permissionTimeoutMs (disabled) （権限タイムアウト: 0 で無効）
    Infinity, // maxPendingPerSession (disabled) （セッションあたり保留上限: 無限で無効）
    fileSystem,
    undefined,
    undefined,
    undefined,
    managedGuard?.ownsSession ??
      currentSessionTask?.ownsSession ??
      (() => true),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => false,
    undefined,
    undefined,
    undefined,
    managedGuard?.handler,
    undefined,
    undefined,
    undefined,
    currentSessionTask?.handler,
  );
}

// 【補足】Live 音声機能の「ユーザーへ話す」ハンドラだけを差し込んだ BridgeClient を作る。
// handler は位置 19（getLiveSpeakToUserHandler）に「ハンドラを返す関数」として渡す。
// ownsSession（位置 10）で、このチャネル（接続）が所有するセッションを制御できる。
function makeLiveSpeakClient(
  handler: LiveSpeakToUserHandler,
  ownsSession: (sessionId: string) => boolean = () => true,
): BridgeClient {
  const noPermissionFlow = () => {
    throw new Error('test: permission flow should not run');
  };
  return new BridgeClient(
    (() => undefined) as never,
    (() => undefined) as never,
    { request: noPermissionFlow } as never,
    0,
    Infinity,
    undefined,
    undefined,
    undefined,
    undefined,
    ownsSession,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => handler,
  );
}

// 【補足】Live 機能の speak-to-user 拡張メソッド（SERVE_CONTROL_EXT_METHODS.liveSpeakToUser）を検証する。
// BridgeClient.handleLiveSpeakToUser() は、所有セッションからの要求だけをハンドラへ渡し、
// ハンドラが false を返したときだけ `accepted: false` を返す。
describe('BridgeClient — Live speak-to-user channel', () => {
  // 【補足】所有セッションからの要求はメッセージを一字一句そのままハンドラへ渡して accepted: true、
  // 所有していないセッションからの要求は JSON-RPC の invalidParams（-32602）で拒否されることを確認。
  // 他セッションの名義で音声を流させない（なりすまし防止）ために必要。
  it('routes exact speech only for a session owned by the connection', async () => {
    const handler = vi.fn(async () => undefined);
    const client = makeLiveSpeakClient(
      handler,
      (sessionId) => sessionId === 'live-session',
    );

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.liveSpeakToUser, {
        callerSessionId: 'live-session',
        message: '原样说出这句话。',
      }),
    ).resolves.toEqual({ accepted: true });
    expect(handler).toHaveBeenCalledWith({
      callerSessionId: 'live-session',
      message: '原样说出这句话。',
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.liveSpeakToUser, {
        callerSessionId: 'other-session',
        message: '不应发送',
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  // 【補足】ハンドラが false（通話が既に終わっていて届けられなかった）を返したら、
  // 「届いた」と偽らず accepted: false を返すことを確認。
  it('reports an ended voice call without claiming that speech was delivered', async () => {
    const client = makeLiveSpeakClient(
      vi.fn(async () => false),
      (sessionId) => sessionId === 'live-session',
    );
    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.liveSpeakToUser, {
        callerSessionId: 'live-session',
        message: '任务完成了。',
      }),
    ).resolves.toEqual({ accepted: false });
  });
});

// 【補足】子プロセス主導のターン（バックグラウンド通知ターン / Goal ターン）の開始・終了通知
// `_qwencode/start_turn` / `_qwencode/end_turn`（extNotification）の扱いを検証する。
// ここでの BridgeClient は位置 1〜5 だけ渡す最小構成で、entry.events.publish を vi.fn() で
// 置き換え、SSE に流れるはずのイベントを観察する。
describe('BridgeClient — background notification turn boundary', () => {
  // 【補足】source が background_notification の end_turn は、
  // `background_notification_turn_complete` イベントとして所有セッションへ発行されることを確認。
  it('publishes the child end-turn signal for the owned live session', async () => {
    const sessionId = 'session-background';
    const publish = vi.fn().mockReturnValue(true);
    const entry = { sessionId, events: { publish } };
    const noFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === sessionId ? entry : undefined)) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
    );

    await client.extNotification('_qwencode/end_turn', {
      sessionId,
      reason: 'end_turn',
      source: 'background_notification',
    });

    expect(publish).toHaveBeenCalledWith({
      type: 'background_notification_turn_complete',
      data: { sessionId, reason: 'end_turn' },
    });
  });

  // 【補足】Goal ターンの start_turn で entry.goalTurnActive が true になり（イベントは発行しない）、
  // 対応する end_turn で false に戻ることを確認。この状態は権限要求や mid-turn キューの判定に使われる。
  it('marks the session active for a goal-turn start signal', async () => {
    const sessionId = 'session-goal';
    const publish = vi.fn();
    const entry = { sessionId, events: { publish }, goalTurnActive: false };
    const noFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === sessionId ? entry : undefined)) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
    );

    await client.extNotification('_qwencode/start_turn', {
      sessionId,
      source: 'goal',
    });

    expect(entry.goalTurnActive).toBe(true);
    expect(publish).not.toHaveBeenCalled();

    await client.extNotification('_qwencode/end_turn', {
      sessionId,
      reason: 'end_turn',
      source: 'goal',
      promptId: 'session-goal########1',
    });

    expect(entry.goalTurnActive).toBe(false);
  });

  // 【補足】Goal ターンの end_turn は、通常のプロンプトと同じ `turn_complete` イベント
  // （promptId・stopReason 付き）として発行されることを確認。Goal ターンはプロンプト枠を持たないため、
  // クライアントがターン終了を知る唯一の手段になる。
  it('publishes a real turn_complete for a goal-turn end signal', async () => {
    const sessionId = 'session-goal';
    const publish = vi.fn().mockReturnValue(true);
    const entry = { sessionId, events: { publish } };
    const noFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === sessionId ? entry : undefined)) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
    );

    await client.extNotification('_qwencode/end_turn', {
      sessionId,
      reason: 'end_turn',
      source: 'goal',
      promptId: 'session-goal########3',
    });

    expect(publish).toHaveBeenCalledWith({
      type: 'turn_complete',
      promptId: 'session-goal########3',
      data: {
        sessionId,
        stopReason: 'end_turn',
        promptId: 'session-goal########3',
      },
    });
  });

  // 【補足】promptId の無い Goal 終了通知は turn_complete を発行しない（どのプロンプトの終了か
  // 特定できないため）ことを確認。
  it('drops a goal-turn end signal without a promptId', async () => {
    const sessionId = 'session-goal';
    const publish = vi.fn();
    const entry = { sessionId, events: { publish } };
    const noFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === sessionId ? entry : undefined)) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
    );

    await client.extNotification('_qwencode/end_turn', {
      sessionId,
      reason: 'end_turn',
      source: 'goal',
    });

    expect(publish).not.toHaveBeenCalled();
  });

  // 【補足】未知の source（'forged'）の通知と、このチャネルが所有しないセッション（'foreign'）宛ての
  // 通知は、どちらも何も発行せず捨てられることを確認。ownsSession は位置 10 に渡している。
  it('drops malformed or foreign end-turn signals', async () => {
    const publish = vi.fn();
    const entry = { sessionId: 'owned', events: { publish } };
    const noFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === 'owned' ? entry : undefined)) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      (id) => id === 'owned',
    );

    await client.extNotification('_qwencode/end_turn', {
      sessionId: 'owned',
      reason: 'end_turn',
      source: 'forged',
    });
    await client.extNotification('_qwencode/end_turn', {
      sessionId: 'foreign',
      reason: 'end_turn',
      source: 'background_notification',
    });

    expect(publish).not.toHaveBeenCalled();
  });
});

// 【補足】外部ツールガード（externalToolGuardPrepare 拡張メソッド）の検証。子プロセスはツール実行の
// 直前にこのメソッドを呼び、デーモンをホストするアプリ（ホスト）側のガードハンドラに可否を問い合わせる。
// BridgeClient.handleExternalToolGuardPrepare() は 1) 引数の厳密な型検証、2) セッション所有と
// アクティブなプロンプトの一致確認、3) ホストへの問い合わせ、4) 応答待ち中の状態変化の再確認（TOCTOU 対策）、
// 5) 応答の正規化、を行う。ここでは handler（ホスト側）を vi.fn で置き換えて、何が渡り何が拒否されるかを見る。
describe('BridgeClient — managed external tool guard', () => {
  // 【補足】ホストへ渡す effectiveCwd（実効作業ディレクトリ）は、子プロセスの申告ではなく
  // デーモンが保持するセッションエントリの値が使われることを確認。
  it('uses runtime-owned session/prompt identity before calling the host', async () => {
    const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
      allowed: true,
    });
    const entry: {
      sessionId: string;
      workspaceCwd: string;
      effectiveCwd: string;
      promptActive: boolean;
      activePromptId?: string;
    } = {
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      effectiveCwd: '/workspace/worktree',
      promptActive: true,
      activePromptId: 'prompt-1',
    };
    const client = makeClient(undefined, {
      resolveEntry: (sessionId) =>
        sessionId === entry.sessionId ? entry : undefined,
      handler,
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: { path: 'README.md' },
      }),
    ).resolves.toEqual({ allowed: true });
    expect(handler).toHaveBeenCalledWith({
      sessionId: 'session-1',
      promptId: 'prompt-1',
      toolCallId: 'call-1',
      toolName: 'write_file',
      arguments: { path: 'README.md' },
      effectiveCwd: '/workspace/worktree',
    });
  });

  // 【補足】`it.each([...])` は配列の各値でテストを繰り返すパラメータ化テスト（JUnit の
  // @ParameterizedTest に相当）。`%s` にはその値が埋め込まれる。
  // permissionChecked（権限確認済みの印）は true のときだけホストに転送され、false/未指定なら
  // フィールド自体を落とすことを確認。arguments 内の同名キーは別物として扱われ、昇格しない。
  it.each([true, false, undefined])(
    'forwards only a true top-level permissionChecked marker (%s)',
    async (permissionChecked) => {
      const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
        allowed: true,
      });
      const entry = {
        sessionId: 'session-1',
        effectiveCwd: '/workspace/worktree',
        promptActive: true,
        activePromptId: 'prompt-1',
      };
      const client = makeClient(undefined, {
        resolveEntry: () => entry,
        handler,
      });
      const args = { command: 'pwd', permissionChecked: true };

      await expect(
        client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
          sessionId: 'session-1',
          promptId: 'prompt-1',
          toolCallId: 'call-1',
          toolName: 'run_shell_command',
          arguments: args,
          ...(permissionChecked === undefined ? {} : { permissionChecked }),
        }),
      ).resolves.toEqual({ allowed: true });
      expect(handler).toHaveBeenCalledExactlyOnceWith({
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'run_shell_command',
        arguments: args,
        effectiveCwd: '/workspace/worktree',
        ...(permissionChecked === true ? { permissionChecked: true } : {}),
      });
    },
  );

  // 【補足】permissionChecked が boolean 以外（文字列・数値・null・オブジェクト）なら
  // 'Invalid external tool guard request' で拒否し、ホストには問い合わせないことを確認（`%j` は JSON 表記）。
  it.each(['true', 1, null, {}])(
    'rejects a non-boolean permissionChecked marker (%j)',
    async (permissionChecked) => {
      const handler = vi.fn<ExternalToolGuardHandler>();
      const client = makeClient(undefined, {
        resolveEntry: () => ({
          sessionId: 'session-1',
          promptActive: true,
          activePromptId: 'prompt-1',
        }),
        handler,
      });

      await expect(
        client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
          sessionId: 'session-1',
          promptId: 'prompt-1',
          toolCallId: 'call-1',
          toolName: 'run_shell_command',
          arguments: { command: 'pwd' },
          permissionChecked,
        }),
      ).rejects.toThrow('Invalid external tool guard request');
      expect(handler).not.toHaveBeenCalled();
    },
  );

  // 【補足】子プロセスが偽の effectiveCwd を送ってきても無視し、エントリの値を使うことを確認。
  // ガードのポリシー判定（どのディレクトリでの操作か）を子プロセスに偽装させないため。
  it('ignores a forged effective directory in the child payload', async () => {
    const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
      allowed: true,
    });
    const entry: {
      sessionId: string;
      workspaceCwd: string;
      effectiveCwd: string;
      promptActive: boolean;
      activePromptId?: string;
    } = {
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      effectiveCwd: '/workspace/worktree',
      promptActive: true,
      activePromptId: 'prompt-1',
    };
    const client = makeClient(undefined, {
      resolveEntry: (sessionId) =>
        sessionId === entry.sessionId ? entry : undefined,
      handler,
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: { path: 'README.md' },
        effectiveCwd: '/forged/effective',
      }),
    ).resolves.toEqual({ allowed: true });
    expect(handler).toHaveBeenCalledWith({
      sessionId: 'session-1',
      promptId: 'prompt-1',
      toolCallId: 'call-1',
      toolName: 'write_file',
      arguments: { path: 'README.md' },
      effectiveCwd: '/workspace/worktree',
    });
  });

  // 【補足】promptId を持たない要求（サブエージェントや cron ターンのシェル確認など）は、
  // アクティブなプロンプトが無くてもセッション所有だけで受け付け、promptId 無しでホストへ渡すことを確認。
  it('accepts a prompt-less shell check validated by session ownership', async () => {
    const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
      allowed: true,
    });
    const entry: {
      sessionId: string;
      workspaceCwd: string;
      effectiveCwd: string;
      promptActive: boolean;
      activePromptId?: string;
    } = {
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      effectiveCwd: '/workspace/worktree',
      promptActive: false,
    };
    const client = makeClient(undefined, {
      resolveEntry: (sessionId) =>
        sessionId === entry.sessionId ? entry : undefined,
      handler,
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
        sessionId: 'session-1',
        toolCallId: 'call-1',
        toolName: 'run_shell_command',
        arguments: { command: 'pwd' },
      }),
    ).resolves.toEqual({ allowed: true });
    expect(handler).toHaveBeenCalledWith({
      sessionId: 'session-1',
      toolCallId: 'call-1',
      toolName: 'run_shell_command',
      arguments: { command: 'pwd' },
      effectiveCwd: '/workspace/worktree',
    });
  });

  // 【補足】空文字の promptId は「未指定」とは区別され、不正な要求として拒否されることを確認。
  it('rejects an empty prompt id in a guard request', async () => {
    const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
      allowed: true,
    });
    const client = makeClient(undefined, {
      resolveEntry: () => ({
        sessionId: 'session-1',
        promptActive: true,
        activePromptId: 'prompt-1',
      }),
      handler,
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
        sessionId: 'session-1',
        promptId: '',
        toolCallId: 'call-1',
        toolName: 'run_shell_command',
        arguments: {},
      }),
    ).rejects.toThrow('Invalid external tool guard request');
    expect(handler).not.toHaveBeenCalled();
  });

  // 【補足】現在アクティブなプロンプトと異なる（古い）promptId の要求は、ホストに問い合わせる前に
  // 'not the active prompt' で拒否されることを確認。
  it('rejects a stale prompt without contacting the host', async () => {
    const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
      allowed: true,
    });
    const client = makeClient(undefined, {
      resolveEntry: () => ({
        sessionId: 'session-1',
        promptActive: true,
        activePromptId: 'prompt-current',
      }),
      handler,
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
        sessionId: 'session-1',
        promptId: 'prompt-stale',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: {},
      }),
    ).rejects.toThrow('not the active prompt');
    expect(handler).not.toHaveBeenCalled();
  });

  // 【補足】ホストの判定待ち（await 中）にプロンプトが止まった場合、後から返ってきた allow を
  // 採用せず 'no longer active' で拒否することを確認（TOCTOU: 確認時と使用時の状態ずれへの対策）。
  // 手順: 1) release を外から呼べる Promise でホスト応答を保留、2) handler が呼ばれるまで vi.waitFor で待つ、
  // 3) エントリのプロンプトを非アクティブにする、4) release() で応答を返させる、5) 拒否を確認。
  // `let release!: ...` の `!` は「後で必ず代入される」と TS に伝える明確な代入アサーション。
  it('discards an allow when the prompt stops while the provider is pending', async () => {
    let release!: () => void;
    const providerPending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = vi.fn<ExternalToolGuardHandler>(async () => {
      await providerPending;
      return { allowed: true };
    });
    const entry: {
      sessionId: string;
      promptActive: boolean;
      activePromptId?: string;
    } = {
      sessionId: 'session-1',
      promptActive: true,
      activePromptId: 'prompt-1',
    };
    const client = makeClient(undefined, {
      resolveEntry: (sessionId) =>
        sessionId === entry.sessionId ? entry : undefined,
      handler,
    });

    const pending = client.extMethod(
      SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare,
      {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: {},
      },
    );
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    entry.promptActive = false;
    delete entry.activePromptId;
    release();

    await expect(pending).rejects.toThrow('no longer active');
  });

  // 【補足】未知の拡張メソッドは、同じ形の引数でもガードハンドラに流れず、JSON-RPC の
  // methodNotFound（-32601）になることを確認。
  it('does not route unrelated extension methods through the tool guard handler', async () => {
    const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
      allowed: true,
    });
    const client = makeClient(undefined, {
      resolveEntry: () => ({
        sessionId: 'session-1',
        promptActive: true,
        activePromptId: 'prompt-1',
      }),
      handler,
    });

    const err = await client
      .extMethod('qwen/control/unrelated-method', {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: {},
      })
      .catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(RequestError);
    expect((err as RequestError).code).toBe(-32601);
    expect(handler).not.toHaveBeenCalled();
  });

  // 【補足】このチャネルが所有しないセッションからの要求は 'not owned' で拒否されることを確認。
  it('rejects a session not owned by this channel', async () => {
    const handler = vi.fn<ExternalToolGuardHandler>().mockResolvedValue({
      allowed: true,
    });
    const client = makeClient(undefined, {
      resolveEntry: () => ({
        sessionId: 'session-foreign',
        promptActive: true,
        activePromptId: 'prompt-1',
      }),
      ownsSession: () => false,
      handler,
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
        sessionId: 'session-foreign',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: {},
      }),
    ).rejects.toThrow('not owned');
    expect(handler).not.toHaveBeenCalled();
  });

  // 【補足】ホストの応答が不正な形（allowed が boolean でない、allow なのに reason がある、
  // reason に改行や U+2028（行区切り文字）を含む、余分なキーがある）の場合、許可扱いにせず
  // 'invalid result' で失敗させる（fail closed: 迷ったら拒否側に倒す）ことを確認。`%#` はケース番号。
  it.each([
    { allowed: 'yes' },
    { allowed: true, reason: 'not valid for allow' },
    { allowed: false, reason: 'line one\nline two' },
    { allowed: false, reason: 'line one\u2028line two' },
    { allowed: false, extra: true },
  ])('fails closed for malformed host result %#', async (result) => {
    const handler = vi
      .fn<ExternalToolGuardHandler>()
      .mockResolvedValue(result as never);
    const entry = {
      sessionId: 'session-1',
      promptActive: true,
      activePromptId: 'prompt-1',
    };
    const client = makeClient(undefined, {
      resolveEntry: () => entry,
      handler,
    });

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare, {
        sessionId: 'session-1',
        promptId: 'prompt-1',
        toolCallId: 'call-1',
        toolName: 'write_file',
        arguments: {},
      }),
    ).rejects.toThrow('invalid result');
  });
});

// 【補足】Mod（拡張プラグイン）のログ行通知 `qwen/notify/session/mod-log` の検証。
// 正しい形式かつ所有セッションの通知だけが `mod_log` イベントとしてセッションのストリームへ流れる。
// ローカル関数 client(owns) は、ownsSession の戻り値を固定した BridgeClient と publish モックを返す。
describe('BridgeClient — Mod log lines', () => {
  const noPermissionFlow = () => {
    throw new Error('test: permission flow should not run');
  };
  const client = (owns: boolean) => {
    const publish = vi.fn().mockReturnValue(true);
    const entry = { sessionId: 'session-1', events: { publish } };
    return {
      publish,
      client: new BridgeClient(
        ((id: string) => (id === 'session-1' ? entry : undefined)) as never,
        (() => undefined) as never,
        { request: noPermissionFlow } as never,
        0,
        Infinity,
        undefined,
        undefined,
        undefined,
        undefined,
        () => owns,
      ),
    };
  };

  // 【補足】sessionId・plugin・text が揃った通知が mod_log イベントとして 1 回発行されることを確認。
  it("forwards a Mod's log line to the session's stream", async () => {
    const { client: bridge, publish } = client(true);
    await bridge.extNotification('qwen/notify/session/mod-log', {
      sessionId: 'session-1',
      plugin: 'zh-display',
      text: 'translated 3 blocks',
    });
    expect(publish).toHaveBeenCalledOnce();
    expect(publish.mock.calls[0][0]).toMatchObject({
      type: 'mod_log',
      data: {
        sessionId: 'session-1',
        plugin: 'zh-display',
        text: 'translated 3 blocks',
      },
    });
  });

  // 【補足】text の欠けた不正な通知と、所有しないセッション宛ての通知はどちらも捨てられることを確認。
  it('drops a malformed line and one for a session it does not own', async () => {
    const owned = client(true);
    await owned.client.extNotification('qwen/notify/session/mod-log', {
      sessionId: 'session-1',
      plugin: 'zh-display',
    });
    expect(owned.publish).not.toHaveBeenCalled();
    const foreign = client(false);
    await foreign.client.extNotification('qwen/notify/session/mod-log', {
      sessionId: 'session-1',
      plugin: 'zh-display',
      text: 'hi',
    });
    expect(foreign.publish).not.toHaveBeenCalled();
  });
});

// 【補足】セッション記録（JSONL 書き込み）の失敗通知 `qwen/notify/session/recording-degraded` の検証。
// エントリに recordingDegraded を立てて `session_recording_degraded` を配信するが、
// 所有権やチャネル間の分離を守る必要がある。
describe('BridgeClient — recording degradation ownership', () => {
  // 【補足】記録劣化はセッション単位の出来事なので、実行中のプロンプトがあっても promptId を付けない
  // （特定プロンプトの出来事として扱わない）こと、ただし発信元クライアント ID は付くことを確認。
  it('keeps session-level recording degradation prompt-neutral', async () => {
    const sessionId = 'session-with-active-prompt';
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId,
      events: { publish },
      recordingDegraded: false,
      activePromptId: 'prompt-active',
      activePromptOriginatorClientId: 'client-1',
    };
    const noPermissionFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === sessionId ? entry : undefined)) as never,
      (() => undefined) as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );

    await client.extNotification('qwen/notify/session/recording-degraded', {
      v: 1,
      sessionId,
      reason: 'write_failed',
    });

    expect(entry.recordingDegraded).toBe(true);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({
      type: 'session_recording_degraded',
      originatorClientId: 'client-1',
    });
    expect(publish.mock.calls[0][0]).not.toHaveProperty('promptId');
  });

  // 【補足】セッションが既に別の（新しい）チャネルに移っている場合、古いチャネルから届いた通知で
  // そのセッションの状態を書き換えない（ownsSession が false なら捨てる）ことを確認。
  it('drops a stale channel notification for another channel session', async () => {
    const sessionId = 'session-owned-by-new-channel';
    const publish = vi.fn();
    const foreignEntry = {
      sessionId,
      events: { publish },
      recordingDegraded: false,
    };
    const noPermissionFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === sessionId ? foreignEntry : undefined)) as never,
      (() => undefined) as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      () => false,
    );

    await client.extNotification('qwen/notify/session/recording-degraded', {
      v: 1,
      sessionId,
      reason: 'write_failed',
    });

    expect(foreignEntry.recordingDegraded).toBe(false);
    expect(publish).not.toHaveBeenCalled();
  });

  // 【補足】エントリ未登録のセッション宛ての通知は「早期イベント」としてクライアントごとにバッファされ、
  // 後で drainEarlyEvents() で流し込まれる。古いクライアントに溜まった通知が、別インスタンス（新チャネル）の
  // drainEarlyEvents() に漏れないことを確認。
  it('keeps early recording buffers isolated between channel clients', async () => {
    const sessionId = 'future-session-on-new-channel';
    const noPermissionFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const staleClient = new BridgeClient(
      (() => undefined) as never,
      (() => undefined) as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    await staleClient.extNotification(
      'qwen/notify/session/recording-degraded',
      { v: 1, sessionId, reason: 'write_failed' },
    );

    const freshClient = makeClient();
    const publish = vi.fn();
    const freshEntry = {
      sessionId,
      events: { publish },
      recordingDegraded: false,
    };
    freshClient.drainEarlyEvents(sessionId, freshEntry as never);

    expect(freshEntry.recordingDegraded).toBe(false);
    expect(publish).not.toHaveBeenCalled();
  });
});

// 【補足】ファイル冒頭の JSDoc で説明した BridgeFileSystem 注入点のテスト群。
// BridgeClient.writeTextFile / readTextFile は ACP の fs/write_text_file・fs/read_text_file 要求
// （エージェントがファイルを読み書きしたいとき）を受ける。fileSystem（位置 6）が注入されていれば
// それに委譲し、無ければ bridgeClient.ts 内のインライン実装で実ディスクを読み書きする。
describe('BridgeClient — BridgeFileSystem injection seam (F1 step 5)', () => {
  describe('writeTextFile', () => {
    // 【補足】注入した writeText が要求オブジェクトそのままで 1 回だけ呼ばれ、その戻り値が返り、
    // readText は呼ばれないことを確認。
    it('delegates to the injected fileSystem.writeText, bypassing the inline fs proxy', async () => {
      const writeText = vi
        .fn<(p: WriteTextFileRequest) => Promise<WriteTextFileResponse>>()
        .mockResolvedValue({});
      const readText =
        vi.fn<(p: ReadTextFileRequest) => Promise<ReadTextFileResponse>>();
      const fakeFs: BridgeFileSystem = { writeText, readText };

      const client = makeClient(fakeFs);
      const params: WriteTextFileRequest = {
        path: '/this/path/never/touches/disk',
        content: 'injected-content',
        sessionId: 'sess:test',
      };

      const response = await client.writeTextFile(params);

      expect(response).toEqual({});
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(params);
      expect(readText).not.toHaveBeenCalled();
    });

    // 【補足】存在しないディレクトリ配下のパスでも、委譲時は realpath 等の実ディスク操作をしないので
    // 失敗せずモックが呼ばれることを確認。
    it('does NOT touch real fs when delegating — the mock is invoked without any disk touch', async () => {
      const writeText = vi
        .fn<(p: WriteTextFileRequest) => Promise<WriteTextFileResponse>>()
        .mockResolvedValue({});
      const fakeFs: BridgeFileSystem = {
        writeText,
        readText: vi.fn(),
      };
      const client = makeClient(fakeFs);

      // A path no real disk would ever resolve to. Delegation skips
      // realpath / writeFile entirely, so the call succeeds purely
      // on the mock's resolve. Cross-platform-safe (avoiding `/proc/`
      // because macOS / Windows would treat that path differently
      // than Linux — the inline proxy's dangling-symlink fallback
      // would write through there on macOS).
      //
      // 日本語
      // 実在するディスクでは決して解決されないパス。委譲時は realpath / writeFile を丸ごと飛ばすので、
      // 呼び出しはモックの resolve だけで成功する。クロスプラットフォームで安全にするため `/proc/` は
      // 避けている（macOS / Windows は Linux とそのパスの扱いが異なり、macOS ではインライン実装の
      // ぶら下がりシンボリックリンク（dangling symlink）向けフォールバックがそこへ書き込んでしまう）。
      await client.writeTextFile({
        path: '/this/dir/never/exists/file.txt',
        content: '',
        sessionId: 'sess:test',
      });

      expect(writeText).toHaveBeenCalled();
    });
  });

  describe('readTextFile', () => {
    // 【補足】読み込み側も同様に、注入した readText に要求がそのまま渡り、その戻り値が返ることを確認。
    it('delegates to the injected fileSystem.readText, bypassing the inline fs proxy', async () => {
      const writeText =
        vi.fn<(p: WriteTextFileRequest) => Promise<WriteTextFileResponse>>();
      const readText = vi
        .fn<(p: ReadTextFileRequest) => Promise<ReadTextFileResponse>>()
        .mockResolvedValue({ content: 'injected-content' });
      const fakeFs: BridgeFileSystem = { writeText, readText };

      const client = makeClient(fakeFs);
      const params: ReadTextFileRequest = {
        path: '/this/path/never/touches/disk',
        sessionId: 'sess:test',
      };

      const response = await client.readTextFile(params);

      expect(response).toEqual({ content: 'injected-content' });
      expect(readText).toHaveBeenCalledTimes(1);
      expect(readText).toHaveBeenCalledWith(params);
      expect(writeText).not.toHaveBeenCalled();
    });

    // 【補足】アダプタが投げた例外が握りつぶされず、そのまま呼び出し元（ACP 応答）へ伝わることを確認。
    it('propagates fileSystem.readText errors to the caller', async () => {
      const readText = vi.fn(async (): Promise<ReadTextFileResponse> => {
        throw new Error('adapter-rejected');
      });
      const client = makeClient({ writeText: vi.fn(), readText });

      await expect(
        client.readTextFile({ path: '/x', sessionId: 'sess:test' }),
      ).rejects.toThrow('adapter-rejected');
    });
  });

  describe('FsError preservation over ACP wire (#4175 F4 prereq, Codex #4360 round 2)', () => {
    // The fix scope: when `BridgeFileSystem.writeText` /
    // `BridgeFileSystem.readText` throw a structured `FsError`, the
    // BridgeClient must rethrow as ACP `RequestError` with `data.
    // errorKind` / `data.hint` / `data.status` preserved. Pre-fix
    // the ACP SDK serialized only `error.message` so SDK consumers
    // lost the discriminator and had to regex-match the message.
    //
    // FsError lives in `cli/src/serve/fs/errors.ts` — acp-bridge can't
    // import it (cross-package dep inversion), so we synthesize the
    // shape directly here. The duck typing in
    // `preserveFsErrorOverAcp` keys on `err.name === 'FsError'` +
    // `typeof err.kind === 'string'`.
    //
    // 日本語
    // 修正の範囲: `BridgeFileSystem.writeText` / `BridgeFileSystem.readText` が構造化された
    // `FsError` を投げたとき、BridgeClient は `data.errorKind` / `data.hint` / `data.status` を保持した
    // ACP の `RequestError` として投げ直さなければならない。修正前は ACP SDK が `error.message` だけを
    // シリアライズしていたため、SDK の利用者は判別子（discriminator）を失い、メッセージを正規表現で
    // 照合するしかなかった。
    //
    // FsError は `cli/src/serve/fs/errors.ts` にあり、acp-bridge からは import できない
    // （パッケージ間の依存方向が逆転するため）。そこでここでは同じ形のオブジェクトを直接組み立てる。
    // `preserveFsErrorOverAcp` のダックタイピングは `err.name === 'FsError'` と
    // `typeof err.kind === 'string'` を判定キーにしている。
    // 【補足】ダックタイピング＝クラスの継承関係（instanceof）ではなく、プロパティの形で型を判定する方式。
    // Java のように型名で判定できないパッケージ境界を越えるために使われている。

    // 【補足】FsError と同じ形（name='FsError'、kind、任意の hint/status）の Error を作るテスト用ヘルパー。
    // `as unknown as {...}` は二段キャストで、Error 型に存在しないプロパティを後付けするために使う。
    function makeFsError(
      kind: string,
      message: string,
      extras: { hint?: string; status?: number } = {},
    ): Error {
      const err = new Error(message);
      err.name = 'FsError';
      (err as unknown as { kind: string }).kind = kind;
      if (extras.hint !== undefined) {
        (err as unknown as { hint: string }).hint = extras.hint;
      }
      if (extras.status !== undefined) {
        (err as unknown as { status: number }).status = extras.status;
      }
      return err;
    }

    // 【補足】書き込み側で FsError（信頼されていないワークスペース, 403）が投げられた場合、
    // RequestError（-32603）に包み直され、data に errorKind・status・hint が載ることを確認。
    it('writeTextFile rethrows FsError as ACP RequestError with errorKind in data', async () => {
      const writeText = vi.fn(async (): Promise<WriteTextFileResponse> => {
        throw makeFsError(
          'untrusted_workspace',
          'workspace is not trusted; write operations are forbidden',
          {
            status: 403,
            hint: 'enable trust via createWorkspaceFileSystemFactory',
          },
        );
      });
      const client = makeClient({ writeText, readText: vi.fn() });

      const err = (await client
        .writeTextFile({
          path: '/x',
          content: 'y',
          sessionId: 'sess:test',
        })
        .catch((e) => e)) as Error & { code?: number; data?: unknown };

      // Reshaped as JSON-RPC RequestError (-32603 = internal error)
      // with structured data field.
      // 構造化された data フィールドを持つ JSON-RPC の RequestError（-32603 = 内部エラー）に作り直されている。
      expect(err.name).toBe('RequestError');
      expect(err.code).toBe(-32603);
      expect(err.message).toContain('not trusted');
      expect(err.data).toMatchObject({
        errorKind: 'untrusted_workspace',
        status: 403,
        hint: expect.any(String),
      });
    });

    // 【補足】読み込み側でも FsError（シンボリックリンクがワークスペース外を指す）の kind・status が
    // 保持され、hint が無い場合は data に hint キーを付けないことを確認。
    it('readTextFile rethrows FsError preserving symlink_escape kind', async () => {
      const readText = vi.fn(async (): Promise<ReadTextFileResponse> => {
        throw makeFsError(
          'symlink_escape',
          'symlink resolves outside workspace',
          { status: 400 },
        );
      });
      const client = makeClient({ writeText: vi.fn(), readText });

      const err = (await client
        .readTextFile({ path: '/x', sessionId: 'sess:test' })
        .catch((e) => e)) as Error & { code?: number; data?: unknown };

      expect(err.name).toBe('RequestError');
      expect(err.code).toBe(-32603);
      expect(err.data).toMatchObject({
        errorKind: 'symlink_escape',
        status: 400,
      });
      // No `hint` field on this FsError → not stamped (spread guard).
      // この FsError には `hint` が無い → data にも付かない（条件付きスプレッドによるガード）。
      expect((err.data as { hint?: unknown }).hint).toBeUndefined();
    });

    // 【補足】kind が parse_error（引数の形式エラー）の FsError だけは、内部エラーではなく
    // invalidParams（-32602）に対応付けられることを確認。呼び出し側の誤りだと区別できるようにするため。
    it('readTextFile maps parse_error FsError to invalid params', async () => {
      const readText = vi.fn(async (): Promise<ReadTextFileResponse> => {
        throw makeFsError(
          'parse_error',
          'limit must be a positive integer, got 1.5',
          { status: 400 },
        );
      });
      const client = makeClient({ writeText: vi.fn(), readText });

      const err = (await client
        .readTextFile({ path: '/x', sessionId: 'sess:test', limit: 1.5 })
        .catch((e) => e)) as Error & { code?: number; data?: unknown };

      expect(err.name).toBe('RequestError');
      expect(err.code).toBe(-32602);
      expect(err.data).toMatchObject({
        errorKind: 'parse_error',
        status: 400,
      });
    });

    it('passes non-FsError errors through unchanged (no RequestError wrap)', async () => {
      // Plain Error → bridgeClient must NOT wrap it. Only structured
      // FsError gets the reshape. ACP's default serialization is
      // adequate for unstructured errors.
      // 素の Error → bridgeClient はそれを包んではならない。作り直すのは構造化された FsError だけ。
      // 構造化されていないエラーには ACP 既定のシリアライズで十分。
      const writeText = vi.fn(async (): Promise<WriteTextFileResponse> => {
        throw new Error('boring generic failure');
      });
      const client = makeClient({ writeText, readText: vi.fn() });

      const err = (await client
        .writeTextFile({
          path: '/x',
          content: 'y',
          sessionId: 'sess:test',
        })
        .catch((e) => e)) as Error & { code?: number; data?: unknown };

      // Original Error preserved — no JSON-RPC code stamped.
      // 元の Error がそのまま保たれ、JSON-RPC のコードは付与されない。
      expect(err.name).toBe('Error');
      expect(err.message).toBe('boring generic failure');
      expect(err.code).toBeUndefined();
      expect(err.data).toBeUndefined();
    });

    it('readTextFile passes non-FsError errors through unchanged (wenshao #4360 review)', async () => {
      // Symmetric guard for the read-side `preserveFsErrorOverAcp`
      // call. The write- and read-side catch blocks are independent
      // try/catch wrappers in `bridgeClient.ts`; if a future refactor
      // diverges them (e.g. adds Error-wrapping to one but not the
      // other), this test catches the read-side regression.
      // 読み込み側の `preserveFsErrorOverAcp` 呼び出しに対する対称のガード。書き込み側と読み込み側の
      // catch ブロックは `bridgeClient.ts` 内で独立した try/catch になっている。将来のリファクタリングで
      // 両者が食い違った（例: 片方だけ Error を包むようになった）場合、このテストが読み込み側の退行を検出する。
      const readText = vi.fn(async (): Promise<ReadTextFileResponse> => {
        throw new Error('generic read failure');
      });
      const client = makeClient({ writeText: vi.fn(), readText });

      const err = (await client
        .readTextFile({ path: '/x', sessionId: 'sess:test' })
        .catch((e) => e)) as Error & { code?: number; data?: unknown };

      expect(err.name).toBe('Error');
      expect(err.message).toBe('generic read failure');
      expect(err.code).toBeUndefined();
      expect(err.data).toBeUndefined();
    });

    // 【補足】FsError に hint（対処のヒント）があれば data.hint にそのまま載ることを確認。
    it('preserves hint field when present on the FsError', async () => {
      const writeText = vi.fn(async (): Promise<WriteTextFileResponse> => {
        throw makeFsError(
          'file_too_large',
          'file of 6 MiB exceeds write cap of 5 MiB',
          { hint: 'split large writes into bounded chunks', status: 413 },
        );
      });
      const client = makeClient({ writeText, readText: vi.fn() });

      const err = (await client
        .writeTextFile({
          path: '/x',
          content: 'y',
          sessionId: 'sess:test',
        })
        .catch((e) => e)) as Error & { code?: number; data?: unknown };

      expect((err.data as { hint?: string }).hint).toBe(
        'split large writes into bounded chunks',
      );
      expect((err.data as { errorKind?: string }).errorKind).toBe(
        'file_too_large',
      );
    });

    it('does not wrap an error that LOOKS like FsError but has wrong name', async () => {
      // Defensive: an unrelated error class with a `kind` field but
      // a different `name` should fall through to the unstructured
      // path. Prevents accidental wrapping of e.g. permission errors
      // that happen to carry a `kind` discriminator.
      // 防御的なテスト: `kind` フィールドを持っていても `name` が異なる無関係なエラークラスは、構造化されて
      // いない経路に落ちるべき。たまたま `kind` 判別子を持つ権限エラーなどを誤って包むのを防ぐ。
      const writeText = vi.fn(async (): Promise<WriteTextFileResponse> => {
        const err = new Error('looks-similar');
        err.name = 'PermissionForbiddenError';
        (err as unknown as { kind: string }).kind =
          'designated_originator_mismatch';
        throw err;
      });
      const client = makeClient({ writeText, readText: vi.fn() });

      const err = (await client
        .writeTextFile({
          path: '/x',
          content: 'y',
          sessionId: 'sess:test',
        })
        .catch((e) => e)) as Error & { code?: number };

      expect(err.name).toBe('PermissionForbiddenError');
      expect(err.code).toBeUndefined();
    });
  });

  // 【補足】fileSystem 未指定時のインライン実装が実ディスクを読み書きできることの回帰防止。
  // beforeEach で OS の一時ディレクトリ配下に専用ディレクトリを作り、afterEach で丸ごと削除する。
  describe('inline fallback when fileSystem is omitted (regression guard)', () => {
    let tmpDir: string;
    beforeEach(async () => {
      tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bridgeclient-test-'));
    });
    afterEach(async () => {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    // 【補足】書き込んだ内容が実ファイルに存在することを確認。
    it('writeTextFile actually writes to disk through the inline proxy', async () => {
      const client = makeClient(/* no fileSystem （fileSystem を渡さない） */);
      const target = path.join(tmpDir, 'inline.txt');

      await client.writeTextFile({
        path: target,
        content: 'inline-content',
        sessionId: 'sess:test',
      });

      const onDisk = await fsp.readFile(target, 'utf8');
      expect(onDisk).toBe('inline-content');
    });

    // 【補足】事前に書いた実ファイルの内容が読み出せることを確認。
    it('readTextFile actually reads from disk through the inline proxy', async () => {
      const client = makeClient(/* no fileSystem （fileSystem を渡さない） */);
      const target = path.join(tmpDir, 'src.txt');
      await fsp.writeFile(target, 'on-disk-content', 'utf8');

      const response = await client.readTextFile({
        path: target,
        sessionId: 'sess:test',
      });

      expect(response.content).toBe('on-disk-content');
    });

    // 【補足】limit（読む行数）が 1.5 のような小数なら、行の切り出しを行う前に RequestError で
    // 拒否することを確認。黙って切り捨て・切り上げすると想定外の範囲を返してしまうため。
    it('readTextFile rejects fractional positive limits before slicing inline content', async () => {
      const client = makeClient(/* no fileSystem （fileSystem を渡さない） */);
      const target = path.join(tmpDir, 'lines.txt');
      await fsp.writeFile(target, 'a\nb\nc\n', 'utf8');

      const err = await client
        .readTextFile({
          path: target,
          sessionId: 'sess:test',
          line: 1,
          limit: 1.5,
        })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(RequestError);
      expect((err as Error).message).toContain(
        '`limit` must be a positive integer, got 1.5',
      );
    });

    // 【補足】開始行 line が小数の場合も同様に拒否することを確認。
    it('readTextFile rejects fractional positive lines before slicing inline content', async () => {
      const client = makeClient(/* no fileSystem （fileSystem を渡さない） */);
      const target = path.join(tmpDir, 'lines.txt');
      await fsp.writeFile(target, 'a\nb\nc\n', 'utf8');

      const err = await client
        .readTextFile({
          path: target,
          sessionId: 'sess:test',
          line: 1.5,
          limit: 1,
        })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(RequestError);
      expect((err as Error).message).toContain(
        '`line` must be a positive integer, got 1.5',
      );
    });
  });
});

// 【補足】A2UI（エージェントが生成する UI 記述。surface 単位で画面部品を作成・更新するコマンド列）の
// 取り込みを検証する。ツール結果テキストの先頭に A2UI の JSON 配列が埋め込まれている場合、
// BridgeClient.sessionUpdate() はそれを抽出してサーフェスごとの `a2ui` 更新フレームとして発行し、
// 元のフレームからは JSON 部分を取り除いた（sanitized）テキストだけを残して発行する。
describe('BridgeClient — A2UI session update publishing', () => {
  // 【補足】s1 向け 2 コマンドと s2 向け 1 コマンドがそれぞれ別フレームになり、どちらも promptId・
  // originatorClientId・callId を引き継ぐこと、最後に発行される元フレームは 'rendered fallback' だけを
  // 含み createSurface 等の生 JSON を含まないことを確認。
  it('publishes per-surface a2ui frames before the sanitized original frame', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const fakeEntry = {
      sessionId: 'sess:a2ui',
      activePromptId: 'prompt-a2ui',
      activePromptOriginatorClientId: 'client-1',
      events: { publish },
    };
    const noPermissionFlow = () => {
      throw new Error('test: permission flow should not run');
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === 'sess:a2ui' ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const rawText =
      '[{"version":"v0.9","createSurface":{"surfaceId":"s1","components":[]}},' +
      '{"version":"v0.9","updateComponents":{"surfaceId":"s1","components":[]}},' +
      '{"version":"v0.9","updateDataModel":{"surfaceId":"s2","path":"/","value":1}}]\n' +
      'rendered fallback';

    await client.sessionUpdate({
      sessionId: 'sess:a2ui',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        _meta: { serverId: 'a2ui-ui', toolName: 'present_choices' },
        content: [
          { type: 'content', content: { type: 'text', text: rawText } },
        ],
        rawOutput: rawText,
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    type PublishedFrame = {
      type: string;
      promptId?: string;
      originatorClientId?: string;
      data: {
        sessionId: string;
        update: {
          sessionUpdate: string;
          a2ui?: {
            surfaceId: string;
            callId?: string;
            commands: unknown[];
          };
          content?: Array<{ content: { text: string } }>;
          rawOutput?: string;
          _meta?: { source?: string };
        };
      };
    };
    const published = publish.mock.calls.map(
      ([frame]) => frame as PublishedFrame,
    );

    expect(published).toHaveLength(3);
    expect(published[0]).toMatchObject({
      type: 'session_update',
      promptId: 'prompt-a2ui',
      originatorClientId: 'client-1',
      data: {
        sessionId: 'sess:a2ui',
        update: {
          sessionUpdate: 'a2ui',
          a2ui: {
            surfaceId: 's1',
            callId: 'call-1',
          },
          _meta: { source: 'a2ui-bridge' },
        },
      },
    });
    expect(published[0].data.update.a2ui?.commands).toHaveLength(2);
    expect(published[1].data.update.a2ui).toMatchObject({
      surfaceId: 's2',
      callId: 'call-1',
    });
    expect(published[1].data.update.a2ui?.commands).toHaveLength(1);
    expect(published[2].originatorClientId).toBe('client-1');
    expect(published[2].promptId).toBe('prompt-a2ui');
    expect(published[2].data.update.content?.[0].content.text).toBe(
      'rendered fallback',
    );
    expect(published[2].data.update.rawOutput).toBe('rendered fallback');
    expect(JSON.stringify(published[2].data.update)).not.toContain(
      'createSurface',
    );
  });
});

// 【補足】子プロセス内で承認モード（approval mode: plan / auto-edit / yolo など）が変わったときの通知
// `qwen/notify/session/mode-update` の検証。onModePromoted コールバック（位置 8）が無くても、
// `approval_mode_changed` イベントはセッションのストリームへ発行される必要がある。
describe('BridgeClient — mode promotion fallback', () => {
  // 【補足】plan / auto-edit それぞれで、previous='default'・next=新モード・persisted=false の
  // approval_mode_changed が発行されること、planExecutionMode（plan 承認後の実行モード）は plan の
  // ときだけ付くことを確認。mediator にはここでは本物に近い形（policy 等）を vi.fn で渡している。
  it.each(['plan', 'auto-edit'])(
    'publishes %s policy metadata without an onModePromoted callback',
    async (currentModeId) => {
      const publish = vi.fn();
      const entry = { sessionId: 'sess:mode', events: { publish } };
      const client = new BridgeClient(
        (() => entry) as never,
        vi.fn(),
        {
          request: vi.fn(),
          cancelForPrompt: vi.fn(),
          cancelWorkflowApproval: vi.fn(),
          policy: 'first-responder',
        },
        0,
        Infinity,
      );

      await client.extNotification('qwen/notify/session/mode-update', {
        v: 1,
        sessionId: entry.sessionId,
        currentModeId,
        planExecutionMode: 'yolo',
      });

      const promoted = publish.mock.calls.find(
        ([event]) => event.type === 'approval_mode_changed',
      )?.[0];
      expect(promoted).toMatchObject({
        data: {
          sessionId: entry.sessionId,
          previous: 'default',
          next: currentModeId,
          persisted: false,
        },
      });
      if (currentModeId === 'plan') {
        expect(promoted.data.planExecutionMode).toBe('yolo');
      } else {
        expect(promoted.data).not.toHaveProperty('planExecutionMode');
      }
    },
  );
});

// 【補足】sessionUpdate のタイムスタンプ保存の検証。履歴リプレイ（過去の会話の再送）の更新は
// `update._meta.timestamp` に元の時刻を持つので、それをイベント外枠（envelope）の
// `_meta.serverTimestamp` に持ち上げ、EventBus（eventBus.ts）が発行時刻で上書きしないようにする。
describe('BridgeClient — original timestamp preservation', () => {
  const noPermissionFlow = () => {
    throw new Error('test: permission flow should not run');
  };

  function makeClientFor(sessionId: string, publish: ReturnType<typeof vi.fn>) {
    const fakeEntry = { sessionId, events: { publish } };
    return new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
  }

  // 【補足】リプレイ更新の元の時刻が envelope の serverTimestamp にそのまま入ることを確認。
  it('lifts a replayed update._meta.timestamp to the envelope serverTimestamp', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const client = makeClientFor('sess:replay', publish);
    // A previous-day epoch — must survive to the envelope so EventBus does not
    // overwrite it with publish-time Date.now().
    // 前日のエポック時刻（ミリ秒）。EventBus が発行時の Date.now() で上書きしないよう、
    // envelope まで生き残らなければならない。（`1_700_000_000_000` の `_` は数値の桁区切り）
    const original = 1_700_000_000_000;

    await client.sessionUpdate({
      sessionId: 'sess:replay',
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'hi' },
        _meta: { timestamp: original },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(publish).toHaveBeenCalledTimes(1);
    const frame = publish.mock.calls[0][0] as {
      _meta?: { serverTimestamp?: number };
    };
    expect(frame._meta?.serverTimestamp).toBe(original);
  });

  // 【補足】タイムスタンプを持たないライブ更新では envelope に _meta を付けないことを確認。
  it('passes no envelope _meta for live updates without a timestamp', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const client = makeClientFor('sess:live', publish);

    await client.sessionUpdate({
      sessionId: 'sess:live',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'yo' },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(publish).toHaveBeenCalledTimes(1);
    const frame = publish.mock.calls[0][0] as {
      _meta?: { serverTimestamp?: number };
    };
    // No envelope _meta → EventBus.publish applies its own Date.now() fallback.
    // envelope に _meta が無い → EventBus.publish が自前の Date.now() を代わりに使う。
    expect(frame._meta).toBeUndefined();
  });
});

// 【補足】トークン使用量の集計の検証。sessionUpdate の `_meta.usage`（LLM 1 往復ごとの入力/出力トークン数）を
// onTokenUsage コールバック（位置 11）へ渡し、デーモン側のメトリクス（トークン消費速度や LLM 遅延の
// 時間窓）に反映する。リプレイ由来のフレームを「今の消費」として数えない点が重要。
describe('BridgeClient — token usage accounting', () => {
  const noFlow = () => {
    throw new Error('test: permission flow should not run');
  };

  // 【補足】onTokenUsage（位置 11）だけを差し込んだ BridgeClient を作るヘルパー。
  function makeClientWithTokenHook(
    sessionId: string,
    onTokenUsage: (
      inputTokens: number,
      outputTokens: number,
      durationMs?: number,
      apiErrors?: number,
      apiRetries?: number,
    ) => void,
  ) {
    const fakeEntry = {
      sessionId,
      events: { publish: vi.fn().mockReturnValue(true) },
    };
    return new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined, // fileSystem （ファイルシステムのアダプタ）
      undefined, // onModelPromoted （モデル変更の通知先）
      undefined, // onModePromoted （承認モード変更の通知先）
      undefined, // clientMcpSender （クライアント側 MCP への送信関数）
      undefined, // ownsSession → default () => true （undefined なら既定値 () => true が使われる）
      onTokenUsage,
    );
  }

  // 【補足】usage の入力/出力トークン数と、同じ _meta の durationMs（LLM 往復時間）が渡り、
  // エラー/リトライ回数が無ければ 0 になることを確認。
  it('reports per-round input/output tokens from update._meta.usage', async () => {
    const onTokenUsage = vi.fn();
    const client = makeClientWithTokenHook('sess:usage', onTokenUsage);

    await client.sessionUpdate({
      sessionId: 'sess:usage',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          usage: { inputTokens: 1200, outputTokens: 340, totalTokens: 1540 },
          durationMs: 4200,
        },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(onTokenUsage).toHaveBeenCalledTimes(1);
    // The sibling `_meta.durationMs` (LLM round-trip) rides through too; a frame
    // with no error/retry meta reports 0 for both API-health increments.
    // 兄弟フィールド `_meta.durationMs`（LLM の往復時間）も一緒に渡る。エラー/リトライの meta が無い
    // フレームは、API の健全性を表す 2 つの増分をどちらも 0 として報告する。
    expect(onTokenUsage).toHaveBeenCalledWith(1200, 340, 4200, 0, 0);
  });

  // 【補足】リプレイ時の計測フレーム（`_meta.timing` のみで usage 無し）では onTokenUsage を呼ばないことを確認。
  it('does not charge the metrics ring for a replayed timing frame', async () => {
    // Paged transcript replay emits one empty-text frame per recorded request
    // and tool call, carrying `_meta.timing` and deliberately no `_meta.usage`.
    // A present `usage.durationMs` is what marks a frame as a live model round,
    // so a timing frame must leave the token-burn and LLM-latency windows alone.
    // ページ単位のトランスクリプトリプレイは、記録された要求とツール呼び出しごとに本文が空のフレームを
    // 1 つ出し、`_meta.timing` を載せて意図的に `_meta.usage` を載せない。フレームを「ライブのモデル往復」と
    // 判定する印は `usage.durationMs` の存在なので、timing フレームはトークン消費や LLM 遅延の時間窓に
    // 手を触れてはならない。
    // 【注意: 実装との差異】bridgeClient.ts の recordLiveTokenUsage() では durationMs は usage の中ではなく
    // `_meta.durationMs` から読まれ、ライブ判定の実体は「`_meta.usage` に数値のトークン数があるか」である。
    const onTokenUsage = vi.fn();
    const client = makeClientWithTokenHook('sess:timing', onTokenUsage);

    for (const timing of [
      {
        kind: 'request',
        status: 'ok',
        durationMs: 6544,
        ttftMs: 2344,
        startedAt: 1_760_000_000_000,
        model: 'qwen3.8-max',
      },
      { kind: 'tool', durationMs: 16, callId: 'call-1', toolName: 'glob' },
    ]) {
      await client.sessionUpdate({
        sessionId: 'sess:timing',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { timing },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);
    }

    expect(onTokenUsage).not.toHaveBeenCalled();
  });

  // 【補足】_meta の apiErrors / apiRetries（その往復でのモデル API エラー数・リトライ数）が
  // 4・5 番目の引数として渡ることを確認。
  it('forwards per-round model API error / retry increments from _meta', async () => {
    const onTokenUsage = vi.fn();
    const client = makeClientWithTokenHook('sess:apihealth', onTokenUsage);

    await client.sessionUpdate({
      sessionId: 'sess:apihealth',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          usage: { inputTokens: 10, outputTokens: 5 },
          durationMs: 900,
          apiErrors: 2,
          apiRetries: 3,
        },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(onTokenUsage).toHaveBeenCalledWith(10, 5, 900, 2, 3);
  });

  // 【補足】usage の無い通常のテキスト更新では報告しないことを確認。
  it('does not report when the update carries no usage meta', async () => {
    const onTokenUsage = vi.fn();
    const client = makeClientWithTokenHook('sess:nousage', onTokenUsage);

    await client.sessionUpdate({
      sessionId: 'sess:nousage',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hello' },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(onTokenUsage).not.toHaveBeenCalled();
  });

  // 【補足】usage の片方（ここでは inputTokens）が欠けていたら 0 として扱うことを確認。
  it('defaults a missing input or output token field to 0', async () => {
    const onTokenUsage = vi.fn();
    const client = makeClientWithTokenHook('sess:partial', onTokenUsage);

    await client.sessionUpdate({
      sessionId: 'sess:partial',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: { usage: { outputTokens: 50 } },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    // No `_meta.durationMs` on this frame → the round-trip arg is undefined,
    // and the API-health increments default to 0.
    // このフレームには `_meta.durationMs` が無い → 往復時間の引数は undefined、
    // API 健全性の増分は既定の 0 になる。
    expect(onTokenUsage).toHaveBeenCalledWith(0, 50, undefined, 0, 0);
  });

  // 【補足】session/load の履歴リプレイ中（エントリ未登録で復元用バスへ流れる段階）のフレームは、
  // 復元用バスには発行されるがトークン集計には数えないことを確認。
  it('does NOT count tokens for replayed history frames (no live entry yet)', async () => {
    // Regression guard for the `session/load` replay path: HistoryReplayer
    // re-emits saved assistant usage as live `session/update` frames that reach
    // sessionUpdate *before* the session entry is registered, so `resolveEntry`
    // returns undefined and events flow through the pending-restore bus instead.
    // Counting those would dump the whole session's historical token total into
    // the current window as a phantom burn spike; the `&& entry` guard blocks it.
    // `session/load` のリプレイ経路に対する回帰防止。HistoryReplayer は保存済みのアシスタントの usage を
    // ライブの `session/update` フレームとして再送し、それはセッションエントリが登録される「前」に
    // sessionUpdate に届く。そのため `resolveEntry` は undefined を返し、イベントは代わりに復元待ちの
    // バス（pending-restore bus）を流れる。これを数えると、セッション全体の過去のトークン合計が現在の
    // 時間窓に一気に入り、実在しない消費の急増（phantom burn spike）になる。`&& entry` のガードがそれを防ぐ。
    const onTokenUsage = vi.fn();
    const publish = vi.fn().mockReturnValue(true);
    const sessionId = 'sess:replay';
    const client = new BridgeClient(
      (() => undefined) as never, // resolveEntry → no live entry yet (replay) （リプレイ中なのでライブのエントリはまだ無い）
      ((sid: string) => (sid === sessionId ? { publish } : undefined)) as never, // restore bus （復元用のイベントバス）
      { request: noFlow } as never,
      0,
      Infinity,
      undefined, // fileSystem （ファイルシステムのアダプタ）
      undefined, // onModelPromoted （モデル変更の通知先）
      undefined, // onModePromoted （承認モード変更の通知先）
      undefined, // clientMcpSender （クライアント側 MCP への送信関数）
      undefined, // ownsSession → default () => true （既定ですべてのセッションを所有扱い）
      onTokenUsage,
    );

    await client.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          usage: { inputTokens: 5000, outputTokens: 1200, totalTokens: 6200 },
          durationMs: 900,
        },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    // The frame is still published to the restore bus (history replay works)...
    // フレーム自体は復元用バスに発行される（履歴リプレイは機能する）…
    expect(publish).toHaveBeenCalled();
    // ...but its historical usage is NOT added to the live token-burn metric.
    // …が、その過去の usage はライブのトークン消費メトリクスには加算されない。
    expect(onTokenUsage).not.toHaveBeenCalled();
  });

  // 【補足】一括読み込み用の seedSessionUpdates() 経由のリプレイでも、イベントバスには種まき
  // （seedReplayEvents）されるがトークン集計には数えないことを確認。
  it('does NOT count tokens when replaying history via seedSessionUpdates (batch load)', async () => {
    // #6309 routes batch load-replay through seedSessionUpdates, which prepares
    // frames and seeds them WITHOUT going through the live sessionUpdate token
    // sniff. Even though a replayed assistant frame carries usage, it must not
    // land in the live token-burn metric.
    // #6309 で一括の load リプレイは seedSessionUpdates を通るようになった。これはフレームを準備して
    // 種まきするが、ライブの sessionUpdate のトークン検出（sniff）は通らない。リプレイされた
    // アシスタントのフレームが usage を持っていても、ライブのトークン消費メトリクスに入ってはならない。
    const onTokenUsage = vi.fn();
    const sessionId = 'sess:seed';
    const fakeEntry = {
      sessionId,
      events: {
        publish: vi.fn().mockReturnValue(true),
        seedReplayEvents: vi.fn(),
      },
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      (() => undefined) as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined, // fileSystem （ファイルシステムのアダプタ）
      undefined, // onModelPromoted （モデル変更の通知先）
      undefined, // onModePromoted （承認モード変更の通知先）
      undefined, // clientMcpSender （クライアント側 MCP への送信関数）
      undefined, // ownsSession （セッション所有の判定。undefined なら既定値）
      onTokenUsage,
    );

    await client.seedSessionUpdates(
      fakeEntry as never,
      [
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { usage: { inputTokens: 9000, outputTokens: 2000 } },
        },
      ] as never,
    );

    // History is seeded into the event bus...
    // 履歴はイベントバスに種まきされる…
    expect(fakeEntry.events.seedReplayEvents).toHaveBeenCalled();
    // ...but the replayed usage is NOT counted as live burn.
    // …が、リプレイされた usage はライブの消費として数えられない。
    expect(onTokenUsage).not.toHaveBeenCalled();
  });
});

// 【補足】`qwen/control/create-sub-session` 拡張メソッドの検証。子プロセスの create_sub_session ツールが
// この要求を送り、BridgeClient.handleCreateSubSession() が引数を厳しく検証してから、デーモン側の
// onCreateSubSession コールバック（位置 12）へ転送する。子プロセスは別プロセス＝信頼境界なので、
// 長さ上限・組み合わせ制約・呼び出し元セッションの所有確認などの検証漏れはそのまま悪用につながる。
describe('BridgeClient — create-sub-session extMethod dispatch', () => {
  const noFlow = () => {
    throw new Error('test: should not run');
  };

  // 【補足】onCreateSubSession（位置 12）と任意の ownsSession（位置 10）を差し込むヘルパー。
  // 引数型の `| undefined` は「ハンドラ未配線」のケース（methodNotFound になる）を試すため。
  function makeClientWithCreateSubSession(
    onCreateSubSession:
      | ((info: {
          prompt: string;
          completion: 'sent' | 'first-turn';
          model?: string;
          groupId?: string;
          name?: string;
          sourceType?: string;
          sourceId?: string;
          callerSessionId?: string;
        }) => Promise<{
          sessionId: string;
          result?: string;
          stopReason?: string;
        }>)
      | undefined,
    ownsSession?: (sessionId: string) => boolean,
  ) {
    return new BridgeClient(
      (() => undefined) as never, // resolveEntry （セッションエントリの解決関数。ここでは常に見つからない）
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined, // fileSystem （ファイルシステムのアダプタ）
      undefined, // onModelPromoted （モデル変更の通知先）
      undefined, // onModePromoted （承認モード変更の通知先）
      undefined, // clientMcpSender （クライアント側 MCP への送信関数）
      ownsSession as never, // ownsSession (undefined → defaults to () => true) （undefined なら既定の () => true）
      undefined, // onTokenUsage （トークン使用量の通知先）
      onCreateSubSession,
    );
  }

  const METHOD = 'qwen/control/create-sub-session';

  // 【補足】正しい要求の全フィールドがそのままハンドラに渡り、ハンドラの戻り値（sessionId・result・
  // stopReason）が応答になることを確認。'first-turn' は最初のターン完了まで待つモード。
  it('forwards a valid request to the host handler and returns its result', async () => {
    const onCreate = vi.fn(async () => ({
      sessionId: 'sub-9',
      result: 'done',
      stopReason: 'end_turn',
    }));
    const client = makeClientWithCreateSubSession(onCreate);

    const res = await client.extMethod(METHOD, {
      prompt: 'summarize',
      completion: 'first-turn',
      model: 'm1',
      name: 'digest',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      groupId: 'group-1',
      callerSessionId: 'caller-1',
    });

    expect(onCreate).toHaveBeenCalledWith({
      prompt: 'summarize',
      completion: 'first-turn',
      model: 'm1',
      name: 'digest',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      groupId: 'group-1',
      callerSessionId: 'caller-1',
    });
    expect(res).toEqual({
      sessionId: 'sub-9',
      result: 'done',
      stopReason: 'end_turn',
    });
  });

  // 【補足】別ワークスペースを指定したサブセッション作成では、workspace と workspaceGeneration
  // （承認時に得た 36 文字の UUID）が揃っている場合だけ転送され、requiresYolo（全自動承認の要求）は
  // true のときだけ有効であることを確認。後半のループは、片方だけの指定・空文字・非文字列・NUL 文字・
  // 長すぎる値・スケジュールタスク実行との併用などの不正パターンがすべて /workspace/ を含むエラーで
  // 拒否され、ハンドラが最初の 1 回しか呼ばれないことを確かめている。
  it('forwards a target workspace and its YOLO requirement', async () => {
    const onCreate = vi.fn(async () => ({
      sessionId: 'sub-11',
      workspaceCwd: '/repos/b',
    }));
    const client = makeClientWithCreateSubSession(onCreate);
    const workspaceGeneration = '5103aa8c-9a6e-4ad6-9b3b-7c765cdcbee5';
    await expect(
      client.extMethod(METHOD, {
        prompt: 'go',
        completion: 'sent',
        workspace: 'workspace-id',
        workspaceGeneration,
        requiresYolo: true,
        callerSessionId: 'caller-1',
      }),
    ).resolves.toEqual({ sessionId: 'sub-11', workspaceCwd: '/repos/b' });
    expect(onCreate).toHaveBeenCalledWith({
      prompt: 'go',
      completion: 'sent',
      workspace: 'workspace-id',
      workspaceGeneration,
      requiresYolo: true,
      callerSessionId: 'caller-1',
    });
    for (const extra of [
      { workspace: 'workspace-id' },
      { workspaceGeneration },
      { requiresYolo: true },
      { workspace: 'workspace-id', workspaceGeneration, requiresYolo: false },
      { workspace: 'workspace-id', workspaceGeneration: '' },
      { workspace: '' },
      { workspace: 7 },
      { workspace: 'a\u0000b' },
      { workspace: 'x'.repeat(4097) },
      {
        workspace: '/repos/b',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      },
    ]) {
      await expect(
        client.extMethod(METHOD, {
          prompt: 'go',
          completion: 'sent',
          callerSessionId: 'caller-1',
          ...extra,
        }),
      ).rejects.toThrow(/workspace/);
    }
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  // 【補足】requiresAutoMode（自動承認モードの要求）は true のときだけ転送され、false・文字列・
  // オブジェクトは拒否されることを確認。
  it('forwards an automatic workspace approval requirement', async () => {
    const onCreate = vi.fn(async () => ({ sessionId: 'sub-auto' }));
    const client = makeClientWithCreateSubSession(onCreate);
    const workspaceGeneration = '5103aa8c-9a6e-4ad6-9b3b-7c765cdcbee5';
    await expect(
      client.extMethod(METHOD, {
        prompt: 'go',
        completion: 'first-turn',
        workspace: 'workspace-id',
        workspaceGeneration,
        requiresAutoMode: true,
        callerSessionId: 'caller-1',
      }),
    ).resolves.toEqual({ sessionId: 'sub-auto' });
    expect(onCreate).toHaveBeenCalledWith({
      prompt: 'go',
      completion: 'first-turn',
      workspace: 'workspace-id',
      workspaceGeneration,
      requiresAutoMode: true,
      callerSessionId: 'caller-1',
    });
    for (const requiresAutoMode of [
      false,
      'true',
      { requiresAutoMode: true },
    ]) {
      await expect(
        client.extMethod(METHOD, {
          prompt: 'go',
          completion: 'first-turn',
          workspace: 'workspace-id',
          workspaceGeneration,
          requiresAutoMode,
          callerSessionId: 'caller-1',
        }),
      ).rejects.toThrow('requiresAutoMode');
    }
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  // 【補足】既存サブセッションへの追加指示（follow-up）として sessionId を渡すと転送され、完了待ち用の
  // taskId が返ることを確認。空文字・制御文字入り、model / name / スケジュールタスク実行との併用は拒否される。
  it('forwards a follow-up session id and returns the completion task id', async () => {
    const onCreate = vi.fn(async () => ({
      sessionId: 'kid',
      taskId: 'kid:prompt-1',
    }));
    const client = makeClientWithCreateSubSession(onCreate);
    const res = await client.extMethod(METHOD, {
      prompt: 'go',
      completion: 'sent',
      sessionId: 'kid',
      callerSessionId: 'caller-1',
    });
    expect(onCreate).toHaveBeenCalledWith({
      prompt: 'go',
      completion: 'sent',
      sessionId: 'kid',
      callerSessionId: 'caller-1',
    });
    expect(res).toEqual({ sessionId: 'kid', taskId: 'kid:prompt-1' });
    for (const extra of [
      { sessionId: '' },
      { sessionId: 'a\u0000b' },
      { sessionId: 'kid', model: 'm1' },
      { sessionId: 'kid', name: 'n' },
      {
        sessionId: 'kid',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      },
    ]) {
      await expect(
        client.extMethod(METHOD, {
          prompt: 'go',
          completion: 'sent',
          callerSessionId: 'caller-1',
          ...extra,
        }),
      ).rejects.toThrow(/sessionId/);
    }
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  // 【補足】'sent'（送信したら待たずに返る）モードでハンドラが result/stopReason を返さない場合、
  // 応答にもそれらのキーを含めないことを確認。
  it('omits result/stopReason when the handler does not return them (sent mode)', async () => {
    const client = makeClientWithCreateSubSession(async () => ({
      sessionId: 'sub-10',
    }));
    const res = await client.extMethod(METHOD, {
      prompt: 'go',
      completion: 'sent',
      callerSessionId: 'caller-1',
    });
    expect(res).toEqual({ sessionId: 'sub-10' });
  });

  // 【補足】onCreateSubSession が配線されていない（デーモン以外の実行形態）場合は拒否されることを確認。
  // ツール側はこれを「デーモン専用機能」として利用者に表示する。
  it('rejects methodNotFound when no host handler is wired (non-daemon)', async () => {
    const client = makeClientWithCreateSubSession(undefined);
    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow();
  });

  // 【補足】prompt の欠落や completion の不正値（'sent' / 'first-turn' 以外）を拒否し、ハンドラを
  // 呼ばないことを確認。`Parameters<typeof f>[0]` は関数 f の第 1 引数の型を取り出す型演算。
  it('rejects invalid params (missing prompt, bad completion)', async () => {
    const onCreate = vi.fn();
    const client = makeClientWithCreateSubSession(
      onCreate as unknown as Parameters<
        typeof makeClientWithCreateSubSession
      >[0],
    );
    await expect(
      client.extMethod(METHOD, { completion: 'sent' }),
    ).rejects.toThrow();
    await expect(
      client.extMethod(METHOD, { prompt: 'x', completion: 'weird' }),
    ).rejects.toThrow();
    expect(onCreate).not.toHaveBeenCalled();
  });

  // 【補足】作成元の帰属情報（sourceType / sourceId）が不正な場合を拒否することを確認。sourceType 無しの
  // sourceId や、子プロセスが設定してはいけない sourceType（'scheduled_task'）の偽装は通さない。
  it('rejects malformed creator attribution', async () => {
    const onCreate = vi.fn(async () => ({ sessionId: 'sub-source' }));
    const client = makeClientWithCreateSubSession(onCreate);
    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        sourceId: 'task-1',
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow(/sourceType/);
    expect(onCreate).not.toHaveBeenCalled();

    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        sourceType: 'scheduled_task',
        sourceId: 'task-forge',
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow(/sourceType/);
    expect(onCreate).not.toHaveBeenCalled();
  });

  // 【補足】groupId（サブセッションのグループ振り分け）は、スケジュールタスク実行由来の要求でしか
  // 使えず、空文字や 257 文字以上も拒否されることを確認。
  it('rejects group routing outside a valid scheduled-task run', async () => {
    const onCreate = vi.fn(async () => ({ sessionId: 'sub-group' }));
    const client = makeClientWithCreateSubSession(onCreate);
    const scheduledSource = {
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
    };

    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        groupId: 'group-1',
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow(/groupId/);
    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        groupId: '',
        callerSessionId: 'caller-1',
        ...scheduledSource,
      }),
    ).rejects.toThrow(/groupId/);
    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        groupId: 'g'.repeat(257),
        callerSessionId: 'caller-1',
        ...scheduledSource,
      }),
    ).rejects.toThrow(/groupId/);

    expect(onCreate).not.toHaveBeenCalled();
  });

  // 【補足】model / groupId に長すぎる値や改行などの制御文字を含む値を拒否することを確認。
  // 'model\nqwen serve: forged' はログ行の偽装（log injection）を想定した入力。
  it('rejects unsafe model and group routing values', async () => {
    const onCreate = vi.fn(async () => ({ sessionId: 'sub-routing' }));
    const client = makeClientWithCreateSubSession(onCreate);
    const scheduledSource = {
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
    };

    for (const params of [
      { model: 'm'.repeat(257) },
      { model: 'model\nqwen serve: forged' },
      { groupId: 'group\nqwen serve: forged' },
    ]) {
      await expect(
        client.extMethod(METHOD, {
          prompt: 'x',
          completion: 'sent',
          callerSessionId: 'caller-1',
          ...scheduledSource,
          ...params,
        }),
      ).rejects.toThrow(/control characters|at most 256/i);
    }

    expect(onCreate).not.toHaveBeenCalled();
  });

  // 【補足】callerSessionId が自チャネル所有のセッションでなければ拒否、所有していれば通過、
  // 省略も拒否されることを順に確認する。
  it('rejects a callerSessionId this connection does not own', async () => {
    // The key names the launcher's per-caller concurrency bucket. A child that
    // can name any session evades its own cap (a fabricated id starts a fresh
    // bucket at zero) and can burn a victim session's slots.
    // このキーは、起動側（launcher）の呼び出し元ごとの同時実行数の枠（bucket）を指す。任意のセッションを
    // 名乗れる子は、自分の上限を回避でき（でっち上げた ID ならゼロから新しい枠が始まる）、被害者の
    // セッションの枠を使い潰すこともできる。
    const onCreate = vi.fn(async () => ({ sessionId: 'sub-11' }));
    const client = makeClientWithCreateSubSession(
      onCreate,
      (id) => id === 'mine',
    );

    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        callerSessionId: 'victim',
      }),
    ).rejects.toThrow(/callerSessionId/i);
    expect(onCreate).not.toHaveBeenCalled();

    // An owned id passes through untouched.
    // 所有している ID はそのまま通る。
    await client.extMethod(METHOD, {
      prompt: 'x',
      completion: 'sent',
      callerSessionId: 'mine',
    });
    expect(onCreate).toHaveBeenCalledWith({
      prompt: 'x',
      completion: 'sent',
      callerSessionId: 'mine',
    });

    // Omitting it is NOT legal: an absent id would give the launcher an
    // anonymous per-call bucket (no cap) and skip its depth-1 nesting gate.
    // 省略は不正: ID が無いと起動側は呼び出しごとの匿名の枠（上限なし）を割り当てることになり、
    // ネストの深さを 1 に制限するゲートも素通りしてしまう。
    onCreate.mockClear();
    await expect(
      client.extMethod(METHOD, { prompt: 'x', completion: 'sent' }),
    ).rejects.toThrow(/callerSessionId/i);
    expect(onCreate).not.toHaveBeenCalled();
  });

  // 【補足】prompt と name の文字数上限（MAX_SUB_SESSION_PROMPT_CHARS / MAX_SUB_SESSION_NAME_CHARS）を
  // 1 文字超えると拒否、ちょうど上限なら受理されることを確認（境界値テスト）。最後のケースは、
  // スケジュールタスク実行由来ならヘッダー分の余裕（headroom）があり、上限 + 512 文字でも受理されること。
  it('rejects an over-long prompt and an over-long name', async () => {
    const onCreate = vi.fn(async () => ({ sessionId: 'sub-12' }));
    const client = makeClientWithCreateSubSession(onCreate);

    await expect(
      client.extMethod(METHOD, {
        prompt: 'x'.repeat(MAX_SUB_SESSION_PROMPT_CHARS + 1),
        completion: 'sent',
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow(new RegExp(`${MAX_SUB_SESSION_PROMPT_CHARS}`));

    await expect(
      client.extMethod(METHOD, {
        prompt: 'x',
        completion: 'sent',
        name: 'n'.repeat(MAX_SUB_SESSION_NAME_CHARS + 1),
        callerSessionId: 'caller-1',
      }),
    ).rejects.toThrow(new RegExp(`${MAX_SUB_SESSION_NAME_CHARS}`));

    expect(onCreate).not.toHaveBeenCalled();

    // Both boundaries are accepted.
    // どちらも境界値ちょうどなら受理される。
    await client.extMethod(METHOD, {
      prompt: 'x'.repeat(MAX_SUB_SESSION_PROMPT_CHARS),
      completion: 'sent',
      name: 'n'.repeat(MAX_SUB_SESSION_NAME_CHARS),
      callerSessionId: 'caller-1',
    });
    expect(onCreate).toHaveBeenCalledTimes(1);

    await client.extMethod(METHOD, {
      prompt: 'x'.repeat(MAX_SUB_SESSION_PROMPT_CHARS + 512),
      completion: 'sent',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      callerSessionId: 'caller-1',
    });
    expect(onCreate).toHaveBeenCalledTimes(2);
  });
});

// 【補足】「現在のセッション」にスケジュールタスク（cron）を作る拡張メソッド
// SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask の検証。エージェントの cron_create ツール等から
// 呼ばれ、BridgeClient.handleCreateCurrentSessionScheduledTask() が呼び出し元セッション・アクティブな
// プロンプト・セッションの出自（source）を検証してから、ホストのハンドラ（makeClient の位置 24）へ渡す。
// ハンドラには assertCallerPromptActive() が渡され、非同期処理中でも「まだ同じプロンプトか」を再確認できる。
describe('BridgeClient — current-session scheduled-task dispatch', () => {
  const request = {
    callerSessionId: 'session-1',
    promptId: 'prompt-1',
    cron: '5 9 * * *',
    prompt: 'continue the work',
    recurring: true,
  };

  // 【補足】既定ではアクティブなプロンプト 'prompt-1' を持つセッション 'session-1' を用意し、
  // overrides でエントリの一部を差し替えられるヘルパー。client・entry・handler を返す。
  function makeCurrentSessionClient(
    overrides: Record<string, unknown> = {},
    ownsSession: (sessionId: string) => boolean = () => true,
  ) {
    const entry = {
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      effectiveCwd: '/workspace',
      promptActive: true,
      activePromptId: 'prompt-1',
      ...overrides,
    };
    const handler = vi.fn(
      async (
        _info: CurrentSessionScheduledTaskCreateInfo,
      ): Promise<CurrentSessionScheduledTaskCreateResult> => ({
        id: 'cron-1',
        cron: request.cron,
      }),
    );
    const client = makeClient(undefined, undefined, {
      resolveEntry: (sessionId) =>
        sessionId === entry.sessionId ? entry : undefined,
      ownsSession,
      handler,
    });
    return { client, entry, handler };
  }

  // 【補足】ブリッジが把握するアクティブなプロンプトと一致する要求は、assertCallerPromptActive 関数を
  // 付けてハンドラへ渡され、その結果（id・cron）が返ることを確認。
  it('forwards only the bridge-owned active prompt', async () => {
    const { client, handler } = makeCurrentSessionClient();

    await expect(
      client.extMethod(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
        request,
      ),
    ).resolves.toEqual({ id: 'cron-1', cron: request.cron });
    expect(handler).toHaveBeenCalledWith({
      ...request,
      assertCallerPromptActive: expect.any(Function),
    });
  });

  // 【補足】gate（実行前に走らせる判定コマンド）が転送され、保存された gate が応答に返ることを確認。
  // 空文字・空白のみ・非文字列・2049 文字の gate は invalidParams（-32602）で拒否される。
  it('forwards a gate command to the handler and rejects a malformed one', async () => {
    const { client, handler } = makeCurrentSessionClient();

    // The stored gate is echoed so the child can tell a daemon that dropped
    // a requested gate.
    // 保存された gate を応答に含めて返すことで、子は要求した gate をデーモンが落としたかどうかを判別できる。
    handler.mockResolvedValueOnce({
      id: 'cron-1',
      cron: request.cron,
      gate: './probe.sh --gate',
    });
    await expect(
      client.extMethod(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
        { ...request, gate: './probe.sh --gate' },
      ),
    ).resolves.toEqual({
      id: 'cron-1',
      cron: request.cron,
      gate: './probe.sh --gate',
    });
    expect(handler).toHaveBeenCalledWith({
      ...request,
      gate: './probe.sh --gate',
      assertCallerPromptActive: expect.any(Function),
    });

    for (const gate of ['', '   ', 7, 'x'.repeat(2049)]) {
      await expect(
        client.extMethod(
          SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
          { ...request, gate },
        ),
      ).rejects.toMatchObject({ code: -32602 });
    }
    expect(handler).toHaveBeenCalledTimes(1);
  });

  // 【補足】プロンプトからバックグラウンドターンへの引き継ぎ（handoff）中は、通常のプロンプト ID と
  // バックグラウンドターンの turnId のどちらを名乗っても「アクティブなプロンプトの所有者」と認められ、
  // ハンドラ内の assertCallerPromptActive() も通ることを確認。
  it.each(['prompt-1', 'background-1'])(
    'accepts explicit scheduled-task ownership for %s during a handoff',
    async (promptId) => {
      const { client, handler } = makeCurrentSessionClient({
        backgroundTurn: {
          turnId: 'background-1',
          taskId: 'task-1',
          kind: 'agent',
          startedAt: 100,
        },
      });
      handler.mockImplementation(async (info) => {
        info.assertCallerPromptActive();
        return { id: 'cron-1', cron: request.cron };
      });
      await expect(
        client.extMethod(
          SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
          { ...request, promptId },
        ),
      ).resolves.toEqual({ id: 'cron-1', cron: request.cron });
    },
  );

  // 【補足】ハンドラの処理中にアクティブなプロンプトが入れ替わると、assertCallerPromptActive() が
  // 例外を投げるようになり、ホストが確定（commit）前に中止できることを確認。
  it('lets the host revalidate the exact prompt before committing', async () => {
    const { client, entry, handler } = makeCurrentSessionClient();
    handler.mockImplementation(async (info) => {
      info.assertCallerPromptActive();
      entry.activePromptId = 'prompt-2';
      expect(() => info.assertCallerPromptActive()).toThrow(/active prompt/i);
      throw new Error('stale prompt');
    });

    await expect(
      client.extMethod(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
        request,
      ),
    ).rejects.toThrow('stale prompt');
  });

  // 【補足】ホストが業務的な理由（例: セッションが保留中の対話を抱えている = 409 session_busy）で
  // 拒否した場合、その status・code・メッセージが ACP の RequestError（-32602）の data に構造化されて
  // 残ることを確認。子プロセス側で原因を判別できるようにするため。
  it('preserves scheduled-task business rejections as structured ACP errors', async () => {
    const { client, handler } = makeCurrentSessionClient();
    const rejection = new Error('The caller session has a pending interaction');
    rejection.name = 'ExistingSessionScheduledTaskCreateError';
    Object.assign(rejection, { status: 409, code: 'session_busy' });
    handler.mockRejectedValueOnce(rejection);

    const error = await client
      .extMethod(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
        request,
      )
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RequestError);
    expect(error).toMatchObject({
      code: -32602,
      message: 'The caller session has a pending interaction',
      data: {
        errorKind: 'session_busy',
        status: 409,
        hint: 'The caller session has a pending interaction',
      },
    });
  });

  // 【補足】所有しないセッション ID や、アクティブでない promptId を名乗る要求は拒否され、
  // ハンドラが呼ばれないことを確認。
  it('rejects a forged session or prompt identity', async () => {
    const { client, handler } = makeCurrentSessionClient(
      {},
      (sessionId) => sessionId === 'session-1',
    );

    await expect(
      client.extMethod(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
        { ...request, callerSessionId: 'session-2' },
      ),
    ).rejects.toThrow(/callerSessionId/i);
    await expect(
      client.extMethod(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
        { ...request, promptId: 'prompt-2' },
      ),
    ).rejects.toThrow(/active prompt/i);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    { parentSessionId: 'parent-1' },
    { sourceType: 'channel' },
    { sourceType: 'scheduled_task' },
    { sourceType: 'standalone' },
    { sourceType: 'live_voice' },
    { sourceType: 'unknown' },
    { sourceId: 'source-1' },
    // 【補足】サブセッション（parentSessionId あり）や、チャネル・スケジュールタスク・Live 音声などの
    // 外部ソース由来のセッションは、スケジュールタスクを所有できないので拒否されることを確認。
  ])('rejects an ineligible session source: %j', async (overrides) => {
    const { client, handler } = makeCurrentSessionClient(overrides);

    await expect(
      client.extMethod(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
        request,
      ),
    ).rejects.toThrow(/source/i);
    expect(handler).not.toHaveBeenCalled();
  });
});

// 【補足】Live 機能の画面コンテキスト取得 `qwen/control/live/capture-screen-context` の検証。
// 前面アプリ名・アクセシビリティテキスト・スクリーンショットのパスをホストから取得する。
// 画面内容という機微な情報を扱うため、Live のコーディネーターセッションからの要求だけを通す必要がある。
describe('BridgeClient — Live screen-context extMethod dispatch', () => {
  // 【補足】getLiveScreenContextCaptureHandler（位置 17）に、callerSessionId を検査してから handler を
  // 呼ぶラッパーを返す関数を渡す。handler が undefined なら「デーモン側ハンドラ無し」を表す。
  // 所有セッションは 'live-coordinator' だけ（位置 10）。
  function makeLiveClient(
    handler:
      | (() => Promise<{
          appName: string;
          accessibilityText: string;
          screenshotPath: string;
        }>)
      | undefined,
  ): BridgeClient {
    const noFlow = () => {
      throw new Error('test: unexpected flow');
    };
    return new BridgeClient(
      (() => undefined) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      (sessionId) => sessionId === 'live-coordinator',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => false,
      () =>
        handler
          ? async ({ callerSessionId }) => {
              expect(callerSessionId).toBe('live-coordinator');
              return handler();
            }
          : undefined,
    );
  }

  // 【補足】所有セッションからの引数なしの取得要求がハンドラに 1 回だけ渡り、結果がそのまま返ることを確認。
  it('authenticates and forwards the argument-free Live capture', async () => {
    const handler = vi.fn(async () => ({
      appName: 'Safari',
      accessibilityText: 'AXWindow',
      screenshotPath: '/private/tmp/shot.png',
    }));
    const client = makeLiveClient(handler);

    await expect(
      client.extMethod('qwen/control/live/capture-screen-context', {
        callerSessionId: 'live-coordinator',
      }),
    ).resolves.toEqual({
      appName: 'Safari',
      accessibilityText: 'AXWindow',
      screenshotPath: '/private/tmp/shot.png',
    });
    expect(handler).toHaveBeenCalledOnce();
  });

  // 【補足】所有しないセッション（ワーカーや偽装）からの要求と、ハンドラ未配線の場合はどちらも拒否されることを確認。
  // 正規表現の `u` フラグは Unicode モード。
  it('rejects unowned sessions and a missing daemon handler', async () => {
    const handler = vi.fn(async () => ({
      appName: 'Safari',
      accessibilityText: '',
      screenshotPath: '/private/tmp/shot.png',
    }));
    await expect(
      makeLiveClient(handler).extMethod(
        'qwen/control/live/capture-screen-context',
        { callerSessionId: 'worker-or-forged' },
      ),
    ).rejects.toThrow(/callerSessionId/u);
    expect(handler).not.toHaveBeenCalled();
    await expect(
      makeLiveClient(undefined).extMethod(
        'qwen/control/live/capture-screen-context',
        { callerSessionId: 'live-coordinator' },
      ),
    ).rejects.toThrow();
  });
});

// 【補足】チャネル配信 `qwen/control/channel-delivery` の検証。セッションの最終回答などを外部チャネル
// （DingTalk 等のチャットサービス）の宛先へ届ける要求で、BridgeClient.handleChannelDelivery() が検証して
// onChannelDelivery（位置 15）へ渡し、結果を `channel_delivery_result` イベントとして発行する。
// イベントには本文や宛先 ID を載せず（機微情報の漏えい防止）、状態とサニタイズ済みのコードだけを載せる。
describe('BridgeClient — channel-delivery extMethod dispatch', () => {
  const METHOD = 'qwen/control/channel-delivery';

  // 【補足】ファイル先頭の makeClient とは別物（この describe 内でだけ有効な同名関数で、外側を隠す）。
  // onChannelDelivery を差し込み、所有セッションを 'session-1' に限定した client と publish モックを返す。
  function makeClient(
    onChannelDelivery: (info: Record<string, unknown>) => Promise<unknown>,
  ) {
    const publish = vi.fn().mockReturnValue(true);
    const entry = { sessionId: 'session-1', events: { publish } };
    const noFlow = () => {
      throw new Error('test: should not run');
    };
    const client = new BridgeClient(
      ((id: string) => (id === 'session-1' ? entry : undefined)) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      (id) => id === 'session-1',
      undefined,
      undefined,
      undefined,
      undefined,
      onChannelDelivery as never,
    );
    return { client, publish };
  }

  const validParams = {
    sessionId: 'session-1',
    deliveryId: 'prompt-1',
    source: 'prompt',
    target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
    text: 'final answer',
    promptId: 'prompt-1',
  };

  // 【補足】正しい要求がそのままハンドラに渡り、配信成功（delivered）がイベント発行されること、
  // そのイベントに本文（'final answer'）や宛先 ID（'user-1'）が含まれないことを確認。
  it('dispatches a validated request and publishes a sanitized delivered result', async () => {
    const deliver = vi.fn(async () => ({ status: 'delivered' }));
    const { client, publish } = makeClient(deliver);

    await expect(client.extMethod(METHOD, validParams)).resolves.toEqual({
      status: 'delivered',
    });
    expect(deliver).toHaveBeenCalledWith(validParams);
    expect(publish).toHaveBeenCalledWith({
      type: 'channel_delivery_result',
      promptId: 'prompt-1',
      data: {
        sessionId: 'session-1',
        deliveryId: 'prompt-1',
        source: 'prompt',
        status: 'delivered',
        promptId: 'prompt-1',
      },
    });
    expect(JSON.stringify(publish.mock.calls)).not.toContain('final answer');
    expect(JSON.stringify(publish.mock.calls)).not.toContain('user-1');
  });

  // 【補足】配信失敗時もイベントには status・code・error だけが載り、チャネル名（'dingtalk'）など
  // 宛先情報は含まれないことを確認。
  it('publishes only a sanitized code and error for a failed delivery', async () => {
    const { client, publish } = makeClient(async () => ({
      status: 'failed',
      code: 'channel_delivery_rejected',
      error: 'Recipient rejected.',
    }));

    await client.extMethod(METHOD, validParams);

    expect(publish.mock.calls[0]?.[0]).toMatchObject({
      type: 'channel_delivery_result',
      data: {
        status: 'failed',
        code: 'channel_delivery_rejected',
        error: 'Recipient rejected.',
      },
    });
    expect(JSON.stringify(publish.mock.calls)).not.toContain('dingtalk');
  });

  // 【補足】本文が空の最終回答でもブリッジ側では拒否せずホストに渡し、ホストが skipped（送らない）と
  // 判断した結果をイベント発行することを確認。空回答をどう扱うかはホストの判断に委ねる設計。
  it('lets the host authorize an empty final before publishing skipped', async () => {
    const deliver = vi.fn(async () => ({ status: 'skipped' }));
    const { client, publish } = makeClient(deliver);

    await expect(
      client.extMethod(METHOD, { ...validParams, text: '' }),
    ).resolves.toEqual({ status: 'skipped' });

    expect(deliver).toHaveBeenCalledWith({ ...validParams, text: '' });
    expect(publish.mock.calls[0]?.[0]).toMatchObject({
      type: 'channel_delivery_result',
      data: { status: 'skipped' },
    });
  });

  // 【補足】所有しないセッション名義の配信要求は拒否し、配信もイベント発行もしないことを確認。
  it('rejects a session that this connection does not own', async () => {
    const deliver = vi.fn();
    const { client, publish } = makeClient(deliver);

    await expect(
      client.extMethod(METHOD, { ...validParams, sessionId: 'victim' }),
    ).rejects.toThrow(/sessionId/i);
    expect(deliver).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  // 【補足】子プロセスが余計なフィールド（workspaceCwd）を足した要求や、宛先 type が想定外（'topic'）の
  // 要求は、ハンドラに渡す前に拒否されることを確認（子が配信先や範囲を勝手に広げられないようにする）。
  it('rejects malformed or child-expanded payloads before dispatch', async () => {
    const deliver = vi.fn();
    const { client } = makeClient(deliver);

    await expect(
      client.extMethod(METHOD, {
        ...validParams,
        workspaceCwd: '/other',
      }),
    ).rejects.toThrow();
    await expect(
      client.extMethod(METHOD, {
        ...validParams,
        target: { ...validParams.target, type: 'topic' },
      }),
    ).rejects.toThrow();
    expect(deliver).not.toHaveBeenCalled();
  });

  // 【補足】スケジュールタスク実行の結果配信用の要求。deliveryId は `${taskId}:${firedAt}` の形で、
  // taskId・firedAt（発火時刻）と整合している必要がある（発火との対応付け = fire correlation）。
  const scheduledParams = {
    sessionId: 'session-1',
    deliveryId: 'task-1:1750000000000',
    source: 'scheduled',
    target: { channelName: 'dingtalk', type: 'chat', id: 'chat-1' },
    text: 'scheduled answer',
    taskId: 'task-1',
    firedAt: 1_750_000_000_000,
  };

  // 【補足】スケジュール由来の配信では、イベントに promptId の代わりに taskId・firedAt が載り、
  // 本文や宛先 ID は載らないことを確認。
  it('dispatches a validated scheduled request and publishes its fire correlation', async () => {
    const deliver = vi.fn(async () => ({ status: 'delivered' }));
    const { client, publish } = makeClient(deliver);

    await expect(client.extMethod(METHOD, scheduledParams)).resolves.toEqual({
      status: 'delivered',
    });
    expect(deliver).toHaveBeenCalledWith(scheduledParams);
    expect(publish).toHaveBeenCalledWith({
      type: 'channel_delivery_result',
      data: {
        sessionId: 'session-1',
        deliveryId: 'task-1:1750000000000',
        source: 'scheduled',
        status: 'delivered',
        taskId: 'task-1',
        firedAt: 1_750_000_000_000,
      },
    });
    expect(JSON.stringify(publish.mock.calls)).not.toContain(
      'scheduled answer',
    );
    expect(JSON.stringify(publish.mock.calls)).not.toContain('chat-1');
  });

  // 【補足】空白だけの本文でホストが skipped を返した場合も、taskId・firedAt 付きで結果が発行されることを確認。
  it('publishes a correlated scheduled skipped result from the host', async () => {
    const deliver = vi.fn(async () => ({ status: 'skipped' }));
    const { client, publish } = makeClient(deliver);

    await expect(
      client.extMethod(METHOD, { ...scheduledParams, text: '  \n' }),
    ).resolves.toEqual({ status: 'skipped' });
    expect(deliver).toHaveBeenCalledWith({
      ...scheduledParams,
      text: '  \n',
    });
    expect(publish).toHaveBeenCalledWith({
      type: 'channel_delivery_result',
      data: {
        sessionId: 'session-1',
        deliveryId: 'task-1:1750000000000',
        source: 'scheduled',
        status: 'skipped',
        taskId: 'task-1',
        firedAt: 1_750_000_000_000,
      },
    });
  });

  // 【補足】deliveryId と firedAt が食い違う、firedAt が 0、スケジュール配信なのに promptId を持つ、
  // といった整合しない要求は /correlation/ を含むエラーで拒否されることを確認。
  it('rejects a scheduled request with an inconsistent fire correlation', async () => {
    const deliver = vi.fn();
    const { client, publish } = makeClient(deliver);

    await expect(
      client.extMethod(METHOD, {
        ...scheduledParams,
        deliveryId: 'task-1:999',
      }),
    ).rejects.toThrow(/correlation/i);
    await expect(
      client.extMethod(METHOD, {
        ...scheduledParams,
        firedAt: 0,
      }),
    ).rejects.toThrow(/correlation/i);
    await expect(
      client.extMethod(METHOD, {
        ...scheduledParams,
        promptId: 'task-1:1750000000000',
      }),
    ).rejects.toThrow(/correlation/i);

    expect(deliver).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  // 【補足】配信自体は成功したのに結果イベントの発行（publish）が例外を投げた場合でも、要求は成功として
  // 解決されることを確認。イベントバスが閉じていても配信済みの事実を子に誤って失敗と伝えないため。
  it('still resolves when the result-event publish throws', async () => {
    const deliver = vi.fn(async () => ({ status: 'delivered' }));
    const { client, publish } = makeClient(deliver);
    publish.mockImplementation(() => {
      throw new Error('bus closed');
    });

    await expect(client.extMethod(METHOD, validParams)).resolves.toEqual({
      status: 'delivered',
    });
    expect(deliver).toHaveBeenCalledOnce();
  });
});

// 【補足】アーティファクト（ツールが生成したファイルや公開ページなど、セッションの成果物）の取り込みを検証する。
// ツール結果の sessionUpdate（tool_call_update）の `_meta.artifacts` から成果物を抽出
// （extractSessionUpdateArtifacts）し、セッションの SessionArtifactStore（sessionArtifacts.ts）へ
// upsertMany で登録して `artifact_changed` イベントを発行する。同時に、SSE へ流す session_update からは
// 生の artifacts を取り除く（sanitize）。ワークスペース未準備時は保留キュー（deferredArtifactBatches）に
// 積み、後で drainDeferredSessionArtifacts() で取り込む。trustedPublisher は「公式の artifact ツール由来か」の印。
// fakeEntry の各フィールドは BridgeClientSessionEntry（bridgeClient.ts）のうちテストに必要な部分だけを模したもの。
describe('BridgeClient — artifact ingress', () => {
  const noPermissionFlow = () => {
    throw new Error('test: permission flow should not run');
  };

  // 【補足】本物の SessionArtifactStore と一時ディレクトリを使い、artifact ツールの結果が
  // 1) session_update、2) artifact_changed（action: created）の順に発行され、ストアに保存されることを確認。
  // try/finally で一時ディレクトリを必ず削除する。
  it('stores tool result artifacts and publishes artifact_changed', async () => {
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-bridge-artifacts-'),
    );
    try {
      const sessionId = 'sess:artifacts';
      const publish = vi.fn().mockReturnValue(true);
      const artifactUrl = pathToFileURL(
        path.join(workspace, 'dashboard.html'),
      ).href;
      const fakeEntry = {
        sessionId,
        events: { publish },
        artifactWorkspaceReady: true,
        deferredArtifactBatches: [],
        deferredArtifactInputCount: 0,
        artifacts: new SessionArtifactStore({
          sessionId,
          workspaceCwd: workspace,
        }),
        pendingPermissionIds: new Set<string>(),
        pendingInteractions: new Map(),
        midTurnMessageQueue: [] as MidTurnQueueEntry[],
        settledMidTurnMessageIds: [] as string[],
        promptActive: true,
      };
      const client = new BridgeClient(
        ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
        noPermissionFlow as never,
        { request: noPermissionFlow } as never,
        0,
        Infinity,
      );

      await client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-artifact',
          status: 'completed',
          content: [],
          _meta: {
            toolName: ToolNames.ARTIFACT,
            artifacts: [
              {
                title: 'Dashboard',
                storage: 'published',
                url: artifactUrl,
                managedId: 'managed-1',
                retention: 'ephemeral',
              },
            ],
          },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);

      expect(publish.mock.calls.map(([event]) => event.type)).toEqual([
        'session_update',
        'artifact_changed',
      ]);
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'session_update' }),
      );
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'artifact_changed',
          data: {
            sessionId,
            change: expect.objectContaining({
              action: 'created',
              artifact: expect.objectContaining({
                title: 'Dashboard',
                storage: 'published',
                retention: 'ephemeral',
              }),
            }),
          },
        }),
      );
      await expect(fakeEntry.artifacts.list()).resolves.toMatchObject({
        artifacts: [
          {
            title: 'Dashboard',
            storage: 'published',
            managedId: 'managed-1',
            retention: 'ephemeral',
          },
        ],
      });
    } finally {
      await fsp.rm(workspace, { recursive: true, force: true });
    }
  });

  // 【補足】発行される session_update の _meta から artifacts が除かれ他のキー（keep）は残ること、
  // 形式不正な要素（文字列）は捨てて stderr に reason=malformed を記録すること、バッチ上限
  // （inputBatchLimit = 1）を超えた分は捨てて dropped=1 を記録することを確認。
  // process.stderr.write を vi.spyOn で差し替えてログ出力を捕捉し、finally で元に戻している。
  it('strips raw tool artifacts from session updates before publishing', async () => {
    const sessionId = 'sess:sanitized-artifacts';
    const publish = vi.fn().mockReturnValue(true);
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [] as BridgeClientDeferredArtifactBatch[],
      deferredArtifactInputCount: 0,
      artifacts: {
        inputBatchLimit: () => 1,
        upsertMany,
      },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: true,
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-sanitize',
          status: 'completed',
          content: [],
          _meta: {
            toolName: ToolNames.ARTIFACT,
            keep: 'visible',
            artifacts: [
              'not-an-artifact',
              { title: 'One', url: 'https://example.com/1' },
              { title: 'Two', url: 'https://example.com/2' },
            ],
          },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);

      const sessionUpdate = publish.mock.calls
        .map(([event]) => event as { type: string; data: SessionNotification })
        .find((event) => event.type === 'session_update');
      expect(sessionUpdate).toBeDefined();
      const publishedMeta = (
        sessionUpdate!.data.update as { _meta?: Record<string, unknown> }
      )._meta;
      expect(publishedMeta).toEqual({
        toolName: ToolNames.ARTIFACT,
        keep: 'visible',
      });
      expect(upsertMany).toHaveBeenCalledWith(
        [expect.objectContaining({ title: 'One' })],
        { trustedPublisher: true },
      );
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('reason=malformed');
      expect(logged).toContain('source=tool');
      expect(logged).toContain('index=0');
      expect(logged).toContain('artifact batch limit exceeded');
      expect(logged).toContain('dropped=1');
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】status が failed のツール結果でもアーティファクト（失敗レポートなど）は取り込まれ、
  // source・toolCallId・toolName が付与されることを確認。artifact ツール以外（record_artifact）由来なので
  // trustedPublisher は false になる。
  it('stores artifacts from failed tool updates before stripping session metadata', async () => {
    const sessionId = 'sess:failed-tool-artifacts';
    const publish = vi.fn().mockReturnValue(true);
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [] as BridgeClientDeferredArtifactBatch[],
      deferredArtifactInputCount: 0,
      artifacts: {
        inputBatchLimit: () => 400,
        upsertMany,
      },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: true,
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );

    await client.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-failed-artifact',
        status: 'failed',
        content: [],
        _meta: {
          toolName: 'record_artifact',
          artifacts: [
            {
              title: 'Failure report',
              workspacePath: 'reports/failure.html',
            },
          ],
        },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(upsertMany).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          title: 'Failure report',
          workspacePath: 'reports/failure.html',
          source: 'tool',
          toolCallId: 'call-failed-artifact',
          toolName: 'record_artifact',
        }),
      ],
      { trustedPublisher: false },
    );
    const sessionUpdate = publish.mock.calls
      .map(([event]) => event as { type: string; data: SessionNotification })
      .find((event) => event.type === 'session_update');
    expect(
      (sessionUpdate?.data.update as { _meta?: Record<string, unknown> })._meta,
    ).toEqual({ toolName: 'record_artifact' });
  });

  // 【補足】ファイル編集系ツール（edit）のアーティファクトの updateOnly フラグ（既存の成果物を更新するだけで、
  // 新規登録はしない。sessionArtifacts.ts の isUnmatchedWorkspaceUpdate() 参照）がストアまで渡ることを確認。
  it('forwards the update-only flag of file-write tool artifacts', async () => {
    const sessionId = 'sess:update-only-artifacts';
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish: vi.fn().mockReturnValue(true) },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [] as BridgeClientDeferredArtifactBatch[],
      deferredArtifactInputCount: 0,
      artifacts: {
        inputBatchLimit: () => 400,
        upsertMany,
      },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: true,
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );

    await client.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-edit',
        status: 'completed',
        content: [],
        _meta: {
          toolName: 'edit',
          artifacts: [
            {
              title: 'index.ts',
              storage: 'workspace',
              workspacePath: 'src/index.ts',
              updateOnly: true,
            },
          ],
        },
      },
    } as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(upsertMany).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          workspacePath: 'src/index.ts',
          toolCallId: 'call-edit',
          toolName: 'edit',
          updateOnly: true,
        }),
      ],
      { trustedPublisher: false },
    );
  });

  // 【補足】ツール結果以外の更新（plan_update）に紛れ込んだ artifacts は取り込まず、発行する
  // session_update からも取り除く（_meta が空になる）ことを確認。偽のアーティファクト登録を防ぐ。
  it('does not store artifact metadata from non-tool session updates', async () => {
    const sessionId = 'sess:non-tool-artifacts';
    const publish = vi.fn().mockReturnValue(true);
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [],
      deferredArtifactInputCount: 0,
      artifacts: {
        inputBatchLimit: () => 1,
        upsertMany,
      },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: true,
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );

    await client.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: 'plan_update',
        _meta: {
          artifacts: [{ title: 'Forged', url: 'https://example.com/forged' }],
        },
      },
    } as unknown as Parameters<BridgeClient['sessionUpdate']>[0]);

    expect(upsertMany).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'artifact_changed' }),
    );
    const sessionUpdate = publish.mock.calls
      .map(([event]) => event as { type: string; data: SessionNotification })
      .find((event) => event.type === 'session_update');
    expect(
      (sessionUpdate?.data.update as { _meta?: Record<string, unknown> })._meta,
    ).toEqual({});
  });

  // 【補足】artifact ツール以外が `artifactsTrustedPublisher: true` を自称して storage: 'published'
  // （信頼された公開物としてのみ許される種別）を登録しようとしても、取り込まれないことを確認。
  // 信頼の印は子プロセスの申告ではなくツール名などから判定される。
  it('ignores forged published trust markers from non-artifact tools', async () => {
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-bridge-artifacts-'),
    );
    try {
      const sessionId = 'sess:forged-artifacts';
      const publish = vi.fn().mockReturnValue(true);
      const fakeEntry = {
        sessionId,
        events: { publish },
        artifactWorkspaceReady: true,
        deferredArtifactBatches: [],
        deferredArtifactInputCount: 0,
        artifacts: new SessionArtifactStore({
          sessionId,
          workspaceCwd: workspace,
        }),
        pendingPermissionIds: new Set<string>(),
        pendingInteractions: new Map(),
        midTurnMessageQueue: [] as MidTurnQueueEntry[],
        settledMidTurnMessageIds: [] as string[],
        promptActive: true,
      };
      const client = new BridgeClient(
        ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
        noPermissionFlow as never,
        { request: noPermissionFlow } as never,
        0,
        Infinity,
      );

      await client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-forged',
          status: 'completed',
          content: [],
          _meta: {
            toolName: 'record_artifact',
            artifactsTrustedPublisher: true,
            artifacts: [
              {
                title: 'Forged',
                storage: 'published',
                url: 'file:///tmp/forged.html',
                managedId: 'managed-forged',
              },
            ],
          },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);

      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'session_update' }),
      );
      expect(publish).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'artifact_changed' }),
      );
      await expect(fakeEntry.artifacts.list()).resolves.toMatchObject({
        artifacts: [],
      });
    } finally {
      await fsp.rm(workspace, { recursive: true, force: true });
    }
  });

  // 【補足】フック（PostToolUse などのイベントで動くユーザー定義処理）からの通知
  // `qwen/notify/session/artifact-event` も取り込まれ、source: 'hook' と hookEventName 付きで
  // 保存・発行されることを確認。
  it('stores hook artifact events and publishes artifact_changed', async () => {
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-bridge-artifacts-'),
    );
    try {
      const sessionId = 'sess:hook-artifacts';
      const publish = vi.fn().mockReturnValue(true);
      const fakeEntry = {
        sessionId,
        events: { publish },
        artifactWorkspaceReady: true,
        deferredArtifactBatches: [],
        deferredArtifactInputCount: 0,
        artifacts: new SessionArtifactStore({
          sessionId,
          workspaceCwd: workspace,
        }),
        pendingPermissionIds: new Set<string>(),
        pendingInteractions: new Map(),
        midTurnMessageQueue: [] as MidTurnQueueEntry[],
        settledMidTurnMessageIds: [] as string[],
        promptActive: true,
      };
      const client = new BridgeClient(
        ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
        noPermissionFlow as never,
        { request: noPermissionFlow } as never,
        0,
        Infinity,
      );

      await client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        hookEventName: 'PostToolUse',
        artifacts: [
          {
            title: 'Hook dashboard',
            url: 'https://example.com/hook-dashboard',
            retention: 'ephemeral',
          },
        ],
      });

      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'artifact_changed',
          data: {
            sessionId,
            change: expect.objectContaining({
              action: 'created',
              artifact: expect.objectContaining({
                source: 'hook',
                hookEventName: 'PostToolUse',
                title: 'Hook dashboard',
                retention: 'ephemeral',
              }),
            }),
          },
        }),
      );
      await expect(fakeEntry.artifacts.list()).resolves.toMatchObject({
        artifacts: [
          {
            source: 'hook',
            hookEventName: 'PostToolUse',
            title: 'Hook dashboard',
            retention: 'ephemeral',
          },
        ],
      });
    } finally {
      await fsp.rm(workspace, { recursive: true, force: true });
    }
  });

  // 【補足】他チャネルのセッション宛てのフック由来アーティファクト通知は、エントリを引く（resolveEntry）
  // 前に捨てられ、stderr に reason=session_not_owned が記録されることを確認。
  it('drops artifact events for sessions outside this bridge channel', async () => {
    const ownedSessionId = 'sess:owned-artifacts';
    const forgedSessionId = 'sess:forged-artifacts';
    const publish = vi.fn().mockReturnValue(true);
    const resolveEntry = vi.fn((sid: string | undefined) =>
      sid === forgedSessionId
        ? {
            sessionId: forgedSessionId,
            events: { publish },
            artifacts: {
              inputBatchLimit: () => 400,
              upsertMany: vi.fn().mockResolvedValue({ changes: [] }),
            },
            pendingPermissionIds: new Set<string>(),
            pendingInteractions: new Map(),
            midTurnMessageQueue: [] as MidTurnQueueEntry[],
            settledMidTurnMessageIds: [] as string[],
          }
        : undefined,
    );
    const client = new BridgeClient(
      resolveEntry as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      (sid) => sid === ownedSessionId,
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await expect(
        client.extNotification('qwen/notify/session/artifact-event', {
          sessionId: forgedSessionId,
          artifacts: [{ title: 'Forged', url: 'https://example.com/forged' }],
        }),
      ).resolves.toBeUndefined();

      expect(resolveEntry).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('reason=session_not_owned');
      expect(logged).toContain(forgedSessionId);
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】sessionUpdate も同様に、他チャネルのセッション宛てなら一切処理せず（発行もアーティファクト
  // 登録もしない）、type=session_update / reason=session_not_owned をログに残すことを確認。
  it('drops session updates for sessions outside this bridge channel', async () => {
    const ownedSessionId = 'sess:owned-session-update';
    const forgedSessionId = 'sess:forged-session-update';
    const publish = vi.fn().mockReturnValue(true);
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const resolveEntry = vi.fn((sid: string | undefined) =>
      sid === forgedSessionId
        ? {
            sessionId: forgedSessionId,
            events: { publish },
            artifacts: {
              inputBatchLimit: () => 400,
              upsertMany,
            },
            pendingPermissionIds: new Set<string>(),
            pendingInteractions: new Map(),
            midTurnMessageQueue: [] as MidTurnQueueEntry[],
            settledMidTurnMessageIds: [] as string[],
          }
        : undefined,
    );
    const client = new BridgeClient(
      resolveEntry as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      (sid) => sid === ownedSessionId,
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await client.sessionUpdate({
        sessionId: forgedSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-forged-session-update',
          status: 'completed',
          content: [],
          _meta: {
            toolName: ToolNames.ARTIFACT,
            artifacts: [
              {
                title: 'Forged',
                storage: 'published',
                url: 'file:///tmp/forged.html',
                managedId: 'managed-forged',
              },
            ],
          },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);

      expect(resolveEntry).not.toHaveBeenCalled();
      expect(upsertMany).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('type=session_update');
      expect(logged).toContain('reason=session_not_owned');
      expect(logged).toContain(forgedSessionId);
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】復元中（markRestoreInFlight 済み）のセッションは、まだ所有扱い（ownsSession が false）に
  // なっていなくても sessionUpdate を受け付け、復元用バスへ発行することを確認。復元中の履歴を
  // 取りこぼさないための例外扱い。
  it('allows session updates during an in-flight restore on this channel', async () => {
    const sessionId = 'sess:restore-session-update';
    const publish = vi.fn().mockReturnValue(true);
    const client = new BridgeClient(
      (() => undefined) as never,
      ((sid: string) => (sid === sessionId ? { publish } : undefined)) as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      () => false,
    );
    client.markRestoreInFlight(sessionId);
    try {
      await client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'restored' },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);

      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'session_update',
          data: expect.objectContaining({ sessionId }),
        }),
      );
    } finally {
      client.clearRestoreInFlight(sessionId);
    }
  });

  // 【補足】復元を諦めた（markRestoreAbandoned）セッションへの遅延通知は、墓標（tombstone）の有効期限
  // （TTL）を過ぎても遮断され続けることを確認。Date.now を vi.spyOn で差し替え、1,000ms で放棄 →
  // 61,001ms（60 秒超）時点で通知を送り、発行されないことを見る。その後、改めて markRestoreInFlight すれば
  // 通知が通るようになる（フェンスが解除される）ことも確認する。
  it('keeps abandoned restore notifications fenced beyond the tombstone TTL', async () => {
    const sessionId = 'sess:abandoned-restore';
    const publish = vi.fn().mockReturnValue(true);
    const onGenerationEvent = vi.fn();
    const client = new BridgeClient(
      (() => ({ events: { publish } })) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      () => true,
      undefined,
      undefined,
      onGenerationEvent,
    );
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValueOnce(1_000);
      client.markRestoreAbandoned(sessionId);
      now.mockReturnValue(61_001);

      await client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'late' },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);
      await client.extNotification('qwen/notify/session/generation/event', {
        v: 1,
        sessionId,
        requestId: 'late-generation',
        event: { type: 'started', model: 'qwen', modelSource: 'main' },
      });

      expect(publish).not.toHaveBeenCalled();
      expect(onGenerationEvent).not.toHaveBeenCalled();
      client.markRestoreInFlight(sessionId);
      await client.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'settled' },
        },
      } as Parameters<BridgeClient['sessionUpdate']>[0]);
      await client.extNotification('qwen/notify/session/generation/event', {
        v: 1,
        sessionId,
        requestId: 'settled-generation',
        event: { type: 'started', model: 'qwen', modelSource: 'main' },
      });
      expect(publish).toHaveBeenCalledOnce();
      expect(onGenerationEvent).toHaveBeenCalledOnce();
      client.clearRestoreInFlight(sessionId);
    } finally {
      now.mockRestore();
    }
  });

  // 【補足】要求単位の生成イベント `qwen/notify/session/generation/event` のうち reset イベントが
  // onGenerationEvent（位置 13）へ転送されることを確認。
  it('forwards a generation reset event', async () => {
    const sessionId = 'sess:generation-reset';
    const onGenerationEvent = vi.fn();
    const client = new BridgeClient(
      (() => ({ events: { publish: vi.fn() } })) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      () => true,
      undefined,
      undefined,
      onGenerationEvent,
    );

    await client.extNotification('qwen/notify/session/generation/event', {
      v: 1,
      sessionId,
      requestId: 'btw-request',
      event: { type: 'reset' },
    });

    expect(onGenerationEvent).toHaveBeenCalledWith(sessionId, {
      type: 'reset',
      requestId: 'btw-request',
    });
  });

  // 【補足】復元中のセッションは未所有扱いでもフック由来のアーティファクト通知を受け付けることを確認
  // （sessionUpdate の場合と同じ例外扱い）。
  it('allows artifact events during an in-flight restore on this channel', async () => {
    const sessionId = 'sess:restore-artifact-event';
    const publish = vi.fn().mockReturnValue(true);
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [],
      deferredArtifactInputCount: 0,
      artifacts: {
        inputBatchLimit: () => 400,
        upsertMany,
      },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      () => false,
    );
    client.markRestoreInFlight(sessionId);
    try {
      await client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        hookEventName: 'PostToolUse',
        artifacts: [
          {
            title: 'Restored hook artifact',
            url: 'https://example.com/restored-hook',
          },
        ],
      });

      expect(upsertMany).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            source: 'hook',
            hookEventName: 'PostToolUse',
            title: 'Restored hook artifact',
          }),
        ],
        undefined,
      );
    } finally {
      client.clearRestoreInFlight(sessionId);
    }
  });

  // 【補足】ストアへの登録（upsertMany）が失敗しても通知処理は例外を外に出さずに終わり、
  // artifact_changed は発行せず、エラー名とスタックトレースを含むログを stderr に残すことを確認。
  it('logs and drops artifact events when store ingestion fails', async () => {
    const sessionId = 'sess:artifact-error';
    const publish = vi.fn().mockReturnValue(true);
    const fakeEntry = {
      sessionId,
      events: { publish },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [],
      deferredArtifactInputCount: 0,
      artifacts: {
        inputBatchLimit: () => 400,
        upsertMany: vi
          .fn()
          .mockRejectedValue(new Error('artifact store unavailable')),
      },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: true,
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await expect(
        client.extNotification('qwen/notify/session/artifact-event', {
          sessionId,
          artifacts: [{ title: 'Dropped', url: 'https://example.com/drop' }],
        }),
      ).resolves.toBeUndefined();
      expect(publish).not.toHaveBeenCalled();
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('artifact store unavailable');
      expect(logged).toContain('"name":"Error"');
      expect(logged).toContain('"stack":');
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】1 回の通知に上限（inputBatchLimit = 2）を超える件数が含まれる場合、超過分は変換（map）すら
  // せずに捨てることを確認。3 件目は title の getter が例外を投げるよう Object.defineProperty で細工しており、
  // 触れられたらテストが失敗する仕掛けになっている（巨大な入力を全件走査しないことの検証）。
  it('caps oversized artifact event batches before store ingestion', async () => {
    const sessionId = 'sess:artifact-batch-cap';
    const publish = vi.fn().mockReturnValue(true);
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [],
      deferredArtifactInputCount: 0,
      artifacts: {
        inputBatchLimit: () => 2,
        upsertMany,
      },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: true,
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const lateArtifact = {};
    Object.defineProperty(lateArtifact, 'title', {
      get: () => {
        throw new Error('artifact past cap should not be mapped');
      },
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        artifacts: [
          { title: 'One', url: 'https://example.com/1' },
          { title: 'Two', url: 'https://example.com/2' },
          lateArtifact,
        ],
      });

      expect(upsertMany).toHaveBeenCalledWith(
        [
          expect.objectContaining({ title: 'One' }),
          expect.objectContaining({ title: 'Two' }),
        ],
        undefined,
      );
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('artifact batch limit exceeded');
      expect(logged).toContain('dropped=1');
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】ワークスペース未準備時に保留したバッチは、drainDeferredSessionArtifacts() で書き込みに
  // 成功したものだけキューから外れることを確認。1 回目の drain は最初の書き込みが失敗して例外になり、
  // キュー（2 バッチ・2 件）はそのまま残る。2 回目で 'one' を再試行して 'two' まで進み、キューが空になる。
  it('retains deferred artifact batches until each write succeeds', async () => {
    const sessionId = 'sess:deferred-artifact-retry';
    const upsertMany = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient artifact failure'))
      .mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish: vi.fn().mockReturnValue(true) },
      artifactWorkspaceReady: false,
      deferredArtifactBatches: [] as BridgeClientDeferredArtifactBatch[],
      deferredArtifactInputCount: 0,
      artifacts: { inputBatchLimit: () => 2, upsertMany },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const emit = (title: string) =>
      client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        artifacts: [{ title, url: `https://example.com/${title}` }],
      });

    await emit('one');
    await emit('two');
    fakeEntry.artifactWorkspaceReady = true;

    await expect(
      client.drainDeferredSessionArtifacts(fakeEntry as never),
    ).rejects.toThrow('Deferred artifact ingestion failed');
    expect(fakeEntry.deferredArtifactBatches).toHaveLength(2);
    expect(fakeEntry.deferredArtifactInputCount).toBe(2);

    await client.drainDeferredSessionArtifacts(fakeEntry as never);
    expect(
      upsertMany.mock.calls.map(([artifacts]) => artifacts[0]?.title),
    ).toEqual(['one', 'one', 'two']);
    expect(fakeEntry.deferredArtifactBatches).toEqual([]);
    expect(fakeEntry.deferredArtifactInputCount).toBe(0);
  });

  // 【補足】ワークスペースが準備済み扱いでも prepareArtifactWorkspace() が失敗したら、バッチを捨てずに
  // 保留キューへ回すことを確認。2 回目の prepare は保留分を drain する実装にしてあり（clientRef で自身の
  // client を参照）、'one' → 'two' の順で取り込まれ、キューが空になることを見る。
  it('defers a ready artifact batch when workspace preparation fails', async () => {
    const sessionId = 'sess:deferred-artifact-prepare';
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const clientRef: { current?: BridgeClient } = {};
    const fakeEntry = {
      sessionId,
      events: { publish: vi.fn().mockReturnValue(true) },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [] as BridgeClientDeferredArtifactBatch[],
      deferredArtifactInputCount: 0,
      artifacts: { inputBatchLimit: () => 2, upsertMany },
      prepareArtifactWorkspace: vi
        .fn()
        .mockRejectedValueOnce(new Error('transient preparation failure'))
        .mockImplementation(() =>
          clientRef.current!.drainDeferredSessionArtifacts(fakeEntry as never),
        ),
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    clientRef.current = client;
    const emit = (title: string) =>
      client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        artifacts: [{ title, url: `https://example.com/${title}` }],
      });

    await expect(emit('one')).resolves.toBeUndefined();
    expect(upsertMany).not.toHaveBeenCalled();
    expect(fakeEntry.deferredArtifactBatches).toHaveLength(1);
    expect(fakeEntry.deferredArtifactInputCount).toBe(1);

    await emit('two');
    expect(
      upsertMany.mock.calls.map(([artifacts]) => artifacts[0]?.title),
    ).toEqual(['one', 'two']);
    expect(fakeEntry.deferredArtifactBatches).toEqual([]);
    expect(fakeEntry.deferredArtifactInputCount).toBe(0);
  });

  // 【補足】保留キュー全体の件数も上限（2）で抑えられ、超えた場合は古いもの（'one'）から捨てられることを確認。
  // ワークスペースが有効になるまで無制限にメモリを使わないため。
  it('caps deferred artifacts across batches before workspace activation', async () => {
    const sessionId = 'sess:deferred-artifact-cap';
    const upsertMany = vi.fn().mockResolvedValue({ changes: [] });
    const fakeEntry = {
      sessionId,
      events: { publish: vi.fn().mockReturnValue(true) },
      artifactWorkspaceReady: false,
      deferredArtifactBatches: [] as BridgeClientDeferredArtifactBatch[],
      deferredArtifactInputCount: 0,
      artifacts: { inputBatchLimit: () => 2, upsertMany },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const emit = (title: string) =>
      client.extNotification('qwen/notify/session/artifact-event', {
        sessionId,
        artifacts: [{ title, url: `https://example.com/${title}` }],
      });

    await emit('one');
    await emit('two');
    await emit('three');
    expect(fakeEntry.deferredArtifactInputCount).toBe(2);
    expect(
      fakeEntry.deferredArtifactBatches.map(
        (batch) => batch.artifacts[0]?.title,
      ),
    ).toEqual(['two', 'three']);

    fakeEntry.artifactWorkspaceReady = true;
    await client.drainDeferredSessionArtifacts(fakeEntry as never);
    expect(
      upsertMany.mock.calls.map(([artifacts]) => artifacts[0]?.title),
    ).toEqual(['two', 'three']);
  });

  // 【補足】プロンプトが実行中でない（promptActive: false）とき、つまり子プロセス主導のターンで届いた
  // フック由来のアーティファクトも、toolName・toolCallId 付きで保存・発行されることを確認。
  it('stores hook artifact events for child-initiated turns', async () => {
    const sessionId = 'sess:child-artifacts';
    const publish = vi.fn().mockReturnValue(true);
    const workspace = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-bridge-artifacts-'),
    );
    const fakeEntry = {
      sessionId,
      events: { publish },
      artifactWorkspaceReady: true,
      deferredArtifactBatches: [],
      deferredArtifactInputCount: 0,
      artifacts: new SessionArtifactStore({
        sessionId,
        workspaceCwd: workspace,
      }),
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: false,
    };
    const client = new BridgeClient(
      ((sid: string) => (sid === sessionId ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    try {
      await expect(
        client.extNotification('qwen/notify/session/artifact-event', {
          sessionId,
          source: 'hook',
          hookEventName: 'PostToolUse',
          toolName: 'read_file',
          toolCallId: 'call-idle',
          artifacts: [{ title: 'Idle', url: 'https://example.com/idle' }],
        }),
      ).resolves.toBeUndefined();
      await expect(fakeEntry.artifacts.list()).resolves.toMatchObject({
        artifacts: [
          expect.objectContaining({
            title: 'Idle',
            source: 'hook',
            hookEventName: 'PostToolUse',
            toolName: 'read_file',
            toolCallId: 'call-idle',
          }),
        ],
      });
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'artifact_changed',
        }),
      );
    } finally {
      await fsp.rm(workspace, { recursive: true, force: true });
    }
  });

  // 【補足】エントリが存在しない（未知の）セッション宛てのアーティファクト通知はログを残して捨てることを確認。
  it('logs and drops artifact events for unknown sessions', async () => {
    const client = new BridgeClient(
      (() => undefined) as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await expect(
        client.extNotification('qwen/notify/session/artifact-event', {
          sessionId: 'sess:missing',
          artifacts: [{ title: 'Lost', url: 'https://example.com/lost' }],
        }),
      ).resolves.toBeUndefined();
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('reason=session_not_found');
      expect(logged).toContain('sess:missing');
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】sessionId が無い、artifacts が配列でない、といった不正な通知はセッションを引く前に捨て、
  // reason=malformed と session=<missing> / session=<ID> をログに残すことを確認。
  it('logs and drops malformed artifact events before resolving a session', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const resolveEntry = vi.fn(() => ({
      sessionId: 'sess:malformed',
      events: { publish },
      artifacts: new SessionArtifactStore({
        sessionId: 'sess:malformed',
        workspaceCwd: process.cwd(),
      }),
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      promptActive: true,
    }));
    const client = new BridgeClient(
      resolveEntry as never,
      noPermissionFlow as never,
      { request: noPermissionFlow } as never,
      0,
      Infinity,
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      await expect(
        client.extNotification('qwen/notify/session/artifact-event', {
          artifacts: [{ title: 'Missing session' }],
        }),
      ).resolves.toBeUndefined();
      await expect(
        client.extNotification('qwen/notify/session/artifact-event', {
          sessionId: 'sess:malformed',
          artifacts: 'not-array',
        }),
      ).resolves.toBeUndefined();

      expect(resolveEntry).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      const logged = stderr.mock.calls.map((call) => String(call[0])).join('');
      expect(logged).toContain('reason=malformed');
      expect(logged).toContain('session=<missing>');
      expect(logged).toContain('session=sess:malformed');
    } finally {
      stderr.mockRestore();
    }
  });
});

/**
 * Wenshao review #4335 / 3271978365 — `requestPermission`'s pre-publish
 * `CancelSentinelCollisionError` guard prevents an orphan SSE
 * `permission_request` event from being emitted when an agent's
 * `allowedOptionIds` legitimately contains '__cancelled__'. The
 * mediator-level test (`permissionMediator.test.ts:330`) covers the
 * issue-time collision detection inside `mediator.request`, but
 * BridgeClient layers a separate pre-publish check whose distinct
 * purpose — preventing orphan SSE frames — needs its own test.
 *
 * 日本語
 * Wenshao レビュー #4335 / 3271978365 — `requestPermission` の発行前の
 * `CancelSentinelCollisionError` ガードは、エージェントの `allowedOptionIds` が（正当に）
 * '__cancelled__' を含んでいる場合に、孤立した SSE の `permission_request` イベントが出てしまうのを防ぐ。
 * mediator レベルのテスト（`permissionMediator.test.ts:330`）は `mediator.request` 内部での発行時の
 * 衝突検出をカバーしているが、BridgeClient はそれとは別に発行前のチェックを重ねており、その目的
 * （孤立した SSE フレームを防ぐこと）は別物なので独自のテストが必要。
 * 【補足】CANCEL_VOTE_SENTINEL（'__cancelled__'）は permissionMediator.ts で「キャンセル票」を表す
 * 予約済みの選択肢 ID。エージェントが同じ ID の選択肢を出すと、キャンセルと区別できなくなる。
 * 【補足】孤立（orphan）フレーム＝クライアントには権限要求が表示されたのに、対応する保留状態が
 * サーバー側に存在せず、誰も応答できない要求のこと。
 */
describe('BridgeClient — requestPermission pre-publish collision guard', () => {
  it('throws CancelSentinelCollisionError BEFORE publishing on the events bus', async () => {
    // Arrange: a fake session entry whose `events.publish` is a spy.
    // If the collision check ran AFTER publish, this would record a
    // call and the assertion below would fail.
    // 準備（Arrange）: `events.publish` がスパイになっている偽のセッションエントリ。
    // 衝突チェックが publish の「後」に走るなら呼び出しが記録され、下のアサーションが失敗する。
    const publish = vi.fn().mockReturnValue(true);
    const fakeEntry = {
      sessionId: 'sess:test',
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
      events: { publish },
      activePromptOriginatorClientId: undefined,
    };

    const noPermissionFlow = () => {
      throw new Error('test: not reachable on collision-throw path');
    };
    // Wenshao review #4335 / 3272581569 — narrowed mediator type
    // means the stub only needs `request`.
    // Wenshao レビュー #4335 / 3272581569 — mediator の型が絞り込まれたので、スタブは `request` だけでよい。
    const throwerMediator = { request: noPermissionFlow } as never;
    const client = new BridgeClient(
      ((sid: string) => (sid === 'sess:test' ? fakeEntry : undefined)) as never,
      noPermissionFlow as never,
      throwerMediator,
      0,
      Infinity,
    );

    // Act + Assert: a sentinel-colliding option causes the bridge
    // client to throw before reaching publish.
    // 実行（Act）＋検証（Assert）: 番兵値と衝突する選択肢があると、BridgeClient は publish に
    // 到達する前に例外を投げる。
    await expect(
      client.requestPermission({
        sessionId: 'sess:test',
        toolCall: { toolCallId: 'tc-1', title: 'rm -rf /' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          {
            optionId: CANCEL_VOTE_SENTINEL,
            name: 'Adversarial label',
            kind: 'allow_once',
          },
        ],
      }),
    ).rejects.toThrow(CancelSentinelCollisionError);

    // The crucial post-condition: no SSE frame went out.
    // 最も重要な事後条件: SSE フレームは 1 つも出ていない。
    expect(publish).not.toHaveBeenCalled();
    // And the cap-index was never touched (only added AFTER publish).
    // そして上限管理用の索引（pendingPermissionIds）にも触れていない（追加は publish の後でのみ行われる）。
    expect(fakeEntry.pendingPermissionIds.size).toBe(0);
  });
});

// 【補足】pending interaction（保留中の人間とのやり取り）の分類の検証。requestPermission() は
// mediator.request() の解決を待つ間、entry.pendingInteractions に「UI が描画できる形」のスナップショットを
// 登録する（HTTP クライアントがポーリングで取得できるように）。種類は通常の権限要求（permission）と、
// ask_user_question ツールによるユーザーへの質問（user_question）がある。
// 各テストは、外から resolveRequest を呼ぶまで解決しない Promise を mediator.request に返させ、
// 「保留中」の状態を観察してから解決し、登録が消えることを確認するという同じ手順を取る。
describe('BridgeClient — pending interaction classification', () => {
  // 【補足】シェル実行（kind: execute）の権限要求が、type・title・input（rawInput）を持つ action として
  // 登録され、要求の解決後に削除されることを確認。
  it('tracks a render-ready permission action until it resolves', async () => {
    const pendingInteractions = new Map<string, BridgePendingInteraction>();
    let resolveRequest:
      | ((value: { kind: 'cancelled'; reason: 'agent_cancelled' }) => void)
      | undefined;
    const entry = {
      sessionId: 'sess:permission',
      pendingPermissionIds: new Set<string>(),
      pendingInteractions,
      events: { publish: vi.fn().mockReturnValue(true) },
      activePromptOriginatorClientId: undefined,
    };
    const client = new BridgeClient(
      ((sessionId: string) =>
        sessionId === entry.sessionId ? entry : undefined) as never,
      (() => undefined) as never,
      {
        request: () =>
          new Promise((resolve) => {
            resolveRequest = resolve as typeof resolveRequest;
          }),
      } as never,
      0,
      Infinity,
    );

    const request = client.requestPermission({
      sessionId: entry.sessionId,
      toolCall: {
        toolCallId: 'shell-1',
        title: 'Run cleanup command',
        kind: 'execute',
        content: [{ type: 'content', content: { type: 'text', text: 'rm' } }],
        locations: [{ path: '/workspace' }],
        rawInput: { command: 'rm -rf build-cache' },
      },
      options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
    });

    await vi.waitFor(() => {
      expect(pendingInteractions.size).toBe(1);
    });
    expect([...pendingInteractions.values()]).toEqual([
      expect.objectContaining({
        kind: 'permission',
        action: expect.objectContaining({
          type: 'execute',
          title: 'Run cleanup command',
          input: { command: 'rm -rf build-cache' },
        }),
        options: [expect.objectContaining({ optionId: 'allow' })],
      }),
    ]);

    resolveRequest!({ kind: 'cancelled', reason: 'agent_cancelled' });
    await request;
    expect(pendingInteractions.size).toBe(0);
  });

  // 【補足】_meta.qwenInteractionKind が 'user_question' の要求は user_question として登録され、
  // _meta.qwenQuestions の各質問に回答キー（answerKey: '0' 始まり）が振られることを確認。
  // 解決後は pendingInteractions と pendingPermissionIds の両方から消える。
  it('tracks and releases ask_user_question details by request id', async () => {
    const pendingInteractions = new Map<string, BridgePendingInteraction>();
    let resolveRequest:
      | ((value: { kind: 'cancelled'; reason: 'agent_cancelled' }) => void)
      | undefined;
    const entry = {
      sessionId: 'sess:question',
      pendingPermissionIds: new Set<string>(),
      pendingInteractions,
      events: { publish: vi.fn().mockReturnValue(true) },
      activePromptOriginatorClientId: undefined,
    };
    const client = new BridgeClient(
      ((sessionId: string) =>
        sessionId === entry.sessionId ? entry : undefined) as never,
      (() => undefined) as never,
      {
        request: () =>
          new Promise((resolve) => {
            resolveRequest = resolve as typeof resolveRequest;
          }),
      } as never,
      0,
      Infinity,
    );

    const request = client.requestPermission({
      sessionId: entry.sessionId,
      toolCall: {
        toolCallId: 'ask-1',
        title: 'Need an answer',
        _meta: {
          qwenInteractionKind: 'user_question',
          qwenQuestions: [
            {
              header: 'Direction',
              question: 'Which implementation should be used?',
              options: [{ label: 'Polling' }, { label: 'SSE' }],
            },
          ],
        },
      },
      options: [{ optionId: 'answer', name: 'Answer', kind: 'allow_once' }],
    });

    await vi.waitFor(() => {
      expect(pendingInteractions.size).toBe(1);
    });
    expect([...pendingInteractions.values()]).toEqual([
      expect.objectContaining({
        kind: 'user_question',
        title: 'Need an answer',
        questions: [
          expect.objectContaining({
            question: 'Which implementation should be used?',
            answerKey: '0',
          }),
        ],
        options: [expect.objectContaining({ optionId: 'answer' })],
      }),
    ]);

    resolveRequest!({ kind: 'cancelled', reason: 'agent_cancelled' });
    await request;
    expect(pendingInteractions.size).toBe(0);
    expect(entry.pendingPermissionIds.size).toBe(0);
  });

  // 【補足】_meta に質問が無い場合は rawInput.questions から質問を取り出し、連番の回答キーを振ることを確認。
  it('uses rawInput questions and assigns sequential answer keys', async () => {
    const pendingInteractions = new Map<string, BridgePendingInteraction>();
    let resolveRequest:
      | ((value: { kind: 'cancelled'; reason: 'agent_cancelled' }) => void)
      | undefined;
    const entry = {
      sessionId: 'sess:raw-input-questions',
      pendingPermissionIds: new Set<string>(),
      pendingInteractions,
      events: { publish: vi.fn().mockReturnValue(true) },
      activePromptOriginatorClientId: undefined,
    };
    const client = new BridgeClient(
      ((sessionId: string) =>
        sessionId === entry.sessionId ? entry : undefined) as never,
      (() => undefined) as never,
      {
        request: () =>
          new Promise((resolve) => {
            resolveRequest = resolve as typeof resolveRequest;
          }),
      } as never,
      0,
      Infinity,
    );

    const request = client.requestPermission({
      sessionId: entry.sessionId,
      toolCall: {
        toolCallId: 'ask-raw-input',
        _meta: { qwenInteractionKind: 'user_question' },
        rawInput: {
          questions: [
            { header: 'One', question: 'First question?' },
            { header: 'Two', question: 'Second question?' },
          ],
        },
      },
      options: [{ optionId: 'answer', name: 'Answer', kind: 'allow_once' }],
    });

    await vi.waitFor(() => {
      expect(pendingInteractions.size).toBe(1);
    });
    expect([...pendingInteractions.values()][0]).toMatchObject({
      kind: 'user_question',
      questions: [
        { answerKey: '0', question: 'First question?' },
        { answerKey: '1', question: 'Second question?' },
      ],
    });

    resolveRequest!({ kind: 'cancelled', reason: 'agent_cancelled' });
    await request;
  });

  // 【補足】toolCall が null のような壊れた要求で詳細の正規化に失敗しても、空の action を持つ汎用の
  // 権限スナップショットとして登録し、利用者が応答できる状態を保つことを確認。
  it('keeps a generic permission snapshot when detail normalization fails', async () => {
    const pendingInteractions = new Map<string, BridgePendingInteraction>();
    let resolveRequest:
      | ((value: { kind: 'cancelled'; reason: 'agent_cancelled' }) => void)
      | undefined;
    const entry = {
      sessionId: 'sess:fallback',
      pendingPermissionIds: new Set<string>(),
      pendingInteractions,
      events: { publish: vi.fn().mockReturnValue(true) },
      activePromptOriginatorClientId: undefined,
    };
    const client = new BridgeClient(
      ((sessionId: string) =>
        sessionId === entry.sessionId ? entry : undefined) as never,
      (() => undefined) as never,
      {
        request: () =>
          new Promise((resolve) => {
            resolveRequest = resolve as typeof resolveRequest;
          }),
      } as never,
      0,
      Infinity,
    );

    const request = client.requestPermission({
      sessionId: entry.sessionId,
      toolCall: null as unknown as RequestPermissionRequest['toolCall'],
      options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }],
    });

    await vi.waitFor(() => {
      expect(pendingInteractions.size).toBe(1);
    });
    expect([...pendingInteractions.values()]).toEqual([
      expect.objectContaining({
        kind: 'permission',
        action: {},
        options: [expect.objectContaining({ optionId: 'allow' })],
      }),
    ]);

    resolveRequest!({ kind: 'cancelled', reason: 'agent_cancelled' });
    await request;
    expect(pendingInteractions.size).toBe(0);
  });
});

/**
 * `extMethod` is the daemon's answer to the ACP child's
 * `craft/drainMidTurnQueue` call (web-shell mid-turn drain). Desktop answers
 * the same method from its own in-memory queue; in `qwen serve` the BridgeClient
 * answers it from `SessionEntry.midTurnMessageQueue`. Without this the SDK's
 * ClientSideConnection would reject the call with -32601 and the child would
 * latch the drain as unavailable for the whole session.
 *
 * 日本語
 * `extMethod` は、ACP の子プロセスが呼ぶ `craft/drainMidTurnQueue`（web-shell の mid-turn drain）に対する
 * デーモン側の応答である。デスクトップ版は同じメソッドに自前のメモリ上のキューから応答し、`qwen serve` では
 * BridgeClient が `SessionEntry.midTurnMessageQueue` から応答する。これが無いと SDK の
 * ClientSideConnection はこの呼び出しを -32601（メソッド無し）で拒否し、子プロセスはそのセッションの間ずっと
 * drain を「利用不可」として固定してしまう。
 * 【補足】mid-turn キュー＝エージェントがターンを実行している最中に、ブラウザから送られた追加の指示
 * （steering メッセージ）を溜めるキュー。子プロセスはツール呼び出しの合間などにこのメソッドで取り出し、
 * 実行中のターンへ差し込む。取り出したメッセージは MID_TURN_MESSAGE_INJECTED_EVENT としてブラウザにも
 * エコーされ、再調整用リング（MID_TURN_RECONCILIATION_RING_SIZE 件）で取りこぼしに備える。
 */
describe('BridgeClient — mid-turn queue drain (craft/drainMidTurnQueue)', () => {
  const thrower = () => {
    throw new Error('test: permission flow should not run');
  };

  // 【補足】mid-turn キューのテスト用に、指定セッションのエントリだけを解決する BridgeClient を作るヘルパー。
  // attachments・pendingPromptList・settledMidTurnMessageIds は省略時に空の既定値で補う。
  // ownsSession は位置 10（省略時は既定の () => true）。
  function makeClientWithEntry(
    sessionId: string,
    entry:
      | {
          sessionId: string;
          midTurnMessageQueue: MidTurnQueueEntry[];
          settledMidTurnMessageIds?: string[];
          pendingPromptList?: PendingPromptEntry[];
          events: { publish: ReturnType<typeof vi.fn> };
          backgroundTurn?: BridgeClientSessionEntry['backgroundTurn'];
          activePromptId?: string;
          promptActive?: boolean;
          attachments?: SessionAttachmentStore;
        }
      | undefined,
    ownsSession?: (sessionId: string) => boolean,
  ): BridgeClient {
    const resolvedEntry = entry
      ? {
          ...entry,
          attachments: entry.attachments ?? new SessionAttachmentStore(),
          pendingPromptList: entry.pendingPromptList ?? [],
          settledMidTurnMessageIds: entry.settledMidTurnMessageIds ?? [],
        }
      : undefined;
    return new BridgeClient(
      ((sid: string) =>
        sid === sessionId ? resolvedEntry : undefined) as never,
      thrower as never,
      { request: thrower } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      ownsSession as never,
    );
  }

  // 【補足】キューから steering メッセージを取り出せるのは、現在アクティブなプロンプト（'new-rpc'）を
  // 名乗る drain だけであることを確認。終わりかけの古い自動ターン（'old-auto'）、未知の ID、数値（42）の
  // drain ではキューに触れない（別のターンにメッセージを誤って渡さないため）。
  it.each(['new-rpc', 'old-auto', 'unknown', 42])(
    'validates drain ownership before removing steering: %s',
    async (promptId) => {
      const publish = vi.fn().mockReturnValue(true);
      const queue = [{ messageId: 'mid-1', text: 'Check the result' }];
      const client = makeClientWithEntry('sess:drain', {
        sessionId: 'sess:drain',
        promptActive: true,
        activePromptId: 'new-rpc',
        backgroundTurn: {
          turnId: 'old-auto',
          taskId: 'task',
          kind: 'agent',
          startedAt: 1,
        },
        midTurnMessageQueue: queue,
        events: { publish },
      });
      const result = await client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:drain',
        promptId,
      });
      if (promptId === 'new-rpc') {
        expect(result['messages']).toEqual(['Check the result']);
        expect(queue).toHaveLength(0);
        expect(publish).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'mid_turn_message_injected',
            promptId,
          }),
        );
      } else {
        expect(result['messages']).toEqual([]);
        expect(queue).toEqual([
          { messageId: 'mid-1', text: 'Check the result' },
        ]);
        expect(publish).not.toHaveBeenCalled();
      }
    },
  );

  // 【補足】通常のプロンプトが無くバックグラウンドターンだけが動いている場合、そのターン ID（'old-auto'）を
  // 名乗れば Todo Stop Guard の継続（craft/claimTodoStopGuardContinuation: Todo が残っているのに終わろうとした
  // ターンを続けさせるモデル送信を、現在の FIFO 所有者に割り当てる要求）を取得でき、mid-turn キューも
  // drain できることを確認。promptId 無しの claim は
  // 取得できない（claimed: false）。drain したメッセージ ID は settledMidTurnMessageIds に記録される。
  it('lets a background-only execution drain and claim its continuation', async () => {
    const queue = [{ messageId: 'mid-1', text: 'Check the result' }];
    const settledMidTurnMessageIds: string[] = [];
    const client = makeClientWithEntry('sess:drain', {
      sessionId: 'sess:drain',
      promptActive: false,
      backgroundTurn: {
        turnId: 'old-auto',
        taskId: 'task',
        kind: 'agent',
        startedAt: 1,
      },
      midTurnMessageQueue: queue,
      settledMidTurnMessageIds,
      pendingPromptList: [],
      events: { publish: vi.fn().mockReturnValue(true) },
    });
    await expect(
      client.extMethod('craft/claimTodoStopGuardContinuation', {
        sessionId: 'sess:drain',
      }),
    ).resolves.toEqual({ claimed: false, hasQueuedPrompt: false });
    await expect(
      client.extMethod('craft/claimTodoStopGuardContinuation', {
        sessionId: 'sess:drain',
        promptId: 'old-auto',
      }),
    ).resolves.toEqual({ claimed: true, hasQueuedPrompt: false });
    const result = await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:drain',
      promptId: 'old-auto',
    });
    expect(result['messages']).toEqual(['Check the result']);
    expect(queue).toEqual([]);
    expect(settledMidTurnMessageIds).toEqual(['mid-1']);
  });

  // 【補足】promptId 省略時、古い activePromptId（'stale-prompt'）ではなくバックグラウンドターンの ID で
  // drain・イベント発行されることを確認。
  it('drains with the background turn id when promptId is omitted', async () => {
    // R1-14 (#11768): with promptActive false and no requestedPromptId, the
    // drain ownership chain resolves through the middle term —
    // entry.backgroundTurn.turnId (currentTurnMetadata) — before falling
    // back to activePromptId. A background-only execution must therefore
    // drain and stamp its injected frames with the background turn id even
    // though the caller sent no promptId.
    // R1-14 (#11768): promptActive が false で requestedPromptId も無い場合、drain の所有者判定の連鎖は
    // 中間の項 — entry.backgroundTurn.turnId（currentTurnMetadata）— で解決され、activePromptId への
    // フォールバックはその後になる。したがってバックグラウンドのみの実行では、呼び出し元が promptId を
    // 送らなくても drain でき、差し込んだフレームにはバックグラウンドターンの ID が付かなければならない。
    const publish = vi.fn().mockReturnValue(true);
    const queue = [{ messageId: 'mid-1', text: 'Check the result' }];
    const settledMidTurnMessageIds: string[] = [];
    const client = makeClientWithEntry('sess:drain', {
      sessionId: 'sess:drain',
      promptActive: false,
      activePromptId: 'stale-prompt',
      backgroundTurn: {
        turnId: 'bg-turn-1',
        taskId: 'task',
        kind: 'agent',
        startedAt: 1,
      },
      midTurnMessageQueue: queue,
      settledMidTurnMessageIds,
      pendingPromptList: [],
      events: { publish },
    });

    const result = await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:drain',
    });

    expect(result['messages']).toEqual(['Check the result']);
    expect(queue).toEqual([]);
    expect(settledMidTurnMessageIds).toEqual(['mid-1']);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ promptId: 'bg-turn-1' }),
    );
  });

  // 【補足】drain の基本動作を確認する:
  //   1. キュー内の全メッセージ（queueOnly の内部メッセージを含む）が順番どおり messages / items として返る。
  //   2. キューは空になり、全メッセージ ID が再調整用リング（settledMidTurnMessageIds）に入る。
  //   3. ブラウザ向けのエコーフレームは 1 つだけで、queueOnly（'<realtime_delegation />' のような
  //      内部用の指示）は含まれない。また、このフレームには originatorClientId が付かない
  //      （【推測】複数クライアント由来のメッセージをまとめたセッション全体向けのフレームであるため）。
  it('drains the queue, returns the messages, and publishes one injected frame', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'sess:drain',
      activePromptId: 'prompt-drain',
      midTurnMessageQueue: [
        {
          messageId: 'mid-1',
          text: 'first',
          originatorClientId: 'client-1',
        },
        {
          messageId: 'internal',
          text: '<realtime_delegation />',
          queueOnly: true,
        },
        {
          messageId: 'anonymous-ui',
          text: 'anonymous ordinary',
        },
        {
          messageId: 'mid-2',
          text: 'second',
          originatorClientId: 'client-2',
        },
      ],
      settledMidTurnMessageIds: [],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:drain', entry);

    const result = await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:drain',
    });

    expect(result).toEqual({
      messages: [
        'first',
        '<realtime_delegation />',
        'anonymous ordinary',
        'second',
      ],
      items: [
        {
          messageId: 'mid-1',
          displayText: 'first',
          content: [{ type: 'text', text: 'first' }],
        },
        {
          messageId: 'internal',
          displayText: '<realtime_delegation />',
          content: [{ type: 'text', text: '<realtime_delegation />' }],
          queueOnly: true,
        },
        {
          messageId: 'anonymous-ui',
          displayText: 'anonymous ordinary',
          content: [{ type: 'text', text: 'anonymous ordinary' }],
        },
        {
          messageId: 'mid-2',
          displayText: 'second',
          content: [{ type: 'text', text: 'second' }],
        },
      ],
      hasQueuedPrompt: false,
    });
    // Queue emptied so the same messages can't be re-injected on the next batch.
    // 次のバッチで同じメッセージが再注入されないよう、キューは空になる。
    expect(entry.midTurnMessageQueue).toEqual([]);
    // Stable ids land in the reconciliation ring so a client that missed the
    // echo frame (or refreshed) can tell "already injected" from "dropped".
    // 安定した ID が再調整用リングに入るので、エコーフレームを取りこぼした（またはリロードした）
    // クライアントでも「注入済み」と「破棄された」を区別できる。
    expect(entry.settledMidTurnMessageIds).toEqual([
      'mid-1',
      'internal',
      'anonymous-ui',
      'mid-2',
    ]);
    // Exactly one SSE frame carrying the drained text for the browser to dedupe.
    // ブラウザが重複排除に使う、取り出したテキストを載せた SSE フレームがちょうど 1 つ。
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({
      type: 'mid_turn_message_injected',
      promptId: 'prompt-drain',
      data: {
        sessionId: 'sess:drain',
        messages: ['first', 'anonymous ordinary', 'second'],
        messageIds: ['mid-1', 'anonymous-ui', 'mid-2'],
        // Echo frame carries content blocks per message (empty here — text-only).
        // エコーフレームはメッセージごとのコンテンツブロックを持つ（ここではテキストのみなので空）。
        items: [{}, {}, {}],
      },
    });
    // The session-wide frame omits internal anonymous steering while the child
    // still receives it in queue order.
    // セッション全体向けのフレームでは内部用の匿名 steering を省くが、子プロセスはキューの順序どおりに
    // それも受け取る。
    expect(publish.mock.calls[0][0].originatorClientId).toBeUndefined();
  });

  // 【補足】画像付きメッセージでは、エコーフレームの items に画像のコンテンツブロックが載ることを確認
  // （ブラウザが本文と並べて画像を表示できるように）。テキストだけのメッセージは空オブジェクト。
  it('echo frame carries media content blocks for image-bearing messages', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const image = {
      type: 'image',
      data: 'base64data',
      mimeType: 'image/png',
    } as const;
    const entry = {
      sessionId: 'sess:media',
      activePromptId: 'prompt-media',
      midTurnMessageQueue: [
        {
          messageId: 'mid-text',
          text: 'plain',
        },
        {
          messageId: 'mid-image',
          text: 'look at this',
          content: [image],
        },
      ],
      settledMidTurnMessageIds: [],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:media', entry);

    await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:media',
    });

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({
      type: 'mid_turn_message_injected',
      data: {
        sessionId: 'sess:media',
        messages: ['plain', 'look at this'],
        messageIds: ['mid-text', 'mid-image'],
        items: [{}, { content: [image] }],
      },
    });
  });

  // 【補足】キューには添付ファイルの「参照」（attachmentId）だけが入っており、drain 時に
  // SessionAttachmentStore（sessionAttachments.ts）から実データ（base64 の 'AQID' = バイト 1,2,3）に
  // 解決して子へ渡すこと、リプレイ用に元の参照も attachmentReferences として残すことを確認。
  it('resolves attachment references for the child and preserves their replay metadata', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const media = new SessionAttachmentStore();
    try {
      const reference = await media.putAttachment(
        Uint8Array.of(1, 2, 3),
        'image/png',
      );
      const entry = {
        sessionId: 'sess:media-reference',
        midTurnMessageQueue: [
          {
            messageId: 'mid-reference',
            text: 'look',
            content: [reference],
          },
        ],
        settledMidTurnMessageIds: [] as string[],
        events: { publish },
        attachments: media,
      };
      const client = makeClientWithEntry('sess:media-reference', entry);

      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:media-reference',
        }),
      ).resolves.toMatchObject({
        items: [
          {
            content: [
              { type: 'text', text: 'look' },
              { type: 'image', data: 'AQID', mimeType: 'image/png' },
            ],
            attachmentReferences: [reference],
          },
        ],
      });
    } finally {
      await media.close();
    }
  });

  // 【補足】同じ attachmentId が複数メッセージで使い回された場合、最初の 1 回だけ実データに解決し、
  // 2 回目以降は「[Attachment is no longer available]」という注記に置き換えることを確認。fsp.readFile を
  // スパイしてディスク読み込みが 1 回だけであることも見る（1 つの添付で応答サイズを増幅させない）。
  it('degrades a attachmentId reused across drained messages after its first use', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const media = new SessionAttachmentStore();
    const read = vi.spyOn(fsp, 'readFile');
    try {
      const reference = await media.putAttachment(
        Uint8Array.of(1, 2, 3),
        'image/png',
      );
      read.mockClear();
      const entry = {
        sessionId: 'sess:shared-media',
        midTurnMessageQueue: [
          { messageId: 'mid-a', text: 'a', content: [reference] },
          { messageId: 'mid-b', text: 'b', content: [reference] },
          { messageId: 'mid-c', text: 'c', content: [reference] },
          { messageId: 'mid-d', text: 'd', content: [reference] },
        ],
        settledMidTurnMessageIds: [] as string[],
        events: { publish },
        attachments: media,
      };
      const client = makeClientWithEntry('sess:shared-media', entry);

      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:shared-media',
        }),
      ).resolves.toMatchObject({
        items: [
          {
            content: [
              { type: 'text', text: 'a' },
              { type: 'image', data: 'AQID', mimeType: 'image/png' },
            ],
          },
          {
            content: [
              {
                type: 'text',
                text: 'b\n[Attachment is no longer available]',
              },
            ],
          },
          {
            content: [
              {
                type: 'text',
                text: 'c\n[Attachment is no longer available]',
              },
            ],
          },
          {
            content: [
              {
                type: 'text',
                text: 'd\n[Attachment is no longer available]',
              },
            ],
          },
        ],
      });
      // Cross-message reuse is unsupported: only the first occurrence is
      // serialized, so one stored blob cannot amplify the drain response.
      // メッセージをまたいだ再利用はサポートしない。最初の出現だけをシリアライズするので、保存された
      // 1 つのデータ（blob）で drain の応答を増幅させることはできない。
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
      await media.close();
    }
  });
  // 【補足】添付の解決（resolveContent）が非同期で待たされている間でも、キューからの取り出しと
  // settledMidTurnMessageIds への記録は最初の await より前に同期的に済んでいることを確認。
  // `await Promise.resolve()` でマイクロタスクを 1 回進めた時点で状態を検査している。並行する別の drain が
  // 同じメッセージを二重に取り出さないための順序保証。
  it('claims drained ids before media resolution yields', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const media = {
      resolveContent: vi.fn(async (content: MidTurnQueueEntry['content']) => {
        await gate;
        return content ?? [];
      }),
    } as unknown as SessionAttachmentStore;
    const entry = {
      sessionId: 'sess:slow-media',
      midTurnMessageQueue: [
        {
          messageId: 'mid-slow',
          text: 'look',
          content: [
            { type: 'image' as const, data: 'AQID', mimeType: 'image/png' },
          ],
        },
      ],
      settledMidTurnMessageIds: [] as string[],
      events: { publish: vi.fn().mockReturnValue(true) },
      attachments: media,
    };
    const client = makeClientWithEntry('sess:slow-media', entry);

    const drain = client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:slow-media',
    });
    await Promise.resolve();

    expect(entry.midTurnMessageQueue).toEqual([]);
    expect(entry.settledMidTurnMessageIds).toEqual(['mid-slow']);

    release();
    await expect(drain).resolves.toMatchObject({
      messages: ['look'],
      items: [{ messageId: 'mid-slow' }],
    });
  });

  // 【補足】期限切れ（ストアに存在しない）の添付は注記付きのテキストに置き換え、後続のメッセージの
  // drain を妨げないことを確認。
  it('degrades an expired media item without blocking later messages', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const queued = {
      messageId: 'mid-expired',
      text: 'look at this',
      content: [
        {
          type: 'image' as const,
          attachmentId: 'expired',
          mimeType: 'image/png',
          size: 3,
        },
      ],
    };
    const entry = {
      sessionId: 'sess:expired',
      midTurnMessageQueue: [
        queued,
        { messageId: 'mid-ok', text: 'keep going' },
      ],
      settledMidTurnMessageIds: [] as string[],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:expired', entry);

    await expect(
      client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:expired',
      }),
    ).resolves.toMatchObject({
      messages: ['look at this', 'keep going'],
      items: [
        {
          messageId: 'mid-expired',
          content: [
            {
              type: 'text',
              text: 'look at this\n[Attachment is no longer available]',
            },
          ],
        },
        {
          messageId: 'mid-ok',
          content: [{ type: 'text', text: 'keep going' }],
        },
      ],
    });

    expect(entry.midTurnMessageQueue).toEqual([]);
    expect(entry.settledMidTurnMessageIds).toEqual(['mid-expired', 'mid-ok']);
    expect(publish).toHaveBeenCalledOnce();
  });

  // 【補足】1 件あたり上限（SESSION_ATTACHMENT_MAX_ITEM_BYTES）ぎりぎりの添付 2 件＋小さい 1 件で合計が
  // 16 MiB を超えても、正当な参照はすべて実データに解決されることを確認（合計サイズで切り捨てない）。
  it('drains every valid attachment reference even when their total exceeds 16 MiB', async () => {
    const media = new SessionAttachmentStore();
    try {
      const large = new Uint8Array(SESSION_ATTACHMENT_MAX_ITEM_BYTES);
      const refs = [
        await media.putAttachment(large, 'image/png'),
        await media.putAttachment(large, 'image/png'),
        await media.putAttachment(Uint8Array.of(1), 'image/png'),
      ];
      const entry = {
        sessionId: 'sess:large-drain',
        midTurnMessageQueue: [
          { messageId: 'mid-large', text: 'all images', content: refs },
        ],
        settledMidTurnMessageIds: [] as string[],
        events: { publish: vi.fn().mockReturnValue(true) },
        attachments: media,
      };
      const client = makeClientWithEntry('sess:large-drain', entry);

      const result = (await client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:large-drain',
      })) as {
        items: Array<{
          content: Array<Record<string, unknown>>;
          attachmentReferences?: unknown[];
        }>;
      };

      expect(
        result.items[0]?.content.filter((block) => block['type'] === 'image'),
      ).toHaveLength(3);
      expect(result.items[0]?.attachmentReferences).toEqual(refs);
    } finally {
      await media.close();
    }
  });

  // 【補足】添付の解決が添付以外の原因（EMFILE）で失敗したら、drain はエラーで終わり、取り出した
  // メッセージを元の順でキューに戻し、再調整用リングの記録も取り消すことを確認。2 回目の drain では
  // 正常に両方が届く。`mockRejectedValueOnce` は最初の 1 回だけ失敗させるモック設定。
  it('requeues drained messages when media resolution fails with a non-media error', async () => {
    // A transient fs error (fd exhaustion) must not silently degrade the
    // media of every queued message: the store still holds the bytes, so the
    // drain surfaces the error and hands the messages back for the next one.
    // 一時的な fs エラー（ファイルディスクリプタ枯渇 = EMFILE）で、キュー内の全メッセージの添付を黙って
    // 劣化させてはならない。ストアにはまだデータがあるので、drain はエラーを表に出し、メッセージを
    // 次の drain のためにキューへ戻す。
    const publish = vi.fn().mockReturnValue(true);
    const media = new SessionAttachmentStore();
    const readFile = vi
      .spyOn(fsp, 'readFile')
      .mockRejectedValueOnce(
        Object.assign(new Error('too many open files'), { code: 'EMFILE' }),
      );
    try {
      const reference = await media.putAttachment(
        Uint8Array.of(1, 2, 3),
        'image/png',
      );
      const entry = {
        sessionId: 'sess:emfile',
        midTurnMessageQueue: [
          { messageId: 'mid-a', text: 'a', content: [reference] },
          { messageId: 'mid-b', text: 'b' },
        ],
        settledMidTurnMessageIds: [] as string[],
        events: { publish },
        attachments: media,
      };
      const client = makeClientWithEntry('sess:emfile', entry);

      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:emfile',
        }),
      ).rejects.toThrow('too many open files');
      // Requeued for the next drain; the settled ring no longer claims the
      // ids, and nothing was echoed to the browser.
      // 次の drain のためにキューへ戻され、確定済みリングはもうその ID を主張せず、
      // ブラウザには何もエコーされていない。
      expect(entry.midTurnMessageQueue.map((item) => item.messageId)).toEqual([
        'mid-a',
        'mid-b',
      ]);
      expect(entry.settledMidTurnMessageIds).toEqual([]);
      expect(publish).not.toHaveBeenCalled();

      // The retry drain re-reads the still-stored bytes and delivers both.
      // 再試行の drain はまだ保存されているデータを読み直し、両方を届ける。
      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:emfile',
        }),
      ).resolves.toMatchObject({
        items: [
          {
            messageId: 'mid-a',
            content: [
              { type: 'text', text: 'a' },
              { type: 'image', data: 'AQID', mimeType: 'image/png' },
            ],
          },
          { messageId: 'mid-b', content: [{ type: 'text', text: 'b' }] },
        ],
      });
    } finally {
      readFile.mockRestore();
      await media.close();
    }
  });

  // 【補足】「今すぐ送る（send-now）」用の drain（userInputOnly: true）が失敗した場合も、取り出した
  // メッセージは元の順（u1, q1, u2）でキューの先頭に戻り、drain 中に新たに入力された u3 はその後ろに続く
  // ことを確認。readFile の 1 回目のモック内で u3 を push して「読み込み中の入力」を再現している。
  it('requeues a failed send-now drain in its original order', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const media = new SessionAttachmentStore();
    const queue: MidTurnQueueEntry[] = [];
    const readFile = vi
      .spyOn(fsp, 'readFile')
      .mockImplementationOnce(async () => {
        // Typed while the drain reads the attachment.
        // drain が添付を読んでいる間に入力されたメッセージ。
        queue.push({ messageId: 'u3', text: 'u3' });
        throw Object.assign(new Error('too many open files'), {
          code: 'EMFILE',
        });
      });
    try {
      const reference = await media.putAttachment(
        Uint8Array.of(1, 2, 3),
        'image/png',
      );
      queue.push(
        { messageId: 'u1', text: 'u1', content: [reference] },
        { messageId: 'q1', text: 'q1', queueOnly: true },
        { messageId: 'u2', text: 'u2' },
      );
      const entry = {
        sessionId: 'sess:emfile-partial',
        midTurnMessageQueue: queue,
        settledMidTurnMessageIds: [] as string[],
        events: { publish },
        attachments: media,
      };
      const client = makeClientWithEntry('sess:emfile-partial', entry);

      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:emfile-partial',
          userInputOnly: true,
        }),
      ).rejects.toThrow('too many open files');
      expect(queue.map((item) => item.messageId)).toEqual([
        'u1',
        'q1',
        'u2',
        'u3',
      ]);
      expect(entry.settledMidTurnMessageIds).toEqual([]);
      expect(publish).not.toHaveBeenCalled();

      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:emfile-partial',
        }),
      ).resolves.toMatchObject({ messages: ['u1', 'q1', 'u2', 'u3'] });
    } finally {
      readFile.mockRestore();
      await media.close();
    }
  });

  // 【補足】send-now の drain が失敗している間に、queue-only の項目（q1）がターン終了によって別途確定・
  // 除去された場合、失敗時のキュー復元で q1 を復活させないことを確認（二重配信の防止）。
  it('does not requeue a queue-only entry settled while a send-now drain failed', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const media = new SessionAttachmentStore();
    const queue: MidTurnQueueEntry[] = [];
    const readFile = vi
      .spyOn(fsp, 'readFile')
      .mockImplementationOnce(async () => {
        // The turn ends and settles the queue-only entry meanwhile.
        // その間にターンが終わり、queue-only の項目が確定（キューから除去）される。
        queue.splice(
          queue.findIndex((item) => item.messageId === 'q1'),
          1,
        );
        queue.push({ messageId: 'u3', text: 'u3' });
        throw Object.assign(new Error('too many open files'), {
          code: 'EMFILE',
        });
      });
    try {
      const reference = await media.putAttachment(
        Uint8Array.of(1, 2, 3),
        'image/png',
      );
      queue.push(
        { messageId: 'u1', text: 'u1', content: [reference] },
        { messageId: 'q1', text: 'q1', queueOnly: true },
        { messageId: 'u2', text: 'u2' },
      );
      const client = makeClientWithEntry('sess:emfile-settled', {
        sessionId: 'sess:emfile-settled',
        midTurnMessageQueue: queue,
        settledMidTurnMessageIds: [] as string[],
        events: { publish },
        attachments: media,
      });

      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:emfile-settled',
          userInputOnly: true,
        }),
      ).rejects.toThrow('too many open files');
      expect(queue.map((item) => item.messageId)).toEqual(['u1', 'u2', 'u3']);
    } finally {
      readFile.mockRestore();
      await media.close();
    }
  });

  // 【補足】同じメッセージ内の添付 2 件のうち 1 件だけが削除済みの場合、削除済みの分だけ注記に置き換え、
  // 残っている方は画像として届き、attachmentReferences にも残ることを確認。
  it('keeps a resolvable sibling when one reference is gone at drain', async () => {
    // One dead reference must drop only itself, not the whole message's
    // media: the sibling the store still holds reaches the child.
    // 1 つの無効な参照が落とすべきなのはそれ自身だけで、メッセージ全体の添付ではない。
    // ストアにまだ残っている兄弟の添付は子に届く。
    const publish = vi.fn().mockReturnValue(true);
    const media = new SessionAttachmentStore();
    try {
      const live = await media.putAttachment(
        Uint8Array.of(1, 2, 3),
        'image/png',
      );
      const gone = await media.putAttachment(Uint8Array.of(4, 5), 'image/png');
      await media.remove(gone.attachmentId);
      const entry = {
        sessionId: 'sess:mixed',
        midTurnMessageQueue: [
          { messageId: 'mid-mixed', text: 'mixed', content: [gone, live] },
        ],
        settledMidTurnMessageIds: [] as string[],
        events: { publish },
        attachments: media,
      };
      const client = makeClientWithEntry('sess:mixed', entry);

      await expect(
        client.extMethod('craft/drainMidTurnQueue', {
          sessionId: 'sess:mixed',
        }),
      ).resolves.toMatchObject({
        items: [
          {
            messageId: 'mid-mixed',
            content: [
              {
                type: 'text',
                text: 'mixed\n[Attachment is no longer available]',
              },
              { type: 'image', data: 'AQID', mimeType: 'image/png' },
            ],
            attachmentReferences: [live],
          },
        ],
      });
    } finally {
      await media.close();
    }
  });

  // 【補足】queue-only の内部用 steering だけを drain した場合、子には渡して確定リングにも記録するが、
  // ブラウザ向けのエコーフレームは発行しないことを確認（利用者が入力していない内部指示を画面に出さない）。
  it('does not publish an injected frame for anonymous steering', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'sess:anonymous',
      midTurnMessageQueue: [
        {
          messageId: 'internal',
          text: '<realtime_delegation />',
          queueOnly: true,
        },
      ],
      settledMidTurnMessageIds: [],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:anonymous', entry);

    await expect(
      client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:anonymous',
      }),
    ).resolves.toEqual({
      messages: ['<realtime_delegation />'],
      items: [
        {
          messageId: 'internal',
          displayText: '<realtime_delegation />',
          content: [{ type: 'text', text: '<realtime_delegation />' }],
          queueOnly: true,
        },
      ],
      hasQueuedPrompt: false,
    });
    expect(entry.settledMidTurnMessageIds).toEqual(['internal']);
    expect(publish).not.toHaveBeenCalled();
  });

  // 【補足】複数クライアント（client-1, client-2）からのメッセージが混在していても、クライアントごとに
  // 分けずセッション全体向けのフレーム 1 つにまとめて発行し、子にはキューの順序どおり全件渡すことを確認。
  it('publishes one session-wide frame for messages from every client', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'sess:multi',
      activePromptId: 'prompt-multi',
      midTurnMessageQueue: [
        {
          messageId: 'mid-a',
          text: 'a',
          originatorClientId: 'client-1',
        },
        {
          messageId: 'mid-b',
          text: 'b',
          originatorClientId: 'client-2',
        },
        {
          messageId: 'mid-c',
          text: 'c',
          originatorClientId: 'client-1',
        },
      ],
      settledMidTurnMessageIds: [],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:multi', entry);

    // The child still receives the full drained set, in queue order.
    // 子は取り出された全件をキューの順序どおりに受け取る。
    const result = await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:multi',
    });
    expect(result).toEqual({
      messages: ['a', 'b', 'c'],
      items: [
        {
          messageId: 'mid-a',
          displayText: 'a',
          content: [{ type: 'text', text: 'a' }],
        },
        {
          messageId: 'mid-b',
          displayText: 'b',
          content: [{ type: 'text', text: 'b' }],
        },
        {
          messageId: 'mid-c',
          displayText: 'c',
          content: [{ type: 'text', text: 'c' }],
        },
      ],
      hasQueuedPrompt: false,
    });
    expect(entry.midTurnMessageQueue).toEqual([]);
    expect(entry.settledMidTurnMessageIds).toEqual(['mid-a', 'mid-b', 'mid-c']);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({
      type: 'mid_turn_message_injected',
      promptId: 'prompt-multi',
      data: {
        sessionId: 'sess:multi',
        messages: ['a', 'b', 'c'],
        messageIds: ['mid-a', 'mid-b', 'mid-c'],
      },
    });
  });

  // 【補足】イベントバスが閉じていて（publish が falsy を返す）エコーフレームを出せなくても、drain 自体は
  // 失敗せず子にメッセージを返し、確定リングにも記録し、「再調整が必要」というログを残すことを確認。
  it('still returns the drained messages to the child when the echo frame is dropped (bus closed)', async () => {
    // Teardown-only degradation: `publish()` returns falsy on a closed bus. The
    // child has already been handed the messages (the model sees them), but the
    // browser never gets the echo — log that reconciliation is required. The
    // drain itself must NOT fail.
    // 終了処理中にだけ起きる劣化: 閉じたバスでは `publish()` が falsy を返す。子には既にメッセージが
    // 渡されている（モデルはそれを見る）が、ブラウザにはエコーが届かない — 再調整が必要であることを
    // ログに残す。drain 自体は失敗してはならない。
    const publish = vi.fn().mockReturnValue(undefined);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);
    try {
      const entry = {
        sessionId: 'sess:closed',
        midTurnMessageQueue: [
          {
            messageId: 'mid-delivered',
            text: 'still-delivered',
            originatorClientId: 'client-1',
          },
        ],
        settledMidTurnMessageIds: [],
        events: { publish },
      };
      const client = makeClientWithEntry('sess:closed', entry);

      const result = await client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:closed',
      });

      // (a) the child still receives the message despite the dropped echo.
      // (a) エコーが捨てられても、子はメッセージを受け取る。
      expect(result).toEqual({
        messages: ['still-delivered'],
        items: [
          {
            messageId: 'mid-delivered',
            displayText: 'still-delivered',
            content: [{ type: 'text', text: 'still-delivered' }],
          },
        ],
        hasQueuedPrompt: false,
      });
      expect(entry.midTurnMessageQueue).toEqual([]);
      // The ring records the handoff even when the echo is dropped — this is
      // exactly the lost-echo case the reconciliation query exists for.
      // エコーが捨てられてもリングには引き渡しが記録される — まさに再調整用の問い合わせが想定している
      // 「エコー喪失」のケース。
      expect(entry.settledMidTurnMessageIds).toEqual(['mid-delivered']);
      // (b) the dropped-echo degradation is logged.
      // (b) エコーが捨てられたという劣化がログに残る。
      const logged = stderr.mock.calls.map((c) => String(c[0])).join('');
      expect(logged).toContain('echo frame dropped (bus closed)');
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】キューが空なら空の結果を返し、イベントも発行しないことを確認。
  it('returns an empty drain and publishes nothing when the queue is empty', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'sess:empty',
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:empty', entry);

    const result = await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:empty',
    });

    expect(result).toEqual({
      messages: [],
      items: [],
      hasQueuedPrompt: false,
    });
    expect(publish).not.toHaveBeenCalled();
  });

  // 【補足】確定 ID のリング（settledMidTurnMessageIds）が上限 MID_TURN_RECONCILIATION_RING_SIZE を
  // 超えないことを確認。上限 - 1 件を事前に詰めた状態で 3 件 drain すると、古いもの（old-0, old-1）が
  // 押し出され、新しい 3 件が末尾に残る。
  it('bounds the settled-id ring, evicting oldest ids past the cap', async () => {
    // The ring exists for reconciliation after a missed echo / page refresh;
    // it must not grow unboundedly across a long session's many drains.
    // このリングはエコーの取りこぼしやページ再読み込みの後の再調整のためにある。長いセッションで
    // drain が何度も行われても、際限なく大きくなってはならない。
    // 【補足】`Array.from({ length: n }, (_, i) => ...)` は長さ n の配列を生成関数で作る JS の定番の書き方。
    const publish = vi.fn().mockReturnValue(true);
    const prefilled = Array.from(
      { length: MID_TURN_RECONCILIATION_RING_SIZE - 1 },
      (_, index) => `old-${index}`,
    );
    const entry = {
      sessionId: 'sess:ring',
      midTurnMessageQueue: [
        { messageId: 'new-1', text: 'x' },
        { messageId: 'new-2', text: 'y' },
        { messageId: 'new-3', text: 'z' },
      ],
      settledMidTurnMessageIds: [...prefilled],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:ring', entry);

    await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:ring',
    });

    expect(entry.settledMidTurnMessageIds).toHaveLength(
      MID_TURN_RECONCILIATION_RING_SIZE,
    );
    // Oldest prefilled ids evicted; the freshly drained ids are retained.
    // 事前に詰めた最も古い ID は追い出され、新たに取り出した ID は保持される。
    expect(entry.settledMidTurnMessageIds.slice(-3)).toEqual([
      'new-1',
      'new-2',
      'new-3',
    ]);
    expect(entry.settledMidTurnMessageIds).not.toContain('old-0');
    expect(entry.settledMidTurnMessageIds).not.toContain('old-1');
  });

  // 【補足】未知のセッションの drain は例外にせず空の結果を返すことを確認（子プロセス側で drain を
  // 「利用不可」と誤判定させないため）。
  it('returns an empty drain for an unknown session without throwing', async () => {
    const client = makeClientWithEntry('sess:known', undefined);
    const result = await client.extMethod('craft/drainMidTurnQueue', {
      sessionId: 'sess:absent',
    });
    expect(result).toEqual({ messages: [], items: [], hasQueuedPrompt: false });
  });

  // 【補足】sessionId が無い drain 要求は resolveEntry を呼ばずに空の結果を返すことを確認
  // （undefined で呼ばれると例外を投げる resolveEntry を渡して検証している）。
  it('short-circuits to an empty drain when no sessionId is supplied', async () => {
    // resolveEntry(undefined) throws on a multi-session channel, so extMethod
    // must answer before ever calling it when the sessionId is missing.
    // 複数セッションのチャネルでは resolveEntry(undefined) が例外を投げるので、sessionId が無いときは
    // extMethod はそれを呼ぶ前に応答しなければならない。
    const resolveThatThrowsOnUndefined = (sid?: string) => {
      if (!sid) {
        throw new Error('resolveEntry must not run without a sessionId');
      }
      return undefined;
    };
    const client = new BridgeClient(
      resolveThatThrowsOnUndefined as never,
      thrower as never,
      { request: thrower } as never,
      0,
      Infinity,
    );
    const result = await client.extMethod('craft/drainMidTurnQueue', {});
    expect(result).toEqual({ messages: [], items: [], hasQueuedPrompt: false });
  });

  // 【補足】他チャネル所有のセッションのキューは drain せず（私的なメッセージを別の子に渡さない）、
  // キュー・確定リング・イベントのいずれも変化しないことを確認。
  it('does not drain a session not owned by this channel', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'sess:other-channel',
      midTurnMessageQueue: [{ messageId: 'mid-1', text: 'private message' }],
      settledMidTurnMessageIds: [] as string[],
      events: { publish },
    };
    const client = makeClientWithEntry(
      'sess:other-channel',
      entry,
      () => false,
    );

    await expect(
      client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:other-channel',
      }),
    ).resolves.toEqual({
      messages: [],
      items: [],
      hasQueuedPrompt: false,
    });
    expect(entry.midTurnMessageQueue).toHaveLength(1);
    expect(entry.settledMidTurnMessageIds).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });

  // 【補足】drain 応答の hasQueuedPrompt は、プロンプト FIFO（pendingPromptList）に実行中以外の待ち
  // プロンプト（state: 'queued'）があり、かつ中断（AbortController.abort()）されていないときだけ true に
  // なることを確認。子はこれを見て、次のプロンプトに譲るかどうかを判断する。
  it('reports only complete, non-aborted queued prompts', async () => {
    const publish = vi.fn().mockReturnValue(true);
    const queued = {
      promptId: 'queued',
      queuedAt: Date.now(),
      text: 'next',
      state: 'queued' as const,
      abortController: new AbortController(),
    };
    const running = {
      promptId: 'running',
      queuedAt: Date.now(),
      text: 'current',
      state: 'running' as const,
      abortController: new AbortController(),
    };
    const entry = {
      sessionId: 'sess:queued',
      midTurnMessageQueue: [] as MidTurnQueueEntry[],
      settledMidTurnMessageIds: [] as string[],
      pendingPromptList: [running, queued],
      events: { publish },
    };
    const client = makeClientWithEntry('sess:queued', entry);

    await expect(
      client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:queued',
      }),
    ).resolves.toEqual({ messages: [], items: [], hasQueuedPrompt: true });

    queued.abortController.abort();
    await expect(
      client.extMethod('craft/drainMidTurnQueue', {
        sessionId: 'sess:queued',
      }),
    ).resolves.toEqual({ messages: [], items: [], hasQueuedPrompt: false });
  });

  // 【補足】Todo Stop Guard の継続 claim を検証する。手順:
  //   1. 実行中プロンプト以外（'wrong-owner'）の claim は失敗。
  //   2. 正しい所有者（'running'）でも、待ちプロンプトがあれば譲る（claimed: false, hasQueuedPrompt: true）。
  //   3. 待ちを中断した後、別の実行中プロンプト（competing）と競合している間は claim できず、
  //      todoStopGuardAwaitingQueuedPromptOwnerPromptId に 'running' が記録される。
  //   4. 競合が中断されれば claim が成功する。
  it('claims only for the live running owner and reports queued competition', async () => {
    const running = {
      promptId: 'running',
      queuedAt: Date.now(),
      text: 'current',
      state: 'running' as const,
      abortController: new AbortController(),
    };
    const queued = {
      promptId: 'queued',
      queuedAt: Date.now(),
      text: 'next',
      state: 'queued' as const,
      abortController: new AbortController(),
    };
    const entry = {
      sessionId: 'sess:claim',
      activePromptId: 'running',
      promptActive: true,
      midTurnMessageQueue: [],
      settledMidTurnMessageIds: [],
      pendingPromptList: [running, queued],
      events: { publish: vi.fn() },
      todoStopGuardAwaitingQueuedPromptOwnerPromptId: undefined as
        | string
        | undefined,
    };
    const client = new BridgeClient(
      ((sessionId: string) =>
        sessionId === 'sess:claim' ? entry : undefined) as never,
      thrower as never,
      { request: thrower } as never,
      0,
      Infinity,
    );

    await expect(
      client.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'sess:claim',
        promptId: 'wrong-owner',
      }),
    ).resolves.toEqual({ claimed: false, hasQueuedPrompt: false });
    await expect(
      client.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'sess:claim',
        promptId: 'running',
      }),
    ).resolves.toEqual({ claimed: false, hasQueuedPrompt: true });

    queued.abortController.abort();
    const competing = {
      promptId: 'competing',
      queuedAt: Date.now(),
      text: 'competing',
      state: 'running' as const,
      abortController: new AbortController(),
    };
    entry.pendingPromptList.push(competing);
    await expect(
      client.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'sess:claim',
        promptId: 'running',
      }),
    ).resolves.toEqual({ claimed: false, hasQueuedPrompt: false });
    expect(entry.todoStopGuardAwaitingQueuedPromptOwnerPromptId).toBe(
      'running',
    );

    competing.abortController.abort();
    await expect(
      client.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'sess:claim',
        promptId: 'running',
      }),
    ).resolves.toEqual({ claimed: true, hasQueuedPrompt: false });
  });

  // 【補足】promptId を持たない（所有者なしの自動）claim は、ブリッジのプロンプトが実行中でない
  // アイドルなセッションでのみ成功し、実行中のセッションや未知のセッションでは失敗することを確認。
  it('allows ownerless automatic claims only while no bridge prompt is live', async () => {
    const running = {
      promptId: 'running',
      queuedAt: Date.now(),
      text: 'current',
      state: 'running' as const,
      abortController: new AbortController(),
    };
    const activeClient = makeClientWithEntry('sess:active', {
      sessionId: 'sess:active',
      activePromptId: 'running',
      promptActive: true,
      midTurnMessageQueue: [],
      settledMidTurnMessageIds: [],
      pendingPromptList: [running],
      events: { publish: vi.fn() },
    });
    const idleClient = makeClientWithEntry('sess:idle', {
      sessionId: 'sess:idle',
      promptActive: false,
      midTurnMessageQueue: [],
      settledMidTurnMessageIds: [],
      pendingPromptList: [],
      events: { publish: vi.fn() },
    });

    await expect(
      activeClient.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'sess:active',
      }),
    ).resolves.toEqual({ claimed: false, hasQueuedPrompt: false });
    await expect(
      idleClient.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'sess:idle',
      }),
    ).resolves.toEqual({ claimed: true, hasQueuedPrompt: false });
    await expect(
      idleClient.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'missing',
      }),
    ).resolves.toEqual({ claimed: false, hasQueuedPrompt: false });
  });

  // 【補足】他チャネル所有のセッションに対する claim は、アイドルでも失敗することを確認。
  it('rejects claims for sessions not owned by this ACP channel', async () => {
    const entry = {
      sessionId: 'sess:not-owned',
      promptActive: false,
      midTurnMessageQueue: [],
      settledMidTurnMessageIds: [],
      pendingPromptList: [],
      events: { publish: vi.fn() },
    };
    const client = makeClientWithEntry('sess:not-owned', entry, () => false);

    await expect(
      client.extMethod(TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD, {
        sessionId: 'sess:not-owned',
      }),
    ).resolves.toEqual({ claimed: false, hasQueuedPrompt: false });
  });

  // 【補足】未知の拡張メソッドは JSON-RPC の methodNotFound（-32601）になることを確認。
  it('rejects an unknown ext-method with JSON-RPC methodNotFound (-32601)', async () => {
    const client = makeClientWithEntry('sess:x', undefined);
    const err = await client
      .extMethod('craft/somethingElse', { sessionId: 'sess:x' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    expect((err as RequestError).code).toBe(-32601);
  });
});

/**
 * Reverse tool channel (issue #5626, Phase 2). The ACP child's session
 * `McpClientManager` routes a client-hosted (extension) MCP server's
 * `sendSdkMcpMessage` UP to the parent via the
 * `qwen/control/client_mcp/message` ext-method. `BridgeClient.extMethod`
 * answers it by reaching the per-WS-connection `ClientMcpRegistrar` (looked up
 * by `server` name through the injected `clientMcpSender`), which carries the
 * JSON-RPC frame down the daemon WS and resolves with the correlated response.
 *
 * These tests exercise the REAL `BridgeClient.extMethod` + the REAL
 * `ClientMcpRegistrar` round-trip (the child side is simulated by calling
 * `extMethod` directly with the exact param shape `acpAgent.buildClientMcpSender`
 * sends; the WS/extension side is simulated by answering frames via
 * `resolveMessage`). Server-name routing + the `{ payload }` envelope are
 * the contract this method owns.
 *
 * 日本語
 * 逆方向のツールチャネル（issue #5626, Phase 2）。ACP の子プロセスのセッションの `McpClientManager` は、
 * クライアント側でホストされる（拡張機能の）MCP サーバーの `sendSdkMcpMessage` を、
 * `qwen/control/client_mcp/message` 拡張メソッドで親へ「上向きに」送る。`BridgeClient.extMethod` は、
 * WS 接続ごとの `ClientMcpRegistrar`（注入された `clientMcpSender` を通じて `server` 名で引く）に
 * 届けることでそれに応答する。Registrar は JSON-RPC フレームをデーモンの WS 経由で下へ運び、
 * 対応付けられた応答で解決する。
 *
 * これらのテストは「本物の」`BridgeClient.extMethod` と「本物の」`ClientMcpRegistrar` の往復を動かす
 * （子側は `acpAgent.buildClientMcpSender` が送るのと全く同じ引数の形で `extMethod` を直接呼んで模擬し、
 * WS / 拡張機能側は `resolveMessage` でフレームに応答して模擬する）。サーバー名による振り分けと
 * `{ payload }` エンベロープが、このメソッドが責任を持つ契約である。
 * 【補足】MCP（Model Context Protocol）＝ツールを LLM エージェントに提供するための標準プロトコル。
 * 通常はエージェント側が MCP サーバーへ接続するが、ここではブラウザ拡張など「クライアント側」で動く
 * MCP サーバーを、子プロセス → デーモン → WebSocket → 拡張機能という逆方向の経路で呼び出している。
 */
describe('BridgeClient — reverse tool channel (qwen/control/client_mcp/message)', () => {
  const thrower = () => {
    throw new Error('test: permission flow should not run');
  };

  /**
   * Build a `BridgeClient` whose `clientMcpSender` resolves `server` to a real
   * `ClientMcpRegistrar`'s sender (mirroring `ClientMcpSenderRegistry.lookup` in
   * the serve layer). The registrar pushes outbound frames to `onFrame` so the
   * test can answer them like the extension's WS would.
   *
   * 日本語
   * `clientMcpSender` が `server` を本物の `ClientMcpRegistrar` の送信関数に解決する `BridgeClient` を作る
   * （serve 層の `ClientMcpSenderRegistry.lookup` を模している）。Registrar は送信フレームを `onFrame` に
   * 渡すので、テストは拡張機能の WS と同じようにそれに応答できる。
   * 【注意: 実装との差異】実際のコンストラクタ引数名は `onFrame` ではなく `sendFrame`（下の各テストを参照）。
   * 【補足】clientMcpSender は位置 9。未登録のサーバー名には undefined を返す。
   */
  function makeClientWithRegistrar(
    registrar: ClientMcpRegistrar,
  ): BridgeClient {
    const sender: ClientMcpMessageSender = (serverName: string) =>
      registrar.hasServer(serverName)
        ? (payload: unknown) =>
            registrar.sendSdkMcpMessage(serverName, payload as JSONRPCMessage)
        : undefined;
    return new BridgeClient(
      (() => undefined) as never, // resolveEntry: client_mcp/message is sessionless （このメソッドはセッションに属さない）
      (() => undefined) as never, // resolvePendingRestoreEvents （復元中セッションの EventBus 解決関数）
      { request: thrower } as never,
      0,
      Infinity,
      undefined, // fileSystem （ファイルシステムのアダプタ）
      undefined, // onModelPromoted （モデル変更の通知先）
      undefined, // onModePromoted （承認モード変更の通知先）
      sender, // clientMcpSender （クライアント側 MCP への送信関数）
    );
  }

  // 【補足】id 付きの JSON-RPC 要求（tools/list）が Registrar 経由で 1 フレームとして WS へ送られ、
  // 拡張機能側の応答（resolveMessage）が `{ payload }` に包まれて返ることを確認。
  it('round-trips a JSON-RPC request through the registrar and returns { payload }', async () => {
    const outbound: ClientMcpFrame[] = [];
    const registrar = new ClientMcpRegistrar({
      sendFrame: (frame) => {
        outbound.push(frame);
      },
    });
    registrar.registerServer('chrome-tools');
    const client = makeClientWithRegistrar(registrar);

    // Simulate the child's `buildClientMcpSender` call shape exactly.
    // 子の `buildClientMcpSender` の呼び出し形をそのまま再現する。
    const callP = client.extMethod('qwen/control/client_mcp/message', {
      server: 'chrome-tools',
      payload: { jsonrpc: '2.0', id: 7, method: 'tools/list' },
    });

    // The registrar put one outbound frame on the (simulated) WS — answer it
    // like the extension would, echoing the correlation id.
    // Registrar は（模擬の）WS に送信フレームを 1 つ載せた — 拡張機能と同様に、対応付け用の ID を
    // 返しながらそれに応答する。
    await vi.waitFor(() => expect(outbound).toHaveLength(1));
    const frame = outbound[0];
    expect(frame.server).toBe('chrome-tools');
    expect(frame.payload).toMatchObject({ method: 'tools/list', id: 7 });
    registrar.resolveMessage(frame.id, {
      jsonrpc: '2.0',
      id: 7,
      result: { tools: [{ name: 'chrome_read_page' }] },
    } as JSONRPCMessage);

    const result = await callP;
    // The ext-method wraps the client-hosted reply in `{ payload }`.
    // 拡張メソッドは、クライアント側でホストされたサーバーの応答を `{ payload }` で包む。
    expect(result).toEqual({
      payload: {
        jsonrpc: '2.0',
        id: 7,
        result: { tools: [{ name: 'chrome_read_page' }] },
      },
    });
  });

  // 【補足】id の無い JSON-RPC 通知（notifications/initialized）は、WS の応答を待たずに合成の ack
  // （受領確認）で解決され、payload 付きの結果が返ることを確認。
  it('round-trips a notification (no id) as a synthetic ack envelope', async () => {
    const outbound: ClientMcpFrame[] = [];
    const registrar = new ClientMcpRegistrar({
      sendFrame: (frame) => {
        outbound.push(frame);
      },
    });
    registrar.registerServer('chrome-tools');
    const client = makeClientWithRegistrar(registrar);

    // `notifications/initialized` has no JSON-RPC id — the registrar
    // fire-and-forgets and resolves with a synthetic ack (no WS response).
    // `notifications/initialized` には JSON-RPC の id が無い — Registrar は送りっぱなし（fire-and-forget）に
    // して、合成の ack で解決する（WS からの応答は無い）。
    const result = await client.extMethod('qwen/control/client_mcp/message', {
      server: 'chrome-tools',
      payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    expect(outbound).toHaveLength(1);
    expect((result as { payload?: unknown }).payload).toBeDefined();
  });

  // 【補足】要求に sessionId が付いていれば、送信関数の第 2 引数（context）として発信元セッションが
  // 渡ることを確認。
  it('forwards the originating session id to the client MCP sender', async () => {
    const contexts: unknown[] = [];
    const sender: ClientMcpMessageSender = () => async (_payload, context) => {
      contexts.push(context);
      return { jsonrpc: '2.0', id: 1, result: {} };
    };
    const client = new BridgeClient(
      (() => undefined) as never,
      (() => undefined) as never,
      { request: thrower } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      sender,
    );

    await client.extMethod('qwen/control/client_mcp/message', {
      server: 'channel-loop',
      sessionId: 'session-channel-1',
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });

    expect(contexts).toEqual([{ sessionId: 'session-channel-1' }]);
  });

  // 【補足】任意項目の sessionId でも、指定されていて空文字なら invalidParams（-32602）で拒否することを確認。
  it('rejects a malformed optional session id', async () => {
    const sender: ClientMcpMessageSender = () => async () => ({
      jsonrpc: '2.0',
      id: 1,
      result: {},
    });
    const client = new BridgeClient(
      (() => undefined) as never,
      (() => undefined) as never,
      { request: thrower } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      sender,
    );

    await expect(
      client.extMethod('qwen/control/client_mcp/message', {
        server: 'channel-loop',
        sessionId: '',
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  // 【補足】まだ所有扱いになっていない（登録前の）セッションからのフレームは、セッション生成中
  // （hasSessionSpawnInFlight: 位置 16 が true）であれば拒否せず、信頼済みの context（sessionId）を
  // 付けずに転送し、forwarded_without_session をログに残すことを確認。
  it('forwards a pre-registration session frame without trusted context', async () => {
    const contexts: unknown[] = [];
    const send = vi.fn().mockImplementation(async (_payload, context) => {
      contexts.push(context);
      return {
        jsonrpc: '2.0',
        id: 1,
        result: {},
      };
    });
    const sender: ClientMcpMessageSender = () => send;
    const client = new BridgeClient(
      (() => undefined) as never,
      (() => undefined) as never,
      { request: thrower } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      sender,
      () => false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => true,
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true as never);

    try {
      await expect(
        client.extMethod('qwen/control/client_mcp/message', {
          server: 'channel-loop',
          sessionId: 'unowned-session',
          payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        }),
      ).resolves.toEqual({
        payload: { jsonrpc: '2.0', id: 1, result: {} },
      });
      expect(contexts).toEqual([undefined]);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining(
          'type=client_mcp_message action=forwarded_without_session',
        ),
      );
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】セッション生成中でもなく、他チャネルが所有するセッション ID を名乗るフレームは
  // invalidParams で拒否し、送信しないことを確認。
  it('rejects a session id owned by another ACP channel', async () => {
    const send = vi.fn().mockResolvedValue({
      jsonrpc: '2.0',
      id: 1,
      result: {},
    });
    const sender: ClientMcpMessageSender = () => send;
    const client = new BridgeClient(
      (() => undefined) as never,
      (() => undefined) as never,
      { request: thrower } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      sender,
      () => false,
    );

    await expect(
      client.extMethod('qwen/control/client_mcp/message', {
        server: 'channel-loop',
        sessionId: 'foreign-session',
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(send).not.toHaveBeenCalled();
  });

  // 【補足】指定されたサーバー名が接続されていない（Registrar に未登録）場合は invalidParams（-32602）になることを確認。
  it('rejects (invalidParams) when the named server is not connected', async () => {
    const registrar = new ClientMcpRegistrar({ sendFrame: () => {} });
    // No registerServer call — the lookup returns undefined.
    // registerServer を呼んでいない — 検索結果は undefined になる。
    const client = makeClientWithRegistrar(registrar);
    const err = await client
      .extMethod('qwen/control/client_mcp/message', {
        server: 'gone',
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    expect((err as RequestError).code).toBe(-32602);
  });

  // 【補足】server が欠けた不正なフレームも invalidParams（-32602）になることを確認。
  it('rejects (invalidParams) on a malformed frame (missing server)', async () => {
    const registrar = new ClientMcpRegistrar({ sendFrame: () => {} });
    const client = makeClientWithRegistrar(registrar);
    const err = await client
      .extMethod('qwen/control/client_mcp/message', {
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    expect((err as RequestError).code).toBe(-32602);
  });

  // 【補足】clientMcpSender が配線されていない構成（Mode A やテスト）では methodNotFound（-32601）に
  // なることを確認。
  it('rejects (methodNotFound) when no clientMcpSender is wired (Mode A / tests)', async () => {
    // The default 5-arg construction omits the sender entirely.
    // 既定の 5 引数での構築では、送信関数そのものが省略される。
    const client = new BridgeClient(
      (() => undefined) as never,
      (() => undefined) as never,
      { request: thrower } as never,
      0,
      Infinity,
    );
    const err = await client
      .extMethod('qwen/control/client_mcp/message', {
        server: 'chrome-tools',
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RequestError);
    expect((err as RequestError).code).toBe(-32601);
  });
});

// 【補足】バックグラウンド実行（バックグラウンド通知ターン）と通常プロンプトが同じセッションで
// 重なったとき、イベント・権限要求をどちらのターンに帰属させるか（promptId / originatorClientId）を検証する。
// 帰属を誤ると、UI が別のターンの出力として表示したり、別のクライアントに承認を求めたりしてしまう。
describe('background execution ownership', () => {
  // 【補足】端末制御シーケンス通知（qwen/notify/session/terminal-sequence: ウィンドウタイトル設定などの
  // エスケープシーケンス）が、実行中のターンに帰属することを確認。'background' ではバックグラウンドの
  // turnId 'B' に帰属して originatorClientId は付かず、それ以外では通常プロンプト 'P' とそのクライアント 'C'
  // に帰属する。`as const` は配列要素をリテラル型（'rpc' | 'background' | 'ordinary'）として扱わせる指定。
  it.each(['rpc', 'background', 'ordinary'] as const)(
    'keeps terminal sequence ownership during %s execution',
    async (owner) => {
      const publish = vi.fn();
      const entry = {
        sessionId: 'session',
        promptActive: owner !== 'background',
        activePromptId: 'P',
        activePromptOriginatorClientId: 'C',
        backgroundTurn:
          owner === 'ordinary'
            ? undefined
            : {
                turnId: 'B',
                taskId: 'task',
                kind: 'agent',
                startedAt: 1,
              },
        events: { publish },
      };
      const client = new BridgeClient(
        (() => entry) as never,
        vi.fn(),
        {
          request: vi.fn(),
          cancelForPrompt: vi.fn(),
          cancelWorkflowApproval: vi.fn(),
          policy: 'first-responder',
        },
        0,
        Infinity,
      );
      await client.extNotification('qwen/notify/session/terminal-sequence', {
        v: 1,
        sessionId: 'session',
        sequence: '\u001b]0;title\u0007',
      });
      expect(publish).toHaveBeenCalledExactlyOnceWith({
        type: 'terminal_sequence',
        data: { sequence: '\u001b]0;title\u0007' },
        promptId: owner === 'background' ? 'B' : 'P',
        ...(owner === 'background' ? {} : { originatorClientId: 'C' }),
      });
    },
  );

  // 【補足】バックグラウンドターン開始要求（extMethod の `_qwencode/start_turn`）で kind が文字列でない
  // など記述子が不正なら、セッションを引く前に accepted: false を返すことを確認（makeClient の
  // resolveEntry は呼ばれると例外を投げるので、引いていないことも同時に検証される）。
  it('rejects malformed background descriptors before resolving a session', async () => {
    const client = makeClient();
    await expect(
      client.extMethod('_qwencode/start_turn', {
        sessionId: 'session',
        source: 'background_notification',
        turnId: 'notification',
        taskId: 'task',
        kind: ['agent'],
        startedAt: 1000,
      }),
    ).resolves.toEqual({ accepted: false });
  });

  // 【補足】新しいユーザープロンプト（'new-user'）が既に受け付けられた（preadmitted）状態で、
  // 古いバックグラウンドターンの出力が届いた場合の帰属を確認する:
  //   1. _meta.backgroundTurn 付きの更新はバックグラウンドの turnId に帰属し、クライアント ID は付かない。
  //   2. _meta に明示の promptId / originatorClientId を持つツール更新は、その値（古いユーザー）に帰属する。
  //   3. バックグラウンドタスク完了通知（source: background_task_completed）はどのターンにも属さない。
  //   4. 現在のバックグラウンドターンからの権限要求は、新しいユーザープロンプトではなくそのターンに帰属する。
  //   5. 既に終わった別 turnId を名乗る権限要求は mediator に渡さずキャンセル応答になる。
  // prepareSessionUpdateFrames() は発行前のフレーム準備だけを行う公開メソッドなので、直接呼んで結果を見ている。
  it('keeps explicit updates and permission requests off a preadmitted user prompt', async () => {
    const backgroundTurn = {
      turnId: 'notification-1',
      taskId: 'Explore-1',
      kind: 'agent' as const,
      startedAt: 1000,
    };
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'session',
      activePromptId: 'new-user',
      promptActive: true,
      activePromptOriginatorClientId: 'new-client',
      backgroundTurn,
      events: { publish },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map(),
    };
    const request = vi.fn(async () => ({
      kind: 'cancelled' as const,
      reason: 'session_closed' as const,
    }));
    const client = new BridgeClient(
      (() => entry) as never,
      () => undefined,
      { request } as never,
      0,
      Infinity,
    );
    const prepared = client.prepareSessionUpdateFrames(
      {
        sessionId: 'session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'old task result' },
          _meta: { backgroundTurn },
        },
      },
      entry as never,
    );
    expect(prepared.frames[0]).toMatchObject({ promptId: 'notification-1' });
    expect(prepared.frames[0].originatorClientId).toBeUndefined();
    const deferredTool = client.prepareSessionUpdateFrames(
      {
        sessionId: 'session',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'old-tool',
          status: 'completed',
          _meta: { promptId: 'old-user', originatorClientId: 'old-client' },
        },
      },
      entry as never,
    );
    expect(deferredTool.frames[0]).toMatchObject({
      promptId: 'old-user',
      originatorClientId: 'old-client',
    });
    const completed = client.prepareSessionUpdateFrames(
      {
        sessionId: 'session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'completed' },
          _meta: { source: 'background_task_completed' },
        },
      },
      entry as never,
    );
    expect(completed.frames[0].promptId).toBeUndefined();
    await client.requestPermission({
      sessionId: 'session',
      _meta: { backgroundTurn },
      toolCall: { toolCallId: 'call', title: 'run', kind: 'execute' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    await expect(
      client.requestPermission({
        sessionId: 'session',
        _meta: {
          backgroundTurn: { ...backgroundTurn, turnId: 'finished-old-turn' },
        },
        toolCall: { toolCallId: 'stale', title: 'stale tool', kind: 'execute' },
        options: [],
      }),
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        promptId: 'notification-1',
        originatorClientId: undefined,
      }),
      0,
    );
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'permission_request',
        promptId: 'notification-1',
      }),
    );
  });

  // 【補足】本物の MultiClientPermissionMediator を使い、バックグラウンドターンを finishBackgroundTurn() で
  // 終了させると、そのターンに属する承認待ちだけがキャンセルされ、実行中の通常プロンプトの承認待ちは
  // 残ることを確認。後者は mediator.forgetSession() でセッションごと忘れさせたときに初めてキャンセルされる。
  it('cancels the finished turn’s orphaned approvals but not a live prompt’s', async () => {
    const backgroundTurn = {
      turnId: 'notification-1',
      taskId: 'task',
      kind: 'agent' as const,
      startedAt: 1000,
    };
    const publish = vi.fn().mockReturnValue(true);
    const entry = {
      sessionId: 'session',
      promptActive: true,
      activePromptId: 'user-1',
      backgroundTurn,
      events: { publish },
      pendingPermissionIds: new Set<string>(),
      pendingInteractions: new Map<string, unknown>(),
    };
    const mediator = new MultiClientPermissionMediator('first-responder', {
      emit: () => {},
      audit: {
        recordRequested: () => {},
        recordVoted: () => {},
        recordForbidden: () => {},
        recordResolved: () => {},
        recordTimeout: () => {},
      },
      now: () => Date.now(),
      votersForSession: () => new Set<string>(),
    });
    const client = new BridgeClient(
      (() => entry) as never,
      () => undefined,
      mediator,
      0,
      Infinity,
    );

    const turnApproval = client.requestPermission({
      sessionId: 'session',
      _meta: { backgroundTurn },
      toolCall: { toolCallId: 'call-bg', title: 'run', kind: 'execute' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    const promptApproval = client.requestPermission({
      sessionId: 'session',
      toolCall: { toolCallId: 'call-fg', title: 'run', kind: 'execute' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    expect(entry.pendingPermissionIds.size).toBe(2);

    client.finishBackgroundTurn('session', 'notification-1', 'end_turn');

    await expect(turnApproval).resolves.toMatchObject({
      outcome: { outcome: 'cancelled' },
    });
    expect(entry.pendingPermissionIds.size).toBe(1);
    expect(entry.pendingInteractions.size).toBe(1);
    // The live prompt's approval stays pending for its own lifecycle.
    // 実行中のプロンプトの承認は、それ自身のライフサイクルに従って保留のまま残る。
    mediator.forgetSession('session');
    await expect(promptApproval).resolves.toMatchObject({
      outcome: { outcome: 'cancelled' },
    });
    expect(entry.pendingPermissionIds.size).toBe(0);
  });
});

// 【補足】MCP サーバー構成の変更通知 `qwen/notify/session/mcp-changed` の検証。受け取ると
// `settings_changed`（key: 'mcp'）を発行し、クライアントに MCP 由来の機能一覧（ツール等）の再取得を促す。
describe('MCP reload capability invalidation', () => {
  // 【補足】sessionId の欠落・非文字列・他セッション宛て、所有を失った（retired）チャネル、エントリの無い
  // セッションからの通知はすべて無視され、現在の所有セッションからの通知だけが 1 回発行されることを確認。
  it('publishes only a current owning-session invalidation', async () => {
    const publish = vi.fn();
    const entry = { events: { publish } };
    const client = makeClient(undefined, {
      resolveEntry: () => entry,
      ownsSession: (id) => id === 'owner',
      handler: vi.fn(),
    });
    const method = 'qwen/notify/session/mcp-changed';
    for (const params of [{}, { sessionId: 42 }, { sessionId: 'foreign' }]) {
      await client.extNotification(method, params);
    }
    expect(publish).not.toHaveBeenCalled();
    await client.extNotification(method, {
      sessionId: 'owner',
      generatedUi: { version: 1, enabled: true },
    });
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      type: 'settings_changed',
      data: { key: 'mcp' },
    });
    const retired = makeClient(undefined, {
      resolveEntry: () => entry,
      ownsSession: () => false,
      handler: vi.fn(),
    });
    await retired.extNotification(method, { sessionId: 'owner' });
    const missing = makeClient(undefined, {
      resolveEntry: () => undefined,
      ownsSession: () => true,
      handler: vi.fn(),
    });
    await missing.extNotification(method, { sessionId: 'owner' });
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

// 【補足】最後のユーザープロンプト時刻の通知 `qwen/notify/session/last-user-prompt` の検証。
// BridgeClient はこれを受けて onLastUserPromptRecorded（位置 28）でセッション一覧用のメタデータを更新し、
// その後 onSessionCatalogChanged（位置 22）でカタログのバージョンを進める（クライアントの再取得の合図）。
describe('persisted last user prompt metadata', () => {
  const sessionId = 'prompt-time-session';
  const timestamp = '2026-11-07T02:03:04.000Z';
  const entry = {
    sessionId,
    workspaceCwd: '/workspace',
  } as BridgeClientSessionEntry;

  // 【補足】`ConstructorParameters<typeof BridgeClient>` はコンストラクタ引数の型をタプル型で取り出す
  // ユーティリティ型。先頭 5 個だけで配列を作り、添字（0 始まり）で後方の任意引数を差し込んでから
  // スプレッド構文 `new BridgeClient(...args)` で渡している。args[9] = ownsSession、
  // args[21] = onSessionCatalogChanged、args[27] = onLastUserPromptRecorded。
  function client(owned = true) {
    const changed = vi.fn();
    const recorded = vi.fn().mockResolvedValue(undefined);
    const args: ConstructorParameters<typeof BridgeClient> = [
      (id) => (id === sessionId ? entry : undefined),
      () => undefined,
      {
        request: vi.fn(),
        cancelForPrompt: vi.fn(),
        cancelWorkflowApproval: vi.fn(),
        policy: 'first-responder',
      },
      0,
      Infinity,
    ];
    args[9] = () => owned;
    args[21] = changed;
    args[27] = recorded;
    return { bridge: new BridgeClient(...args), changed, recorded };
  }

  // 【補足】メタデータの記録（recorded）がカタログ変更通知（changed）より「先」に行われること
  // （記録中の時点では changed がまだ呼ばれていないこと）を確認。timestamp: null は undefined として渡る。
  it('updates owner-scoped hot metadata before advancing the catalog version', async () => {
    const { bridge, changed, recorded } = client();
    recorded.mockImplementationOnce(async () => {
      expect(changed).not.toHaveBeenCalled();
    });
    await bridge.extNotification('qwen/notify/session/last-user-prompt', {
      v: 1,
      sessionId,
      timestamp,
    });
    expect(recorded).toHaveBeenCalledExactlyOnceWith(entry, timestamp);
    expect(changed).toHaveBeenCalledTimes(1);
    await bridge.extNotification('qwen/notify/session/last-user-prompt', {
      v: 1,
      sessionId,
      timestamp: null,
    });
    expect(recorded).toHaveBeenLastCalledWith(entry, undefined);
  });

  // 【補足】メタデータの記録が失敗しても（finally により）カタログのバージョンは進め、クライアントが
  // 永続化側から再取得して回復できるようにすることを確認。例外自体は呼び出し元へ伝わる。
  it('advances the catalog version for recovery when a hot update fails', async () => {
    const { bridge, recorded, changed } = client();
    recorded.mockRejectedValueOnce(new Error('stat failed'));
    await expect(
      bridge.extNotification('qwen/notify/session/last-user-prompt', {
        v: 1,
        sessionId,
        timestamp,
      }),
    ).rejects.toThrow('stat failed');
    expect(changed).toHaveBeenCalledTimes(1);
  });

  // 【補足】所有しないセッションからの通知と、不正な timestamp（未指定・非日付文字列・存在しない日付
  // 2/30・数値）はどちらも無視されることを確認。'2026-02-30' は Date.parse では有効扱いになり得るが、
  // toISOString() で往復すると一致しないため弾かれる。
  it('rejects foreign owners and malformed timestamps', async () => {
    const { bridge, recorded, changed } = client(false);
    await bridge.extNotification('qwen/notify/session/last-user-prompt', {
      v: 1,
      sessionId,
      timestamp,
    });
    expect(recorded).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    const local = client();
    for (const invalid of [
      undefined,
      'invalid',
      '2026-02-30T00:00:00.000Z',
      123,
    ]) {
      await local.bridge.extNotification(
        'qwen/notify/session/last-user-prompt',
        { v: 1, sessionId, timestamp: invalid },
      );
    }
    expect(local.recorded).not.toHaveBeenCalled();
    expect(local.changed).not.toHaveBeenCalled();
  });
});
