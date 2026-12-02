/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「マネージドランタイム（Managed Runtime）」側でツールを実行するための
// 状態機械 ManagedToolRuntime を定義する。親プロセス（Harness。モデルとの会話・権限判断を持つ側）が
// 別プロセス/ワーカーで動くこのランタイムに対し、プロトコル経由で次の順にツール呼び出しを依頼する:
//   manifest（提供ツール一覧）→ beginTurn（ターン開始・ファイル履歴スナップショット）
//   → prepare（引数検証とインボケーション生成）→ confirmation/confirm（ユーザー確認）
//   → preflight（PreToolUse フック実行）→ execute（実行と PostToolUse フック）
//   → status/cancel（進捗取得・キャンセル）
// 各段階で identity（sessionId/promptId/callId/能力ダイジェスト/ポリシー改訂）とダイジェスト
// （SHA-256）を照合し、準備時と異なる引数・セッションで実行されないことを保証する。
// 主な利用箇所:
//   - packages/cli/src/serve/managed-runtime-provider-worker.ts（new ManagedToolRuntime でワーカー内に生成）
//   - packages/cli/src/serve/managed-runtime-broker-client.ts / acp-bridge の ManagedToolV2Client 型
//   - packages/core/src/managed-runtime/managed-extension-projection.ts（ManagedToolInvocationStatus 型）
// 関連: ./managed-tool-protocol.ts（ダイジェスト計算・シリアライズ・型定義）。

import {
  captureHookExecutionOwner,
  runWithHookExecutionOwner,
  type HookExecutionOwner,
} from '../hooks/hook-execution-context.js';

import { randomUUID } from 'node:crypto';
import { deriveConfig, type Config } from '../config/config.js';
import {
  firePreToolUseHook,
  firePostToolUseHook,
  firePostToolUseFailureHook,
  generateToolUseId,
  type PreToolUseHookResult,
  type PostToolUseHookResult,
  type PostToolUseFailureHookResult,
} from '../core/toolHookTriggers.js';
import { promptIdContext } from '../utils/promptIdContext.js';
import { runWithInvocationContext } from '../utils/invocation-context.js';
import { isShellResultDisplay } from '../utils/shell-result.js';
import {
  ToolConfirmationOutcome,
  type AnyDeclarativeTool,
  type AnyToolInvocation,
  type ToolCallConfirmationDetails,
  type ToolConfirmationPayload,
  type ToolResult,
  type ToolResultDisplay,
} from './tools.js';
import { ToolNames } from './tool-names.js';
import { isModifiableDeclarativeTool } from './modifiable-tool.js';
import { ToolErrorType } from './tool-error.js';
import {
  managedToolDigest,
  parseManagedToolContentModification,
  parseManagedToolMediaContext,
  type ManagedToolMediaContext,
  type ManagedToolContentModification,
  serializeManagedToolConfirmation,
  type ManagedToolCallIdentity,
  type ManagedToolInvocationReference,
  type ManagedToolPrepareResponse,
  type ManagedToolDescriptor,
} from './managed-tool-protocol.js';

import type { ManagedToolFileHistoryClient } from './managed-tool-file-history-protocol.js';

// 【補足】インボケーションの params を「通信路（wire）上と同じ JSON 形」に正規化する。
// JSON 往復で undefined フィールドが落ちる。managedToolDigest を呼ぶのはサイズ・深さ上限の検証を兼ねる
// （上限超過なら例外）。
function invocationParams(params: unknown): Record<string, unknown> {
  // Native tools add optional undefined fields; hash the same JSON sent on the wire.
  // ネイティブツールは値が undefined の任意フィールドを追加するため、通信路で送るのと同じ JSON をハッシュする。
  const projected = JSON.parse(JSON.stringify(params)) as Record<
    string,
    unknown
  >;
  managedToolDigest(projected);
  return projected;
}

/**
 * A prepared reference stays bound to its original arguments, so a hook
 * replacement is refused rather than ignored. A deny or stop keeps its reason.
 *
 * 日本語
 * 準備済みの参照（reference）は元の引数に束縛されたままなので、フックによる引数の置き換え
 * （updatedInput）は無視せず拒否する。拒否（deny）や停止（stop）の場合はその理由を保持する。
 * 【補足】updatedInput が無い、または既に実行しない判定（ask 以外の block）なら updatedInput を
 * 取り除いて返すだけ。実行予定なのに引数変更が要求された場合は 'denied' に書き換える。
 * 引数を変えると argsDigest と一致しなくなり、権限判断の前提が崩れるため。
 */
function refuseUpdatedInput(
  result: PreToolUseHookResult,
): PreToolUseHookResult {
  const { updatedInput, ...rest } = result;
  if (
    updatedInput === undefined ||
    (!rest.shouldProceed && rest.blockType !== 'ask')
  ) {
    return rest;
  }
  return {
    ...rest,
    shouldProceed: false,
    blockType: 'denied',
    blockReason:
      'PreToolUse updatedInput is not supported for managed tool invocations; the tool was not run.',
  };
}

/**
 * The managed protocol keeps its shape: a PostToolUse `continue: false` is
 * reported as a stop, and PostToolUseFailure carries no stop.
 *
 * 日本語
 * マネージドプロトコルは従来の形を保つ: PostToolUse の `continue: false` は停止（shouldStop）
 * として報告し、PostToolUseFailure には停止情報を載せない。
 * 【補足】分割代入 `const { endsTurn, ...rest } = result` で endsTurn を取り除いた残りを rest に得る
 * （Java にはない構文。オブジェクトのコピーから特定キーを除く慣用句）。
 */
function managedPostHook(result: PostToolUseHookResult): PostToolUseHookResult {
  const { endsTurn, ...rest } = result;
  return endsTurn ? { ...rest, shouldStop: true } : rest;
}

// 【補足】失敗フックの結果から endsTurn / stopReason を取り除く（`_` 接頭辞は未使用変数の lint 回避）。
function managedFailureHook(
  result: PostToolUseFailureHookResult,
): PostToolUseFailureHookResult {
  const { endsTurn: _endsTurn, stopReason: _stopReason, ...rest } = result;
  return rest;
}

