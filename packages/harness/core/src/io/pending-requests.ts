/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview PendingRequestManager — bidirectional control protocol support.
 *
 * When the CLI needs a decision from the SDK parent process (e.g., tool
 * permission), it sends a `control_request` with a unique `request_id` to
 * stdout and waits for a matching `control_response` from stdin.
 *
 * This manager tracks pending requests and resolves/rejects their Promises
 * when the matching response arrives.
 *
 *   - sendRequest() creates a pending Promise and returns it
 *   - resolve() matches by request_id and resolves the Promise
 *   - reject() matches by request_id and rejects the Promise
 *   - cancel() sends a control_cancel_request and rejects the Promise
 *
 * 日本語
 * @fileoverview PendingRequestManager — 双方向の制御プロトコルを支える。
 *
 * CLI が SDK 親プロセスの判断を必要とするとき（例: ツール実行の許可）、
 * 一意な `request_id` を付けた `control_request` を stdout に送り、
 * stdin から同じ ID の `control_response` が届くのを待つ。
 *
 * このマネージャーは保留中（pending）のリクエストを管理し、対応する応答が届いたら
 * その Promise を resolve / reject する。
 *
 *   - sendRequest() は保留中の Promise を作って返す
 *   - resolve() は request_id で照合して Promise を resolve する
 *   - reject() は request_id で照合して Promise を reject する
 *   - cancel() は control_cancel_request を送り Promise を reject する
 *
 * 【注意: 実装との差異】このクラスに sendRequest() と cancel() は存在しない。
 * 実際は createRequest() / createRequestWithId() が Promise を作るだけで、stdout への送信は呼び出し側が行う。
 * 一括キャンセルは cancelAll() で、control_cancel_request の送信も行わない（Promise を reject するのみ）。
 * 送信すべき ID は getPendingRequestIds() で取得できる。
 *
 * 【補足】Java でいえば「Map<String, CompletableFuture<T>> で応答待ちを管理し、
 * 応答受信スレッドが complete() する」仕組みに相当する。
 * packages/harness/core/src/mcp/connector/transport/sdk-control.ts のコメントでも
 * request/response の対応付けに使う想定として言及されている。
 */

import { randomUUID } from 'node:crypto';
import { runLogger } from '../utils/runLogger.js';

// ---------------------------------------------------------------------------
// Types
// 型定義
// ---------------------------------------------------------------------------

// 【補足】保留中リクエスト 1 件分の情報。Promise コンストラクタから取り出した
// resolve/reject 関数を保存しておき、応答が届いたときに外から呼び出して Promise を完了させる。
// `<T = unknown>` はデフォルト型引数付きのジェネリクス。
interface PendingEntry<T = unknown> {
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
  createdAt: number;
}

// 【補足】権限要求の「種類」の既定値。同じ tool_use_id でも種類が違えば別の要求として扱う（下の trackResolvedToolUseId 参照）。
export const DEFAULT_PERMISSION_RESOLUTION_KIND = 'tool_use';

// ---------------------------------------------------------------------------
// PendingRequestManager
// 保留中リクエストの管理クラス
// ---------------------------------------------------------------------------

export class PendingRequestManager {
  private readonly pending = new Map<string, PendingEntry>();

  /**
   * A set of resolved tool permission requests to prevent duplicate processing.
   * Uses FIFO eviction to cap memory usage.
   *
   * 日本語
   * 解決済みのツール許可リクエストの集合。重複処理を防ぐために使う。
   * メモリ使用量を抑えるため、FIFO（先入れ先出し）で古いものから削除する。
   *
   * 【補足】JavaScript の Set は挿入順を保持するので（Java の LinkedHashSet に相当）、
   * 先頭要素が「最も古いもの」になり、FIFO 削除が簡単に実装できる。
   */
  private readonly resolvedPermissionKeys = new Set<string>();
  private static readonly MAX_RESOLVED_TRACKING = 1000;

