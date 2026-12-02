/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Application, Request, Response } from 'express';
import {
  Config,
  deriveConfig,
} from '@qwen-code/qwen-code-core/config/config.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  ManagedToolPreparationError,
  ManagedToolRuntime,
} from '@qwen-code/qwen-code-core/tools/managed-tool-runtime.js';
import { ManagedToolFileHistory } from '@qwen-code/qwen-code-core/tools/managed-tool-file-history.js';
import {
  captureManagedToolExecutionContext,
  MANAGED_TOOL_FILE_HISTORY_MAX_BYTES,
  type ManagedToolFileHistoryBinding,
} from '@qwen-code/qwen-code-core/tools/managed-tool-file-history-protocol.js';
import {
  managedToolDigest,
  ManagedToolProtocolError,
} from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { ReadFileTool } from '@qwen-code/qwen-code-core/tools/read-file.js';
import { WriteFileTool } from '@qwen-code/qwen-code-core/tools/write-file.js';
import { EditTool } from '@qwen-code/qwen-code-core/tools/edit.js';
import {
  ShellTool,
  type ShellToolParams,
} from '@qwen-code/qwen-code-core/tools/shell.js';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  registerSessionProjectDir,
  sessionIdContext,
  unregisterSessionModel,
  unregisterSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { isPathWithinRoot } from '@qwen-code/qwen-code-core/utils/workspaceContext.js';
import {
  authorizeManagedRuntime,
  handleManagedRuntimeJsonError,
  managedRuntimeJsonBody,
  managedRuntimeNoStore,
  type ManagedRuntimeRequestIdentity,
} from './managed-runtime-attestation-contract.js';
import {
  MANAGED_RUNTIME_PROVIDER_ROUTE,
  MAX_PROVIDER_INLINE_MEDIA_BASE64_BYTES,
  MAX_PROVIDER_MEDIA_RESULT_BYTES,
  managedRuntimeProviderLimit,
  ManagedRuntimeProviderProtocolError,
  fitManagedRuntimeProviderResult,
  parseManagedRuntimeProviderRequest,
  parseManagedRuntimeProviderResult,
  type ManagedRuntimeProviderOperation,
  type ManagedRuntimeProviderSession,
} from './managed-runtime-provider-protocol.js';
import {
  ManagedToolConflictError,
  ManagedToolUnavailableError,
  type ManagedToolExecutor,
} from './managed-runtime-tool-executor.js';

// 【補足】このファイルの役割: Managed Runtime ワーカープロセス側で、ブローカーからの
// 「プロバイダー制御（provider-control）」リクエストを受け付ける HTTP ルートと、その処理本体
// （ManagedRuntimeProviderWorker）を実装する。セッションごとにコアの Config と ManagedToolRuntime
// （packages/core/src/tools/managed-tool-runtime.ts）を生成し、Read/Write/Edit/Shell ツールの
// 準備・確認・実行・状態取得・キャンセル、ファイル履歴のバインドとチェックポイントを提供する。
// 主な呼び出し元: packages/cli/src/serve/managed-runtime-attestation-worker.ts と managed-context-worker.ts が
// registerManagedRuntimeProviderRoute() を呼んで Express アプリにルートを登録する。
// リクエスト／レスポンスの形式と検証は managed-runtime-provider-protocol.ts、
// 実際のファイル操作・受付制御（admission）は managed-runtime-tool-executor.ts の ManagedToolExecutor が担う。
// セッションのライフサイクル: acquire（ランタイム生成）→ 各操作 → release（受付停止・墓標化）→ 古いものから retire（破棄）。

// 【補足】セッションの実行コンテキスト（ManagedToolExecutor 側から contextFor で解決される）。
//   - directory: ツールを実行する作業ディレクトリ / workspaceRoot: ワークスペースのルート
//   - preapproved: true なら確認なしで実行（ApprovalMode.YOLO）
//   - filesOnly: true なら Shell ツールを提供せずファイル操作だけにする
//   - isActive: コンテキストがまだ有効かを返す（false なら操作を拒否）
export interface ManagedRuntimeProviderContext {
  readonly directory: string;
  readonly workspaceRoot: string;
  readonly preapproved: boolean;
  readonly filesOnly?: boolean;
  readonly isActive?: () => boolean;
}

// 【補足】ランタイムセッション ID から実行コンテキストを非同期に解決する関数の型（存在しなければ undefined）。
type ContextResolver = (
  sessionId: string,
) => Promise<ManagedRuntimeProviderContext | undefined>;

// 【補足】1 セッション分の生成済みランタイム一式。history / historyBinding は bind-history 操作で後から設定される
// （historyBinding はバインド内容のダイジェストで、再バインド時に同一内容かを判定する）。
interface ProviderRuntime {
  readonly context: ManagedRuntimeProviderContext;
  readonly config: Config;
  readonly runtime: ManagedToolRuntime;
  readonly shell: AnyDeclarativeTool;
  history?: ManagedToolFileHistory;
  historyBinding?: string;
}