/**
 * Hook payloads arrive untyped over the message bus, so the non-cloneable
 * fallback carries a hook's text fields only when they really are strings:
 * any other value could be the one that made the clone throw.
 *
 * 日本語
 * フックのペイロードはメッセージバス経由で型なしで届くため、複製不能（non-cloneable）時の
 * フォールバックでは、フックのテキストフィールドを本当に文字列である場合に限って引き継ぐ。
 * それ以外の値は、まさに structuredClone を失敗させた原因かもしれないからである。
 * 【補足】ジェネリクス `<K extends string>` で、指定したキー名だけを持つ型を返す。
 */
function hookStringFields<K extends string>(
  hook: Partial<Record<K, unknown>>,
  keys: readonly K[],
): Partial<Record<K, string>> {
  const fields: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const value = hook[key];
    if (typeof value === 'string') fields[key] = value;
  }
  return fields;
}

// 【補足】ツールが見つからない・入力が不正など「準備段階の想定内エラー」を区別するための例外型。
// packages/cli/src/serve/managed-runtime-provider-worker.ts は instanceof でこれを判定し、
// HTTP 400（code: 'managed_runtime_tool_invalid'）として親に返す。
export class ManagedToolPreparationError extends Error {}

// 【補足】確認（confirm）の段階。'permission' は実行前の権限確認、'preflight' は PreToolUse フックが
// 'ask'（ユーザーに確認せよ）を返した後の追加確認。
export type ManagedToolConfirmationPhase = 'permission' | 'preflight';

// 【補足】親（Harness）側から見たランタイムのクライアント型。マップ型
// `{ [K in ...]: ... }` で ManagedToolRuntime の各メソッドと同じ引数（Parameters<>）を取り、
// 戻り値を Promise 化（Awaited<ReturnType<>> を Promise で包む）した関数群を自動生成している。
// プロセス間通信越しに呼ぶため同期メソッドも非同期になる。fileHistory / prepareExecution /
// startExecution は実装側が任意で提供する追加メンバー。
export type ManagedToolV2Client = {
  [K in
    | 'manifest'
    | 'beginTurn'
    | 'prepare'
    | 'confirmation'
    | 'confirm'
    | 'preflight'
    | 'execute'
    | 'status'
    | 'cancel']: (
    ...args: Parameters<ManagedToolRuntime[K]>
  ) => Promise<Awaited<ReturnType<ManagedToolRuntime[K]>>>;
} & {
  fileHistory?: ManagedToolFileHistoryClient;
  prepareExecution?: (
    reference: ManagedToolInvocationReference,
  ) => Promise<ManagedToolExecutionReservation>;
  startExecution?: (
    reference: ManagedToolInvocationReference,
    executionCallId: string,
  ) => Promise<ManagedToolExecutionResult>;
};

// 【補足】実行の予約情報（prepareExecution の戻り値）。実行呼び出し ID とインボケーションの束縛 ID。
export interface ManagedToolExecutionReservation {
  executionCallId: string;
  invocationBindingId: string;
}

// 【補足】実行結果。executionStatus は 'not_started'（開始前に中止/失敗）、'success'、'error'、
// 'cancelled'。postHook / failureHook には実行後に走らせた PostToolUse 系フックの結果が入る。
export interface ManagedToolExecutionResult {
  executionStatus: 'not_started' | 'success' | 'error' | 'cancelled';
  result?: ToolResult;
  error?: { message: string; type?: ToolErrorType };
  postHook?: PostToolUseHookResult;
  failureHook?: PostToolUseFailureHookResult;
}

// 【補足】ファイル履歴（チェックポイント/巻き戻し用）を外部と共有する場合のフック。
// prepareTurn はターン開始時のスナップショット、execute は実行処理を履歴管理で包む。
// 指定しない場合は config.getFileHistoryService().makeSnapshot() を直接使う（beginTurn 参照）。
export interface ManagedToolRuntimeFileHistory {
  prepareTurn(identity: ManagedToolCallIdentity): Promise<void>;
  execute(
    operation: () => Promise<ManagedToolExecutionResult>,
  ): Promise<ManagedToolExecutionResult>;
}

export interface ManagedToolProgress {
  seq: number;
  output: ToolResultDisplay;
}

// 【補足】status() が返すインボケーションの状態。
//   - state: prepared（準備済み）→ executing（実行中）→ settled（完了）。cancel_requested はキャンセル要求済み。
//   - lastSeq: 最新の進捗連番。firstAvailableSeq: バッファに残る最古の連番。
//   - progressGap: 呼び出し側が要求した位置（afterSeq）より古い進捗が既に捨てられていれば true。
export interface ManagedToolInvocationStatus {
  state: 'prepared' | 'executing' | 'cancel_requested' | 'settled';
  cancelRequested: boolean;
  lastSeq: number;
  firstAvailableSeq: number;
  progressGap: boolean;
  progress: ManagedToolProgress[];
  result?: ManagedToolExecutionResult;
}

// 【補足】確認段階ごとの決定。digest は（outcome, payload）のハッシュで、同じ決定の再送は
// 冪等に同じ promise を返し、異なる決定はエラーにするために使う。
interface Decision {
  digest: string;
  promise: Promise<void>;
  settled: boolean;
}

// 【補足】(promptId, callId) 単位の枠。current は現在有効なエントリ、pending は進行中の prepare。
// 同じ callId への prepare を直列化するために使う。
interface CallSlot {
  current?: Entry;
  pending?: Promise<Entry>;
}

// 【補足】1 つのインボケーション（準備済みツール呼び出し）の内部状態。invocationId をキーに
// entries マップで管理される。readonly は準備時に確定する値、それ以外は段階が進むにつれて埋まる
// （confirmation → decisions → preflight → execution → result）。
// progress は進捗イベントのリングバッファ（合計バイト数で上限管理）。
interface Entry {
  readonly hookOwner: HookExecutionOwner | undefined;
  readonly reference: ManagedToolInvocationReference;
  readonly inputDigest: string;
  readonly tool: AnyDeclarativeTool;
  readonly invocation: AnyToolInvocation;
  readonly controller: AbortController;
  readonly toolUseId: string;
  readonly prepared: ManagedToolPrepareResponse;
  confirmation?: Promise<ToolCallConfirmationDetails>;
  decisions: Map<ManagedToolConfirmationPhase, Decision>;
  preflight?: Promise<PreToolUseHookResult>;
  preflightResult?: PreToolUseHookResult;
  hookConfirmed: boolean;
  execution?: Promise<ManagedToolExecutionResult>;
  cancellation?: Promise<void>;
  result?: ManagedToolExecutionResult;
  progress: Array<ManagedToolProgress & { bytes: number }>;
  progressBytes: number;
  sequence: number;
}

