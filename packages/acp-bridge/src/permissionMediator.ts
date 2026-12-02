/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `MultiClientPermissionMediator` — implementation of the
 * `PermissionMediator` contract from `./permission.ts`.
 *
 * Owns ALL pending and resolved permission state for the bridge.
 * `httpAcpBridge.ts` no longer keeps `pendingPermissions: Map` or
 * `resolvedPermissions: LRU` — those are inside this class.
 *
 * Strategy dispatch: a single class with `switch (entry.policy)` inside
 * `vote()`. Per-policy logic stays small (5–15 lines each); strategy
 * sub-classes would be more boilerplate than substance.
 *
 *
 *
 * 日本語
 * `MultiClientPermissionMediator` — `./permission.ts` の `PermissionMediator` 契約の実装。
 *
 * ブリッジの保留中・解決済みの許可状態を「すべて」所有する。`httpAcpBridge.ts` はもう
 * `pendingPermissions: Map` や `resolvedPermissions: LRU` を持たない — それらはこのクラスの中にある。
 *
 * 戦略の振り分け: `vote()` の中の `switch (entry.policy)` を持つ単一クラスで行う。ポリシーごとの
 * ロジックは小さい（それぞれ 5〜15 行）ので、戦略（Strategy パターン）のサブクラスにすると
 * 中身より定型コードの方が多くなってしまう。
 *
 * 【補足】このファイルの役割と関係:
 * - 生成: session-control-plane.ts が `new MultiClientPermissionMediator(policy, deps)` を
 *   ブリッジごとに 1 つ作る。deps.emit はセッションの EventBus への publish、deps.audit は
 *   packages/cli/src/serve/permission-audit.ts の監査リング（無ければ no-op）。
 * - request(): bridgeClient.ts の requestPermission（ACP 子プロセスからの許可要求）が呼んで await する。
 * - vote(): HTTP の許可応答ルート（session-control-plane.ts の respondToPermission 系）が呼ぶ。
 * - 送出する SSE イベント: permission_partial_vote / permission_forbidden / permission_resolved /
 *   permission_already_resolved（permission_request 自体はブリッジ側が publish する）。
 * 【補足】`httpAcpBridge.ts` は現存しないファイル名で、処理は bridge.ts / session-control-plane.ts /
 * bridgeClient.ts などに分割されている。
 */

// 【補足】`import { type X }` は型だけの import（実行時には消える）。
import {
  type PermissionMediator,
  type PermissionPolicy,
  type PermissionRequestRecord,
  type PermissionResolution,
  type PermissionVote,
  type PermissionVoteOutcome,
} from './permission.js';
import { type BridgeEvent } from './eventBus.js';
import {
  CancelSentinelCollisionError,
  InvalidPermissionOptionError,
} from './bridgeErrors.js';

/**
 * Sentinel `optionId` value the bridge maps voter `{outcome:'cancelled'}`
 * to before calling `mediator.vote`. The mediator recognizes this and
 * resolves the pending as `{kind:'cancelled', reason:'agent_cancelled'}`
 * regardless of the active policy.
 *
 * **Bridge-side precondition**: callers MUST NOT forward an incoming
 * `vote.optionId === CANCEL_VOTE_SENTINEL` from a wire client — the
 * mediator treats the sentinel as cancel intent without consulting the
 * `allowedOptionIds` set, so wire-originated sentinel votes would
 * silently flip a real approval into a cancel. The bridge constructs
 * the sentinel only from a `{outcome:'cancelled'}` ACP body that
 * carries no `optionId` of its own.
 *
 * **Cross-policy escape hatch (intentional)**: cancel routes BEFORE
 * policy dispatch. A non-loopback voter under `local-only` and a
 * not-in-voter-set client under `consensus` can both still resolve the
 * pending as cancelled by posting `{outcome:'cancelled'}`. This is
 * deliberate — voter-cancel is the agent-side abort path; if the
 * threat model required policy-gated cancel, that would be a future
 * contract change. Documented here so a future maintainer doesn't
 * "fix" the bypass.
 *
 * **Collision defense**: `mediator.request` rejects records whose
 * `allowedOptionIds` contains the sentinel by throwing
 * `CancelSentinelCollisionError` so an agent legitimately publishing
 * `'__cancelled__'` as an option label can't masquerade as cancel.
 *
 * 日本語
 * 投票者からの `{outcome:'cancelled'}` を、ブリッジが `mediator.vote` を呼ぶ前に対応付ける番兵
 * （sentinel）の `optionId` 値。仲介者はこれを認識し、有効なポリシーに関係なく保留中の要求を
 * `{kind:'cancelled', reason:'agent_cancelled'}` として解決する。
 *
 * **ブリッジ側の前提条件**: 呼び出し側は、通信路上のクライアントから届いた
 * `vote.optionId === CANCEL_VOTE_SENTINEL` をそのまま転送してはならない — 仲介者は番兵を
 * `allowedOptionIds` 集合を確認せずにキャンセルの意図として扱うので、通信路由来の番兵の投票は
 * 本物の承認を黙ってキャンセルにすり替えてしまう。ブリッジは、自前の `optionId` を持たない
 * `{outcome:'cancelled'}` という ACP 本文からのみ番兵を組み立てる。
 *
 * **ポリシー横断の抜け道（意図的）**: キャンセルはポリシーの振り分け「より前に」処理される。
 * `local-only` 下の非ループバックの投票者も、`consensus` 下の投票者集合に含まれないクライアントも、
 * `{outcome:'cancelled'}` を送れば保留中の要求をキャンセルとして解決できる。これは意図的である —
 * 投票者によるキャンセルはエージェント側の中断経路であり、脅威モデルがポリシーで制限された
 * キャンセルを必要とするなら、それは将来の契約変更になる。将来の保守担当者がこの迂回を「修正」
 * しないよう、ここに記録しておく。
 *
 * **衝突への防御**: `mediator.request` は、`allowedOptionIds` に番兵を含むレコードを
 * `CancelSentinelCollisionError` を投げて拒否する。これにより、正当に `'__cancelled__'` という
 * オプション名を公開したエージェントがキャンセルになりすますことはできない。
 */
export const CANCEL_VOTE_SENTINEL = '__cancelled__' as const;

/**
 * Bounded FIFO size for the `resolved` map (duplicate-vote dedup +
 * `permission_already_resolved` source).
 * The eviction in `rememberResolved` uses
 * `resolvedOrder.shift()` (drop oldest), not LRU; mirrors the FIFO
 * `PermissionAuditRing` correction. Mirrors the
 * `MAX_RESOLVED_PERMISSION_RECORDS` constant from the previous inline
 * implementation in `httpAcpBridge.ts` (512 entries). Stores only
 * requestId / sessionId / outcome, so 512 records stays well under
 * 100 KB across normal UI reconnect/race windows.
 *
 * 日本語
 * `resolved` マップ（重複投票の排除 + `permission_already_resolved` の情報源）の、上限付き FIFO の
 * サイズ。`rememberResolved` での追い出しは `resolvedOrder.shift()`（最古を捨てる）であって LRU
 * ではない。FIFO の `PermissionAuditRing` の訂正に合わせている。`httpAcpBridge.ts` にあった以前の
 * インライン実装の `MAX_RESOLVED_PERMISSION_RECORDS` 定数（512 件）と同じ値。requestId / sessionId /
 * 結果しか保存しないので、通常の UI の再接続や競合の時間幅では 512 件でも 100 KB を十分に下回る。
 */
const MAX_RESOLVED_PERMISSION_RECORDS = 512;

/**
 * Structured "why did this resolve like that?" record attached to
 * audit `permission.resolved` events. Borrowed from claude-code's
 * `PermissionDecisionReason`.
 *
 * **Wire-vs-audit overload note**: `'agent-cancelled'` and
 * `'voter-cancelled'` both project to the same wire shape
 * (`PermissionResolution { kind:'cancelled', reason:'agent_cancelled' }`)
 * because the ACP protocol doesn't distinguish them. The discrimination
 * lives only in the audit log — useful for forensics, invisible on the
 * bus. Deliberately preserves this overload to avoid breaking the
 * frozen `permission.ts` contract.
 *
 * `resolverClientId: string | undefined` on `'first-responder'`,
 * `'local-only-loopback'`, and `'voter-cancelled'` is undefined when
 * the resolving voter connected over loopback without a registered
 * `X-Qwen-Client-Id` header — a legitimate path for the local TUI
 * default flow. The field is required-but-nullable rather than
 * optional to force callers to think about the loopback case.
 *
 * 日本語
 * 監査の `permission.resolved` イベントに付ける、構造化された「なぜこのように解決したか」の記録。
 * claude-code の `PermissionDecisionReason` から借用した。
 *
 * **通信路と監査での意味の兼用に関する注意**: `'agent-cancelled'` と `'voter-cancelled'` は、
 * ACP プロトコルが両者を区別しないので、どちらも同じ通信路上の形
 * （`PermissionResolution { kind:'cancelled', reason:'agent_cancelled' }`）に投影される。区別は
 * 監査ログの中にだけ存在する — フォレンジック（事後調査）には有用だが、バス上では見えない。
 * 凍結済みの `permission.ts` の契約を壊さないよう、意図的にこの兼用を維持している。
 *
 * `'first-responder'`、`'local-only-loopback'`、`'voter-cancelled'` の
 * `resolverClientId: string | undefined` は、解決した投票者が `X-Qwen-Client-Id` ヘッダーを登録
 * せずにループバックで接続した場合に undefined になる — ローカル TUI の既定のフローでは正当な経路。
 * 呼び出し側にループバックのケースを考えさせるため、このフィールドは省略可能（optional）ではなく
 * 必須だが undefined を許す形にしている。
 * 【補足】`type` で種類を判別するユニオン型（discriminated union）。
 */