// 【補足】ワーカーが管理するセッションの状態。
//   - ready: ランタイム生成中／生成済みの Promise（acquire で設定）、value: 生成済みランタイム
//   - pending: 処理中の操作数（0 でないと release できない）
//   - closed: release 済み（墓標＝tombstone）か
//   - releaseAttempt / release: release の試行番号と進行中の release 処理（タイムアウト後の再試行を区別する）
//   - retirement: 破棄処理の Promise（複数の呼び出し元が同じ破棄を待つ）
interface ProviderSession {
  readonly identity: ManagedRuntimeProviderSession;
  ready?: Promise<ProviderRuntime>;
  value?: ProviderRuntime;
  pending: number;
  closed: boolean;
  releaseAttempt: number;
  release?: Promise<boolean>;
  retirement?: Promise<void>;
}

const debugLogger = createDebugLogger('MANAGED_RUNTIME_PROVIDER');

// 【補足】ManagedToolConflictError（HTTP 409 として返る）を投げるヘルパー。戻り値型 `never` は
// 「決して正常に戻らない」ことを表し、`x ?? conflict(...)` のような式の中でも型推論が崩れない。
function conflict(
  message: string,
  code: ManagedToolConflictError['code'] = 'managed_runtime_provider_operation_failed',
): never {
  throw new ManagedToolConflictError(message, code);
}

/**
 * A release the worker gives up on must stay retryable: the Broker's own
 * request timeout is 30 s, so the worker answers first and keeps the decision
 * in its own hands.
 *
 * 日本語
 * ワーカーが諦めた release は再試行可能なままでなければならない: ブローカー自身のリクエストタイムアウトは
 * 30 秒なので、ワーカーが先に応答し（20 秒）、判断を自分の手元に保つ。
 */
const RELEASE_DEADLINE_MS = 20_000;

// 【補足】withDeadline() の期限切れを他のエラーと区別するための専用エラー型。
class ReleaseDeadlineError extends Error {}

// 【補足】work を期限 deadlineMs 付きで待つ。Promise.race でタイマーと競争させ、期限切れなら ReleaseDeadlineError。
// work 自体は中断されず走り続ける点に注意（JavaScript の Promise は外部からキャンセルできない）。
function withDeadline<T>(
  work: Promise<T> | undefined,
  deadlineMs: number,
): Promise<T | undefined> {
  if (!work) return Promise.resolve(undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new ReleaseDeadlineError()), deadlineMs);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    // The abandoned work keeps running; it must not surface as unhandled.
    // 見捨てた処理は走り続けるので、その失敗が未処理の Promise 拒否（unhandled rejection）として表に出ないようにする。
    void work.catch(() => undefined);
  });
}

/**
 * Drops the process-global entries core registers per session — the project
 * dir, and the model that `new Config` publishes — so a long-lived worker does
 * not keep one set per ended Runtime Session. Keyed on the Runtime Session id,
 * never the Harness Session id, whose live Config owns its own entries.
 *
 * 日本語
 * コアがセッションごとに登録するプロセス全体のエントリ（プロジェクトディレクトリと、`new Config` が公開する
 * モデル）を削除し、長寿命のワーカーが終了済み Runtime セッションの分を溜め込まないようにする。キーは
 * Runtime セッション ID で、ハーネスセッション ID は決して使わない（そちらは生きている Config が自分のエントリを所有する）。
 */
function forgetSession(runtimeSessionId: string): void {
  unregisterSessionProjectDir(runtimeSessionId);
  unregisterSessionModel(runtimeSessionId);
}

/**
 * Released Sessions stay fully observable (status, cancellation and history)
 * only while they are among the most recent ones; the Broker answers settled
 * receipts from its own journal, so older ones keep just a tombstone.
 *
 * 日本語
 * release 済みのセッションが完全に観測可能（status・キャンセル・履歴）なのは、最近のもの数件に含まれる間だけ。
 * ブローカーは確定済みの受領情報を自分のジャーナルから応答できるので、それより古いものは墓標（tombstone）だけを残す。
 */
const RETAINED_RELEASED_SESSIONS = 8;

/**
 * Disposes a Session's runtime, drains its file history and shuts its Config
 * down, then drops them, leaving the entry as a tombstone. Every step runs even
 * if an earlier one fails, calls keep reaching the runtime until the end, and
 * every caller waits for the same retirement.
 *
 * 日本語
 * セッションのランタイムを破棄し、ファイル履歴の保留中処理を流し切り（drain）、Config をシャットダウンしてから
 * それらを手放し、エントリを墓標として残す。前のステップが失敗しても全ステップを実行し、最後まで呼び出しは
 * ランタイムに届き続け、すべての呼び出し元は同じ破棄処理を待つ。
 * 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。これにより破棄処理は 1 回だけ開始され、
 * 2 回目以降の呼び出しは同じ Promise を受け取る（簡易的なメモ化・冪等化）。
 * 複数ステップのエラーは AggregateError にまとめて投げる。
 */
