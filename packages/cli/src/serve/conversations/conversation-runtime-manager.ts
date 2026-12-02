/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ConversationWorkspace } from './conversation-workspace.js';
import {
  ConversationRuntimeOwnershipError,
  conversationRootCompromisedError,
  conversationRuntimeUnavailableError,
} from './conversation-runtime-errors.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';

// 【補足】このファイルの役割: Conversations（Live 会話用の専用ルートディレクトリ）に対応する
// ワークスペースランタイム（WorkspaceRuntime: ACP ブリッジ等を持つ実行単位）を 1 つだけ
// 遅延生成・再利用・検証し、異常時には「隔離（quarantine）」して以後一切使わせない管理クラス。
// packages/cli/src/serve/server.ts で `new ConversationRuntimeManager({...})` として生成され、
// publishRuntime / quarantineRuntime 等の実処理はそこで注入される（依存性注入により本クラスはテスト容易）。
// エラーは conversation-runtime-errors.ts の ConversationRuntimeOwnershipError（HTTP 503）で表す。

// 【補足】隔離理由。standalone セッションの封じ込め失敗、または「必須リース（mandatory lease）が
// 子プロセスに届くことの証明（attestation）」が無いランタイム、のいずれか。
export type ConversationRuntimeQuarantineReason =
  | 'standalone_session_containment_failed'
  | 'missing_mandatory_lease_attestation';

// 【補足】注入される依存関係:
// - checkLegacyOwner: 旧方式で別デーモンが会話ランタイムを所有していないか確認する（所有されていれば例外）。
// - workspace: ルートディレクトリの同一性を再検証する API のうち 2 メソッドだけ（Pick<T, K> で部分型を作る）。
// - registry: ワークスペースランタイムの登録簿（workspace-registry.ts）。
// - publishRuntime: 新しいランタイムを生成・登録する。validate は公開前に候補を検証するコールバック。
// - quarantineRuntime: ランタイムを隔離・破棄する実処理。
// - onTerminalQuarantine: 隔離確定時に同期的に呼ばれる観測者（standalone セッションの凍結等）。
export interface ConversationRuntimeManagerOptions {
  checkLegacyOwner: () => Promise<void>;
  workspace: Pick<ConversationWorkspace, 'revalidate' | 'assertExactRoot'>;
  registry: WorkspaceRegistry;
  publishRuntime: (
    canonicalRoot: string,
    validate: (runtime: WorkspaceRuntime) => void | Promise<void>,
  ) => Promise<WorkspaceRuntime>;
  quarantineRuntime: (
    runtime: WorkspaceRuntime,
    reason: ConversationRuntimeQuarantineReason,
  ) => Promise<void>;
  onTerminalQuarantine?: (
    runtime: WorkspaceRuntime,
    reason: ConversationRuntimeQuarantineReason,
  ) => void;
}

// 【補足】状態フィールド:
// - runtime: 現在採用中のランタイム（一度決まれば使い回す）。
// - pending: ensure() の進行中 Promise。同時呼び出しを 1 回の処理にまとめる（single-flight）。
// - terminalRuntime / terminalError: 隔離済み（終端状態）。以後はすべての呼び出しがエラーになる。
// - quarantinePromise: 隔離処理の Promise。同じランタイムへの重複隔離要求で共有する。
export class ConversationRuntimeManager {
  private runtime?: WorkspaceRuntime;
  private pending?: Promise<WorkspaceRuntime>;
  private terminalRuntime?: WorkspaceRuntime;
  private terminalError?: ConversationRuntimeOwnershipError;
  private quarantinePromise?: Promise<void>;

  constructor(private readonly options: ConversationRuntimeManagerOptions) {}

  // 【補足】ランタイムを取得（無ければ生成）する公開 API。並行呼び出しは同じ pending Promise を
  // 共有し、完了後（finally）に自分が最新の pending なら解除する。終端状態なら即 reject。
  ensure(): Promise<WorkspaceRuntime> {
    if (this.terminalRuntime) {
      return Promise.reject(
        this.terminalError ?? conversationRuntimeUnavailableError(),
      );
    }
    if (this.pending) return this.pending;
    const pending = this.ensureOnce().finally(() => {
      if (this.pending === pending) this.pending = undefined;
    });
    this.pending = pending;
    return pending;
  }