export type PermissionDecisionReason =
  | {
      readonly type: 'first-responder';
      readonly resolverClientId: string | undefined;
    }
  | {
      readonly type: 'designated-originator';
      readonly originatorClientId: string;
    }
  | {
      readonly type: 'consensus-quorum';
      readonly resolvedOptionId: string;
      readonly quorum: number;
      readonly tally: number;
    }
  | {
      readonly type: 'local-only-loopback';
      readonly resolverClientId: string | undefined;
    }
  | {
      readonly type: 'timeout';
      readonly issuedAtMs: number;
      readonly timeoutMs: number;
      /** `deps.now()` at timer fire — distinct from `issuedAtMs +
       *  timeoutMs` under load (timer queue scheduling delay).
       *  日本語訳: タイマー発火時の `deps.now()`。負荷時は（タイマーキューのスケジューリング遅延に
       *  より）`issuedAtMs + timeoutMs` とは異なる値になる。 */
      readonly firedAtMs: number;
    }
  | { readonly type: 'session-closed' }
  /** Agent cancelled the underlying prompt before any voter resolved
   *  the permission. Wire shape collides with `'voter-cancelled'`.
   *  日本語訳: どの投票者も許可を解決する前に、エージェントが元のプロンプトをキャンセルした。
   *  通信路上の形は `'voter-cancelled'` と衝突する。 */
  | { readonly type: 'agent-cancelled' }
  /** A voter posted `{outcome:'cancelled'}`. Wire shape collides with
   *  `'agent-cancelled'`.
   *  日本語訳: 投票者が `{outcome:'cancelled'}` を送った。通信路上の形は `'agent-cancelled'` と衝突する。 */
  | {
      readonly type: 'voter-cancelled';
      readonly resolverClientId: string | undefined;
    };

/**
 * Audit sink the mediator writes to. Implementation lives in
 * `packages/cli/src/serve/permission-audit.ts` and writes into an
 * in-memory bounded ring on the bridge — NOT onto the SSE bus
 * (audit records and SSE wire events are intentionally separate
 * channels by design).
 *
 * The mediator depends only on this interface, so unit tests can
 * substitute a no-op or a recording stub without dragging the host
 * package's audit ring in.
 *
 * 日本語
 * 仲介者が書き込む監査の出力先（sink）。実装は `packages/cli/src/serve/permission-audit.ts` にあり、
 * ブリッジ上のメモリ内の上限付きリングに書き込む — SSE バスには「書き込まない」（監査記録と SSE の
 * 通信イベントは、設計上意図的に別のチャネルである）。
 *
 * 仲介者はこのインターフェースにだけ依存するので、単体テストではホストパッケージの監査リングを
 * 引き込まずに、何もしない実装や記録用のスタブに差し替えられる。
 * 【補足】各メソッドは要求・投票・拒否・解決・タイムアウトの各時点で呼ばれる（Java のリスナー
 * インターフェースに相当）。
 */
export interface PermissionAuditPublisher {
  recordRequested(
    record: PermissionRequestRecord,
    policy: PermissionPolicy,
    votersAtIssue: ReadonlySet<string>,
  ): void;
  recordVoted(
    record: PermissionRequestRecord,
    vote: PermissionVote,
    outcome: PermissionVoteOutcome,
  ): void;
  recordForbidden(
    record: PermissionRequestRecord,
    vote: PermissionVote,
    reason: 'designated_mismatch' | 'remote_not_allowed',
  ): void;
  recordResolved(
    record: PermissionRequestRecord,
    resolution: PermissionResolution,
    decisionReason: PermissionDecisionReason,
  ): void;
  recordTimeout(record: PermissionRequestRecord): void;
}

/**
 * Best-effort string-form of an unknown error value for breadcrumb
 * lines written to `process.stderr`. Avoids the failure modes of
 * blindly calling `String(err)` on a Symbol or `JSON.stringify` on
 * a circular object. Whole body is try/catch'd: a pathological
 * `Error` subclass with throwing `.name` / `.message` accessors
 * (e.g. `Proxy`-wrapped errors, getter-overriding subclasses) MUST
 * NOT escape from `safeAudit` / `safeEmit` and break the
 * never-blocks-Promise-settle invariant.
 *
 * 日本語
 * `process.stderr` に書く痕跡（breadcrumb）行のための、未知のエラー値のベストエフォートな文字列化。
 * Symbol に対して無造作に `String(err)` を呼んだり、循環オブジェクトに `JSON.stringify` を呼んだり
 * したときの失敗を避ける。本体全体を try/catch で囲んでいる: `.name` / `.message` のアクセサーが
 * 例外を投げる異常な `Error` サブクラス（例: `Proxy` で包んだエラー、getter を上書きしたサブクラス）が
 * `safeAudit` / `safeEmit` から漏れて、「Promise の確定を決して妨げない」という不変条件を
 * 壊してはならない。
 */
function stringifyError(err: unknown): string {
  try {
    if (err instanceof Error) return `${err.name}: ${err.message}`;
    return String(err);
  } catch {
    return '[unstringifiable error]';
  }
}

/**
 * No-op `PermissionAuditPublisher` used as the bridge's default when
 * the host omits `BridgeOptions.permissionAudit`. Production
 * `qwen serve` provides a ring-backed publisher; embedded callers and
 * unit tests that don't care about audit can let the bridge fall back
 * here. Single canonical fallback prevents stub-vs-prod divergence
 * (single canonical fallback).
 *
 * 日本語
 * ホストが `BridgeOptions.permissionAudit` を省略したときに、ブリッジの既定として使う何もしない
 * `PermissionAuditPublisher`。本番の `qwen serve` はリングで裏打ちされた publisher を渡す。監査を
 * 気にしない組み込み利用者や単体テストは、ブリッジにここへフォールバックさせてよい。正規の
 * フォールバックを 1 つにすることで、スタブと本番の食い違いを防ぐ。
 */
export function createNoOpPermissionAuditPublisher(): PermissionAuditPublisher {
  return {
    recordRequested() {},
    recordVoted() {},
    recordForbidden() {},
    recordResolved() {},
    recordTimeout() {},
  };
}

/**
 * Dependency hooks the mediator needs from its host (the bridge).
 * Plumbed through `MultiClientPermissionMediator`'s constructor; tests
 * pass a stub.
 *
 * 日本語
 * 仲介者がホスト（ブリッジ）から必要とする依存フック。`MultiClientPermissionMediator` の
 * コンストラクターで渡す。テストではスタブを渡す。
 * 【補足】依存性注入（DI）のための引数オブジェクト。Spring の DI コンテナではなく、手で渡す方式。
 */
export interface MediatorDeps {
  /**
   * Best-effort fan-out of a wire event onto the per-session SSE bus.
   * The mediator passes `sessionId` explicitly so the bridge can route
   * to `byId.get(sessionId)?.events.publish(event)` without reverse-
   * lookup. If the entry is gone (session torn down between issue and
   * emit), the bridge silently drops; the audit record still lands.
   *
   * 日本語
   * 通信イベントを、セッションごとの SSE バスへベストエフォートで配る。仲介者は `sessionId` を明示的
   * に渡すので、ブリッジは逆引きせずに `byId.get(sessionId)?.events.publish(event)` へ振り分けられる。
   * エントリーが既に無い（発行から送出までの間にセッションが解体された）場合、ブリッジは黙って
   * 捨てる。監査記録はそれでも残る。
   */
  emit: (sessionId: string, event: Omit<BridgeEvent, 'id' | 'v'>) => void;
  /** Audit ring writer. （監査リングへの書き込み役） */
  audit: PermissionAuditPublisher;
  /**
   * Optional fixed quorum for `consensus`. When set, capped to
   * `M = votersAtIssue.size` to prevent unreachable quorum. When
   * unset, mediator computes `floor(M/2) + 1`.
   *
   * 日本語
   * `consensus` 用の固定の定足数（任意）。設定された場合、到達不能な定足数を防ぐため
   * `M = votersAtIssue.size` を上限に切り詰める。未設定なら仲介者が `floor(M/2) + 1`（過半数）を計算する。
   */
  consensusQuorum?: number;
  /** Wallclock supplier — injectable for deterministic tests. Used by
   *  the timeout decision-reason `firedAtMs` field.
   *  日本語訳: 実時間の供給関数 — 決定的なテストのために差し替え可能。タイムアウトの決定理由の
   *  `firedAtMs` フィールドで使う。 */
  now: () => number;
  /**
   * Snapshot of registered voter `clientId`s for the session at the
   * moment of `request()`. The mediator captures this into
   * `MediatorPending.votersAtIssue`; consensus rejects votes from
   * `clientId`s not in the snapshot.
   *
   * Implementation: `(sid) => new Set(byId.get(sid)?.clientIds.keys() ?? [])`.
   * Refcount is intentionally NOT exposed.
   *
   * **MUST return synchronously**. `mediator.request()` calls this
   * inside the Promise executor with no `await`, per the N1
   * race-prevention invariant. An async implementation (returning
   * `Promise<ReadonlySet<string>>`) would defer the pending registration
   * past the bridge's `publish → register → await` sequencing point and
   * silently break a `forgetSession` racing with the issue path.
   *
   * **Forward-compat trap**: when the session was torn down between
   * the bridge's `publish` and the mediator's `request` (extremely
   * narrow race), the implementation should return an empty Set
   * rather than throw. The `first-responder` policy ignores the
   * snapshot, so an empty set is harmless.
   * Under `consensus` policy, an empty `votersAtIssue` means EVERY vote on
   * the request gets rejected for "not in voter set" — the request
   * can only resolve via voter cancellation, `forgetSession` cleanup, or an
   * enabled `permissionTimeoutMs`.
   * The bridge's torn-down-session race is short enough that this is
   * acceptable; document if a longer-window source of empty-voter
   * snapshots emerges.
   *
   * **Late-joiner timing window** (voter snapshot timing).
   * The bridge sequence is `entry.events.publish(...)` →
   * (synchronous) → `await mediator.request(record, ...)`. The
   * publish is synchronous (`EventBus.publish` returns after fanning
   * to in-memory subscriber queues, no event-loop yield) and the
   * mediator's Promise executor is also synchronous through this
   * call (synchronous-register invariant), so a NEW HTTP client cannot register its
   * `clientId` on `entry.clientIds` between publish and snapshot.
   * However, an SSE subscriber that connected BEFORE the publish but
   * has NOT yet hit any session route (no `X-Qwen-Client-Id` known
   * to the bridge) will not appear in the snapshot — `consensus`
   * silently rejects its later vote as `forbidden`. UIs that surface
   * the active voter set (eligible-voters chip) should treat
   * `permission_request` as the authoritative cutoff, not subsequent
   * client-identity registrations. This version does not surface
   * `votersAtIssue` to the wire; future PRs that add an
   * `eligibleVoters[]` field on `permission_request.data` should
   * source it from the same snapshot to keep client-side and
   * server-side membership decisions aligned.
   *
   * 日本語
   * `request()` の時点で、そのセッションに登録されている投票者の `clientId` のスナップショット。
   * 仲介者はこれを `MediatorPending.votersAtIssue` に取り込み、consensus はスナップショットに無い
   * `clientId` からの投票を拒否する。
   *
   * 実装: `(sid) => new Set(byId.get(sid)?.clientIds.keys() ?? [])`。参照カウントは意図的に
   * 公開しない。
   *
   * **同期的に返さなければならない**。`mediator.request()` は、N1 の競合防止の不変条件に従って、
   * Promise の executor の中で `await` なしにこれを呼ぶ。非同期の実装（`Promise<ReadonlySet<string>>`
   * を返す）だと、保留の登録がブリッジの `publish → register → await` という順序の基準点より後に
   * ずれ、発行経路と競合する `forgetSession` を黙って壊してしまう。
   *
   * **前方互換性の罠**: ブリッジの `publish` と仲介者の `request` の間にセッションが解体された場合
   * （きわめて狭い競合）、実装は例外を投げずに空の Set を返すべきである。`first-responder` ポリシーは
   * スナップショットを無視するので、空集合は無害である。`consensus` ポリシーでは、空の
   * `votersAtIssue` はその要求へのすべての投票が「投票者集合に無い」として拒否されることを意味する —
   * 要求は、投票者によるキャンセル、`forgetSession` による後始末、または有効化された
   * `permissionTimeoutMs` でしか解決できない。ブリッジの解体中セッションの競合は十分に短いので
   * これは許容できる。空の投票者スナップショットがもっと長い時間幅で発生する原因が現れたら記録すること。
   *
   * **後から参加した者のタイミングの隙間**（投票者スナップショットのタイミング）。
   * ブリッジの手順は `entry.events.publish(...)` →（同期的に）→ `await mediator.request(record, ...)`
   * である。publish は同期的（`EventBus.publish` はメモリ内の購読者キューへ配った後に戻り、イベント
   * ループに制御を譲らない）であり、仲介者の Promise executor もこの呼び出しを通して同期的
   * （同期登録の不変条件）なので、publish とスナップショットの間に「新しい」HTTP クライアントが
   * `entry.clientIds` に `clientId` を登録することはできない。ただし、publish より「前に」接続したが
   * まだどのセッションルートにもアクセスしていない（ブリッジが `X-Qwen-Client-Id` を知らない）SSE
   * 購読者はスナップショットに含まれない — `consensus` はその後の投票を黙って `forbidden` として拒否
   * する。有効な投票者集合を表示する UI（投票資格者のチップ表示）は、その後のクライアント身元の登録
   * ではなく `permission_request` を正式な締め切りとして扱うべきである。このバージョンは
   * `votersAtIssue` を通信路に出さない。将来 `permission_request.data` に `eligibleVoters[]` フィールドを
   * 追加する PR は、クライアント側とサーバー側のメンバー判定を一致させるため、同じスナップショットから
   * 値を取るべきである。
   */
  votersForSession: (sessionId: string) => ReadonlySet<string>;
}