  /**
   * Create a pending request and return { requestId, promise }.
   *
   * The returned promise resolves when `resolve(requestId, result)` is called
   * (typically when a matching control_response arrives from stdin), or rejects
   * when `reject(requestId, reason)` / `cancel(requestId)` is called.
   *
   * 日本語
   * 保留中リクエストを作成し、{ requestId, promise } を返す。
   *
   * 返された promise は `resolve(requestId, result)` が呼ばれたとき（通常は stdin から
   * 対応する control_response が届いたとき）に resolve され、`reject(requestId, reason)` /
   * `cancel(requestId)` が呼ばれたときに reject される。
   * 【注意: 実装との差異】`cancel(requestId)` というメソッドは無く、実際には reject() か cancelAll() を使う。
   * 【補足】request_id は randomUUID() で新規生成する。
   *
   * @param signal Optional abort signal to auto-reject on abort （中断されたら自動で reject するための任意の中断シグナル）
   */
  createRequest<T = unknown>(
    signal?: AbortSignal,
  ): {
    requestId: string;
    promise: Promise<T>;
  } {
    return this.createRequestWithId(randomUUID(), signal);
  }

  /**
   * Create a pending request using an existing protocol correlation id.
   *
   * Permission requests already have a scheduler/tool-use id. Reusing it at
   * the control boundary keeps every controller and persisted pending action
   * correlated to the same request without an alias table.
   *
   * 日本語
   * 既存のプロトコル上の相関 ID（correlation id）を使って保留中リクエストを作成する。
   *
   * 権限リクエストには既にスケジューラー/ツール呼び出し（tool-use）の ID がある。
   * 制御プロトコルの境界でもそれを再利用すれば、別名対応表（alias table）なしで、
   * すべてのコントローラーや永続化された保留アクションを同じリクエストに対応付けられる。
   *
   * 【補足】ID が空、または既に保留中の ID と重複する場合は例外を投げる（応答の取り違え防止）。
   */
  createRequestWithId<T = unknown>(
    requestId: string,
    signal?: AbortSignal,
  ): {
    requestId: string;
    promise: Promise<T>;
  } {
    if (!requestId || this.pending.has(requestId)) {
      throw new Error(`Pending request id is invalid or duplicated: ${requestId}`);
    }

    // 【補足】new Promise((resolve, reject) => ...) のコールバックは同期的に即実行される。
    // ここで resolve/reject を Map に保存しておき、後で応答が届いたら resolve() メソッド等から呼ぶ。
    // `resolve as (value: unknown) => void` は、Map が型 T を区別できないための型アサーション。
    const promise = new Promise<T>((resolve, reject) => {
      this.pending.set(requestId, {
        resolve: resolve as (value: unknown) => void,
        reject,
        createdAt: Date.now(),
      });

      // Auto-reject on abort
      // 中断（abort）されたら自動的に reject する
      // 【補足】既に中断済みなら即座に reject。そうでなければ 'abort' イベントを一度だけ（once）購読する。
      // 応答が先に届いて pending から消えていれば、後から abort されても何もしない。
      if (signal) {
        const onAbort = () => {
          if (this.pending.has(requestId)) {
            this.pending.delete(requestId);
            reject(new Error('Request aborted'));
          }
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }
    });

    return { requestId, promise };
  }

  /**
   * Resolve a pending request by its request_id.
   *
   * 日本語
   * request_id を指定して保留中リクエストを resolve する。
   * 【補足】該当なし（既に完了・中断済み、または不明な ID への応答＝孤立応答）の場合は警告ログを出して false を返す。
   *
   * @returns true if a matching pending request was found and resolved. （該当する保留中リクエストが見つかり resolve できたら true）
   */
  resolve(requestId: string, result: unknown): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) {
      runLogger.warn(
        `[PendingRequestManager] No pending request for id="${requestId}" (orphan response)`,
      );
      return false;
    }
    this.pending.delete(requestId);
    entry.resolve(result);
    return true;
  }

  /**
   * Reject a pending request by its request_id.
   *
   * 日本語
   * request_id を指定して保留中リクエストを reject する。
   *
   * @returns true if a matching pending request was found and rejected. （該当する保留中リクエストが見つかり reject できたら true）
   */
  reject(requestId: string, reason: unknown): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return false;
    }
    this.pending.delete(requestId);
    entry.reject(reason);
    return true;
  }

  /**
   * Cancel all pending requests (e.g., on session teardown).
   *
   * 日本語
   * すべての保留中リクエストをキャンセルする（例: セッション終了時）。
   * 【補足】各 Promise を reason のエラーで reject し、待っている側（await しているツール許可処理など）を解放する。
   * これがないとセッション終了後も Promise が永遠に未解決のまま残る。
   */
  cancelAll(reason = 'Session terminated'): void {
    for (const [requestId, entry] of this.pending) {
      entry.reject(new Error(reason));
      runLogger.log(
        `[PendingRequestManager] Cancelled pending request id="${requestId}"`,
      );
    }
    this.pending.clear();
  }

  /**
   * Track a resolved tool_use_id to prevent duplicate processing.
   * Different permission kinds for the same tool_use_id are distinct requests.
   * Evicts oldest entries when exceeding the limit (FIFO).
   *
   * 日本語
   * 解決済みの tool_use_id を記録し、重複処理を防ぐ。
   * 同じ tool_use_id でも権限の種類（permission kind）が異なれば別のリクエストとして扱う。
   * 上限を超えたら最も古いエントリから削除する（FIFO）。
   *
   * 【補足】キーは `<種類>:<toolUseId>` 形式。同じ許可要求への応答が複数経路（例: 複数のコントローラー）から
   * 届いても、2 回目以降を無視するために isToolUseIdResolved() と組で使う【推測】。
   */
  trackResolvedToolUseId(
    toolUseId: string,
    permissionKind = DEFAULT_PERMISSION_RESOLUTION_KIND,
  ): void {
    const resolvedKey = buildResolvedToolUseKey(toolUseId, permissionKind);
    if (this.resolvedPermissionKeys.has(resolvedKey)) {
      return;
    }
    if (
      this.resolvedPermissionKeys.size >=
      PendingRequestManager.MAX_RESOLVED_TRACKING
    ) {
      // Evict oldest (first inserted)
      // 最も古い（最初に挿入された）エントリを削除する
      const first = this.resolvedPermissionKeys.values().next().value;
      if (first) this.resolvedPermissionKeys.delete(first);
    }
    this.resolvedPermissionKeys.add(resolvedKey);
  }

  /**
   * Check if a tool_use_id has already been resolved.
   *
   * 日本語
   * tool_use_id が既に解決済みかどうかを判定する。
   */
  isToolUseIdResolved(
    toolUseId: string,
    permissionKind = DEFAULT_PERMISSION_RESOLUTION_KIND,
  ): boolean {
    return this.resolvedPermissionKeys.has(
      buildResolvedToolUseKey(toolUseId, permissionKind),
    );
  }

  /**
   * Get the request_ids of all currently pending requests.
   * Used by interrupt handling to send control_cancel_request to the SDK.
   *
   * 日本語
   * 現在保留中のすべてのリクエストの request_id を取得する。
   * 割り込み（interrupt）処理で SDK に control_cancel_request を送るために使われる。
   */
  getPendingRequestIds(): string[] {
    return [...this.pending.keys()];
  }

  /**
   * Get the number of currently pending requests.
   *
   * 日本語
   * 現在保留中のリクエスト数を返す。
   * 【補足】`get size()` はゲッター（getter）で、呼び出し側は `manager.size` とプロパティのように参照する。
   */
  get size(): number {
    return this.pending.size;
  }
}

function buildResolvedToolUseKey(
  toolUseId: string,
  permissionKind: string,
): string {
  return `${permissionKind}:${toolUseId}`;
}
