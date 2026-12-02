/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）における「ツール実行の許可（permission）」
// フローの型定義だけを置くファイル（実装は permissionMediator.ts）。
// 流れ: ACP 子プロセスのエージェントがツール実行前に許可を求める → ブリッジの
// BridgeClient.requestPermission（bridgeClient.ts）が PermissionMediator.request() を呼んで待つ →
// HTTP クライアント（TUI・Web UI・SDK 等）が `POST /session/:id/permission/:requestId` で投票 →
// respondToPermission 経由で vote() → ポリシーに従って解決したら結果をエージェントへ返す。
// 実装の生成箇所: session-control-plane.ts の `new MultiClientPermissionMediator(...)`。

/**
 * `PermissionMediator` — interface contract for daemon permission flow.
 * `MultiClientPermissionMediator` in `permissionMediator.ts` owns the
 * policy dispatch and pending/resolved permission state used by
 * `BridgeClient.requestPermission` plus the `respondToPermission` route
 * in `createHttpAcpBridge`.
 *
 * The four policy contracts are ordered from cheapest to strongest:
 *
 * - `first-responder` — first valid `POST /permission/:requestId`
 *   wins; later voters get `permission_already_resolved`. Today's
 *   default; preserves the live-collaboration UX.
 * - `designated` — only the `originatorClientId` that started the
 *   prompt may answer; other clients see `permission_forbidden`.
 *   Prompts with no originator fall back to first-responder. Use case:
 *   per-tenant SaaS where a UI surface must own its own approvals.
 * - `consensus` — N-of-M quorum across the session client IDs
 *   captured when the permission request is issued. Client identity is
 *   self-declared until pair-token authentication lands; intermediate
 *   `permission_partial_vote` events let UIs render progress. Use case:
 *   enterprise change review where two operators must agree.
 * - `local-only` — refuses any HTTP voter; the prompt blocks until
 *   a loopback client (the local TUI super-client) resolves it.
 *   Use case: workstations where remote control should never grant
 *   privilege escalation.
 *
 * See `permissionMediator.ts` for the implementation details.
 *
 * 日本語
 * `PermissionMediator` — デーモンの許可フローのインターフェース契約。`permissionMediator.ts` の
 * `MultiClientPermissionMediator` が、ポリシーの振り分けと、保留中/解決済みの許可状態を管理する。
 * これらは `BridgeClient.requestPermission` と、`createHttpAcpBridge` の `respondToPermission`
 * ルートから使われる。
 *
 * 4 つのポリシー契約は、最も軽いものから最も強いものの順に並んでいる:
 *
 * - `first-responder` — 最初の有効な `POST /permission/:requestId` が勝つ。後から投票した者は
 *   `permission_already_resolved` を受け取る。現在の既定値で、ライブ共同作業の UX を保つ。
 * - `designated` — プロンプトを開始した `originatorClientId` だけが回答できる。他のクライアントは
 *   `permission_forbidden` を受け取る。開始者のいないプロンプトは first-responder にフォールバック
 *   する。用途: 各 UI が自身の承認を所有しなければならない、テナント単位の SaaS。
 * - `consensus` — 許可要求の発行時に記録したセッションのクライアント ID 群にまたがる N-of-M の
 *   定足数（quorum）。ペアトークン認証が入るまではクライアントの身元は自己申告である。途中経過の
 *   `permission_partial_vote` イベントで UI は進捗を表示できる。用途: 2 人の運用者の合意が必要な
 *   企業の変更レビュー。
 * - `local-only` — HTTP 経由の投票者をすべて拒否する。ループバックのクライアント（ローカル TUI の
 *   スーパークライアント）が解決するまでプロンプトはブロックされる。用途: リモート操作で決して
 *   権限昇格を許してはならないワークステーション。
 *
 * 実装の詳細は `permissionMediator.ts` を参照。
 * 【補足】`createHttpAcpBridge` は現在 bridge.ts で `createAcpSessionBridge` の別名として
 * エクスポートされている。文字列リテラルのユニオン型は Java の enum に相当する使い方。
 */