// 【補足】1 ターンで保持できるインボケーション数の上限と、1 インボケーションあたりの進捗バッファ上限（1 MiB）。
const MAX_INVOCATIONS = 1024;
const MAX_PROGRESS_BYTES = 1024 * 1024;

/** Owned by one Tool-only Session; only the authenticated parent may dispatch. （1 つのツール専用セッションが所有し、認証済みの親だけがディスパッチできる） */
// 【補足】フィールドの役割:
//   - entries: invocationId → Entry。calls: (promptId, callId) → CallSlot。
//   - lifetime: ランタイム全体の寿命を表す AbortController。seal()/dispose() で abort される。
//   - activePrompt: 現在のターン（promptId）とそのスナップショット Promise。
//   - pendingBuilds / pendingPreparations / snapshotPending: 未完了の作業の有無を数える。
//   - startedPrompts: 一度開始したターンを再オープンさせないための記録。
export class ManagedToolRuntime {
  private readonly entries = new Map<string, Entry>();
  private readonly calls = new Map<string, CallSlot>();
  private readonly lifetime = new AbortController();
  private activePrompt?: { id: string; snapshot: Promise<void> };
  private pendingBuilds = 0;
  private pendingPreparations = 0;
  private snapshotPending = false;
  private readonly startedPrompts = new Set<string>();
  private disposal?: Promise<void>;

  // 【補足】コンストラクタ引数に `private readonly` を付けると、そのままフィールドとして宣言・代入される
  // （TypeScript のパラメータプロパティ）。tools / policyRevision は関数で受け取り、呼ぶたびに最新を得る。
  // bindMediaTool は画像/PDF 等の入力モダリティ（mediaContext）に応じてツールを作り直すファクトリ。
  constructor(
    private readonly config: Config,
    private readonly tools: () => AnyDeclarativeTool[],
    private readonly policyRevision: () => string,
    private readonly sharedFileHistory?: ManagedToolRuntimeFileHistory,
    private readonly bindMediaTool?: (
      tool: AnyDeclarativeTool,
      context: ManagedToolMediaContext,
    ) => AnyDeclarativeTool,
  ) {}

  // 【補足】提供ツールの記述子一覧と、その内容の SHA-256（capabilityDigest）、ポリシー改訂 ID を返す。
  // 親はこれでモデルに見せるツール定義を作り、以後の呼び出しの identity に digest を含めて送る。
  // ツール構成が変われば digest が変わり、assertCurrent() で古い呼び出しが拒否される。
  // maxOutputChars の Infinity は JSON で表現できないため 'unlimited' に変換する。
  manifest(): {
    tools: ManagedToolDescriptor[];
    capabilityDigest: string;
    policyRevision: string;
  } {
    this.lifetime.signal.throwIfAborted();
    const tools = this.tools().map(
      (tool): ManagedToolDescriptor => ({
        name: tool.name,
        displayName: tool.displayName,
        description: tool.description,
        kind: tool.kind,
        schema: tool.schema,
        canUpdateOutput: tool.canUpdateOutput,
        isOutputMarkdown: tool.isOutputMarkdown,
        shouldDefer: tool.shouldDefer,
        alwaysLoad: tool.alwaysLoad,
        ...(tool.searchHint === undefined
          ? {}
          : { searchHint: tool.searchHint }),
        ...(tool.maxOutputChars === undefined
          ? {}
          : {
              maxOutputChars:
                tool.maxOutputChars === Infinity
                  ? ('unlimited' as const)
                  : tool.maxOutputChars,
            }),
        truncateKeep: tool.truncateKeep,
      }),
    );
    return {
      tools: structuredClone(tools),
      capabilityDigest: managedToolDigest(tools, 1024 * 1024),
      policyRevision: this.policyRevision(),
    };
  }

  // 【補足】ランタイムが閉じられていないこと、identity のセッション ID・能力ダイジェスト・
  // ポリシー改訂が現在のものと一致することを検証する。各段階の前後で何度も呼ばれる。
  private assertCurrent(identity: ManagedToolCallIdentity): void {
    this.lifetime.signal.throwIfAborted();
    const current = this.manifest();
    if (
      identity.sessionId !== this.config.getSessionId().toLowerCase() ||
      identity.capabilityDigest !== current.capabilityDigest ||
      identity.policyRevision !== current.policyRevision
    )
      throw new Error('Managed tool Session or capability changed.');
  }

  // 【補足】参照からエントリを取得する。invocationId だけでなく参照全体のダイジェストも一致を要求し、
  // 改ざん・取り違えた参照を拒否する。
  private get(reference: ManagedToolInvocationReference): Entry {
    const entry = this.entries.get(reference.invocationId);
    if (
      !entry ||
      managedToolDigest(reference) !== managedToolDigest(entry.reference)
    ) {
      throw new Error('Managed tool invocation identity does not match.');
    }
    return entry;
  }

  // 【補足】action を、フック実行オーナー・promptId・呼び出しコンテキストの非同期コンテキスト
  // （AsyncLocalStorage 相当。Java の ThreadLocal に近いが async 境界を越えて伝播する）内で実行する。
  // これによりツール内部やフックがどのセッション/プロンプトの処理かを参照できる。
  private scoped<T>(identity: ManagedToolCallIdentity, action: () => T): T {
    const owner =
      'invocationId' in identity && typeof identity.invocationId === 'string'
        ? this.entries.get(identity.invocationId)?.hookOwner
        : captureHookExecutionOwner(this.config);
    return runWithHookExecutionOwner(owner, () =>
      promptIdContext.run(identity.promptId, () =>
        runWithInvocationContext(
          {
            version: 1,
            sessionId: identity.sessionId,
            promptId: identity.promptId,
          },
          action,
        ),
      ),
    );
  }