/**
 * Pending permission record owned by the mediator. Uniform shape across
 * all four policies — `tallies` and `votersAtIssue` are present even
 * for non-consensus (empty in that case) so we don't need a discriminated
 * union over `policy`. Memory cost is two empty containers per pending
 * (~120 bytes), negligible against the per-session pending cap of 64.
 *
 * 日本語
 * 仲介者が所有する保留中の許可レコード。4 つのポリシーすべてで形を統一している — `tallies` と
 * `votersAtIssue` は consensus 以外でも（空の状態で）存在するので、`policy` で判別するユニオン型に
 * する必要がない。メモリコストは保留 1 件あたり空のコンテナ 2 つ（約 120 バイト）で、セッション
 * ごとの保留上限 64 件に比べれば無視できる。
 */
interface MediatorPending {
  readonly requestId: string;
  readonly sessionId: string;
  readonly promptId: string | undefined;
  readonly workflowApprovalToolCallId: string | undefined;
  /** Captured at request issue time so live-reload of the daemon
   * policy doesn't change the rules under in-flight requests.
   * 日本語訳: 要求の発行時に取り込む。デーモンのポリシーを稼働中に再読み込みしても、処理中の要求の
   * ルールが変わらないようにするため。 */
  readonly policy: PermissionPolicy;
  readonly originatorClientId: string | undefined;
  readonly allowedOptionIds: ReadonlySet<string>;
  readonly issuedAtMs: number;
  readonly timeoutMs: number;
  /** Settles the Promise returned by `request()`. （`request()` が返した Promise を確定させる関数） */
  readonly resolve: (resolution: PermissionResolution) => void;
  /** Per-option vote sets for `consensus`; empty for other policies. （`consensus` 用の、オプションごとの投票者集合。他のポリシーでは空） */
  readonly tallies: Map<string /*optionId*/, Set<string /*clientId*/>>;
  /** Snapshot of eligible voters for `consensus`; empty for others. （`consensus` 用の投票資格者のスナップショット。他では空） */
  readonly votersAtIssue: ReadonlySet<string>;
  /** Mediator-internal — do not read or write from outside the class. （仲介者の内部用 — クラス外から読み書きしないこと。タイムアウトのタイマー） */
  timer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Set to `true` once the
   * `consensusQuorum` override cap has emitted its stderr
   * breadcrumb for this pending so we don't repeat the line every
   * time `consensusQuorumFor` is called within the same request.
   *
   * 日本語
   * この保留について、`consensusQuorum` の上書き値の切り詰めが stderr に痕跡を出したら `true` に
   * する。同じ要求の中で `consensusQuorumFor` が呼ばれるたびにその行を繰り返さないようにするため。
   */
  consensusQuorumCapNoted: boolean;
}

// 【補足】解決済み要求の記録（resolved マップに最大 512 件保持）。遅れて届いた投票に
// `permission_already_resolved` を返すために使う。
interface PermissionResolutionRecord {
  readonly requestId: string;
  readonly sessionId: string;
  readonly promptId: string | undefined;
  readonly resolution: PermissionResolution;
  /** Voter's clientId (or undefined for timeout / session-closed paths)
   *  — replayed onto `permission_already_resolved` so late SSE
   *  subscribers see the same `originatorClientId` the original
   *  `permission_resolved` carried (wire compat).
   *  日本語訳: 投票者の clientId（タイムアウト / セッション終了の経路では undefined）—
   *  `permission_already_resolved` に再現され、遅れて購読した SSE クライアントにも、元の
   *  `permission_resolved` が持っていたのと同じ `originatorClientId` が見えるようにする（通信互換性）。 */
  readonly resolverClientId: string | undefined;
}

/**
 * Multi-client permission coordination implementation.
 *
 * Lifecycle:
 *   - `request(record, timeoutMs)` synchronously registers a pending
 *     entry inside the returned Promise's executor (no `await` before
 *     register — see synchronous-register invariant) and arms the timeout.
 *   - `vote(vote)` dispatches by `entry.policy` and either resolves,
 *     records, rejects, or reports unknown.
 *   - `forgetSession(sessionId)` cancels every pending matching the
 *     session as `{kind:'cancelled', reason:'session_closed'}`.
 *
 * State is mediator-owned: `pending: Map<requestId, MediatorPending>`
 * and `resolved: BoundedMap<requestId, PermissionResolutionRecord>`.
 * Outside callers (the bridge) keep ONLY `entry.pendingPermissionIds`
 * for the per-session cap check; the mediator is the source of truth.
 *
 * 日本語
 * 複数クライアントでの許可調整の実装。
 *
 * ライフサイクル:
 *   - `request(record, timeoutMs)` は、返す Promise の executor の中で保留エントリーを同期的に登録し
 *     （登録前に `await` しない — 同期登録の不変条件を参照）、タイムアウトを設定する。
 *   - `vote(vote)` は `entry.policy` で振り分け、解決・記録・拒否・不明の報告のいずれかを行う。
 *   - `forgetSession(sessionId)` は、そのセッションに該当するすべての保留を
 *     `{kind:'cancelled', reason:'session_closed'}` としてキャンセルする。
 *
 * 状態は仲介者が所有する: `pending: Map<requestId, MediatorPending>` と
 * `resolved: BoundedMap<requestId, PermissionResolutionRecord>`。外部の呼び出し元（ブリッジ）は
 * セッションごとの上限チェックのために `entry.pendingPermissionIds` だけを持つ。仲介者が
 * 信頼できる唯一の情報源（source of truth）である。
 * 【補足】`resolved` は実装上は普通の Map と、挿入順を記録する配列 `resolvedOrder` の組で
 * 上限付き FIFO を実現している（BoundedMap という型は無い）。
 */
export class MultiClientPermissionMediator implements PermissionMediator {
  readonly policy: PermissionPolicy;

  private readonly deps: MediatorDeps;
  private readonly pending = new Map<string, MediatorPending>();
  private readonly resolved = new Map<string, PermissionResolutionRecord>();
  private readonly resolvedOrder: string[] = [];
  /**
   * Dedup flag for the
   * unanimity-required stderr breadcrumb. Without this, every
   * permission request on a 2-client consensus session would emit
   * an identical line (the unanimity condition is the NORMAL
   * operating mode for M=2, not a rare edge); a busy session with
   * many tool calls would produce dozens of duplicate stderr lines
   * within seconds. One emit per mediator (= per bridge/runtime lifetime
   * since each bridge constructs one) is enough to make the
   * configuration visible without spam.
   *
   * 日本語
   * 「全会一致が必要」という stderr の痕跡の重複排除フラグ。これが無いと、2 クライアントの consensus
   * セッションでは許可要求のたびに同じ行が出てしまう（全会一致の条件は M=2 では稀な端のケースでは
   * なく通常の動作）。ツール呼び出しの多い忙しいセッションでは、数秒で何十行もの重複が stderr に
   * 出る。仲介者ごとに 1 回（各ブリッジが 1 つ作るので、ブリッジ/ランタイムの寿命ごとに 1 回）出せば、
   * 大量出力なしに設定を可視化するには十分である。
   */
  private unanimityBreadcrumbEmitted = false;

  constructor(policy: PermissionPolicy, deps: MediatorDeps) {
    this.policy = policy;
    this.deps = deps;
  }