export type PermissionPolicy =
  | 'first-responder'
  | 'designated'
  | 'consensus'
  | 'local-only';

/**
 * One pending permission tracked by a `PermissionMediator`.
 *
 * 日本語
 * `PermissionMediator` が追跡する、保留中の許可要求 1 件。
 * 【補足】全フィールドが `readonly`（Java の final フィールドに近いが、コンパイル時のみの制約）。
 */
export interface PermissionRequestRecord {
  /** ACP `RequestPermission` request id, unique per session. （ACP の `RequestPermission` 要求 ID。セッション内で一意） */
  readonly requestId: string;
  /** Session that the request belongs to. Permission scope is
   * always per-session — workspace-scoped permission is out of
   * scope for v1.
   * 日本語訳: この要求が属するセッション。許可のスコープは常にセッション単位 —
   * ワークスペース単位の許可は v1 の対象外。 */
  readonly sessionId: string;
  /** Admitted prompt that produced this permission request, when known. （この許可要求を生んだ、受け付け済みプロンプトの ID。判明している場合のみ） */
  readonly promptId?: string;
  /** ACP tool call that owns this permission for a detached workflow. （切り離された（detached）ワークフローで、この許可を所有する ACP ツール呼び出しの ID） */
  readonly workflowApprovalToolCallId?: string;
  /**
   * `originatorClientId` that triggered the underlying prompt.
   * `designated` policy votes are only accepted from this id;
   * `first-responder` ignores it for resolution but stamps it on
   * the outgoing `permission_request` event for audit.
   *
   * 日本語
   * 元のプロンプトを発生させた `originatorClientId`。`designated` ポリシーの投票はこの ID から
   * のものだけが受け付けられる。`first-responder` は解決には使わないが、監査のため送出する
   * `permission_request` イベントにこの値を刻む。
   */
  readonly originatorClientId: string | undefined;
  /**
   * Allowed option ids the agent declared. Voters who submit an
   * `optionId` outside this set get `invalid_permission_option`
   * rejection regardless of policy.
   *
   * 日本語
   * エージェントが宣言した、選択可能なオプション ID の集合。この集合外の `optionId` を送った
   * 投票者は、ポリシーに関係なく `invalid_permission_option` で拒否される。
   */
  readonly allowedOptionIds: ReadonlySet<string>;
  /**
   * Wallclock ms when the request was issued; the mediator decides
   * resolution timeouts relative to this.
   *
   * 日本語
   * 要求が発行された実時間（wallclock）のミリ秒。仲介者（mediator）はこれを基準に解決の
   * タイムアウトを決める。
   */
  readonly issuedAtMs: number;
}

/**
 * One vote landing on `POST /session/:sessionId/permission/:requestId`.
 *
 * 日本語
 * `POST /session/:sessionId/permission/:requestId` に届いた 1 票。
 */