  // 【補足】新しいターン（promptId）を開始する。
  //   1. 同じ promptId なら既存スナップショットを返す（冪等）。
  //   2. 未完了の作業が残っていれば、または過去に開始済みの promptId なら拒否。
  //   3. 前ターンの entries/calls を破棄し、ファイル履歴のスナップショットを非同期で作成する。
  // スナップショットは後で prepare() が await する。`void snapshot.catch(() => {})` は
  // 未処理の Promise 拒否（unhandled rejection）警告を避けるためのもの。
  beginTurn(identity: ManagedToolCallIdentity): Promise<void> {
    this.assertCurrent(identity);
    if (this.activePrompt?.id === identity.promptId)
      return this.activePrompt.snapshot;
    if (
      this.snapshotPending ||
      this.pendingPreparations ||
      [...this.entries.values()].some((entry) => !entry.result)
    ) {
      throw new Error(
        'Managed Runtime still owns an unfinished tool invocation.',
      );
    }
    if (this.startedPrompts.has(identity.promptId)) {
      throw new Error('Managed Runtime cannot reopen a previous tool turn.');
    }
    this.entries.clear();
    this.calls.clear();
    identity = structuredClone(identity);
    this.snapshotPending = true;
    this.startedPrompts.add(identity.promptId);
    const snapshot = this.scoped(identity, async () => {
      try {
        if (this.sharedFileHistory) {
          await this.sharedFileHistory.prepareTurn(identity);
        } else {
          await this.config
            .getFileHistoryService()
            .makeSnapshot(identity.promptId);
        }
        this.assertCurrent(identity);
      } finally {
        this.snapshotPending = false;
      }
    });
    this.activePrompt = { id: identity.promptId, snapshot };
    void snapshot.catch(() => {});
    return snapshot;
  }

  // 【補足】ツール呼び出しを準備する（引数検証・インボケーション生成・既定の権限判定）。
  //   1. identity・入力を検証/複製し、入力全体のダイジェスト inputDigest を計算する。
  //   2. 同じ (promptId, callId) の前回 prepare を待ってから処理する（直列化）。
  //   3. 既存エントリと同じ入力なら再利用（冪等）。異なる入力の場合、既存がキャンセル済みかつ未実行
  //      のときに限り置き換え可能（ModifyWithEditor 等で内容を修正し再準備するケース）。
  //   4. ターン開始済み・容量内であることを確認し、スナップショット完了を待って build() する。
  // 戻り値は準備結果（prepared）の複製で、内部状態を呼び出し側に書き換えさせない。
  prepare(
    identity: ManagedToolCallIdentity,
    toolName: string,
    input: Record<string, unknown>,
    modification?: ManagedToolContentModification,
    mediaContext?: ManagedToolMediaContext,
  ): Promise<ManagedToolPrepareResponse> {
    this.assertCurrent(identity);
    managedToolDigest(input);
    identity = structuredClone(identity);
    const copied = structuredClone(input);
    const media =
      mediaContext === undefined
        ? undefined
        : parseManagedToolMediaContext(mediaContext);
    const contentModification =
      modification === undefined
        ? undefined
        : parseManagedToolContentModification(modification);
    const inputDigest = managedToolDigest(
      {
        identity,
        toolName,
        input: copied,
        ...(media === undefined ? {} : { mediaContext: media }),
        ...(contentModification === undefined
          ? {}
          : { modification: contentModification }),
      },
      1024 * 1024,
    );
    const key = JSON.stringify([identity.promptId, identity.callId]);
    const slot = this.calls.get(key) ?? {};
    const previous = slot.pending;
    this.pendingPreparations++;
    const pending = (async () => {
      // A rejected preparation owns no invocation; queued retries still build.
      // 失敗した準備はインボケーションを持たないので、後続に並んだ再試行はそのまま build してよい。
      await previous?.catch(() => {});
      const entry = slot.current;
      if (entry) {
        if (entry.inputDigest === inputDigest) return entry;
        if (!entry.controller.signal.aborted || entry.execution) {
          throw new Error('Managed tool call already owns another invocation.');
        }
        await entry.cancellation;
      }
      this.assertCurrent(identity);
      if (this.activePrompt?.id !== identity.promptId) {
        throw new Error('Managed Runtime tool turn has not started.');
      }
      if (this.entries.size + this.pendingBuilds >= MAX_INVOCATIONS) {
        throw new Error('Managed tool invocation capacity is exhausted.');
      }
      this.pendingBuilds++;
      try {
        await this.activePrompt.snapshot;
        this.assertCurrent(identity);
        const built = await this.scoped(identity, () =>
          this.build(
            identity,
            toolName,
            copied,
            inputDigest,
            contentModification,
            entry,
            media,
          ),
        );
        slot.current = built;
        return built;
      } finally {
        this.pendingBuilds--;
      }
    })();
    void pending.then(
      () => {
        this.pendingPreparations--;
      },
      () => {
        this.pendingPreparations--;
      },
    );
    // 【補足】準備が失敗し、かつ有効なエントリが無ければ枠ごと削除する（後で同じ callId を使い直せる）。
    slot.pending = pending;
    this.calls.set(key, slot);
    void pending.catch(() => {
      if (slot.pending === pending && !slot.current) this.calls.delete(key);
    });
    return pending.then((entry) => structuredClone(entry.prepared));
  }