function retire(entry: ProviderSession): Promise<void> {
  entry.retirement ??= (async () => {
    const value = entry.value;
    const errors: unknown[] = [];
    for (const step of [
      () => value?.runtime.dispose(),
      () => value?.history?.drain(),
      () =>
        value?.config.shutdown({
          shutdownTelemetry: false,
          skipSessionWriter: true,
        }),
    ]) {
      try {
        await step();
      } catch (error) {
        errors.push(error);
      }
    }
    entry.value = undefined;
    entry.ready = undefined;
    if (errors.length > 0)
      throw new AggregateError(
        errors,
        'Retiring a Managed Runtime Session failed.',
      );
  })();
  return entry.retirement;
}

// 【補足】バインド済みのファイル履歴を返す。未バインド（bind-history 前）なら 409 conflict。
function history(value: ProviderRuntime): ManagedToolFileHistory {
  return (
    value.history ?? conflict('Managed Runtime file history is not bound.')
  );
}

/**
 * Whether a shell `directory` lies inside the workspace. The path is resolved
 * afresh on every call, the way the kernel follows it (a link before a
 * following `..`), never from the workspace context's cache.
 *
 * 日本語
 * シェルの `directory` がワークスペース内にあるかどうか。パスは呼び出しのたびに、カーネルが辿るのと同じ方法
 * （後続の `..` より先にリンクを解決）で新たに解決し、ワークスペースコンテキストのキャッシュは決して使わない。
 * 【補足】realpathSync.native でシンボリックリンクを実体パスに解決してから、各ワークスペースルート（同じく実体化）
 * の配下かを判定する。シンボリックリンク経由でワークスペース外に出るのを防ぐセキュリティ対策。
 */
function workspaceAdmits(config: Config, directory: string): boolean {
  if (!path.isAbsolute(directory)) return false;
  try {
    const real = fs.realpathSync.native(directory);
    return config
      .getWorkspaceContext()
      .getDirectories()
      .some((root) => isPathWithinRoot(real, fs.realpathSync.native(root)));
  } catch {
    return false;
  }
}

/**
 * Core's shell tool asks before running in a directory outside the workspace,
 * and a preapproved Session never asks. Like the tool executor, this one
 * refuses such a directory when the call is prepared, and again just before
 * it runs, so a link retargeted in between cannot move the call out.
 *
 * 日本語
 * コアのシェルツールはワークスペース外のディレクトリで実行する前に確認を求めるが、事前承認済み（preapproved）の
 * セッションは決して確認しない。そこでツール実行器（executor）と同様に、このツールは呼び出しの準備時と、
 * 実行直前の 2 回、そのようなディレクトリを拒否する。これにより、その間にリンクの指す先を変えて
 * 呼び出しをワークスペース外へ移すことはできない（TOCTOU: 確認時と使用時の差を突く攻撃への対策）。
 * 【補足】`override` は親クラスのメソッドを上書きすることを明示するキーワード（Java の @Override に相当）。
 */
class WorkspaceShellTool extends ShellTool {
  constructor(
    config: Config,
    private readonly workspace: Config,
  ) {
    super(config);
  }

  protected override validateToolParamValues(
    params: ShellToolParams,
  ): string | null {
    return super.validateToolParamValues(params) ?? this.outside(params);
  }

  // 【補足】生成された呼び出しオブジェクトの execute を包み直し、実行直前にもう一度ディレクトリを検査する。
  // bind(invocation) で元メソッドの this を固定してから差し替えている。
  protected override createInvocation(params: ShellToolParams) {
    const invocation = super.createInvocation(params);
    const execute = invocation.execute.bind(invocation);
    invocation.execute = (...args: Parameters<typeof execute>) => {
      const refusal = this.outside(params);
      if (refusal) throw new Error(refusal);
      return execute(...args);
    };
    return invocation;
  }

  private outside(params: ShellToolParams): string | null {
    const directory = params.directory;
    return typeof directory === 'string' &&
      directory !== '' &&
      !workspaceAdmits(this.workspace, directory)
      ? `Directory '${directory}' is not within any of the registered workspace directories.`
      : null;
  }
}

// 【補足】プロバイダー制御の処理本体。ランタイムセッション ID ごとに ProviderSession を管理する。
// ManagedToolExecutor（executor.attachProvider() で相互に関連付け）から、ドレイン判定のために
// hasActiveSession() / getDrainInspection() が参照される。
export class ManagedRuntimeProviderWorker {
  private readonly sessions = new Map<string, ProviderSession>();
  /** Released Sessions that still hold their runtime, oldest first. （release 済みだがまだランタイムを保持しているセッション。古い順） */
  private readonly released: ProviderSession[] = [];
  // 【補足】close() 開始後は true。新規の acquire や状態変更操作を拒否する。
  private closing = false;