  /**
   * Register a fresh permission request from the agent.
   *
   * **Promise contract — once the Promise is returned, it never
   * rejects.** All runtime failure modes (timeout, session closure,
   * voter cancel, emit/audit publisher exceptions) are encoded as
   * `PermissionResolution { kind:'cancelled', reason:... }`.
   * Consumers can `await` the returned Promise and forward the
   * result without a `.catch()` block.
   *
   * **Synchronous-throw exception**:
   * when the agent's `allowedOptionIds` contains the
   * cancel-vote sentinel string, this method throws
   * `CancelSentinelCollisionError` synchronously BEFORE constructing
   * the Promise. The synchronous shape is intentional — a
   * never-settling Promise alongside a thrown error would be worse
   * than a clean fail-fast — but callers must wrap this method
   * itself in `try/catch` (or call it from an `async` function so
   * the throw bubbles via the function's own Promise machinery).
   * `bridgeClient.ts` currently has its own pre-check at the bridge
   * layer; embedded callers must do the same. See `@throws` below.
   *
   * **Synchronous-register invariant**: pending entry, audit
   * record, and timer setup all happen inside the Promise executor
   * without `await`. The bridge's `publish → mediator.request → await`
   * sequence relies on this — a `forgetSession` between publish and
   * await would otherwise miss the new pending and leak it until
   * timeout.
   *
   * @throws `CancelSentinelCollisionError` SYNCHRONOUSLY (not as a
   *   Promise rejection) if `record.allowedOptionIds` contains the
   *   cancel-vote sentinel string. This is a contract violation
   *   between agent and daemon and fails loudly at issue time
   *   rather than silently miscounting votes downstream. Callers
   *   inside an `async` function get the thrown error through the
   *   function's own Promise; synchronous callers must use
   *   `try/catch`.
   *
   * 日本語
   * エージェントからの新しい許可要求を登録する。
   *
   * **Promise の契約 — 一度返した Promise は決して reject しない。** 実行時のあらゆる失敗
   * （タイムアウト、セッション終了、投票者のキャンセル、emit/audit の publisher の例外）は
   * `PermissionResolution { kind:'cancelled', reason:... }` として表現される。利用者は返された
   * Promise を `await` し、`.catch()` ブロックなしで結果を転送できる。
   *
   * **同期的な例外という例外**: エージェントの `allowedOptionIds` にキャンセル投票の番兵文字列が
   * 含まれる場合、このメソッドは Promise を作る「前に」`CancelSentinelCollisionError` を同期的に
   * 投げる。同期的な形は意図的である — 決して確定しない Promise と投げられたエラーが並存するより、
   * きれいに即座に失敗する方がよい — が、呼び出し側はこのメソッド自体を `try/catch` で囲む（または
   * `async` 関数から呼び、例外がその関数自身の Promise の仕組みで伝わるようにする）必要がある。
   * `bridgeClient.ts` は現在ブリッジ層で独自の事前チェックを持っている。組み込み利用者も同様に
   * すること。下の `@throws` を参照。
   *
   * **同期登録の不変条件**: 保留エントリー、監査記録、タイマー設定はすべて Promise の executor の中で
   * `await` なしに行う。ブリッジの `publish → mediator.request → await` という手順はこれに依存して
   * いる — さもないと publish と await の間の `forgetSession` が新しい保留を見落とし、タイムアウト
   * までリークさせてしまう。
   *
   * （@throws の訳）レコードの `allowedOptionIds` にキャンセル投票の番兵文字列が含まれる場合、
   * `CancelSentinelCollisionError` を（Promise の reject ではなく）「同期的に」投げる。これは
   * エージェントとデーモンの間の契約違反であり、下流で黙って票を数え間違えるのではなく、発行時点で
   * 声高に失敗させる。`async` 関数内の呼び出し元は関数自身の Promise 経由で例外を受け取り、同期的な
   * 呼び出し元は `try/catch` を使う必要がある。
   * 【補足】`new Promise((resolve) => {...})` の executor（コールバック）は、new した時点で同期的に
   * 実行される。この性質を利用して「Promise を返す前に登録を完了させる」ことを保証している。
   */
  request(
    record: PermissionRequestRecord,
    timeoutMs: number,
  ): Promise<PermissionResolution> {
    // Collision defense — fail loudly if an agent legitimately uses
    // the sentinel string as an option label. Throws synchronously
    // BEFORE constructing the Promise so the caller doesn't end up
    // holding a never-settling Promise alongside a thrown error.
    // 日本語訳: 衝突への防御 — エージェントが番兵文字列を正当にオプション名として使っていたら、
    // 声高に失敗させる。呼び出し側が決して確定しない Promise と投げられたエラーを同時に抱えない
    // よう、Promise を作る「前に」同期的に投げる。
    if (record.allowedOptionIds.has(CANCEL_VOTE_SENTINEL)) {
      throw new CancelSentinelCollisionError(
        record.requestId,
        CANCEL_VOTE_SENTINEL,
      );
    }
    return new Promise<PermissionResolution>((resolve) => {
      // === BEGIN SYNCHRONOUS REGISTER (no awaits permitted) ===
      // 日本語訳: === 同期登録ここから（await 禁止） ===
      const policy = this.policy;
      const votersAtIssue = this.deps.votersForSession(record.sessionId);
      const pending: MediatorPending = {
        requestId: record.requestId,
        sessionId: record.sessionId,
        promptId: record.promptId,
        workflowApprovalToolCallId: record.workflowApprovalToolCallId,
        policy,
        originatorClientId: record.originatorClientId,
        allowedOptionIds: record.allowedOptionIds,
        issuedAtMs: record.issuedAtMs,
        timeoutMs,
        resolve,
        tallies: new Map(),
        votersAtIssue,
        timer: undefined,
        consensusQuorumCapNoted: false,
      };
      this.pending.set(record.requestId, pending);
      this.safeAudit(() =>
        this.deps.audit.recordRequested(record, policy, votersAtIssue),
      );
      const unresolvedWithoutDecision =
        timeoutMs > 0
          ? `voter cancellation, session cancellation, or permissionTimeoutMs (${timeoutMs}ms)`
          : 'voter or session cancellation because permissionTimeoutMs is disabled';
      // When consensus is in
      // force but the bridge captured zero eligible voters at
      // issue time, the request can ONLY resolve via cancellation or
      // timeout (no selection vote will pass `votersAtIssue.has(clientId)`). Emit
      // a stderr breadcrumb so operators don't have to derive that
      // from a silent permission request.
      // 日本語訳: consensus が有効なのに発行時点でブリッジが投票資格者を 0 人しか取り込めなかった
      // 場合、要求はキャンセルかタイムアウトでしか解決できない（どの選択の投票も
      // `votersAtIssue.has(clientId)` を通らない）。運用者が黙ったままの許可要求からそれを推測しなくて
      // 済むよう、stderr に痕跡を出す。
      if (policy === 'consensus' && votersAtIssue.size === 0) {
        try {
          process.stderr.write(
            `permissionMediator: consensus request ${record.requestId} ` +
              `for session ${record.sessionId} issued with empty ` +
              `votersAtIssue; can only resolve via ${unresolvedWithoutDecision}\n`,
          );
        } catch {
          // Stderr unavailable — silent drop.
          // 日本語訳: stderr が使えない — 黙って捨てる。
        }
      }
      // For even-sized voter
      // sets the default formula `floor(M/2)+1` requires unanimity
      // ONLY when M=2 (the practical surprise case); M=4 → quorum=3
      // is supermajority; M=6 → quorum=4 is supermajority too. The
      // condition `floor(M/2)+1 === M` is true only for M=1
      // (single-voter; quorum=1 = M trivially) and M=2.
      //
      // Dedup to one emit per
      // mediator lifetime via `unanimityBreadcrumbEmitted`. Without
      // this, a 2-client consensus session emits the line on EVERY
      // permission request (unanimity is the M=2 normal operating
      // mode, not a rare edge). The flag also ensures the line is
      // visible at least once when the daemon boots into this
      // configuration — operators see it on the first
      // requestPermission and can ignore the dedup'd silence
      // afterward.
      //
      // 日本語
      // 偶数人の投票者集合では、既定の式 `floor(M/2)+1` が全会一致を要求するのは M=2 のとき「だけ」
      // である（実際に驚きを生むケース）。M=4 → 定足数 3、M=6 → 定足数 4 はどちらも特別多数である。
      // `floor(M/2)+1 === M` が成り立つのは M=1（投票者 1 人。定足数 1 = M は自明）と M=2 だけ。
      //
      // `unanimityBreadcrumbEmitted` で仲介者の寿命ごとに 1 回に重複排除する。これが無いと、
      // 2 クライアントの consensus セッションは許可要求のたびにこの行を出す（M=2 では全会一致が通常の
      // 動作で、稀な端のケースではない）。このフラグにより、デーモンがこの設定で起動したときに少なく
      // とも 1 回は行が見えることも保証される — 運用者は最初の requestPermission でそれを目にし、
      // その後の（重複排除による）沈黙は無視できる。
      if (
        policy === 'consensus' &&
        this.deps.consensusQuorum === undefined &&
        votersAtIssue.size >= 2 &&
        Math.floor(votersAtIssue.size / 2) + 1 === votersAtIssue.size &&
        !this.unanimityBreadcrumbEmitted
      ) {
        this.unanimityBreadcrumbEmitted = true;
        try {
          process.stderr.write(
            `permissionMediator: consensus request ${record.requestId} ` +
              `for session ${record.sessionId} requires unanimity ` +
              `(votersAtIssue.size=${votersAtIssue.size}, default ` +
              `quorum=floor(M/2)+1=${votersAtIssue.size}); split votes ` +
              `will only resolve via ${unresolvedWithoutDecision}. ` +
              `This breadcrumb fires once per mediator lifetime; ` +
              `subsequent unanimity-required requests are silent.\n`,
          );
        } catch {
          // Stderr unavailable — silent drop.
          // 日本語訳: stderr が使えない — 黙って捨てる。
        }
      }
      if (timeoutMs > 0) {
        // 【補足】timeoutMs <= 0 ならタイムアウト無効（投票かキャンセルでしか解決しない）。
        pending.timer = setTimeout(() => {
          // Timer fires asynchronously — guard against the entry
          // already having been resolved by a vote OR replaced by a
          // fresh request that reused the same requestId after LRU
          // eviction. The identity check (`!== pending`) covers
          // both cases — `this.pending.has(requestId)` would mistake
          // a fresh request for a stale-timer fire on the old one.
          // 日本語訳: タイマーは非同期に発火する — エントリーが投票で既に解決されているか、LRU から
          // 追い出された後に同じ requestId を再利用した新しい要求に置き換わっているケースに備える。
          // 同一性の確認（`!== pending`）で両方をカバーする — `this.pending.has(requestId)` だと、
          // 新しい要求を古い要求の古いタイマーの発火と取り違えてしまう。
          if (this.pending.get(record.requestId) !== pending) return;
          const firedAtMs = this.deps.now();
          // Restore stderr breadcrumb.
          // Pre-extraction wrote "timed out
          // after Xms" directly to daemon stderr; The mediator delegates to
          // the audit publisher, but production audit can still be
          // a no-op for embedded callers, so emit the breadcrumb
          // here unconditionally. Wrapped in try/catch because
          // process.stderr.write can synchronously throw on EPIPE
          // (closed stderr) — losing observability is preferable
          // to crashing the daemon's timer queue.
          // 日本語訳: stderr の痕跡を復元する。切り出し前は「Xms 後にタイムアウト」を直接デーモンの
          // stderr に書いていた。仲介者は監査 publisher に委譲するが、組み込み利用者では本番でも監査が
          // 何もしない実装のことがあるので、ここで無条件に痕跡を出す。process.stderr.write は（stderr が
          // 閉じている）EPIPE で同期的に例外を投げうるので try/catch で囲む — 可観測性を失う方が、
          // デーモンのタイマーキューをクラッシュさせるよりましである。
          try {
            process.stderr.write(
              `qwen serve: permission ${record.requestId} ` +
                `(session ${record.sessionId}) timed out after ${timeoutMs}ms\n`,
            );
          } catch {
            // Stderr unavailable — drop the breadcrumb and continue.
            // 日本語訳: stderr が使えない — 痕跡を捨てて続行する。
          }
          this.safeAudit(() => this.deps.audit.recordTimeout(record));
          this.resolveEntry(
            pending,
            { kind: 'cancelled', reason: 'timeout' },
            {
              type: 'timeout',
              issuedAtMs: pending.issuedAtMs,
              timeoutMs: pending.timeoutMs,
              firedAtMs,
            },
            undefined,
          );
        }, timeoutMs);
        // 【補足】unref() により、このタイマーだけが残ってもプロセス終了を妨げない。
        // Node.js 以外（ブラウザ等）ではタイマーが数値で unref が無いため、存在を確認してから呼ぶ。
        const t = pending.timer;
        if (t && typeof t === 'object' && 'unref' in t) {
          (t as { unref(): void }).unref();
        }
      }
      // === END SYNCHRONOUS REGISTER ===
      // 日本語訳: === 同期登録ここまで ===
    });
  }