  // 【補足】実際にエントリを作る。
  //   - ツールを名前で探し、mediaContext があれば bindMediaTool で作り直す。
  //   - modification（エディタでの内容修正）がある場合は、元エントリが NotebookEdit で、キャンセル済み・
  //     未実行・同一引数であることを厳密に確認し、確認ダイアログの originalContent と新内容から
  //     createUpdatedParams() で新しい引数を作る。
  //   - tool.build() で引数を検証しインボケーションを生成（失敗は ManagedToolPreparationError）。
  //   - 既定の権限、説明文、影響する場所（locations）などを prepared に詰め、ランダムな invocationId を振る。
  private async build(
    identity: ManagedToolCallIdentity,
    toolName: string,
    input: Record<string, unknown>,
    inputDigest: string,
    modification?: ManagedToolContentModification,
    source?: Entry,
    mediaContext?: ManagedToolMediaContext,
  ): Promise<Entry> {
    const hookOwner = source
      ? source.hookOwner
      : captureHookExecutionOwner(this.config);
    let tool = this.tools().find((candidate) => candidate.name === toolName);
    if (!tool)
      throw new ManagedToolPreparationError(
        'Managed Runtime tool is unavailable.',
      );
    if (mediaContext !== undefined) {
      if (!this.bindMediaTool)
        throw new Error('Managed Runtime tool does not support media context.');
      tool = this.bindMediaTool(tool, mediaContext);
    }
    if (modification) {
      if (
        !source ||
        this.get(modification.source) !== source ||
        source.tool !== tool ||
        tool.name !== ToolNames.NOTEBOOK_EDIT ||
        !isModifiableDeclarativeTool(tool) ||
        !source.controller.signal.aborted ||
        source.execution ||
        managedToolDigest(input) !== source.reference.argsDigest
      )
        throw new Error('Managed content modification source does not match.');
      const details = await source.confirmation;
      if (
        details?.type !== 'edit' ||
        typeof details.originalContent !== 'string'
      )
        throw new Error(
          'Managed content modification requires an edit confirmation.',
        );
      this.assertCurrent(identity);
      input = tool
        .getModifyContext(this.lifetime.signal)
        .createUpdatedParams(
          details.originalContent,
          modification.newContent,
          source.invocation.params,
        ) as Record<string, unknown>;
    }
    let invocation: AnyToolInvocation;
    try {
      invocation = tool.build(input);
    } catch (error) {
      throw new ManagedToolPreparationError(
        error instanceof Error
          ? error.message
          : 'Managed Runtime tool input is invalid.',
      );
    }
    // 【補足】一部のインボケーションは callId/promptId を受け取るメソッドを持つ（任意）。
    // `?.()` は存在する場合だけ呼ぶオプショナル呼び出し。
    const aware = invocation as {
      setCallId?: (id: string) => void;
      setPromptId?: (id: string) => void;
    };
    aware.setCallId?.(identity.callId);
    aware.setPromptId?.(identity.promptId);
    const defaultPermission = await invocation.getDefaultPermission();
    this.assertCurrent(identity);
    const reference: ManagedToolInvocationReference = {
      ...identity,
      invocationId: randomUUID(),
      argsDigest: managedToolDigest(invocationParams(invocation.params)),
    };
    const toolUseId = generateToolUseId();
    const entry: Entry = {
      hookOwner,
      reference,
      inputDigest,
      tool,
      invocation,
      controller: new AbortController(),
      toolUseId,
      prepared: {
        ...reference,
        params: invocationParams(invocation.params),
        description: invocation.getDescription(),
        locations: invocation.toolLocations(),
        defaultPermission,
        requiresUserInteraction:
          invocation.requiresUserInteraction?.() ?? false,
        toolUseId,
      },
      decisions: new Map(),
      hookConfirmed: false,
      progress: [],
      progressBytes: 0,
      sequence: 0,
    };
    this.entries.set(reference.invocationId, entry);
    return entry;
  }

  // 【補足】ユーザー確認ダイアログの詳細（差分表示など）を取得してシリアライズして返す。
  // `??=` は未設定のときだけ代入する演算子で、getConfirmationDetails() を 1 回だけ呼ぶためのメモ化。
  async confirmation(reference: ManagedToolInvocationReference) {
    const entry = this.get(reference);
    this.assertExecutable(entry);
    entry.confirmation ??= this.scoped(reference, async () => {
      const details = await entry.invocation.getConfirmationDetails(
        entry.controller.signal,
      );
      serializeManagedToolConfirmation(details);
      return details;
    });
    const details = await entry.confirmation;
    this.assertExecutable(entry);
    return serializeManagedToolConfirmation(details);
  }

  // 【補足】ユーザーの確認結果（許可/拒否など）を適用する。
  //   - 同じ段階に同じ決定が再送されたら同じ Promise を返す（冪等）。異なる決定はエラー。
  //   - 'permission' は preflight 開始前のみ、'preflight' は preflight が 'ask' を返した後のみ受け付ける。
  //   - 引数変更を伴う決定（updatedInput/newContent/ModifyWithEditor）は、このインボケーションを
  //     キャンセルしてエラーにする（新しい prepare が必要）。
  //   - onConfirm には runtimeLocalOutcome() で「常に許可」系を「今回だけ許可」に変換して渡す。
  //   - Cancel ならキャンセルを要求する。
  async confirm(
    reference: ManagedToolInvocationReference,
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
    phase: ManagedToolConfirmationPhase = 'permission',
  ): Promise<void> {
    const entry = this.get(reference);
    reference = entry.reference;
    payload = payload === undefined ? undefined : structuredClone(payload);
    if (phase !== 'permission' && phase !== 'preflight')
      throw new Error('Invalid managed confirmation phase.');
    if (
      !Object.values(ToolConfirmationOutcome).includes(outcome) ||
      outcome === ToolConfirmationOutcome.RestorePrevious
    ) {
      throw new Error('Unsupported managed tool confirmation outcome.');
    }
    const digest = managedToolDigest({
      outcome,
      ...(payload ? { payload } : {}),
    });
    const previous = entry.decisions.get(phase);
    if (previous) {
      if (previous.digest !== digest)
        throw new Error('Managed tool confirmation already decided.');
      return previous.promise;
    }
    this.assertExecutable(entry);
    if (phase === 'permission' && entry.preflight)
      throw new Error('Managed tool preflight already started.');
    if (phase === 'preflight' && entry.preflightResult?.blockType !== 'ask')
      throw new Error('Managed tool preflight did not request confirmation.');
    if (
      payload?.updatedInput !== undefined ||
      payload?.newContent !== undefined ||
      outcome === ToolConfirmationOutcome.ModifyWithEditor
    ) {
      this.cancel(reference);
      throw new Error('Modified tool arguments require a new preparation.');
    }
    const pending = (async () => {
      await this.confirmation(reference);
      this.assertExecutable(entry);
      const details = await entry.confirmation!;
      await this.scoped(reference, () =>
        details.onConfirm(runtimeLocalOutcome(outcome), payload),
      );
      if (outcome === ToolConfirmationOutcome.Cancel) {
        this.requestCancel(entry);
        return;
      }
      this.assertExecutable(entry);
      if (phase === 'preflight') entry.hookConfirmed = true;
    })();
    const decision: Decision = { digest, promise: pending, settled: false };
    entry.decisions.set(phase, decision);
    void pending.then(
      () => {
        decision.settled = true;
      },
      () => {
        decision.settled = true;
      },
    );
    return pending;
  }

  // 【補足】まだ実行可能な状態か検証する: 現行 identity であること、キャンセルされていないこと、
  // 未ディスパッチであること、インボケーションの引数が準備時のダイジェストから変わっていないこと
  // （確認処理中にツールが params を書き換えるのを検出する）。
  private assertExecutable(entry: Entry): void {
    this.assertCurrent(entry.reference);
    entry.controller.signal.throwIfAborted();
    if (entry.execution)
      throw new Error('Managed tool invocation already dispatched.');
    if (
      managedToolDigest(invocationParams(entry.invocation.params)) !==
      entry.reference.argsDigest
    ) {
      throw new Error('Managed tool parameters changed after preparation.');
    }
  }