  // 【補足】呼び出し側が保持しているランタイムが今も現役（隔離されておらず、登録簿でも active）
  // であることを同期的に確認する。違えば retryable な unavailable エラー。
  assertCurrent(expectedRuntime: WorkspaceRuntime): WorkspaceRuntime {
    this.assertNotTerminal();
    if (this.runtime !== expectedRuntime) {
      throw conversationRuntimeUnavailableError();
    }
    this.assertActiveRuntime(expectedRuntime.workspaceCwd, expectedRuntime);
    return expectedRuntime;
  }

  // 【補足】指定ランタイムを終端的に隔離する。手順:
  // 1. 既に同じランタイムを隔離中ならその Promise を返す（冪等）。
  // 2. 既に（別のランタイムで）終端状態、または expectedRuntime が現役ランタイムでなければ例外。
  // 3. terminalRuntime を設定（この時点で以後の ensure/assert は失敗する）。
  // 4. onTerminalQuarantine 観測者を同期的に呼ぶ（失敗しても続行）。
  // 5. マイクロタスクで quarantineRuntime を実行し、その Promise を保存して返す。
  //    Promise.resolve().then(...) にすることで、quarantineRuntime が同期的に throw しても reject として扱われる。
  quarantine(
    expectedRuntime: WorkspaceRuntime,
    reason: ConversationRuntimeQuarantineReason,
  ): Promise<void> {
    if (this.terminalRuntime === expectedRuntime && this.quarantinePromise) {
      return this.quarantinePromise;
    }
    if (this.terminalRuntime) {
      throw this.terminalError ?? conversationRuntimeUnavailableError();
    }
    if (this.runtime !== expectedRuntime) {
      throw conversationRuntimeUnavailableError();
    }
    this.assertActiveRuntime(expectedRuntime.workspaceCwd, expectedRuntime);
    this.terminalRuntime = expectedRuntime;
    if (reason === 'missing_mandatory_lease_attestation') {
      // A static runtime contract violation never heals in place; keep every
      // later access on the same non-retryable classification instead of
      // degrading to retryable `conversation_runtime_unavailable`.
      // 静的なランタイム契約違反はその場で回復することはないため、以後のすべてのアクセスを
      // 再試行可能な `conversation_runtime_unavailable` に格下げせず、同じ再試行不可の分類に保つ。
      this.terminalError = conversationRootCompromisedError();
    }
    try {
      this.options.onTerminalQuarantine?.(expectedRuntime, reason);
    } catch {
      try {
        writeStderrLine(
          'qwen serve: Conversations quarantine observer failed; runtime disposal will continue.',
        );
      } catch {
        // Terminal containment must not depend on diagnostics.
        // 終端の封じ込め処理は診断出力の成否に依存してはならない。
      }
    }
    const promise = Promise.resolve().then(() =>
      this.options.quarantineRuntime(expectedRuntime, reason),
    );
    this.quarantinePromise = promise;
    return promise;
  }