  // 【補足】投票の処理手順:
  // 1. 保留に無い → 解決済み記録にあれば permission_already_resolved を再送して already_resolved、
  //    無ければ unknown_request。セッション ID が違っても unknown_request。
  // 2. キャンセル番兵 → ポリシーに関係なくキャンセルとして解決。
  // 3. 許可されていない optionId → InvalidPermissionOptionError（ルート層が 400 にする）。
  // 4. ポリシーごとのハンドラーに振り分ける。
  vote(vote: PermissionVote): PermissionVoteOutcome {
    const pending = this.pending.get(vote.requestId);

    if (!pending) {
      const prior = this.resolved.get(vote.requestId);
      if (prior && prior.sessionId === vote.sessionId) {
        // Re-emit `permission_already_resolved` so late SSE
        // subscribers see the conclusion. Note:
        // the previous `publishPermissionAlreadyResolved` did NOT stamp
        // `originatorClientId` on this event. Preserve byte-for-byte
        // — `httpAcpBridge.test.ts:2880` asserts
        // `originatorClientId: undefined`. Resolver attribution lives
        // in the audit log via `decisionReason.resolverClientId`,
        // not on the wire frame.
        // 日本語訳: 遅れて購読した SSE クライアントが結末を見られるよう、`permission_already_resolved`
        // を再送する。注意: 以前の `publishPermissionAlreadyResolved` はこのイベントに
        // `originatorClientId` を刻んでいなかった。バイト単位で同一に保つ — `httpAcpBridge.test.ts:2880`
        // は `originatorClientId: undefined` を検証している。解決者の帰属は通信フレームではなく、
        // 監査ログの `decisionReason.resolverClientId` にある。
        const optionId =
          prior.resolution.kind === 'option'
            ? prior.resolution.optionId
            : CANCEL_VOTE_SENTINEL;
        this.safeEmit(prior.sessionId, {
          type: 'permission_already_resolved',
          ...(prior.promptId ? { promptId: prior.promptId } : {}),
          data: {
            requestId: prior.requestId,
            sessionId: prior.sessionId,
            outcome: this.toAcpOutcome(prior.resolution),
          },
        });
        return { kind: 'already_resolved', resolvedOptionId: optionId };
      }
      return { kind: 'unknown_request' };
    }

    if (pending.sessionId !== vote.sessionId) {
      return { kind: 'unknown_request' };
    }

    // Voter cancel — bypasses policy dispatch; resolves cancelled
    // regardless of who voted (the bridge already validated `clientId`).
    // 日本語訳: 投票者によるキャンセル — ポリシーの振り分けを迂回し、誰が投票したかに関係なく
    // キャンセルとして解決する（ブリッジは既に `clientId` を検証済み）。
    if (vote.optionId === CANCEL_VOTE_SENTINEL) {
      const outcome: PermissionVoteOutcome = {
        kind: 'resolved',
        resolvedOptionId: CANCEL_VOTE_SENTINEL,
      };
      // Audit ordering invariant: `voted` before `resolved`.
      // 日本語訳: 監査の順序の不変条件: `voted` を `resolved` より先に記録する。
      this.safeAudit(() =>
        this.deps.audit.recordVoted(this.toRecord(pending), vote, outcome),
      );
      this.resolveEntry(
        pending,
        { kind: 'cancelled', reason: 'agent_cancelled' },
        {
          type: 'voter-cancelled',
          resolverClientId: vote.clientId,
        },
        vote.clientId,
      );
      return outcome;
    }

    // Validate optionId against the agent-declared allow set. Throws
    // `InvalidPermissionOptionError`; the route layer maps to 400.
    // 日本語訳: optionId をエージェントが宣言した許可集合で検証する。`InvalidPermissionOptionError` を
    // 投げ、ルート層はそれを 400 に対応付ける。
    if (!pending.allowedOptionIds.has(vote.optionId)) {
      throw new InvalidPermissionOptionError(vote.requestId, vote.optionId);
    }

    // Per-policy handlers own their own audit.recordVoted call to
    // preserve the `voted → resolved` ordering invariant (the
    // resolveEntry call inside each handler is what triggers the
    // `resolved` audit record).
    // 日本語訳: `voted → resolved` の順序の不変条件を守るため、ポリシーごとのハンドラーが自分で
    // audit.recordVoted を呼ぶ（各ハンドラー内の resolveEntry 呼び出しが `resolved` の監査記録を
    // 引き起こす）。
    switch (pending.policy) {
      case 'first-responder':
        return this.voteFirstResponder(pending, vote);
      case 'designated':
        return this.voteDesignated(pending, vote);
      case 'consensus':
        return this.voteConsensus(pending, vote);
      case 'local-only':
        return this.voteLocalOnly(pending, vote);
      default: {
        // Exhaustiveness — a future PermissionPolicy literal added
        // without a case here will fail compilation at this line.
        // 日本語訳: 網羅性チェック — 将来 PermissionPolicy にリテラルを追加してここに case を足し
        // 忘れると、この行でコンパイルエラーになる。
        // 【補足】`never` は「値が存在しない」型。全 case を処理済みなら pending.policy は never に
        // 絞り込まれるので代入できるが、漏れがあると型エラーになる（Java の sealed + switch の網羅性検査に相当）。
        const _exhaustive: never = pending.policy;
        void _exhaustive;
        throw new Error(`Unknown permission policy "${pending.policy}"`);
      }
    }
  }

  // 【補足】以下の cancel* 系は、条件に合う保留を cancelPending() でまとめてキャンセルする。
  // forgetSession = セッション内の全件、cancelForPrompt = 指定プロンプトのもの（ワークフロー承認は除く）、
  // cancelForTurnCancel = ワークフロー承認以外の全件、cancelWorkflowApproval = 指定ツール呼び出しの
  // ワークフロー承認だけ。
  forgetSession(sessionId: string): void {
    this.cancelPending(sessionId, () => true, 'session_closed');
  }

  cancelForPrompt(sessionId: string, promptId: string): void {
    this.cancelPending(
      sessionId,
      (pending) =>
        pending.workflowApprovalToolCallId === undefined &&
        pending.promptId === promptId,
      'agent_cancelled',
    );
  }

  cancelForTurnCancel(sessionId: string): void {
    this.cancelPending(
      sessionId,
      (pending) => pending.workflowApprovalToolCallId === undefined,
      'agent_cancelled',
    );
  }

  cancelWorkflowApproval(sessionId: string, toolCallId: string): void {
    this.cancelPending(
      sessionId,
      (pending) => pending.workflowApprovalToolCallId === toolCallId,
      'agent_cancelled',
    );
  }

  // 【補足】designated ポリシーのとき、指定クライアントが開始したワークフロー承認をキャンセルする。
  // session-control-plane.ts の cancelUnavailableWorkflowApprovals から、そのクライアントが承認に
  // 応答できなくなった（切断など）ときに呼ばれる。designated では開始者しか回答できないため、
  // 放置すると永久に解決できなくなる。PermissionMediator インターフェース外のメソッド。
  cancelDesignatedWorkflowApprovalsForClient(
    sessionId: string,
    clientId: string,
  ): void {
    if (this.policy !== 'designated') return;
    this.cancelPending(
      sessionId,
      (pending) =>
        pending.workflowApprovalToolCallId !== undefined &&
        pending.originatorClientId === clientId,
      'agent_cancelled',
    );
  }