  // 【補足】実行直前の PreToolUse フックを（1 回だけ）実行する。保留中の確認決定をすべて待ってから
  // firePreToolUseHook() を呼び、updatedInput を refuseUpdatedInput() で処理した結果を保存して返す。
  // フック無効設定（getDisableAllHooks）ならメッセージバスを渡さず、フックは実質スキップされる。
  async preflight(
    reference: ManagedToolInvocationReference,
  ): Promise<PreToolUseHookResult> {
    const entry = this.get(reference);
    this.assertExecutable(entry);
    entry.preflight ??= this.scoped(reference, async () => {
      for (const decision of entry.decisions.values()) await decision.promise;
      this.assertExecutable(entry);
      const result = await firePreToolUseHook(
        this.config.getDisableAllHooks()
          ? undefined
          : this.config.getMessageBus(),
        entry.tool.name,
        entry.invocation.params as Record<string, unknown>,
        entry.toolUseId,
        this.config.getApprovalMode(),
        entry.controller.signal,
        entry.reference.callId,
        entry.hookOwner,
      );
      this.assertExecutable(entry);
      const settled = refuseUpdatedInput(result);
      entry.preflightResult = structuredClone(settled);
      return settled;
    });
    return structuredClone(await entry.preflight);
  }

  /** The private parent calls this only after permission and its final guard. （非公開の親は、権限判定と最終ガードを通過した後でのみこれを呼ぶ） */
  // 【補足】ツールを実行する。
  //   - 既に実行中/実行済みなら同じ結果を返す（冪等）。
  //   - preflight が実行を許可していること（shouldProceed、または 'ask' かつ preflight 段階で確認済み）、
  //     全ての確認決定が完了していることを要求する。
  //   - 共有ファイル履歴があればその execute() で run() を包む。
  //   - 実行処理が例外で終わった場合（run() を包む共有ファイル履歴の execute() の失敗など）、result が
  //     未設定なら 'not_started' として記録し、status から観測できるようにする。
  execute(
    reference: ManagedToolInvocationReference,
  ): Promise<ManagedToolExecutionResult> {
    const entry = this.get(reference);
    if (entry.execution)
      return entry.execution.then((result) => structuredClone(result));
    this.assertExecutable(entry);
    const preflight = entry.preflightResult;
    if (
      !preflight ||
      (!preflight.shouldProceed &&
        !(preflight.blockType === 'ask' && entry.hookConfirmed))
    ) {
      throw new Error('Managed tool preflight has not permitted execution.');
    }
    if ([...entry.decisions.values()].some((decision) => !decision.settled)) {
      throw new Error('Managed tool confirmation is still pending.');
    }
    entry.execution = this.scoped(reference, () =>
      this.sharedFileHistory
        ? this.sharedFileHistory.execute(() => this.run(entry))
        : this.run(entry),
    ).catch((error: unknown) => {
      entry.result ??= {
        executionStatus: 'not_started',
        error: {
          message: error instanceof Error ? error.message : String(error),
          type: ToolErrorType.EXECUTION_FAILED,
        },
      };
      throw error;
    });
    void entry.execution.catch(() => {});
    return entry.execution.then((result) => structuredClone(result));
  }

  // 【補足】ツールの途中出力（ストリーミング進捗）を連番付きでバッファに積む。
  // 1 件で上限を超えるならバッファを空にする（連番は進むので、呼び出し側は progressGap で欠落を検知できる）。
  // 合計が上限を超えたら古いものから捨てる。
  private progress(entry: Entry, output: ToolResultDisplay): void {
    const seq = ++entry.sequence;
    const event = { seq, output: structuredClone(output) };
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (bytes > MAX_PROGRESS_BYTES) {
      entry.progress = [];
      entry.progressBytes = 0;
      return;
    }
    entry.progress.push({ ...event, bytes });
    entry.progressBytes += bytes;
    while (entry.progressBytes > MAX_PROGRESS_BYTES) {
      entry.progressBytes -= entry.progress.shift()!.bytes;
    }
  }