export interface PermissionVote {
  readonly requestId: string;
  readonly sessionId: string;
  /**
   * Daemon-stamped (the daemon) — never client self-declared.
   * `local-only` rejects votes whose remote address is not
   * loopback regardless of `clientId`.
   *
   * 日本語
   * デーモンが刻印する（デーモン側で決める）値 — クライアントの自己申告ではない。
   * `local-only` は `clientId` に関係なく、リモートアドレスがループバックでない投票を拒否する。
   */
  readonly clientId: string | undefined;
  /** ACP option id the voter chose. Validated against
   * `allowedOptionIds` before the mediator sees it.
   * 日本語訳: 投票者が選んだ ACP オプション ID。仲介者に届く前に `allowedOptionIds` で検証済み。 */
  readonly optionId: string;
  /** Wallclock ms when the vote arrived. （投票が届いた実時間のミリ秒） */
  readonly receivedAtMs: number;
  /** True when the request originated on a loopback connection.
   * `local-only` requires this.
   * 日本語訳: 要求がループバック接続から来た場合に true。`local-only` はこれを必須とする。 */
  readonly fromLoopback: boolean;
  /** Opaque metadata forwarded from the voter's response body to
   * the resolution (e.g. AskUserQuestion answers).
   * 日本語訳: 投票者の応答本文から解決結果へそのまま転送される不透明なメタデータ
   * （例: AskUserQuestion の回答）。 */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * Outcome of a single vote attempt. The mediator returns this so
 * the route handler can shape the HTTP response (200 / 409 / 410)
 * and the audit emitter can log the trail.
 *
 * 日本語
 * 1 回の投票の試みの結果。ルートハンドラーが HTTP 応答（200 / 409 / 410）を組み立て、監査ログの
 * 出力側が経緯を記録できるよう、仲介者はこれを返す。
 * 【補足】`kind` フィールドで種類を区別する「判別可能なユニオン（discriminated union）」型。
 * `switch (outcome.kind)` で分岐すると、各 case 内でその種類固有のフィールドに型安全に
 * アクセスできる（Java の sealed interface + record に近い）。
 * - resolved: この票で解決した / recorded: 票は記録したがまだ定足数に達しない（残り votesNeeded）
 * - already_resolved: 既に解決済み / forbidden: ポリシー上この投票者は不可 / unknown_request: 該当なし
 */
export type PermissionVoteOutcome =
  | { readonly kind: 'resolved'; readonly resolvedOptionId: string }
  | { readonly kind: 'recorded'; readonly votesNeeded: number }
  | { readonly kind: 'already_resolved'; readonly resolvedOptionId: string }
  | {
      readonly kind: 'forbidden';
      /**
       * `designated_mismatch` fires for both:
       *   - `designated` policy: voter `clientId` is not the prompt
       *     `originatorClientId`.
       *   - `consensus` policy: voter `clientId` is undefined OR not
       *     in the issue-time `votersAtIssue` snapshot. Overloaded
       *     here to keep the contract closed; future versions may
       *     widen this union with a more specific reason if SDK
       *     consumers need to distinguish.
       *
       * `remote_not_allowed` fires under `local-only` policy when
       * `vote.fromLoopback === false`.
       *
       * 日本語
       * `designated_mismatch` は次の両方で発生する:
       *   - `designated` ポリシー: 投票者の `clientId` がプロンプトの `originatorClientId` でない。
       *   - `consensus` ポリシー: 投票者の `clientId` が undefined か、発行時の `votersAtIssue`
       *     スナップショットに含まれない。契約を閉じたままにするためここでは意味を兼用している。
       *     SDK 利用者が区別する必要があれば、将来のバージョンでより具体的な理由をこのユニオンに
       *     追加するかもしれない。
       *
       * `remote_not_allowed` は `local-only` ポリシーで `vote.fromLoopback === false` のときに
       * 発生する。
       */
      readonly reason: 'designated_mismatch' | 'remote_not_allowed';
    }
  | { readonly kind: 'unknown_request' };

/**
 * Final resolution shape. The implementation will produce one per request once
 * either a quorum is reached, the originator votes (designated), or
 * a timeout expires.
 *
 * 日本語
 * 最終的な解決結果の形。定足数に達したとき、開始者が投票したとき（designated）、またはタイム
 * アウトしたときのいずれかで、実装は要求ごとに 1 つこれを生成する。
 * 【補足】option = 選ばれたオプションでエージェントに回答、cancelled = キャンセル扱い
 * （理由: タイムアウト / セッション終了 / エージェント側のキャンセル）。
 */
export type PermissionResolution =
  | {
      readonly kind: 'option';
      readonly optionId: string;
      readonly metadata?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: 'cancelled';
      readonly reason: 'timeout' | 'session_closed' | 'agent_cancelled';
    };

/**
 * The contract `qwen serve`'s permission route layer talks to.
 * `MultiClientPermissionMediator` provides the implementation.
 *
 * 日本語
 * `qwen serve` の許可ルート層がやり取りする契約。実装は `MultiClientPermissionMediator` が提供する。
 */
export interface PermissionMediator {
  /** Active policy. May be reconfigured per session in future
   * versions, but the current version ships with daemon-wide policy only.
   * 日本語訳: 有効なポリシー。将来のバージョンではセッションごとに再設定できるかもしれないが、
   * 現バージョンはデーモン全体のポリシーのみ。 */
  readonly policy: PermissionPolicy;