  private cancelPending(
    sessionId: string,
    matches: (pending: MediatorPending) => boolean,
    reason: 'session_closed' | 'agent_cancelled',
  ): void {
    // Snapshot the keys to avoid mutating the Map during iteration.
    // 日本語訳: 反復中に Map を変更しないよう、キーのスナップショットを取る。
    const requestIds: string[] = [];
    for (const [id, pending] of this.pending) {
      if (pending.sessionId === sessionId && matches(pending))
        requestIds.push(id);
    }
    for (const id of requestIds) {
      // Defensive — JS is single-threaded so today this re-lookup
      // can't return a different entry, but resolveEntry's emit /
      // audit calls fire synchronously and a future maintainer
      // adding `await` or a re-entrant hook would invalidate the
      // assumption. The Map.get is cheap insurance and not dead
      // code if the loop body is ever modified.
      // 日本語訳: 防御的な処理 — JS はシングルスレッドなので現状この再検索が別のエントリーを返すことは
      // ないが、resolveEntry の emit / audit 呼び出しは同期的に発火するので、将来の保守担当者が
      // `await` や再入するフックを追加するとこの前提が崩れる。Map.get は安価な保険であり、ループ本体を
      // 変更した場合には死んだコードではなくなる。
      const pending = this.pending.get(id);
      if (!pending) continue;
      this.resolveEntry(
        pending,
        { kind: 'cancelled', reason },
        {
          type:
            reason === 'session_closed' ? 'session-closed' : 'agent-cancelled',
        },
        undefined,
      );
    }
  }

  /**
   * Lookup the sessionId for a given requestId. Used by the legacy
   * `bridge.respondToPermission(requestId, ...)` route which doesn't
   * carry a sessionId in the URL. NOT part of the
   * `PermissionMediator` interface contract — bridge holds the
   * concrete class reference and calls this directly.
   *
   * 日本語
   * requestId に対応する sessionId を調べる。URL に sessionId を含まない旧来の
   * `bridge.respondToPermission(requestId, ...)` ルートが使う。`PermissionMediator` インターフェースの
   * 契約には含まれない — ブリッジは具象クラスの参照を持っていて、これを直接呼ぶ。
   */
  peekSessionFor(requestId: string): string | undefined {
    const pending = this.pending.get(requestId);
    if (pending) return pending.sessionId;
    const prior = this.resolved.get(requestId);
    return prior?.sessionId;
  }

  /**
   * Daemon-wide in-flight pending count for diagnostics. The bridge
   * exposes this through its `pendingPermissionCount` getter so
   * operators can spot stuck FIFOs without reaching into mediator
   * internals. NOT part of the `PermissionMediator` interface
   * contract.
   *
   * 日本語
   * 診断用の、デーモン全体での処理中の保留件数。ブリッジはこれを `pendingPermissionCount` ゲッター
   * 経由で公開するので、運用者は仲介者の内部に立ち入らずに詰まった FIFO を見つけられる。
   * `PermissionMediator` インターフェースの契約には含まれない。
   */
  get pendingCount(): number {
    return this.pending.size;
  }

  // ===========================================================
  // Per-policy vote handlers
  // ===========================================================
  // 日本語訳: ポリシーごとの投票ハンドラー

  private voteFirstResponder(
    pending: MediatorPending,
    vote: PermissionVote,
  ): PermissionVoteOutcome {
    return this.resolveWithVote(pending, vote, {
      type: 'first-responder',
      resolverClientId: vote.clientId,
    });
  }

  // 【補足】designated: 開始者が不明なら first-responder と同じ。開始者以外の投票は拒否（forbidden）。
  private voteDesignated(
    pending: MediatorPending,
    vote: PermissionVote,
  ): PermissionVoteOutcome {
    if (pending.originatorClientId === undefined) {
      return this.voteFirstResponder(pending, vote);
    }
    if (vote.clientId !== pending.originatorClientId) {
      return this.rejectForbidden(
        pending,
        vote,
        'designated_mismatch',
        'designated_mismatch (voter is not the prompt originator)',
      );
    }
    return this.resolveWithVote(pending, vote, {
      type: 'designated-originator',
      originatorClientId: pending.originatorClientId,
    });
  }

  // 【補足】consensus の手順:
  // 1. スナップショットに無い（または clientId 不明の）投票者は拒否。
  // 2. 既にいずれかのオプションへ投票済みの投票者は、票を変えずに recorded を返す（二重投票・
  //    投票の変更は不可。監査には最初の選択肢で記録する）。
  // 3. 選択したオプションの票集合に追加し、定足数に達したら解決。
  // 4. 未達なら recorded を返し、permission_partial_vote イベントで途中経過を配信する。
  private voteConsensus(
    pending: MediatorPending,
    vote: PermissionVote,
  ): PermissionVoteOutcome {
    if (
      vote.clientId === undefined ||
      !pending.votersAtIssue.has(vote.clientId)
    ) {
      return this.rejectForbidden(
        pending,
        vote,
        'designated_mismatch',
        'designated_mismatch (voter not in consensus votersAtIssue snapshot)',
      );
    }

    for (const [originalOptionId, set] of pending.tallies.entries()) {
      if (vote.clientId !== undefined && set.has(vote.clientId)) {
        const outcome: PermissionVoteOutcome = {
          kind: 'recorded',
          votesNeeded: this.votesNeededFor(pending),
        };
        this.safeAudit(() =>
          this.deps.audit.recordVoted(
            this.toRecord(pending),
            { ...vote, optionId: originalOptionId },
            outcome,
          ),
        );
        return outcome;
      }
    }

    let bucket = pending.tallies.get(vote.optionId);
    if (!bucket) {
      bucket = new Set<string>();
      pending.tallies.set(vote.optionId, bucket);
    }
    bucket.add(vote.clientId);

    const quorum = this.consensusQuorumFor(pending);
    if (bucket.size >= quorum) {
      return this.resolveWithVote(pending, vote, {
        type: 'consensus-quorum',
        resolvedOptionId: vote.optionId,
        quorum,
        tally: bucket.size,
      });
    }

    const outcome: PermissionVoteOutcome = {
      kind: 'recorded',
      votesNeeded: this.votesNeededFor(pending),
    };
    this.safeAudit(() =>
      this.deps.audit.recordVoted(this.toRecord(pending), vote, outcome),
    );
    this.safeEmit(pending.sessionId, {
      type: 'permission_partial_vote',
      ...(pending.promptId ? { promptId: pending.promptId } : {}),
      data: {
        requestId: pending.requestId,
        sessionId: pending.sessionId,
        votesReceived: this.totalTalliedFor(pending),
        votesNeeded: outcome.votesNeeded,
        quorum,
        optionTallies: this.optionTalliesFor(pending),
      },
      ...(pending.originatorClientId !== undefined
        ? { originatorClientId: pending.originatorClientId }
        : {}),
    });
    return outcome;
  }

  /**
   * Vote dispatch for `local-only` policy: only `fromLoopback: true`
   * voters can resolve a permission.
   *
   * **Cancel-sentinel asymmetry** (cancel-sentinel note).
   * `vote()` recognizes the cancel sentinel BEFORE calling this
   * method (cross-policy escape hatch — see the
   * `CANCEL_VOTE_SENTINEL` JSDoc for the rationale), so a remote
   * voter under `local-only` CAN abort a pending permission via
   * `{outcome:'cancelled'}` even though they cannot RESOLVE one. The
   * settings-side description for `local-only` and the design doc call
   * out this gap explicitly. Operators who want strict-cancel-too
   * semantics must (a) deploy a dedicated daemon process at
   * loopback bind, OR (b) wait for the follow-up PR that lifts
   * cancel into per-policy gating; This version keeps the current
   * cross-policy cancel for consistency with first-responder /
   * designated / consensus.
   *
   * 日本語
   * `local-only` ポリシーの投票処理: `fromLoopback: true` の投票者だけが許可を解決できる。
   *
   * **キャンセル番兵の非対称性**（キャンセル番兵に関する注意）。`vote()` はこのメソッドを呼ぶ「前に」
   * キャンセル番兵を認識する（ポリシー横断の抜け道 — 理由は `CANCEL_VOTE_SENTINEL` の JSDoc を
   * 参照）ので、`local-only` 下のリモート投票者は、許可を「解決」できないにもかかわらず、
   * `{outcome:'cancelled'}` で保留中の許可を中断「できる」。設定側の `local-only` の説明と設計文書は
   * この穴を明示している。キャンセルも厳格にしたい運用者は、(a) ループバックにバインドした専用の
   * デーモンプロセスを配備するか、(b) キャンセルをポリシーごとの制限に引き上げる後続の PR を待つ
   * 必要がある。このバージョンは first-responder / designated / consensus との一貫性のため、現在の
   * ポリシー横断のキャンセルを維持する。
   */
  private voteLocalOnly(
    pending: MediatorPending,
    vote: PermissionVote,
  ): PermissionVoteOutcome {
    if (!vote.fromLoopback) {
      return this.rejectForbidden(
        pending,
        vote,
        'remote_not_allowed',
        'remote_not_allowed (local-only policy; vote not from loopback)',
      );
    }
    return this.resolveWithVote(pending, vote, {
      type: 'local-only-loopback',
      resolverClientId: vote.clientId,
    });
  }

  // ===========================================================
  // Shared vote-resolution helpers
  // ===========================================================
  // 日本語訳: 投票による解決の共通ヘルパー

  // 【補足】投票によって解決する: 監査に voted を記録してから、選ばれたオプション（と投票者の
  // メタデータ）で resolveEntry() する。
  private resolveWithVote(
    pending: MediatorPending,
    vote: PermissionVote,
    decisionReason: PermissionDecisionReason,
  ): PermissionVoteOutcome {
    const outcome: PermissionVoteOutcome = {
      kind: 'resolved',
      resolvedOptionId: vote.optionId,
    };
    this.safeAudit(() =>
      this.deps.audit.recordVoted(this.toRecord(pending), vote, outcome),
    );
    this.resolveEntry(
      pending,
      {
        kind: 'option',
        optionId: vote.optionId,
        ...(vote.metadata ? { metadata: vote.metadata } : {}),
      },
      decisionReason,
      vote.clientId,
    );
    return outcome;
  }

  // 【補足】投票を拒否する: 監査記録、permission_forbidden イベントの送出、stderr への痕跡を行う。
  // 保留はそのまま残る（他の投票者が解決できる）。
  private rejectForbidden(
    pending: MediatorPending,
    vote: PermissionVote,
    reason: 'designated_mismatch' | 'remote_not_allowed',
    stderrDetail: string,
  ): PermissionVoteOutcome {
    this.safeAudit(() =>
      this.deps.audit.recordForbidden(this.toRecord(pending), vote, reason),
    );
    this.safeEmit(pending.sessionId, {
      type: 'permission_forbidden',
      ...(pending.promptId ? { promptId: pending.promptId } : {}),
      data: {
        requestId: pending.requestId,
        sessionId: pending.sessionId,
        ...(vote.clientId !== undefined ? { clientId: vote.clientId } : {}),
        reason,
      },
      ...(pending.originatorClientId !== undefined
        ? { originatorClientId: pending.originatorClientId }
        : {}),
    });
    this.writeForbiddenStderr(pending, vote, stderrDetail);
    return { kind: 'forbidden', reason };
  }

