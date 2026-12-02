/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コールドな（デーモン上にまだ載っていない）ワークスペースを
// セッションストア（Session Store）から復元する際に、一度読み込んで検証済みのリソースのバイト列を
// バイト予算内でメモリに保持し、後続ステップでストアを再読み込みしなくて済むようにする小さなキャッシュ。
// - 主な利用箇所: packages/cli/src/serve/hosted-harness-session/workspace-restore.ts
//   （マニフェスト用とメッセージ用に HostedRestoreKeptBytes を 1 つずつ作り、readerWithVerified も使う）。
// - キーは resourceId、取り出しは参照（ManagedSessionDurableRef）が完全一致した場合のみ。
import { MANAGED_MESSAGE_BODY_ENTRY_BYTES } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-projection.js';
import {
  managedSessionDurableRefsEqual,
  type ManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-storage.js';

/**
 * The budget of each `HostedRestoreKeptBytes`: a cold Workspace load keeps one
 * per kind of resource it reuses, each within this many bytes. An entry is
 * charged its length plus a fixed overhead; the message-body cache's measured
 * entry overhead stands in for the key, map entry and buffer objects, which
 * are of the same shape here. A resource past the budget is read from the
 * Session Store again by the step that needs it.
 *
 * 日本語
 * 各 `HostedRestoreKeptBytes` の予算。コールドなワークスペース読み込みは、再利用するリソースの種類ごとに
 * 1 つずつこれを持ち、それぞれこのバイト数以内に収める。各エントリーは「長さ + 固定オーバーヘッド」で
 * 課金される。オーバーヘッドには、メッセージ本文キャッシュで実測したエントリーオーバーヘッドを流用する
 * （キー・Map エントリー・Buffer オブジェクトがここでも同じ形をしているため）。予算を超えたリソースは、
 * それを必要とするステップがセッションストアから改めて読み直す。
 * 【補足】8 MiB。
 */
const HOSTED_RESTORE_KEEP_BYTES = 8 * 1024 * 1024;

/**
 * A reader that serves `bytes`, already read through `store`, for exactly
 * `ref`, and reads every other resource through `store`.
 *
 * 日本語
 * `store` 経由で既に読み込み済みの `bytes` を、`ref` と完全に一致する参照に対してだけ返し、
 * それ以外のリソースはすべて `store` から読む読み取り器（reader）。
 * 【補足】Pick<T, 'read'> は型 T から read メンバーだけを抜き出した型（ユーティリティ型）。
 * 既存のストアをラップして、検証済みの 1 リソースだけ再読込を省くデコレーターのような役割。
 */
export function readerWithVerified(
  store: Pick<ManagedSessionResourceStore, 'read'>,
  ref: ManagedSessionDurableRef,
  bytes: Buffer,
): Pick<ManagedSessionResourceStore, 'read'> {
  return {
    read: (part) =>
      managedSessionDurableRefsEqual(part, ref)
        ? Promise.resolve(bytes)
        : store.read(part),
  };
}

/**
 * Resource bytes a cold Workspace load read and verified once, kept within a
 * byte budget so that a later step does not read them from the Store again.
 * The read that produced them must have checked them against their reference;
 * `keep` checks only their length. Entries are served only for a reference
 * identical to the one they were kept under. Each entry is held in a buffer of
 * its own, so a slice of a pooled buffer does not pin the pool. Kept buffers
 * are shared with their readers and must not be modified.
 *
 * 日本語
 * コールドなワークスペース読み込みが一度読んで検証したリソースのバイト列を、バイト予算内で保持する。
 * これにより後のステップがストアから再読み込みせずに済む。それを生成した読み込み側が参照との照合
 * （検証）を済ませていなければならず、`keep` 自体は長さしか確認しない。エントリーは、保持時と
 * 同一の参照に対してだけ返される。各エントリーは専用の Buffer に保持されるため、プールされた
 * Buffer のスライスがプール全体を解放不能にする（pin する）ことはない。保持した Buffer は読み取り側と
 * 共有されるので、変更してはならない。
 */
export class HostedRestoreKeptBytes {
  private readonly kept = new Map<
    string,
    { readonly ref: ManagedSessionDurableRef; readonly bytes: Buffer }
  >();
  private size = 0;

  // 【補足】コンストラクタ引数に private readonly を付けると、同名フィールドの宣言と代入を兼ねる
  // （TypeScript の parameter properties）。既定値はテストで小さな予算に差し替えるためと【推測】。
  constructor(
    private readonly limitBytes = HOSTED_RESTORE_KEEP_BYTES,
    private readonly entryBytes = MANAGED_MESSAGE_BODY_ENTRY_BYTES,
  ) {}

  /** Charged bytes of the kept entries. （保持中エントリーの課金済みバイト数） */
  get bytes(): number {
    return this.size;
  }

  /**
   * Keeps `bytes` for `ref` unless their length differs from the ref's,
   * something is kept for that resource already, or the budget does not
   * allow it. Returns whether it is kept.
   *
   * 日本語
   * `ref` 用に `bytes` を保持する。ただし長さが参照の byteLength と異なる、そのリソースが既に
   * 保持されている、または予算が許さない場合は保持しない。保持したかどうかを返す。
   */
  keep(ref: ManagedSessionDurableRef, bytes: Buffer): boolean {
    const cost = bytes.byteLength + this.entryBytes;
    if (
      bytes.byteLength !== ref.byteLength ||
      this.kept.has(ref.resourceId) ||
      this.size + cost > this.limitBytes
    )
      return false;
    // 【補足】Node.js の小さな Buffer は共有のプール（大きな ArrayBuffer）から切り出される。
    // 下層の ArrayBuffer より短い＝スライスなら専用領域（allocUnsafeSlow はプールを使わない）へ
    // コピーし、キャッシュがプール全体をメモリに留め続けないようにする。
    let held = bytes;
    if (bytes.buffer.byteLength !== bytes.byteLength) {
      held = Buffer.allocUnsafeSlow(bytes.byteLength);
      bytes.copy(held);
    }
    this.kept.set(ref.resourceId, { ref, bytes: held });
    this.size += cost;
    return true;
  }

  /** The bytes kept for exactly `ref`, if any. （`ref` と完全一致で保持されているバイト列。無ければ undefined） */
  get(ref: ManagedSessionDurableRef): Buffer | undefined {
    const entry = this.kept.get(ref.resourceId);
    return entry !== undefined && managedSessionDurableRefsEqual(entry.ref, ref)
      ? entry.bytes
      : undefined;
  }

  /** The kept entries, in the order they were kept. （保持したエントリーを保持順に返す。Map は挿入順を保つ） */
  entries(): IterableIterator<{
    readonly ref: ManagedSessionDurableRef;
    readonly bytes: Buffer;
  }> {
    return this.kept.values();
  }

  /** Releases every entry. （すべてのエントリーを解放する） */
  clear(): void {
    this.kept.clear();
    this.size = 0;
  }
}