  constructor(
    private readonly executor: ManagedToolExecutor,
    private readonly contextFor: ContextResolver,
    private readonly releaseDeadlineMs = RELEASE_DEADLINE_MS,
  ) {}

  // 【補足】指定セッションに処理中の操作、またはランタイム上の実行中の作業があるか。
  hasActiveSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    return (
      session !== undefined &&
      (session.pending > 0 || session.value?.runtime.hasActiveWork() === true)
    );
  }

  // 【補足】ワーカー停止（drain）判定用の集計: 全セッションの処理中の操作数と、ランタイムを持つセッションがあるか。
  getDrainInspection(): { pendingInvocations: number; hasActivity: boolean } {
    return {
      pendingInvocations: [...this.sessions.values()].reduce(
        (count, session) =>
          count +
          session.pending +
          (session.value?.runtime.hasActiveWork() ? 1 : 0),
        0,
      ),
      hasActivity: [...this.sessions.values()].some(
        (session) => session.ready !== undefined || session.value !== undefined,
      ),
    };
  }

  // 【補足】executor の受付（admission）が閉じられていれば ManagedToolUnavailableError を投げる
  // （ワーカーの停止準備中などで新しい処理を受け付けない状態）。
  private assertAdmissionOpen(): void {
    if (!this.executor.isAdmissionOpen)
      throw new ManagedToolUnavailableError(
        'Managed Runtime admission is sealed.',
      );
  }

  // 【補足】ランタイムセッション ID で既存セッションを探す。同じ ID でもハーネスセッション ID やターン種別が
  // 異なるリクエストは別物（なりすまし・混線）として 409 identity_conflict にする。
  private lookup(identity: ManagedRuntimeProviderSession) {
    const session = this.sessions.get(identity.runtimeSessionId);
    if (
      session &&
      (session.identity.harnessSessionId !== identity.harnessSessionId ||
        session.identity.turnKind !== identity.turnKind)
    ) {
      conflict(
        'Managed Runtime Session identity conflicts.',
        'managed_runtime_identity_conflict',
      );
    }
    return session;
  }

  // 【補足】1 つのプロバイダー操作を処理する入口。registerManagedRuntimeProviderRoute() のハンドラーから呼ばれる。
  // 分岐の概要:
  //   1. workspace-context / raw-file-history: セッション管理を介さず executor に直接委譲
  //   2. release: 処理中が無ければ、準備済み呼び出しの後始末を期限付きで待ち、受付を閉じて墓標化し、古いものを破棄
  //   3. acquire: セッションを登録し、ランタイムを生成（createRuntime）して完了を待つ
  //   4. その他: 墓標なら status/cancel は { state: 'unknown' }、それ以外は拒否。生きていればコンテキストを再確認して dispatch()
  // status / cancel / history（と受付封鎖後の manifest）は「観測（observes）」操作で、停止処理中でも許可される。
  async control(
    identity: ManagedRuntimeProviderSession,
    operation: ManagedRuntimeProviderOperation,
  ): Promise<unknown> {
    if (operation.kind === 'workspace-context')
      return this.executor.readWorkspaceContext(identity.runtimeSessionId);
    if (operation.kind === 'raw-file-history')
      return this.executor.controlFileHistory(
        identity.harnessSessionId,
        identity.runtimeSessionId,
        operation,
      );
    let session = this.lookup(identity);
    if (operation.kind === 'release') {
      if (session?.closed) return true;
      if (!session) {
        this.executor.closeSessionAdmission(identity.runtimeSessionId);
        this.sessions.set(identity.runtimeSessionId, {
          identity,
          closed: true,
          pending: 0,
          releaseAttempt: 0,
        });
        return true;
      }
      if (session.release) return session.release;
      if (session.pending > 0)
        conflict(
          'Managed Runtime Session still owns unfinished work.',
          'managed_runtime_owner_hold_pending',
        );
      const entry = session;
      const attempt = ++entry.releaseAttempt;
      const prepared = entry.value?.runtime.releasePrepared();
      entry.release = (async () => {
        try {
          await withDeadline(prepared, this.releaseDeadlineMs);
        } catch (error) {
          if (error instanceof ReleaseDeadlineError) {
            conflict(
              'Managed Runtime release timed out.',
              'managed_runtime_release_timeout',
            );
          }
          // Whatever kept preparation from finishing still owns work here.
          // 準備済み呼び出しの後始末を終わらせなかった原因が、まだここで作業を保持している。
          conflict(
            error instanceof Error
              ? error.message
              : 'Managed Runtime release failed.',
            'managed_runtime_owner_hold_pending',
          );
        }
        // A timed-out attempt can finish after another attempt or a
        // re-acquire took the identity; it must not retire that Session.
        // タイムアウトした試行は、別の試行や再 acquire がその ID を引き継いだ後で完了することがある。
        // その場合、そのセッションを破棄してはならない（試行番号とエントリの同一性で判定する）。
        if (
          this.sessions.get(identity.runtimeSessionId) !== entry ||
          entry.releaseAttempt !== attempt
        ) {
          return true;
        }
        this.executor.closeSessionAdmission(identity.runtimeSessionId);
        forgetSession(identity.runtimeSessionId);
        entry.closed = true;
        this.released.push(entry);
        await this.retireReleased();
        return true;
      })().catch((error: unknown) => {
        // 【補足】失敗した release は記録を消し、ブローカーが同じ release を再試行できるようにする。
        if (entry.releaseAttempt === attempt) entry.release = undefined;
        throw error;
      });
      return entry.release;
    }
    if (operation.kind === 'acquire') {
      this.assertAdmissionOpen();
      if (this.closing || session?.closed || session?.release)
        conflict('Managed Runtime Session is closed.');
      if (!session) {
        this.executor.claimProviderSession(identity.runtimeSessionId);
        session = { identity, closed: false, pending: 0, releaseAttempt: 0 };
        this.sessions.set(identity.runtimeSessionId, session);
      }
      // 【補足】ランタイム生成は 1 回だけ開始し、同時に来た acquire は同じ ready の Promise を待つ。
      // 生成に失敗したらセッションの登録ごと取り消し、次の acquire で最初からやり直せるようにする。
      if (!session.ready) {
        const entry = session;
        entry.pending++;
        entry.ready = this.createRuntime(identity.runtimeSessionId)
          .then((value) => {
            entry.value = value;
            return value;
          })
          .catch((error: unknown) => {
            this.executor.unclaimProviderSession(identity.runtimeSessionId);
            this.sessions.delete(identity.runtimeSessionId);
            throw error;
          })
          .finally(() => {
            entry.pending--;
          });
      }
      await session.ready;
      return true;
    }
    if (session?.closed && !session.ready) {
      // A tombstone holds no runtime: its calls are forgotten.
      // 墓標はランタイムを持たない: その呼び出しは忘れられている（状態は unknown と答える）。
      if (operation.kind === 'status' || operation.kind === 'cancel')
        return { state: 'unknown' };
      conflict('Managed Runtime Session is closed.');
    }
    if (!session?.ready)
      conflict('Managed Runtime Session has not been acquired.');
    const observes =
      ['status', 'cancel', 'history'].includes(operation.kind) ||
      (this.executor.isAdmissionSealed &&
        !this.closing &&
        operation.kind === 'manifest');
    if (!observes) this.assertAdmissionOpen();
    if ((this.closing || session.closed || session.release) && !observes)
      conflict('Managed Runtime Session is closed.');
    session.pending++;
    try {
      const value = await session.ready;
      if (!observes) await this.assertContext(identity.runtimeSessionId, value);
      if (!observes) this.assertAdmissionOpen();
      // 【補足】sessionIdContext.run() は AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ仕組み。
      // Java の ThreadLocal に近い）で「現在のセッション ID」を設定し、コア内部のログや設定参照がこのセッションを指すようにする。
      return await sessionIdContext.run(identity.runtimeSessionId, () =>
        this.dispatch(value, operation),
      );
    } finally {
      session.pending--;
    }
  }

  /**
   * Retires released Sessions beyond the retained few, oldest idle first. The
   * Session just released is always idle (admission refuses to close over a
   * call in flight), so at most the retained few stay. A failed retirement
   * still leaves a tombstone and never fails the release.
   *
   * 日本語
   * 保持する数件を超えた release 済みセッションを、アイドル状態の古いものから破棄する。直前に release した
   * セッションは常にアイドル（受付制御が処理中の呼び出しを閉じることを拒否するため）なので、残るのは最大でも
   * 保持数ぶんだけ。破棄に失敗しても墓標は残り、release 自体を失敗させることはない。
   */
  private async retireReleased(): Promise<void> {
    while (this.released.length > RETAINED_RELEASED_SESSIONS) {
      const index = this.released.findIndex((entry) => entry.pending === 0);
      if (index < 0) return;
      const [entry] = this.released.splice(index, 1);
      await retire(entry).catch((error: unknown) =>
        debugLogger.warn('Retiring a released Session failed:', error),
      );
    }
  }

  // 【補足】ランタイム生成時のコンテキストと、現在解決されるコンテキストが一致するかを毎回確認する。
  // ディレクトリや承認モードが途中で変わった（またはコンテキストが無効化された）なら、古い設定のまま
  // 実行しないよう ManagedToolUnavailableError で拒否する。
  private async assertContext(sessionId: string, value: ProviderRuntime) {
    const context = await this.contextFor(sessionId);
    if (
      !context ||
      context.isActive?.() === false ||
      context.directory !== value.context.directory ||
      context.workspaceRoot !== value.context.workspaceRoot ||
      context.preapproved !== value.context.preapproved ||
      context.filesOnly !== value.context.filesOnly
    ) {
      throw new ManagedToolUnavailableError(
        'Managed context directory is unavailable.',
      );
    }
  }

  // 【補足】セッション用のランタイム一式を生成する（acquire から呼ばれる）。手順:
  //   1. コンテキストを解決し、受付封鎖中や無効なコンテキストなら拒否
  //   2. コアの Config を作る（承認モードは preapproved なら YOLO、それ以外は DEFAULT。ファイルチェックポイント有効）
  //   3. deriveConfig() でツール用の派生 Config を作り、ファイル履歴サービスをバインド済み履歴に差し替え、Omni（メディアアップロード）を無効化
  //   4. 提供ツールを Read/Write/Edit（+ filesOnly でなければワークスペース制限付き Shell）に限定
  //   5. ManagedToolRuntime を生成。ターン開始時にチェックポイント、実行時は履歴の直列化キュー内で実行するフックを渡す
  //   6. メディア文脈付きの呼び出しには、入力モダリティ（画像/PDF）とサイズ上限を設定した ReadFileTool を別途生成する
  private async createRuntime(sessionId: string): Promise<ProviderRuntime> {
    const context = await this.contextFor(sessionId);
    // Ordinary shutdown completes an acquire already in flight, then retires it.
    // 通常のシャットダウンでは、既に進行中の acquire を完了させてから、それを破棄する。
    if (this.executor.isAdmissionSealed)
      throw new ManagedToolUnavailableError(
        'Managed Runtime admission is sealed.',
      );
    if (!context || context.isActive?.() === false) {
      throw new ManagedToolUnavailableError(
        'Managed context directory is unavailable.',
      );
    }
    return sessionIdContext.run(sessionId, () => {
      const config = new Config({
        sessionId,
        targetDir: context.directory,
        cwd: context.directory,
        includeDirectories: [context.workspaceRoot],
        model: 'managed-runtime-worker',
        debugMode: false,
        usageStatisticsEnabled: false,
        approvalMode: context.preapproved
          ? ApprovalMode.YOLO
          : ApprovalMode.DEFAULT,
        fileCheckpointingEnabled: true,
        fileReadCacheDisabled: true,
      });
      const toolConfig = deriveConfig(config, {
        getFileHistoryService: () => history(value).service,
        // Execution workers never upload media through an inherited Omni opt-in.
        // 実行ワーカーは、継承された Omni の有効化設定によってメディアをアップロードすることは決してない。
        isOmniEnabled: () => false,
      });
      const shell = new WorkspaceShellTool(toolConfig, config);
      const tools = [
        new ReadFileTool(toolConfig),
        new WriteFileTool(toolConfig),
        new EditTool(toolConfig),
        ...(context.filesOnly ? [] : [shell]),
      ];
      // 【補足】ポリシーのリビジョン。ランタイム生成ごとに新しい UUID になり、ツール呼び出しの参照情報に含まれる。
      // 【推測】ランタイムが作り直された後に、古いリビジョンで準備された呼び出しを実行させないための目印。
      const policyRevision = randomUUID();
      const runtime = new ManagedToolRuntime(
        toolConfig,
        () => tools,
        () => policyRevision,
        {
          prepareTurn: (identity) =>
            history(value).checkpoint(identity.promptId),
          execute: (action) =>
            history(value).run(() => {
              if (this.executor.isAdmissionSealed) this.assertAdmissionOpen();
              return action();
            }),
        },
        (tool, media) => {
          if (tool.name !== ReadFileTool.Name)
            conflict('Managed Runtime tool does not support media context.');
          return new ReadFileTool(
            deriveConfig(toolConfig, {
              getEffectiveInputModalities: () => ({
                image: media.inputModalities.image === true,
                pdf: media.inputModalities.pdf === true,
                audio: false,
                video: false,
              }),
              getFileReadCache: () => toolConfig.getFileReadCache(),
              getFileService: () => toolConfig.getFileService(),
            }),
            {
              maxInlineMediaBase64Bytes: MAX_PROVIDER_INLINE_MEDIA_BASE64_BYTES,
              maxMediaResultBytes: MAX_PROVIDER_MEDIA_RESULT_BYTES,
            },
          );
        },
      );
      const value: ProviderRuntime = {
        context,
        config,
        runtime,
        shell,
      };
      registerSessionProjectDir(sessionId, config.storage.getProjectDir());
      return value;
    });
  }

  // 【補足】ブローカーから渡されたファイル履歴（スナップショット群）をこのランタイムに結び付ける。
  // 実行ディレクトリや実行コンテキストのダイジェストが一致しなければ拒否する。既にバインド済みなら
  // 同一内容（ダイジェスト一致）の再バインドだけを許して現在の状態を返す。ランタイムに実行中の作業がある間の初回バインドは拒否する（ターン開始前にバインドする必要がある）。
  private async bindHistory(
    value: ProviderRuntime,
    binding: ManagedToolFileHistoryBinding,
  ) {
    if (
      binding.executionCwd !== value.context.directory ||
      (binding.executionContext !== undefined &&
        managedToolDigest(binding.executionContext) !==
          managedToolDigest(captureManagedToolExecutionContext(value.config)))
    ) {
      conflict('Managed Runtime file history execution context conflicts.');
    }
    const digest = managedToolDigest(
      binding,
      MANAGED_TOOL_FILE_HISTORY_MAX_BYTES,
    );
    if (value.historyBinding !== undefined) {
      if (value.historyBinding !== digest)
        conflict('Managed Runtime file history binding conflicts.');
      await history(value).ready();
      return history(value).state();
    }
    if (value.runtime.hasActiveWork())
      conflict(
        'Managed Runtime file history must be bound before starting a turn.',
      );
    value.historyBinding = digest;
    value.history = new ManagedToolFileHistory(
      binding.ownerSessionId,
      value.context.directory,
      binding.snapshots,
    );
    await value.history.ready();
    return value.history.state();
  }

  // 【補足】acquire/release 以外の操作を ManagedToolRuntime やファイル履歴の各メソッドに振り分ける。
  // 戻り値はそのまま HTTP レスポンスの result になる（後で fit / 検証される）。
  private async dispatch(
    value: ProviderRuntime,
    operation: ManagedRuntimeProviderOperation,
  ): Promise<unknown> {
    const runtime = value.runtime;
    switch (operation.kind) {
      case 'manifest':
        return runtime.manifest();
      case 'begin-turn':
        await history(value).ready();
        this.assertAdmissionOpen();
        await runtime.beginTurn(operation.identity);
        return null;
      case 'prepare': {
        // 【補足】バックグラウンド実行（is_background: true）のシェルは、終了を追跡できないため受け付けない。
        if (operation.toolName === ShellTool.Name) {
          const normalized = structuredClone(operation.input);
          if (
            value.shell.validateToolParams(normalized) === null &&
            normalized['is_background'] === true
          )
            conflict(
              'Managed Runtime does not admit background shell execution.',
            );
        }
        // Core applies content modification only to notebook_edit, which
        // this profile does not expose; refuse it before anything is
        // journaled rather than through core's generic source mismatch.
        // コアがコンテンツ変更（modification）を適用するのは notebook_edit だけで、このプロファイルはそれを公開していない。
        // コアの汎用的な「ソース不一致」エラーに任せるのではなく、何かがジャーナルに記録される前にここで拒否する。
        if (operation.modification !== undefined)
          throw new ManagedToolPreparationError(
            'Managed Runtime provider profile does not admit content modification.',
          );
        return runtime.prepare(
          operation.identity,
          operation.toolName,
          operation.input,
          undefined,
          operation.mediaContext,
        );
      }
      case 'confirmation':
        return runtime.confirmation(operation.reference);
      case 'confirm':
        await runtime.confirm(
          operation.reference,
          operation.outcome,
          operation.payload,
          operation.phase,
        );
        return null;
      case 'preflight':
        return runtime.preflight(operation.reference);
      case 'execute':
        return runtime.execute(operation.reference);
      case 'status':
      case 'cancel': {
        // 【補足】呼び出しが見つからなければ unknown。cancel は未確定の場合だけ実際にキャンセルし、
        // 確定済みならその状態をそのまま返す（cancel には afterSequence が無いので 0 を渡して状態を取得する）。
        const status = runtime.findStatus(
          operation.reference,
          operation.kind === 'status' ? operation.afterSequence : 0,
        );
        if (!status) return { state: 'unknown' };
        return operation.kind === 'cancel' && status.state !== 'settled'
          ? runtime.cancel(operation.reference)
          : status;
      }
      case 'bind-history':
        return this.bindHistory(value, operation.binding);
      case 'checkpoint':
        if (runtime.hasActiveWork())
          conflict('Managed Runtime Session still owns unfinished work.');
        await history(value).checkpoint(operation.promptId);
        return history(value).state();
      case 'history':
        await history(value).drain();
        return history(value).state();
      case 'acquire':
      case 'release':
      default:
        throw new Error(
          'Managed Runtime Session operation was not dispatched.',
        );
    }
  }

  // 【補足】ワーカー停止時に全セッションを破棄する。Promise.allSettled で 1 つが失敗しても他の破棄を続ける。
  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled(
      [...this.sessions.values()].map(async (session) => {
        try {
          await session.ready;
          await retire(session);
        } finally {
          forgetSession(session.identity.runtimeSessionId);
        }
      }),
    );
  }
}