  // ===========================================================
  // Consensus tally helpers
  // ===========================================================
  // 日本語訳: consensus の集計ヘルパー

  /**
   * Compute the quorum size for a `consensus` request. Default
   * `floor(M/2) + 1` of `votersAtIssue.size`; overridden by
   * `deps.consensusQuorum` when set, capped to `M` so an operator
   * misconfig (N > M) can't deadlock.
   *
   * When the cap fires, write
   * a one-time stderr breadcrumb per request so operators don't
   * have to diff their `policy.consensusQuorum` against
   * `votersAtIssue.size` manually to understand why a quorum
   * resolved sooner than configured. Tracked on `MediatorPending`
   * so the breadcrumb fires once even though `consensusQuorumFor`
   * may be called multiple times per request (vote tally + final
   * resolution).
   *
   * 日本語
   * `consensus` 要求の定足数を計算する。既定は `votersAtIssue.size` の `floor(M/2) + 1`。
   * `deps.consensusQuorum` が設定されていればそれで上書きするが、運用者の設定ミス（N > M）で
   * デッドロックしないよう `M` を上限に切り詰める。
   *
   * 切り詰めが発生したら、要求ごとに 1 回だけ stderr に痕跡を書く。これにより運用者は、定足数が
   * 設定より早く成立した理由を知るために `policy.consensusQuorum` と `votersAtIssue.size` を手作業で
   * 比べなくて済む。`consensusQuorumFor` は要求ごとに複数回（票の集計 + 最終解決）呼ばれうるが、
   * 痕跡が 1 回だけ出るよう `MediatorPending` 上で追跡する。
   * 【補足】例: M=3 → 2、M=4 → 3。M=0 でも最低 1（Math.max(1, ...)）。
   */
  private consensusQuorumFor(pending: MediatorPending): number {
    const m = pending.votersAtIssue.size;
    const override = this.deps.consensusQuorum;
    if (override !== undefined) {
      const capped = Math.min(override, Math.max(m, 1));
      if (capped < override && !pending.consensusQuorumCapNoted) {
        pending.consensusQuorumCapNoted = true;
        try {
          process.stderr.write(
            `permissionMediator: consensusQuorum override ${override} ` +
              `capped to ${capped} (votersAtIssue.size=${m}) for ` +
              `request ${pending.requestId} session ${pending.sessionId}\n`,
          );
        } catch {
          // Stderr unavailable — silent drop.
          // 日本語訳: stderr が使えない — 黙って捨てる。
        }
      }
      return capped;
    }
    return Math.max(1, Math.floor(m / 2) + 1);
  }

  // 【補足】全オプションの得票数の合計（途中経過イベント用）。
  private totalTalliedFor(pending: MediatorPending): number {
    let total = 0;
    for (const set of pending.tallies.values()) total += set.size;
    return total;
  }

  /**
   * `votesNeeded` = `quorum - max(tally per option)`. When no
   * option has any votes (degenerate; `permission_partial_vote`
   * is only emitted AFTER the first vote, so this should never
   * appear on the wire), returns `quorum` itself. Always ≥ 1
   * because the resolved-on-quorum path returns before this
   * helper runs.
   *
   * 日本語
   * `votesNeeded` = `定足数 - max(オプションごとの得票数)`。どのオプションにも票が無い場合
   * （縮退ケース。`permission_partial_vote` は最初の投票の「後に」しか出ないので、通信路に現れる
   * ことはないはず）は定足数そのものを返す。定足数到達で解決する経路はこのヘルパーより前に戻るので、
   * 常に 1 以上になる。
   */
  private votesNeededFor(pending: MediatorPending): number {
    const quorum = this.consensusQuorumFor(pending);
    let max = 0;
    for (const set of pending.tallies.values()) {
      if (set.size > max) max = set.size;
    }
    return Math.max(quorum - max, 1);
  }