  // 【補足】ensure() の実処理。await のたびに他の処理（隔離など）が割り込みうるため、
  // 各 await の後で assertNotTerminal() を再確認している。流れ:
  // 1. 未取得なら旧所有者チェック → ルートディレクトリ再検証。
  // 2. 取得済みならルート同一性と登録簿上の active を確認して返す。
  // 3. 登録簿に既存エントリがあれば採用（ただしリース証明が無ければ隔離してエラー）。
  // 4. 無ければ publishRuntime で新規生成（validate で所有条件・証明を事前検証）。
  private async ensureOnce(): Promise<WorkspaceRuntime> {
    this.assertNotTerminal();
    if (!this.runtime) await this.options.checkLegacyOwner();
    this.assertNotTerminal();
    const root = await this.revalidateRoot();
    this.assertNotTerminal();
    if (this.runtime) {
      await this.assertExactRoot(this.runtime.workspaceCwd);
      this.assertActiveRuntime(root.canonicalRoot, this.runtime);
      this.assertNotTerminal();
      return this.runtime;
    }

    const entry = this.options.registry.getManagedEntryByWorkspaceCwd(
      root.canonicalRoot,
    );
    if (entry) {
      const existing = entry.current?.runtime;
      if (entry.state !== 'active' || !existing) {
        throw conversationRuntimeUnavailableError();
      }
      this.assertOwnedRuntime(existing);
      await this.assertExactRoot(existing.workspaceCwd);
      this.assertActiveRuntime(root.canonicalRoot, existing);
      this.runtime = existing;
      try {
        this.assertMandatoryLeaseAttestation(existing);
      } catch (error) {
        // An equivalent registered runtime that cannot prove the mandatory
        // lease reaches its children is terminally quarantined, never served.
        // 必須リースが子プロセスに届くことを証明できない同等の登録済みランタイムは、
        // 提供されることなく終端的に隔離される。
        await this.quarantine(
          existing,
          'missing_mandatory_lease_attestation',
        ).catch(() => undefined);
        throw error;
      }
      this.assertNotTerminal();
      return existing;
    }

    let created: WorkspaceRuntime;
    try {
      created = await this.options.publishRuntime(
        root.canonicalRoot,
        async (candidate) => {
          await this.assertExactRoot(candidate.workspaceCwd);
          this.assertOwnedRuntime(candidate);
          this.assertMandatoryLeaseAttestation(candidate);
        },
      );
    } catch (error) {
      // 【補足】所有権エラーはそのまま、それ以外（I/O 失敗など）は retryable な unavailable に包む。
      if (error instanceof ConversationRuntimeOwnershipError) throw error;
      throw conversationRuntimeUnavailableError(error);
    }
    this.assertActiveRuntime(root.canonicalRoot, created);
    this.runtime = created;
    this.assertNotTerminal();
    return created;
  }

  private assertNotTerminal(): void {
    if (this.terminalRuntime) {
      throw this.terminalError ?? conversationRuntimeUnavailableError();
    }
  }

  // 【補足】戻り値型は「workspace.revalidate の戻り値 Promise を解いた型」を型演算で導出している
  // （ReturnType で戻り値型、Awaited で Promise の中身を取り出す）。検証失敗は root_compromised（再試行不可）。
  private async revalidateRoot(): Promise<
    Awaited<
      ReturnType<ConversationRuntimeManagerOptions['workspace']['revalidate']>
    >
  > {
    try {
      return await this.options.workspace.revalidate();
    } catch (error) {
      throw conversationRootCompromisedError(error);
    }
  }

  private async assertExactRoot(candidate: string): Promise<void> {
    try {
      await this.options.workspace.assertExactRoot(candidate);
    } catch (error) {
      throw conversationRootCompromisedError(error);
    }
  }

  // 【補足】ランタイムが所有条件を満たし、かつ登録簿のエントリが active でそのランタイム自身を
  // 指していることを確認する（別ランタイムに差し替わっていれば unavailable）。
  private assertActiveRuntime(
    canonicalRoot: string,
    runtime: WorkspaceRuntime,
  ): void {
    this.assertOwnedRuntime(runtime);
    const entry =
      this.options.registry.getManagedEntryByWorkspaceCwd(canonicalRoot);
    if (entry?.state !== 'active' || entry.current?.runtime !== runtime) {
      throw conversationRuntimeUnavailableError();
    }
  }

  // 【補足】会話用ランタイムとしての不変条件: 非プライマリ、provenance が 'live-conversation'、
  // 信頼済み、削除不可（removable === false）。どれか欠ければルートが侵害されたとみなす。
  private assertOwnedRuntime(runtime: WorkspaceRuntime): void {
    if (
      runtime.primary ||
      runtime.provenance !== 'live-conversation' ||
      !runtime.trusted ||
      runtime.removable !== false
    ) {
      throw conversationRootCompromisedError();
    }
  }

  // 【補足】bridge.mandatoryLeaseAttested は packages/acp-bridge/src/session-control-plane.ts で
  // 構築時に算出される不変の証明（子プロセス環境に Conversations マーカーが渡ることの保証）。
  private assertMandatoryLeaseAttestation(runtime: WorkspaceRuntime): void {
    if (runtime.bridge.mandatoryLeaseAttested !== true) {
      throw conversationRootCompromisedError();
    }
  }
}