// 【補足】Express アプリに provider-control ルート（POST）を登録する。
// 呼び出し元: managed-runtime-attestation-worker.ts、managed-context-worker.ts。
// ミドルウェアの順: キャッシュ禁止ヘッダー → リクエスト元の認証（authorizeManagedRuntime）→ サイズ上限付き JSON ボディ解析 → 本処理。
// 本処理の流れ:
//   1. リクエストを厳格に検証（parseManagedRuntimeProviderRequest）
//   2. sshForegroundOnly（SSH ランタイム）なら、workspace-context / raw-file-history / history / release 以外の操作は 501 で拒否
//   3. provider.control() を実行し、結果を JSON 往復でプレーンなデータに正規化（クラスインスタンス等を除去）
//   4. レスポンスのエンベロープ分を差し引いた予算に収まるよう fitManagedRuntimeProviderResult() で縮小
//   5. 自己検証（parseManagedRuntimeProviderResult）してから送信。それでも上限超過なら 413
// エラーは種類に応じて変換する: ManagedRuntimeProviderProtocolError はその status（400/409/501）、
// ツールの準備エラー・プロトコルエラーは 400、それ以外（競合・利用不可・その他）は 409。
export function registerManagedRuntimeProviderRoute(
  app: Application,
  identity: ManagedRuntimeRequestIdentity,
  executor: ManagedToolExecutor,
  contextFor: ContextResolver,
  sshForegroundOnly = false,
): void {
  const provider = new ManagedRuntimeProviderWorker(executor, contextFor);
  executor.attachProvider(provider);
  app.post(
    MANAGED_RUNTIME_PROVIDER_ROUTE.path,
    managedRuntimeNoStore,
    authorizeManagedRuntime(identity),
    managedRuntimeJsonBody(
      MANAGED_RUNTIME_PROVIDER_ROUTE.requestBodyLimitBytes,
    ),
    async (req: Request, res: Response) => {
      try {
        const request = parseManagedRuntimeProviderRequest(req.body);
        if (
          sshForegroundOnly &&
          ![
            'workspace-context',
            'raw-file-history',
            'history',
            'release',
          ].includes(request.operation.kind)
        ) {
          throw new ManagedRuntimeProviderProtocolError(
            'SSH Runtime provider operation is unsupported.',
            501,
            'managed_runtime_provider_unsupported',
          );
        }
        const raw: unknown = JSON.parse(
          JSON.stringify(
            await provider.control(request.session, request.operation),
          ),
        );
        const limit = Math.min(
          MANAGED_RUNTIME_PROVIDER_ROUTE.responseBodyLimitBytes,
          managedRuntimeProviderLimit(request.operation.kind),
        );
        // The result must leave room for the envelope carrying it; measuring
        // a one-byte placeholder makes the budget exact, and fitting a large
        // tool result keeps its terminal observation answerable instead of
        // stranding the execution UNKNOWN behind a 400.
        // 結果は、それを運ぶエンベロープの分の余地を残さなければならない。1 バイトの仮の値（0）で測ることで
        // 予算を正確にし、大きなツール結果を縮めることで、実行を 400 の陰で UNKNOWN（結果不明）のまま
        // 取り残すのではなく、最終的な観測に応答できるようにする。
        const envelopeOverhead =
          Buffer.byteLength(
            JSON.stringify({
              protocolVersion: request.protocolVersion,
              providerProtocol: request.providerProtocol,
              session: request.session,
              result: 0,
            }),
          ) - 1;
        const result = fitManagedRuntimeProviderResult(
          request.operation,
          raw,
          limit - envelopeOverhead,
        );
        parseManagedRuntimeProviderResult(
          request.operation,
          result,
          request.session,
        );
        const json = JSON.stringify({
          protocolVersion: request.protocolVersion,
          providerProtocol: request.providerProtocol,
          session: request.session,
          result,
        });
        if (Buffer.byteLength(json) > limit) {
          res.status(413).json({
            code: 'managed_runtime_provider_too_large',
            error:
              'Managed Runtime provider response exceeds its body size limit.',
          });
          return;
        }
        res.status(200).type('application/json').send(json);
      } catch (error) {
        if (error instanceof ManagedRuntimeProviderProtocolError) {
          res
            .status(error.status)
            .json({ code: error.code, error: error.message });
        } else if (error instanceof ManagedToolPreparationError) {
          res.status(400).json({
            code: 'managed_runtime_tool_invalid',
            error: error.message,
          });
        } else if (error instanceof ManagedToolProtocolError) {
          res.status(400).json({
            code: 'managed_runtime_provider_invalid',
            error: error.message,
          });
        } else {
          res.status(409).json({
            code:
              error instanceof ManagedToolUnavailableError ||
              error instanceof ManagedToolConflictError
                ? error.code
                : 'managed_runtime_provider_operation_failed',
            error:
              error instanceof Error
                ? error.message
                : 'Managed Runtime provider operation failed.',
          });
        }
      }
    },
    handleManagedRuntimeJsonError,
  );
}