  /**
   * Register a fresh permission request from the agent. The
   * mediator returns a Promise that resolves once a vote
   * resolves the request or it times out. The bridge awaits this
   * in `BridgeClient.requestPermission` and forwards the result
   * back to the agent over ACP.
   *
   * 日本語
   * エージェントからの新しい許可要求を登録する。仲介者は、投票で要求が解決するかタイムアウト
   * したときに解決される Promise を返す。ブリッジは `BridgeClient.requestPermission` でこれを
   * await し、結果を ACP 経由でエージェントへ返す。
   */
  request(
    record: PermissionRequestRecord,
    timeoutMs: number,
  ): Promise<PermissionResolution>;

  /**
   * Record an incoming vote. The mediator decides whether it
   * resolves, accumulates, or is rejected. The route handler
   * shapes the HTTP reply from the returned outcome.
   *
   * 日本語
   * 届いた投票を記録する。それで解決するか、票を蓄積するか、拒否するかは仲介者が決める。
   * ルートハンドラーは返された結果から HTTP 応答を組み立てる。
   * 【補足】request() と違い同期メソッド（Promise を返さない）。解決時は request() が返した
   * Promise の方が resolve される。
   */
  vote(vote: PermissionVote): PermissionVoteOutcome;

  /**
   * Drop any pending state for the session — called when the
   * session is closed or evicted. Pending requests resolve as
   * `{ kind: 'cancelled', reason: 'session_closed' }`.
   *
   * 日本語
   * セッションの保留中の状態をすべて破棄する — セッションが閉じられたり追い出されたりしたときに
   * 呼ばれる。保留中の要求は `{ kind: 'cancelled', reason: 'session_closed' }` として解決される。
   */
  forgetSession(sessionId: string): void;

  /**
   * Cancel the pending requests belonging to one prompt within the
   * session — called when an automatic background turn ends while its
   * approval is still outstanding, so the orphaned request resolves as
   * `{ kind: 'cancelled', reason: 'agent_cancelled' }` instead of pending
   * for the life of the session. Requests attributed to any other prompt
   * (a live user prompt sharing the session) are left alone, and so are
   * detached workflow approvals, which have their own owner.
   *
   * 日本語
   * セッション内の 1 つのプロンプトに属する保留中の要求をキャンセルする — 自動のバックグラウンド
   * ターンが承認待ちのまま終了したときに呼ばれ、取り残された要求がセッションの寿命の間ずっと
   * 保留されるのではなく `{ kind: 'cancelled', reason: 'agent_cancelled' }` として解決されるように
   * する。他のプロンプト（セッションを共有するライブのユーザープロンプト）に属する要求には触れず、
   * 独自の所有者を持つ切り離されたワークフローの承認にも触れない。
   */
  cancelForPrompt(sessionId: string, promptId: string): void;

  /**
   * Cancel every pending request of the session except detached workflow
   * approvals — called when a turn is cancelled. MCP App call approvals,
   * which carry their app call id rather than the turn's, end with it.
   *
   * 日本語
   * 切り離されたワークフローの承認を除き、セッションの保留中の要求をすべてキャンセルする —
   * ターンがキャンセルされたときに呼ばれる。MCP App 呼び出しの承認は、ターンの ID ではなく
   * アプリ呼び出しの ID を持っているが、ターンと一緒に終了する。
   */
  cancelForTurnCancel(sessionId: string): void;

  /** Withdraw the detached workflow's approval when its tool call ends. （切り離されたワークフローのツール呼び出しが終わったときに、その承認要求を取り下げる） */
  cancelWorkflowApproval(sessionId: string, toolCallId: string): void;
}