  // 【補足】実行本体。
  //   1. invocation.execute() を中断シグナル（AbortSignal）と進捗コールバック付きで呼ぶ。
  //   2. 結果から executionStatus を決める（シェルの cancelled 結果、エラー時の中断有無で判定）。
  //   3. 結果を structuredClone で複製（プロセス間で送れる形か検証も兼ねる）。
  //   4. 失敗/キャンセルなら PostToolUseFailure フック、成功なら PostToolUse フックを実行。
  //      フック自体の例外は hookError として結果に記録する。
  //   5. 最終結果を複製して保存。フック結果が複製不能なら、安全な文字列フィールドだけ残して保存する。
  private async run(entry: Entry): Promise<ManagedToolExecutionResult> {
    const signal = entry.controller.signal;
    const messageBus = this.config.getDisableAllHooks()
      ? undefined
      : this.config.getMessageBus();
    let result: ManagedToolExecutionResult;
    let executionStarted = false;
    try {
      signal.throwIfAborted();
      this.assertCurrent(entry.reference);
      executionStarted = true;
      const raw = await entry.invocation.execute(
        signal,
        (output) => this.progress(entry, output),
        this.config.getShellExecutionConfig(),
      );
      result = {
        executionStatus:
          isShellResultDisplay(raw.returnDisplay) &&
          raw.returnDisplay.outcome === 'cancelled'
            ? 'cancelled'
            : raw.error
              ? signal.aborted
                ? 'cancelled'
                : 'error'
              : 'success',
      };
      try {
        result.result = structuredClone({
          llmContent: raw.llmContent,
          returnDisplay: raw.returnDisplay,
          ...(raw.error === undefined ? {} : { error: raw.error }),
          ...(raw.resultFilePaths === undefined
            ? {}
            : { resultFilePaths: raw.resultFilePaths }),
          ...(raw.persistedOutputFiles === undefined
            ? {}
            : { persistedOutputFiles: raw.persistedOutputFiles }),
          ...(raw.artifacts === undefined ? {} : { artifacts: raw.artifacts }),
        });
      } catch (error) {
        result.error = {
          message: `Cannot serialize managed tool result: ${String(error)}`,
          type: ToolErrorType.EXECUTION_FAILED,
        };
      }
    } catch (error) {
      result = {
        executionStatus: !executionStarted
          ? 'not_started'
          : signal.aborted
            ? 'cancelled'
            : 'error',
        error: {
          message: error instanceof Error ? error.message : String(error),
          type: ToolErrorType.EXECUTION_FAILED,
        },
      };
    }
    try {
      if (
        result.executionStatus === 'error' ||
        result.executionStatus === 'cancelled' ||
        result.result?.error !== undefined
      ) {
        result.failureHook = managedFailureHook(
          await firePostToolUseFailureHook(
            messageBus,
            entry.toolUseId,
            entry.tool.name,
            entry.invocation.params as Record<string, unknown>,
            result.result?.error?.message ??
              result.error?.message ??
              'Tool execution failed.',
            result.executionStatus === 'cancelled' || signal.aborted,
            this.config.getApprovalMode(),
            undefined,
            entry.reference.callId,
            undefined,
            entry.hookOwner,
          ),
        );
      } else if (result.executionStatus === 'success' && result.result) {
        result.postHook = managedPostHook(
          await firePostToolUseHook(
            messageBus,
            entry.tool.name,
            entry.invocation.params as Record<string, unknown>,
            {
              llmContent: result.result.llmContent,
              returnDisplay: result.result.returnDisplay,
            },
            entry.toolUseId,
            this.config.getApprovalMode(),
            undefined,
            entry.reference.callId,
            undefined,
            entry.hookOwner,
          ),
        );
      }
    } catch (error) {
      const hookError = error instanceof Error ? error.message : String(error);
      if (result.executionStatus === 'success')
        result.postHook = { shouldStop: false, hookError };
      else result.failureHook = { hookError };
    }
    try {
      entry.result = structuredClone(result);
    } catch (error) {
      // A hook payload with non-cloneable values must not wedge the
      // invocation: replace only the hook that ran, and preserve the stop
      // directive and the text fields the hook actually issued.
      //
      // 日本語
      // 複製できない値を含むフックのペイロードがインボケーションを詰まらせてはならない: 実行された
      // フックの結果だけを置き換え、停止指示とフックが実際に出したテキストフィールドは保持する。
      const hookError = `Cannot serialize managed tool hooks: ${String(error)}`;
      entry.result = structuredClone({
        ...result,
        ...(result.postHook
          ? {
              postHook: {
                shouldStop: result.postHook.shouldStop === true,
                ...hookStringFields(result.postHook, [
                  'stopReason',
                  'additionalContext',
                ]),
                hookError,
              },
            }
          : {}),
        ...(result.failureHook
          ? {
              failureHook: {
                ...hookStringFields(result.failureHook, ['additionalContext']),
                hookError,
              },
            }
          : {}),
      });
    }
    return entry.result;
  }

  // 【補足】エントリが存在しなければ例外ではなく undefined を返す版の status()。
  findStatus(
    reference: ManagedToolInvocationReference,
    afterSeq = 0,
  ): ManagedToolInvocationStatus | undefined {
    return this.entries.has(reference.invocationId)
      ? this.status(reference, afterSeq)
      : undefined;
  }

  // 【補足】インボケーションの状態と、afterSeq より後の進捗イベントを返す（ポーリング用）。
  // 呼び出し側は前回受け取った最後の seq を afterSeq に渡して差分を取得する。
  status(
    reference: ManagedToolInvocationReference,
    afterSeq = 0,
  ): ManagedToolInvocationStatus {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0)
      throw new Error('Invalid managed tool progress cursor.');
    const entry = this.get(reference);
    const firstAvailableSeq = entry.progress[0]?.seq ?? entry.sequence + 1;
    return {
      state: entry.result
        ? 'settled'
        : entry.controller.signal.aborted
          ? 'cancel_requested'
          : entry.execution
            ? 'executing'
            : 'prepared',
      cancelRequested: entry.controller.signal.aborted,
      lastSeq: entry.sequence,
      firstAvailableSeq,
      progressGap: afterSeq + 1 < firstAvailableSeq,
      progress: structuredClone(
        entry.progress
          .filter((event) => event.seq > afterSeq)
          .map(({ seq, output }) => ({ seq, output })),
      ),
      ...(entry.result ? { result: structuredClone(entry.result) } : {}),
    };
  }

  // 【補足】キャンセルを要求する。AbortController を abort し、未実行なら進行中の確認/preflight の
  // 完了を待ってから result を 'not_started' に確定させる。実行中ならツール側が signal を見て止まる。
  private requestCancel(entry: Entry): void {
    entry.controller.abort(new Error('Managed tool invocation cancelled.'));
    if (!entry.execution) {
      entry.cancellation ??= (async () => {
        await Promise.allSettled([
          entry.confirmation,
          entry.preflight,
          ...[...entry.decisions.values()].map((decision) => decision.promise),
        ]);
        entry.result = { executionStatus: 'not_started' };
      })();
    }
  }

  cancel(
    reference: ManagedToolInvocationReference,
  ): ManagedToolInvocationStatus {
    const entry = this.get(reference);
    this.requestCancel(entry);
    return this.status(reference);
  }

  // 【補足】未完了の作業（スナップショット、準備、結果未確定のエントリ）があるか。
  hasActiveWork(): boolean {
    return (
      this.snapshotPending ||
      this.pendingPreparations > 0 ||
      [...this.entries.values()].some((entry) => !entry.result)
    );
  }

  // 【補足】準備済みだが未実行のインボケーションをすべてキャンセルして解放する。
  // 実行中のものがある場合は解放できないのでエラー。
  async releasePrepared(): Promise<void> {
    if (
      this.snapshotPending ||
      this.pendingPreparations > 0 ||
      [...this.entries.values()].some(
        (entry) => entry.execution !== undefined && !entry.result,
      )
    ) {
      throw new Error('Managed Runtime still owns unfinished execution.');
    }
    for (const entry of this.entries.values()) {
      if (!entry.result) this.requestCancel(entry);
    }
    await Promise.all(
      [...this.entries.values()].map((entry) => entry.cancellation),
    );
  }

  // 【補足】ランタイムを閉じる（以後の操作は assertCurrent で失敗）。全エントリにキャンセルを要求する。
  seal(): void {
    this.lifetime.abort(new Error('Managed tool Runtime is closed.'));
    for (const entry of this.entries.values()) this.requestCancel(entry);
  }

  // 【補足】seal した上で、進行中の全 Promise（準備・スナップショット・確認・preflight・実行）の
  // 決着を Promise.allSettled で待ち、内部マップを空にする。2 回目以降の呼び出しは同じ Promise を返す。
  dispose(): Promise<void> {
    this.disposal ??= (async () => {
      this.seal();
      await Promise.allSettled([
        ...[...this.calls.values()].map((slot) => slot.pending),
        this.activePrompt?.snapshot,
      ]);
      await Promise.allSettled(
        [...this.entries.values()].flatMap((entry) => [
          entry.confirmation,
          entry.preflight,
          entry.execution,
          entry.cancellation,
          ...[...entry.decisions.values()].map((decision) => decision.promise),
        ]),
      );
      this.entries.clear();
      this.calls.clear();
    })();
    return this.disposal;
  }
}