  // 【補足】オプション ID → 得票数 のオブジェクトを作る（permission_partial_vote の optionTallies）。
  private optionTalliesFor(pending: MediatorPending): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [optionId, set] of pending.tallies) {
      out[optionId] = set.size;
    }
    return out;
  }

  // ===========================================================
  // Resolution + cleanup
  // ===========================================================
  // 日本語訳: 解決と後始末

  /**
   * Settle a pending entry. Cleanup order is hardened (cleanup-order invariant):
   *   1. clearTimeout (so a timer can never fire on a half-cleaned entry).
   *   2. Delete from `pending` (state-first half — entry no longer
   *      reachable for new votes).
   *   3. emit wire `permission_resolved` (best-effort — emit failures
   *      do not block the Promise settle). MUST come before step 4
   *      so a re-entrant subscriber synchronously casting another
   *      vote during emit sees `pending === undefined && resolved
   *      === undefined` (silent false), matching the previous ordering.
   *
   *   4. write to `resolved` (the second half of state move — late
   *      voters arriving after this see `permission_already_resolved`).
   *   5. audit.recordResolved (best-effort, same).
   *   6. Settle the Promise (LAST — callbacks running re-entrantly
   *      see consistent state).
   *
   * Previously the spec bundled
   * "delete pending + write resolved" into step 2 ahead of emit,
   * which contradicted the code. The fix
   * splits the two halves of the state move around the emit so
   * the spec faithfully describes the ordering invariant.
   *
   * @param resolverClientId  wire compat: the
   *   `permission_resolved` SSE frame stamps this as
   *   `originatorClientId`. The previous `resolvePending` in
   *   `httpAcpBridge.ts:1518-1523` filled it from the voter's
   *   trusted clientId. We preserve byte-for-byte; vote-driven
   *   paths pass `vote.clientId` (which may be undefined for
   *   loopback no-header voters); timer + session-closed paths
   *   pass undefined (no voter).
   *
   * 日本語
   * 保留エントリーを確定させる。後始末の順序は堅牢化されている（後始末順序の不変条件）:
   *   1. clearTimeout（後始末が半端な状態のエントリーでタイマーが発火しないように）。
   *   2. `pending` から削除する（状態移動の前半 — エントリーは新しい投票から到達できなくなる）。
   *   3. 通信イベント `permission_resolved` を送出する（ベストエフォート — 送出の失敗は Promise の
   *      確定を妨げない）。手順 4 より「前」でなければならない。そうすることで、送出中に同期的に
   *      別の投票を行う再入した購読者は `pending === undefined && resolved === undefined`（黙った
   *      false）を見ることになり、以前の順序と一致する。
   *
   *   4. `resolved` に書き込む（状態移動の後半 — これ以降に届いた遅い投票者は
   *      `permission_already_resolved` を受け取る）。
   *   5. audit.recordResolved（ベストエフォート、同上）。
   *   6. Promise を確定させる（「最後」— 再入して実行されるコールバックが一貫した状態を見るように）。
   *
   * 以前の仕様は「pending 削除 + resolved 書き込み」を emit より前の手順 2 にまとめていたが、それは
   * コードと矛盾していた。修正により状態移動の 2 つの半分を emit の前後に分け、仕様が順序の不変条件を
   * 忠実に記述するようにした。
   *
   * （@param resolverClientId の訳）通信互換性: `permission_resolved` SSE フレームはこれを
   * `originatorClientId` として刻む。`httpAcpBridge.ts:1518-1523` にあった以前の `resolvePending` は、
   * 投票者の信頼済み clientId からこれを埋めていた。バイト単位で同一に保つ。投票による経路は
   * `vote.clientId`（ヘッダー無しのループバック投票者では undefined のこともある）を渡し、タイマーと
   * セッション終了の経路は undefined（投票者なし）を渡す。
   */
  private resolveEntry(
    pending: MediatorPending,
    resolution: PermissionResolution,
    decisionReason: PermissionDecisionReason | undefined,
    resolverClientId: string | undefined,
  ): void {
    if (this.pending.get(pending.requestId) !== pending) {
      // Already resolved on a different path (race between timer and
      // a final vote arriving in the same tick). Idempotent no-op.
      // 日本語訳: 別の経路で既に解決済み（タイマーと最後の投票が同じティックで競合した）。冪等な
      // 何もしない処理。
      return;
    }
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
      pending.timer = undefined;
    }
    this.pending.delete(pending.requestId);
    // Note: emit the SSE `permission_resolved` BEFORE
    // writing to the resolved-LRU. Previously ordered emit-then-LRU and a
    // re-entrant subscriber synchronously casting another vote during
    // emit would have seen `pending === undefined && resolved ===
    // undefined` (silent false). Reversing that order would let the
    // re-entrant vote find the new LRU record and emit a redundant
    // `permission_already_resolved`. Match the previous ordering for
    // wire-shape preservation.
    // 日本語訳: 注意: SSE の `permission_resolved` は、解決済み LRU に書き込む「前に」送出する。以前から
    // 送出 → LRU の順であり、送出中に同期的に別の投票を行う再入した購読者は
    // `pending === undefined && resolved === undefined`（黙った false）を見ていた。この順序を逆に
    // すると、再入した投票が新しい LRU 記録を見つけて余計な `permission_already_resolved` を送出して
    // しまう。通信上の形を保つため、以前の順序に合わせる。
    this.safeEmit(pending.sessionId, {
      type: 'permission_resolved',
      ...(pending.promptId ? { promptId: pending.promptId } : {}),
      data: {
        requestId: pending.requestId,
        outcome: this.toAcpOutcome(resolution),
        // Note: `voterClientId` is the canonical,
        // unambiguous name for "who cast the resolving vote". The envelope
        // `originatorClientId` below carries the SAME value for wire
        // compat (it is semantically the voter on `permission_resolved`,
        // unlike on `permission_request` where it is the prompt originator).
        // Both are optional and omitted together for no-voter resolutions
        // (timer expiry / session-closed / loopback voter with no clientId).
        // 日本語訳: 注意: `voterClientId` が「誰が解決の票を投じたか」を表す正式で曖昧さの無い名前。
        // 下のエンベロープの `originatorClientId` は通信互換性のため「同じ」値を持つ（`permission_request`
        // ではプロンプトの開始者だが、`permission_resolved` では意味的に投票者である）。どちらも省略可能で、
        // 投票者のいない解決（タイマー満了 / セッション終了 / clientId の無いループバック投票者）では
        // 一緒に省略される。
        ...(resolverClientId !== undefined
          ? { voterClientId: resolverClientId }
          : {}),
      },
      // Preserve pre-extraction behavior: voter's clientId is stamped
      // here (not the prompt originator's). Documented inconsistency
      // with `permission_request.originatorClientId` (which IS the
      // prompt originator); we do not fix the inconsistency to
      // avoid breaking the wire shape. A4 keeps it as a deprecated
      // alias of `data.voterClientId`.
      // 日本語訳: 切り出し前の挙動を保つ: ここには（プロンプト開始者ではなく）投票者の clientId を
      // 刻む。`permission_request.originatorClientId`（こちらはプロンプト開始者「である」）との不一致は
      // 文書化済みで、通信上の形を壊さないよう修正しない。A4 はこれを `data.voterClientId` の
      // 非推奨の別名として残す。
      ...(resolverClientId !== undefined
        ? { originatorClientId: resolverClientId }
        : {}),
    });
    this.rememberResolved({
      requestId: pending.requestId,
      sessionId: pending.sessionId,
      promptId: pending.promptId,
      resolution,
      resolverClientId,
    });
    if (decisionReason !== undefined) {
      this.safeAudit(() =>
        this.deps.audit.recordResolved(
          this.toRecord(pending),
          resolution,
          decisionReason,
        ),
      );
    }
    pending.resolve(resolution);
  }

  // 【補足】解決済み記録を追加し、512 件を超えたら古い順（FIFO）に捨てる。
  private rememberResolved(record: PermissionResolutionRecord): void {
    if (!this.resolved.has(record.requestId)) {
      this.resolvedOrder.push(record.requestId);
    }
    this.resolved.set(record.requestId, record);
    while (this.resolvedOrder.length > MAX_RESOLVED_PERMISSION_RECORDS) {
      const oldest = this.resolvedOrder.shift();
      if (oldest !== undefined) this.resolved.delete(oldest);
    }
  }

  private safeEmit(
    sessionId: string,
    event: Omit<BridgeEvent, 'id' | 'v'>,
  ): void {
    try {
      this.deps.emit(sessionId, event);
    } catch (err) {
      // Emit failures (bus closed mid-shutdown) never block settle.
      // Note: surface as a stderr breadcrumb so
      // silent regressions in the host's emit path (e.g. a future
      // contract violation that throws instead of returning
      // undefined) don't disappear unnoticed.
      //
      // Stderr safety — the breadcrumb itself
      // must be defensive. `process.stderr.write` can synchronously
      // throw on EPIPE during daemon shutdown; if it does, the
      // exception escapes `safeEmit` and propagates out of
      // `resolveEntry`, leaving the pending Promise unsettled
      // (request already deleted from `this.pending`). The agent
      // would hang on `requestPermission` until the timeout fires.
      // Mirror the timer callback's `try/catch` posture: losing
      // observability is preferable to a stuck Promise.
      //
      // 日本語
      // 送出の失敗（シャットダウン途中でバスが閉じている）は決して確定を妨げない。注意: ホストの送出
      // 経路での静かな退行（例: undefined を返す代わりに例外を投げる将来の契約違反）が気付かれずに
      // 消えないよう、stderr の痕跡として表に出す。
      //
      // stderr の安全性 — 痕跡自体も防御的でなければならない。デーモンのシャットダウン中、
      // `process.stderr.write` は EPIPE で同期的に例外を投げうる。そうなると例外は `safeEmit` から
      // 漏れて `resolveEntry` の外へ伝播し、保留中の Promise が未確定のまま残る（要求は既に
      // `this.pending` から削除済み）。エージェントはタイムアウトが発火するまで `requestPermission` で
      // 止まってしまう。タイマーのコールバックの `try/catch` の構えに合わせる: 可観測性を失う方が、
      // 止まった Promise よりましである。
      try {
        process.stderr.write(
          `permissionMediator: emit failed for session=${JSON.stringify(sessionId)} type=${JSON.stringify(event.type)}: ${stringifyError(err)}\n`,
        );
      } catch {
        // Stderr unavailable — drop the breadcrumb and continue.
        // 日本語訳: stderr が使えない — 痕跡を捨てて続行する。
      }
    }
  }

  /**
   * Emit a stderr breadcrumb
   * for every vote rejection (the three forbidden paths in
   * voteDesignated / voteConsensus / voteLocalOnly). Mirrors the
   * timeout breadcrumb pattern: audit ring + SSE event are
   * transient observability surfaces (no v1 query route, SSE drops
   * on disconnect), so an operator tailing daemon stderr would see
   * zero indication of permission rejections without this.
   *
   * Wrapped in `try/catch` because `process.stderr.write` can
   * synchronously throw on EPIPE during shutdown — a stderr
   * unavailability must not propagate up through `safeEmit` /
   * `safeAudit` and break the resolveEntry cleanup ladder. Mirrors
   * the safeEmit/safeAudit defensive posture (see the
   * matching hang scenario in safeEmit).
   *
   * 日本語
   * すべての投票拒否（voteDesignated / voteConsensus / voteLocalOnly の 3 つの forbidden 経路）について
   * stderr に痕跡を出す。タイムアウトの痕跡のパターンに合わせている: 監査リングと SSE イベントは
   * 一時的な可観測性の手段（v1 には照会用のルートが無く、SSE は切断で消える）なので、これが無いと
   * デーモンの stderr を追っている運用者には許可の拒否がまったく見えない。
   *
   * `process.stderr.write` はシャットダウン中に EPIPE で同期的に例外を投げうるので `try/catch` で囲む —
   * stderr が使えないことが `safeEmit` / `safeAudit` を通って上に伝播し、resolveEntry の後始末の手順を
   * 壊してはならない。safeEmit/safeAudit の防御的な構えに合わせている（safeEmit の同様のハング
   * シナリオを参照）。
   */
  private writeForbiddenStderr(
    pending: MediatorPending,
    vote: PermissionVote,
    reasonDetail: string,
  ): void {
    try {
      const voterDescriptor =
        vote.clientId === undefined
          ? '<anonymous>'
          : JSON.stringify(vote.clientId);
      process.stderr.write(
        `qwen serve: permission ${pending.requestId} ` +
          `(session ${pending.sessionId}): vote rejected ` +
          `(${reasonDetail}) by client ${voterDescriptor}\n`,
      );
    } catch {
      // Stderr unavailable — drop the breadcrumb and continue.
      // 日本語訳: stderr が使えない — 痕跡を捨てて続行する。
    }
  }

  /**
   * Run an audit-publisher call defensively. The audit ring is
   * best-effort observability — a publisher exception (ring full,
   * host bug, transient I/O) MUST NOT throw out of `request()`,
   * `vote()`, or the timer callback. Without this guard, the
   * Promise the agent is awaiting would be left unsettled and the
   * pending entry would leak.
   *
   * Single helper used at all five audit call sites so the
   * "audit is best-effort" invariant is uniformly enforced (the
   * pre-fix asymmetric `try/catch` at 2 of 5 sites was a real
   * silent-failure hole.
   *
   * doc placement — JSDoc was previously
   * stacked above `writeForbiddenStderr` so IDE hover and API
   * doc generation showed the wrong attribution. Moved adjacent
   * to its actual definition.
   *
   * 日本語
   * 監査 publisher の呼び出しを防御的に実行する。監査リングはベストエフォートの可観測性である —
   * publisher の例外（リング満杯、ホストのバグ、一時的な I/O）が `request()`、`vote()`、タイマーの
   * コールバックから漏れてはならない。このガードが無いと、エージェントが待っている Promise が未確定の
   * まま残り、保留エントリーがリークする。
   *
   * 5 か所すべての監査呼び出しで使う単一のヘルパーなので、「監査はベストエフォート」という不変条件が
   * 一様に強制される（修正前は 5 か所中 2 か所だけに try/catch があるという非対称で、本物の
   * 「静かな失敗」の穴だった）。
   *
   * ドキュメントの配置 — 以前この JSDoc は `writeForbiddenStderr` の上に積まれていたため、IDE の
   * ホバーや API ドキュメント生成で誤った対象に帰属していた。実際の定義の隣に移動した。
   */
  private safeAudit(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      // Stderr safety — see the matching
      // try/catch on the breadcrumb in `safeEmit`. The audit-failure
      // breadcrumb must not itself crash the safe wrapper, or the
      // `resolveEntry` cleanup ladder could leave the pending
      // Promise unsettled.
      // 日本語訳: stderr の安全性 — `safeEmit` の痕跡にある同様の try/catch を参照。監査失敗の痕跡
      // 自体が安全ラッパーをクラッシュさせてはならない。さもないと `resolveEntry` の後始末の手順が
      // 保留中の Promise を未確定のまま残しうる。
      try {
        process.stderr.write(
          `permissionMediator: audit publisher threw: ${stringifyError(err)}\n`,
        );
      } catch {
        // Stderr unavailable — drop the breadcrumb and continue.
        // 日本語訳: stderr が使えない — 痕跡を捨てて続行する。
      }
    }
  }

  // 【補足】内部の保留エントリーから、監査用の公開レコード形式（PermissionRequestRecord）を作り直す。
  private toRecord(pending: MediatorPending): PermissionRequestRecord {
    return {
      requestId: pending.requestId,
      sessionId: pending.sessionId,
      ...(pending.promptId ? { promptId: pending.promptId } : {}),
      ...(pending.workflowApprovalToolCallId
        ? { workflowApprovalToolCallId: pending.workflowApprovalToolCallId }
        : {}),
      originatorClientId: pending.originatorClientId,
      allowedOptionIds: pending.allowedOptionIds,
      issuedAtMs: pending.issuedAtMs,
    };
  }

  // 【補足】内部の解決結果を ACP の `RequestPermissionOutcome` 形式（selected / cancelled）に変換する。
  private toAcpOutcome(
    resolution: PermissionResolution,
  ): { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } {
    if (resolution.kind === 'option') {
      return { outcome: 'selected', optionId: resolution.optionId };
    }
    return { outcome: 'cancelled' };
  }
}
