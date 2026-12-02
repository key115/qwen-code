/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Typed errors for the Channel worktree ownership-transfer protocol
 * (Part 4B): the reset route and the restore route's superseded / marker
 * classifications. Each maps to a bounded 409 body in `sendBridgeError` —
 * no paths, no stack traces, only the session ids a caller needs to
 * redirect or retry.
 *
 * 日本語
 * Channel の worktree 所有権移譲（ownership-transfer）プロトコル（Part 4B）用の型付きエラー群。
 * リセットのルートと、リストアのルートにおける「置き換え済み（superseded）」/「マーカー」系の
 * 分類に使う。各エラーは `sendBridgeError` で上限のある 409 レスポンスボディに対応付けられる。
 * パスもスタックトレースも含めず、呼び出し元がリダイレクトや再試行に必要なセッション ID だけを返す。
 */
// 【補足】このファイルの役割: worktree のリセット/リストアで発生する業務エラーをクラスとして定義する。
// 送出元は packages/cli/src/serve/routes/session.ts（リセットのルート）と
// packages/cli/src/serve/server/session-restore.ts（リストア）。HTTP への変換は
// packages/cli/src/serve/server/error-response.ts の sendBridgeError() が instanceof で判定し、
// それぞれ 409 と固有の `code`（例: 'worktree_session_superseded'）を返す。
// Java の業務例外クラスと同様に、エラー種別ごとにクラスを分けて分岐できるようにしている。

// 【補足】replacementSessionId を返すことで、クライアントは置き換え先セッションのリストアへ誘導できる。
// packages/cli/src/serve/server/pr-watch-deps.ts でも instanceof で判定されている。
/** Restore of a session whose worktree ownership moved to a replacement. （worktree の所有権が置き換え先セッションへ移ったセッションをリストアしようとした） */
export class WorktreeSessionSupersededError extends Error {
  readonly sessionId: string;
  readonly replacementSessionId: string;
  constructor(sessionId: string, replacementSessionId: string) {
    super(
      `Session ${sessionId} was superseded by a worktree reset; restore the replacement session instead`,
    );
    this.name = 'WorktreeSessionSupersededError';
    this.sessionId = sessionId;
    this.replacementSessionId = replacementSessionId;
  }
}

/**
 * Channel restore reached the ownership check and the marker is absent.
 * Distinct from corruption: the checkout may have been cleaned. A restore
 * retry cannot repair it — no restore path writes a marker — so the caller
 * must reset the task, whose transfer recreates the marker. An absent marker
 * whose `supersedes`/`supersededBy` links agree classifies as
 * {@link WorktreeResetInterruptedError} instead, before this one.
 *
 * 日本語
 * Channel のリストアが所有権チェックに到達したが、マーカー（ownership marker）が存在しない。
 * 破損とは区別される: チェックアウトがクリーンアップされた可能性がある。どのリストア経路も
 * マーカーを書かないので、リストアを再試行しても修復できない。呼び出し元はタスクをリセットする
 * 必要があり、そのリセットの移譲処理がマーカーを作り直す。マーカーが無くても
 * `supersedes`/`supersededBy` のリンクが互いに整合している場合は、これより先に
 * {@link WorktreeResetInterruptedError} として分類される。
 */
export class WorktreeMarkerMissingError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(
      `Worktree ownership marker for session ${sessionId} is missing; reset the task to recreate it`,
    );
    this.name = 'WorktreeMarkerMissingError';
    this.sessionId = sessionId;
  }
}

/**
 * A restore reached an unfinished handoff: the sidecar pair links the two
 * sessions but the checkout marker never moved onto the replacement. The
 * repair depends on which session the caller restored — retrying the reset
 * against the *superseded* session rolls the pre-commit shape back or
 * finishes it, while this shape, reported for the replacement, is not
 * repairable that way (the reset route resumes a committed transfer as a
 * no-op) and needs operator repair. Carries no replacement id: this is
 * thrown for the replacement, so the id it would name is already the
 * caller's own.
 *
 * 日本語
 * リストアが未完了のハンドオフ（引き継ぎ）に到達した: サイドカーのペアは 2 つのセッションを
 * リンクしているが、チェックアウトのマーカーが置き換え先へ移っていない。修復方法は呼び出し元が
 * どちらのセッションをリストアしたかで変わる。*置き換えられた側（superseded）* のセッションに
 * 対してリセットを再試行すれば、コミット前の状態をロールバックするか完了させられる。一方、
 * 置き換え先（replacement）について報告されたこの状態はその方法では直せない（リセットのルートは
 * コミット済みの移譲を何もしない操作として再開する）ため、運用者による修復が必要になる。
 * 置き換え先 ID は持たない: このエラーは置き換え先に対して送出されるので、名指しすべき ID は
 * すでに呼び出し元自身のものだからである。
 */
export class WorktreeResetInterruptedError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(
      'A previous worktree reset was interrupted; retry the reset against the superseded session to finish or roll it back',
    );
    this.name = 'WorktreeResetInterruptedError';
    this.sessionId = sessionId;
  }
}

/** Reset refused because a session involved in the transfer is busy. （移譲に関わるセッションがプロンプト処理中のためリセットを拒否した） */
export class WorktreeResetActiveError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(
      `Session ${sessionId} has a prompt in progress; wait for it to finish before resetting`,
    );
    this.name = 'WorktreeResetActiveError';
    this.sessionId = sessionId;
  }
}

/** Reset target is not a persisted worktree session. （リセット対象が永続化された worktree セッションではない） */
export class WorktreeResetUnsupportedError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(`Session ${sessionId} is not a worktree session`);
    this.name = 'WorktreeResetUnsupportedError';
    this.sessionId = sessionId;
  }
}

// 【補足】詳細を隠すのは情報漏えい（ファイルパス等）を防ぐセキュリティ上の配慮。
// routes/session.ts の invalidState() ヘルパーが理由をログに出してからこのエラーを生成する。
/**
 * Reset refused on stale, foreign, tampered, containment-failing, or
 * ambiguous ownership state. Non-destructive for what this request started:
 * the route rolls a partial transfer this request began back before this
 * reaches the caller, while the resume path's fail-closed branches — an
 * invalid marker, an inconsistent supersede link pair, an ambiguous marker
 * owner — leave the pre-existing interrupted state untouched for operator
 * repair. The message is deliberately generic — the specific reason goes to
 * the daemon log, never to the wire (no paths, no underlying I/O error text).
 *
 * 日本語
 * 古い（stale）、他者のもの（foreign）、改ざんされた（tampered）、包含チェックに失敗した、または
 * 曖昧な所有権状態のためにリセットを拒否した。このリクエストが始めたことに関しては非破壊的である:
 * このリクエストが始めた部分的な移譲は、このエラーが呼び出し元に届く前にルートがロールバックする。
 * 一方、再開（resume）経路のフェイルクローズ（fail-closed）分岐 — 不正なマーカー、整合しない
 * supersede リンクのペア、所有者が曖昧なマーカー — は、既存の中断状態を運用者の修復用にそのまま残す。
 * メッセージは意図的に汎用的にしている。具体的な理由はデーモンのログにのみ出し、
 * 通信路（レスポンス）には決して出さない（パスや下位 I/O エラーの文言を含めない）。
 */
export class WorktreeResetInvalidStateError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super(
      `Session ${sessionId}'s worktree ownership state is invalid; the reset made no destructive change`,
    );
    this.name = 'WorktreeResetInvalidStateError';
    this.sessionId = sessionId;
  }
}