/**
 * The Harness applies what an "always" choice means to its own Config -- the
 * approval mode, persisted rules -- when it forwards the decision. The Runtime
 * only carries out this one invocation, and its derived tool Config refuses an
 * approval-mode change, so the tool's own callback sees a single approval.
 *
 * 日本語
 * 「常に許可」の選択が何を意味するか（承認モードや永続ルール）は、Harness が決定を転送する際に
 * 自身の Config に適用する。Runtime はこの 1 回のインボケーションを実行するだけであり、派生した
 * ツール用 Config は承認モードの変更を拒否するので、ツール自身のコールバックには 1 回限りの承認
 * （ProceedOnce）として見せる。
 */
function runtimeLocalOutcome(
  outcome: ToolConfirmationOutcome,
): ToolConfirmationOutcome {
  switch (outcome) {
    case ToolConfirmationOutcome.ProceedAlways:
    case ToolConfirmationOutcome.ProceedAlwaysServer:
    case ToolConfirmationOutcome.ProceedAlwaysTool:
    case ToolConfirmationOutcome.ProceedAlwaysProject:
    case ToolConfirmationOutcome.ProceedAlwaysUser:
    case ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault:
      return ToolConfirmationOutcome.ProceedOnce;
    default:
      return outcome;
  }
}

// 【補足】組み込みのファイル系ツール（ReadFile/WriteFile/Edit/NotebookEdit/Glob/LS/ZoomImage）を
// 提供する ManagedToolRuntime を生成するファクトリ。
//   - ツールモジュールは動的 import（`await import()`）で遅延読み込みする（【推測】起動コスト・循環依存の回避）。
//   - toolConfig が config と異なる場合は、レジストリ登録済みのツールと同じクラスを toolConfig で
//     作り直して使う（boundTools）。LS ツールが toolConfig でのみ有効なら権限状態を確認して登録する。
//   - tools 関数は呼ばれるたびにレジストリ上のツールとクラスが一致するものだけを返す
//     （レジストリから外れたツールは自動的に提供されなくなる）。
//   - policyRevision は生成時の UUID で固定。
//   - メディア対応は ReadFile と ZoomImage のみ、入力モダリティを差し替えた派生 Config で作り直す。
// 現時点で本番コードからの呼び出しは見当たらず、packages/core/src/tools/managed-tool-runtime.test.ts
// からのみ使われている（CLI のワーカーは new ManagedToolRuntime を直接使う）。
export async function createBuiltinManagedToolRuntime(
  config: Config,
  fileHistory?: ManagedToolRuntimeFileHistory,
  toolConfig: Config = config,
): Promise<ManagedToolRuntime> {
  const [
    { ReadFileTool },
    { WriteFileTool },
    { EditTool },
    { NotebookEditTool },
    { GlobTool },
    { LSTool },
    { ZoomImageTool },
  ] = await Promise.all([
    import('./read-file.js'),
    import('./write-file.js'),
    import('./edit.js'),
    import('./notebook-edit.js'),
    import('./glob.js'),
    import('./ls.js'),
    import('./zoom-image.js'),
  ]);
  const registry = config.getToolRegistry();
  await registry.ensureTool(ZoomImageTool.Name);
  if (
    toolConfig !== config &&
    toolConfig.isLsToolEnabled() &&
    !config.isLsToolEnabled() &&
    !registry.getAllToolNames().includes(LSTool.Name)
  ) {
    const permissionManager = config.getPermissionManager();
    if (!permissionManager)
      throw new Error(
        'Managed LS registration requires initialized permissions.',
      );
    const status = await permissionManager.getToolRegistrationStatus(
      LSTool.Name,
    );
    if (
      status !== 'disabled' &&
      !registry.getAllToolNames().includes(LSTool.Name)
    ) {
      const factory = async () => new LSTool(config);
      if (status === 'deferred')
        registry.registerPermissionDeferredFactory(LSTool.Name, factory);
      else registry.registerFactory(LSTool.Name, factory);
      await registry.ensureTool(LSTool.Name);
    }
  }
  const constructors = [
    ReadFileTool,
    WriteFileTool,
    EditTool,
    NotebookEditTool,
    GlobTool,
    LSTool,
    ZoomImageTool,
  ].filter(
    (Constructor) => Constructor !== LSTool || toolConfig.isLsToolEnabled(),
  );
  const revision = randomUUID();
  const boundTools =
    toolConfig === config
      ? undefined
      : constructors.flatMap((Constructor): AnyDeclarativeTool[] => {
          const tool = config.getToolRegistry().getTool(Constructor.Name);
          return tool?.constructor === Constructor
            ? [new Constructor(toolConfig)]
            : [];
        });
  return new ManagedToolRuntime(
    toolConfig,
    () => [
      ...(boundTools?.filter(
        (tool) =>
          config.getToolRegistry().getTool(tool.name)?.constructor ===
          tool.constructor,
      ) ??
        constructors.flatMap((Constructor): AnyDeclarativeTool[] => {
          const tool = config.getToolRegistry().getTool(Constructor.Name);
          return tool?.constructor === Constructor ? [tool] : [];
        })),
    ],
    () => revision,
    fileHistory,
    (tool, context) => {
      const Constructor = [ReadFileTool, ZoomImageTool].find(
        (candidate) => tool.constructor === candidate,
      );
      if (!Constructor) {
        throw new Error('Managed Runtime tool does not support media context.');
      }
      const view = deriveConfig(toolConfig, {
        getEffectiveInputModalities: () => ({ ...context.inputModalities }),
        getFileReadCache: () => toolConfig.getFileReadCache(),
        getFileService: () => toolConfig.getFileService(),
      });
      return new Constructor(view);
    },
  );
}
