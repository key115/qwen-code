/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve`（HTTP デーモン）の公開型定義をまとめたもの。
// - ServeOptions: デーモン起動オプション。commands/serve.ts が CLI 引数から組み立て、
//   run-qwen-serve.ts の runQwenServe() に渡す。上限値・タイムアウト・TLS・認証などの設定項目。
// - CapabilitiesEnvelope: `GET /capabilities` の応答形。クライアント（SDK・Web Shell）は
//   features を見て使える機能を判断する。
// - ServeAuthProvider*: 認証プロバイダー（モデル提供元）の一覧・インストール API の型。
// 多くのフィールドが `?`（オプショナル）なのは、後方互換のため「追加のみ（additive）」で
// プロトコルを拡張しており、古いデーモン/クライアントでは欠けている可能性があるため。

import {
  SERVE_FEATURES,
  type ServeFeature,
  type ServeProtocolVersions,
} from './capabilities.js';
// Import the canonical `PermissionPolicy` union from acp-bridge
// instead of inlining the string literals, so upstream changes
// are compiler-flagged here.
// 文字列リテラルを直書きせず、acp-bridge の正規の `PermissionPolicy` ユニオン型を import する。
// 上流が変わったときにここでコンパイルエラーとして検出されるようにするため。
import type { PermissionPolicy } from '@qwen-code/acp-bridge';
import type { DaemonMemoryBudget } from '@qwen-code/acp-bridge/daemonMemoryBudget';
// Type-only, so it is erased before the serve fast-path bundle closure check
// ever sees it. Reused only for the child-heap knob: `memoryPressureMode`
// happens to share the same two values today but is an independent switch, and
// aliasing them would couple whichever one gains `enforce` first to the other.
// 型のみの import なので、serve の高速起動パス（fast-path）のバンドル閉包チェックが見る前に消去される。
// 再利用するのは子プロセスのヒープ設定だけ: `memoryPressureMode` も今はたまたま同じ 2 つの値を持つが、
// 独立したスイッチであり、別名で共有すると先に `enforce` を得た方がもう一方まで縛ってしまう。
// 【補足】`import type` はコンパイル後の JavaScript から完全に消える import（型チェック専用）。
import type { ChildHeapMode } from '@qwen-code/acp-bridge/childHeapPolicy';
import type {
  AuthType,
  ModelWireApi,
  InputModalities,
  MemoryProjectScope,
} from '@qwen-code/qwen-code-core';

/**
 * Stage 1 daemon mode shape.
 *
 * `http-bridge` (Stage 1): production attempts to preheat the primary
 *   `qwen --acp` child and retries on first use after failure; trusted
 *   secondaries start one on demand, while untrusted secondaries do not.
 *   Multiple sessions in one runtime multiplex onto its child via the
 *   agent's native `connection.newSession()` (see
 *   `acp-integration/acpAgent.ts:194`),
 *   sharing the child's process / OAuth / file-cache / hierarchy-memory
 *   parse. The daemon pipes ACP NDJSON over HTTP/SSE. Same-session
 *   multi-client requests serialize through the bridge's per-session
 *   FIFO; cross-session requests on the same channel can run
 *   concurrently (the ACP layer demultiplexes by sessionId).
 * `native` (Stage 2+): in-process multi-session, AsyncLocalStorage; not yet
 *   implemented.
 *
 * 日本語
 * Stage 1 のデーモンモードの形。
 *
 * `http-bridge`（Stage 1）: 本番ではプライマリの `qwen --acp` 子プロセスを事前起動（preheat）しようとし、
 *   失敗した場合は初回利用時に再試行する。信頼済みのセカンダリワークスペースは必要時に 1 つ起動し、
 *   未信頼のセカンダリは起動しない。1 つのランタイム内の複数セッションは、エージェント本来の
 *   `connection.newSession()`（`acp-integration/acpAgent.ts:194` 参照）によってその子プロセス上に
 *   多重化され、子プロセスのプロセス / OAuth / ファイルキャッシュ / 階層メモリの解析結果を共有する。
 *   デーモンは ACP の NDJSON を HTTP/SSE 経由で中継する。同じセッションへの複数クライアントからの
 *   リクエストはブリッジのセッション単位 FIFO で直列化され、同じチャネル上の別セッション間の
 *   リクエストは並行に実行できる（ACP 層が sessionId で振り分ける）。
 * `native`（Stage 2 以降）: プロセス内マルチセッション、AsyncLocalStorage。未実装。
 */
export type ServeMode = 'http-bridge' | 'native';
// 【補足】ServeProfile: 'hosted-harness' はホスト型ハーネス（外部サービスに組み込まれる運用形態）向けのプロファイル。
// ServeChannelSelection: デーモン管理のワーカーで動かすチャネル（Telegram・DingTalk 等の外部連携、
// packages/channels/*）の選択。全部か、名前指定かの判別可能ユニオン。
export type ServeProfile = 'default' | 'hosted-harness';

export type ServeChannelSelection =
  | { mode: 'all' }
  | { mode: 'names'; names: string[] };

// 【補足】チャネルの Webhook 設定を読み込む元（ワークスペースと環境変数）。
export interface ChannelWebhookConfigSource {
  workspaceCwd: string;
  channelNames?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
}

// 【補足】デーモン起動オプション。数値上限の多くは「0 または Infinity で無効」という慣例に従う。
export interface ServeOptions {
  hostname: string;
  port: number;
  /** Launcher-owned Conversations working root, fixed until daemon restart. （起動側が所有する Conversations の作業ルート。デーモン再起動まで固定。） */
  conversationsDir?: string;
  /** Deployment boundary for provider selection and exposed surfaces. （プロバイダー選択と公開する API 面を決めるデプロイ上の区分。） */
  profile?: ServeProfile;
  /**
   * Bearer token required on every request. Optional when bound to loopback
   * (developer convenience). On a non-loopback bind with neither this option
   * nor QWEN_SERVER_TOKEN set, runQwenServe generates an ephemeral bearer and
   * prints it once instead of refusing; read it back from
   * `RunHandle.resolvedToken` — the only programmatic channel: the generated
   * value is never written back into `QWEN_SERVER_TOKEN` in the daemon's own
   * environment (spawned channel workers receive it as `QWEN_DAEMON_TOKEN`).
   * An explicitly empty value is a supplied source, not an absent one, and
   * still fails the remote-bind check.
   *
   * 日本語
   * すべてのリクエストに要求する Bearer トークン。ループバック（127.0.0.1 等）にバインドする場合は
   * 任意（開発者の利便性のため）。非ループバックにバインドし、このオプションも QWEN_SERVER_TOKEN も
   * 無い場合、runQwenServe は起動を拒否する代わりに一時的な Bearer トークンを生成して 1 度だけ表示する。
   * その値は `RunHandle.resolvedToken` で読み戻せる — これが唯一のプログラム上の取得経路で、生成値は
   * デーモン自身の環境の `QWEN_SERVER_TOKEN` には書き戻されない（起動したチャネルワーカーには
   * `QWEN_DAEMON_TOKEN` として渡される）。明示的な空文字は「指定なし」ではなく「指定された値」として
   * 扱われ、リモートバインドのチェックに失敗する。
   */
  token?: string;
  /**
   * Print the token-bearing QR even when it would be withheld —
   * an operator-supplied (stable) token on captured (non-TTY) stdout. The
   * default suppression keeps stable credentials out of collected logs; this
   * opt-in declares the log pipeline as trusted as the daemon host. An
   * explicit value (either polarity) wins over the `serve.tokenQr` setting;
   * `undefined` means the flag was omitted and the setting applies. `true`
   * has no effect for generated tokens or interactive terminals, where the QR
   * already prints; `false` suppresses it on every path, including those two
   * — a generated bearer still reaches the operator as its own plain-text
   * line, so the veto costs access to nothing.
   *
   * 日本語
   * 通常なら表示を控える場合でも、トークン入りの QR コードを表示する — 控える場合とは、運用者が
   * 指定した（固定の）トークンで、stdout が端末でなくキャプチャされている（非 TTY）場合。既定で
   * 抑止するのは、固定の資格情報を収集されるログに残さないため。このオプトインは、ログの経路が
   * デーモンホストと同程度に信頼できることを宣言する。明示的な値（true/false いずれも）は
   * `serve.tokenQr` 設定より優先され、`undefined` はフラグ省略を意味し設定が適用される。生成トークンや
   * 対話端末では既に QR が表示されるので `true` は効果がない。`false` はその 2 つを含むすべての経路で
   * 抑止する — 生成された Bearer は独立した平文の行として運用者に届くので、拒否しても何も失わない。
   */
  tokenQr?: boolean;
  mode: ServeMode;
  /** Registration capacity, including primary and user scratch workspaces.
   * Defaults to QWEN_SERVE_MAX_WORKSPACES or 256; accepts integers 1..256.
   *
   * 日本語
   * 登録できるワークスペースの数（プライマリとユーザーの一時作業用ワークスペースを含む）。
   * 既定は QWEN_SERVE_MAX_WORKSPACES または 256。1〜256 の整数を受け付ける。
   */
  maxRegisteredWorkspaces?: number;
  /**
   * Per-workspace cap on concurrent live sessions. Once a runtime's
   * `bridge.sessionCount` reaches
   * this, new `POST /session` requests that would spawn fresh sessions
   * return 503. Attaching to an existing session (same workspace under
   * `sessionScope: 'single'`) still works — so an idle daemon doesn't
   * block reconnects from existing users. Defaults to 32: comfortably
   * above single-user usage, well below the design's N≈50 cliff where
   * per-session RSS (~30–50 MB) and FD pressure start to bite. Set to
   * `0` or `Infinity` to disable.
   *
   * This is a fairness and FD lever rather than a memory lever. Sessions
   * multiplex onto their workspace's single ACP child, so per-session RSS is
   * spent inside that child's heap, which nothing currently bounds beyond
   * V8's own ceiling.
   *
   * 日本語
   * ワークスペースごとの同時稼働セッション数の上限。ランタイムの `bridge.sessionCount` がこの値に
   * 達すると、新規セッションを生成する `POST /session` は 503 を返す。既存セッションへの接続
   * （`sessionScope: 'single'` で同じワークスペース）は引き続き可能 — 既存ユーザーの再接続を妨げない。
   * 既定は 32: 単一ユーザーの利用には十分余裕があり、セッションごとの RSS（約 30〜50 MB）と
   * ファイルディスクリプタ（FD）の圧迫が効き始める設計上の限界 N≈50 を十分下回る。`0` または
   * `Infinity` で無効。
   *
   * これはメモリではなく、公平性と FD のための調整項目。セッションはワークスペースの単一の ACP 子
   * プロセスに多重化されるので、セッションごとの RSS はその子プロセスのヒープ内で消費され、
   * 現状それを制限するのは V8 自身の上限だけである。
   */
  maxSessions?: number;
  /**
   * Non-negative integer cap on concurrent live sessions across all workspace
   * runtimes. `runQwenServe` defaults to 800 when registration capacity exceeds
   * 25; otherwise it derives the default from the per-workspace cap and startup
   * workspace count when several startup/restored workspaces are present.
   * Direct embeds may leave it unlimited. Dynamic registration does not
   * recompute it. `0` or `Infinity` disables the cap.
   *
   * 日本語
   * 全ワークスペースランタイムを通した同時稼働セッション数の上限（非負整数）。`runQwenServe` は
   * 登録容量が 25 を超える場合は既定値 800 を使い、そうでなく起動時/復元されたワークスペースが
   * 複数ある場合は、ワークスペース単位の上限と起動時のワークスペース数から既定値を導く。
   * 直接埋め込みでは無制限のままにしてもよい。動的な登録では再計算しない。`0` または `Infinity` で無効。
   * 【補足】判定は total-session-admission.ts の createTotalSessionAdmissionController が行う。
   */
  maxTotalSessions?: number;
  /**
   * Load-based admission for fresh child spawns. When enabled (the
   * default), a periodic monitor refuses new sessions with 503
   * `system_overloaded` while host load stays past its enter threshold
   * corroborated by daemon event-loop lag, or while event-loop lag alone
   * is severe; live sessions and the control plane are never gated.
   * `false` disables the monitor entirely.
   *
   * 日本語
   * 新規の子プロセス起動に対する負荷ベースの受け入れ制御。有効時（既定）は定期的なモニターが、
   * ホストの負荷が開始しきい値を超えたままでデーモンのイベントループ遅延もそれを裏付けている間、
   * またはイベントループ遅延だけでも深刻な間、新規セッションを 503 `system_overloaded` で拒否する。
   * 稼働中のセッションとコントロールプレーン（管理系 API）は制限されない。`false` でモニターを完全に無効化する。
   */
  loadAdmission?: boolean;
  /**
   * Per-session cap on accepted prompts that have not settled yet.
   * Defaults to 5. `0` or `Infinity` disables the cap.
   *
   * 日本語
   * セッションごとの、受け付け済みでまだ完了していないプロンプト数の上限。既定は 5。
   * `0` または `Infinity` で無効。
   */
  maxPendingPromptsPerSession?: number;
  /**
   * Listener-level TCP connection cap (`server.maxConnections`).
   * Defaults to 256 — bounds the raw socket count regardless of
   * session count, so a slow / phantom SSE client can't pin the
   * daemon's FD table even when it isn't holding a live ACP session.
   * `0` (or `Infinity`) disables the cap by leaving
   * `server.maxConnections` unset, which falls back to Node's
   * built-in unlimited default. We avoid actually setting
   * `server.maxConnections = 0` because on Node 22 that causes the
   * listener to refuse EVERY connection.
   * NaN / negative values throw at boot. Independent of
   * `maxSessions` because one session can have many SSE subscribers
   * (default cap 64) plus short-lived REST calls.
   *
   * 日本語
   * リスナー単位の TCP 接続数の上限（`server.maxConnections`）。既定は 256 — セッション数に関係なく
   * 生ソケット数を制限するので、遅い/幽霊の SSE クライアントが稼働中の ACP セッションを持っていなくても
   * デーモンの FD テーブルを占有し続けることはできない。`0`（または `Infinity`）は `server.maxConnections`
   * を未設定のままにして上限を無効化し、Node 組み込みの無制限の既定に戻る。実際に
   * `server.maxConnections = 0` を設定しないのは、Node 22 ではリスナーがすべての接続を拒否してしまうため。
   * NaN や負の値は起動時に例外になる。`maxSessions` と独立しているのは、1 セッションが多数の SSE
   * 購読者（既定の上限 64）と短命の REST 呼び出しを持ちうるため。
   */
  maxConnections?: number;
  /**
   * Admission cap on concurrent long-lived streams (issue #17554): every
   * SSE surface — REST session events, agent session-events, session and
   * workspace generation, artifact-library and side-question streams, the
   * hosted-harness event handler — plus the ACP SSE and WebSocket
   * transports. Long-lived streams share the listener's `maxConnections`
   * quota with short requests; without a separate ceiling a fleet of idle
   * or stalled streams can occupy every listener slot, after which Node
   * closes new sockets at accept time WITHOUT an HTTP response — taking
   * `/health` and the Web Shell down with them. When unset, the cap derives
   * from the effective listener cap (80%, leaving ≥20% headroom for short
   * requests); when the listener cap is disabled the derived cap is
   * disabled too. While the cap is enabled, the pairing listeners
   * (local-control / remote-access) are additionally clamped at 80% of
   * their own 64-socket budget. Streams at the cap are rejected with
   * `503` + `Retry-After` instead of a silent socket close (ACP WebSocket
   * upgrades get a body-less 503 before the upgrade). `0` (or `Infinity`)
   * disables the cap explicitly. NaN / negative values throw at boot.
   *
   * 日本語
   * 同時に開いている長時間ストリームの受け入れ上限（issue #17554）: すべての SSE 面 — REST の
   * セッションイベント、エージェントのセッションイベント、セッション/ワークスペースの生成処理、
   * アーティファクトライブラリと横道の質問（side-question）のストリーム、ホスト型ハーネスのイベント
   * ハンドラ — に加え、ACP の SSE と WebSocket トランスポートが対象。長時間ストリームは短いリクエストと
   * リスナーの `maxConnections` の枠を共有する。別の上限が無いと、アイドルや停滞したストリームの群れが
   * リスナーのスロットをすべて占有し、その後 Node は新しいソケットを HTTP 応答なしで accept 時に閉じる —
   * `/health` や Web Shell まで巻き添えで落ちる。未設定の場合、上限は有効なリスナー上限から導かれる
   * （80%。短いリクエスト用に 20% 以上の余裕を残す）。リスナー上限が無効なら導出された上限も無効。
   * 上限が有効な間、ペアリング用リスナー（local-control / remote-access）は、それぞれ自身の
   * 64 ソケットの予算の 80% にも追加で制限される。上限に達したストリームは、黙ってソケットを閉じる
   * 代わりに `503` + `Retry-After` で拒否される（ACP WebSocket のアップグレードは、アップグレード前に
   * 本文なしの 503 を受け取る）。`0`（または `Infinity`）で明示的に無効化。NaN や負の値は起動時に例外。
   * 【補足】判定と計数は sse-occupancy.ts が担当する。
   */
  maxSseConnections?: number;
  /**
   * Per-session SSE replay ring depth. Threaded into the bridge as
   * `BridgeOptions.eventRingSize` and used at every `new EventBus(...)`
   * construction site. Defaults to 8000. Must be a positive
   * finite integer — `0` / `NaN` / negative fail at boot. Larger
   * rings let clients with longer reconnect gaps replay more history only
   * while the separate `eventRingMaxBytes` budget has room.
   *
   * 日本語
   * セッションごとの SSE 再送用リングバッファの深さ（件数）。`BridgeOptions.eventRingSize` として
   * ブリッジに渡され、すべての `new EventBus(...)` の生成箇所で使われる。既定は 8000。正の有限整数で
   * なければならない — `0` / `NaN` / 負の値は起動時に失敗する。リングを大きくすると、再接続までの間隔が
   * 長いクライアントもより多くの履歴を再送できるが、それは別の `eventRingMaxBytes` の予算に余裕がある間だけ。
   */
  eventRingSize?: number;
  /**
   * Per-session retained SSE ring byte cap, including the latest full commands
   * snapshot. Threaded into `BridgeOptions.eventRingMaxBytes`. Defaults to
   * 8 MiB. Must be a positive safe integer up to 256 MiB, never unlimited.
   *
   * 日本語
   * セッションごとに保持する SSE リングのバイト数上限（最新のコマンド一覧の完全なスナップショットを含む）。
   * `BridgeOptions.eventRingMaxBytes` に渡される。既定は 8 MiB。256 MiB 以下の正の安全な整数で
   * なければならず、無制限にはできない。
   */
  eventRingMaxBytes?: number;
  /**
   * Per-session in-memory compacted replay snapshot byte cap. Threaded into
   * `BridgeOptions.compactedReplayMaxBytes`. Defaults to 4 MiB. Must be a
   * positive safe integer; there is no unlimited sentinel.
   *
   * 日本語
   * セッションごとの、メモリ上の圧縮済みリプレイスナップショットのバイト数上限。
   * `BridgeOptions.compactedReplayMaxBytes` に渡される。既定は 4 MiB。正の安全な整数でなければならず、
   * 無制限を表す番兵値はない。
   */
  compactedReplayMaxBytes?: number;
  /**
   * Per-session BASELINE cap on replay entries retained in the in-flight
   * live journal. Compatible text/thought chunks share bounded entries.
   * Threaded into `BridgeOptions.maxJournalEvents`. Defaults to 10 000.
   * Must be a positive safe integer.
   *
   * Growth semantics: leaving BOTH this and `maxJournalBytes` unset enables
   * adaptive growth — the daemon raises a breaching session's caps within a
   * pool derived from the memory budget. Pinning either one fixes both
   * dimensions at the configured baselines and disables growth entirely.
   *
   * 日本語
   * セッションごとの、実行中ライブジャーナル（進行中ターンのイベント記録）に保持するリプレイ項目数の
   * 基準（BASELINE）上限。互換性のあるテキスト/思考（thought）チャンクは上限付きの項目を共有する。
   * `BridgeOptions.maxJournalEvents` に渡される。既定は 10 000。正の安全な整数でなければならない。
   *
   * 拡張の仕組み: これと `maxJournalBytes` の両方を未設定にすると適応的な拡張が有効になる —
   * デーモンは上限を超えたセッションの上限を、メモリ予算から導いたプールの範囲内で引き上げる。
   * どちらか一方でも固定すると、両方の次元が設定された基準値に固定され、拡張は完全に無効になる。
   */
  maxJournalEvents?: number;
  /**
   * Per-session BASELINE source-event byte cap on the in-flight live
   * journal. Truncation drops whole entries, so the retained tail can be
   * much smaller than the cap. Threaded into `BridgeOptions.maxJournalBytes`.
   * Defaults to 8 MiB. Must be a positive safe integer.
   *
   * Growth semantics: leaving BOTH this and `maxJournalEvents` unset
   * enables adaptive growth — the daemon raises a breaching session's caps
   * within a pool derived from the memory budget. Pinning either one fixes
   * both dimensions at the configured baselines and disables growth
   * entirely.
   *
   * 日本語
   * セッションごとの、実行中ライブジャーナルの元イベントのバイト数の基準上限。切り詰めは項目単位で
   * 行うので、保持される末尾は上限よりかなり小さくなりうる。`BridgeOptions.maxJournalBytes` に渡される。
   * 既定は 8 MiB。正の安全な整数でなければならない。
   *
   * 拡張の仕組み: これと `maxJournalEvents` の両方を未設定にすると適応的な拡張が有効になる —
   * デーモンは上限を超えたセッションの上限を、メモリ予算から導いたプールの範囲内で引き上げる。
   * どちらか一方でも固定すると、両方の次元が設定された基準値に固定され、拡張は完全に無効になる。
   */
  maxJournalBytes?: number;
  /**
   * Absolute workspace path this daemon binds as its primary workspace.
   * The CLI parser accepts repeated `--workspace` values to register isolated
   * runtimes, but this public option remains the primary workspace string so
   * existing embeds do not need to understand the internal runtime registry.
   *
   * `POST /session` calls whose `cwd` doesn't canonicalize to this
   * path, or to another registered runtime's canonical workspace, are
   * rejected with `400 workspace_mismatch`. Clients may also omit `cwd` —
   * the route falls back to this primary path.
   *
   * Defaults to `process.cwd()` when omitted.
   *
   * 日本語
   * このデーモンがプライマリワークスペースとしてバインドする絶対パス。CLI パーサーは分離された
   * ランタイムを登録するために `--workspace` の繰り返し指定を受け付けるが、この公開オプションは
   * プライマリワークスペースの文字列のままにしてあり、既存の埋め込み利用者が内部のランタイム
   * レジストリを理解しなくて済むようにしている。
   *
   * `cwd` がこのパス、または他の登録済みランタイムの正規化済みワークスペースに正規化されない
   * `POST /session` 呼び出しは `400 workspace_mismatch` で拒否される。クライアントは `cwd` を
   * 省略してもよく、その場合ルートはこのプライマリパスにフォールバックする。
   *
   * 省略時は `process.cwd()`。
   */
  workspace?: string;
  /**
   * @deprecated Project memory uses the registered workspace path.
   *   （非推奨。プロジェクトメモリは登録済みワークスペースのパスを使う。）
   */
  memoryProjectScope?: MemoryProjectScope;
  /**
   * When true, refuses to boot without a bearer
   * token — even on loopback. Loopback's no-token developer default
   * is convenient for local prototyping but unsafe to ship inside
   * shared dev environments / CI runners / multi-tenant workstations
   * (any local user can hit `127.0.0.1:4170` and drive the agent).
   * `--require-auth` opts the operator into "token mandatory"
   * regardless of bind interface; the global `bearerAuth` middleware
   * then gates every route, including `/health`.
   *
   * Default `false` so existing single-user loopback workflows keep
   * working bit-for-bit. Non-loopback binds already require a token
   * irrespective of this flag.
   *
   * 日本語
   * true の場合、Bearer トークンなしでは起動を拒否する — ループバックでも同様。ループバックでの
   * トークン不要という開発者向けの既定はローカルの試作には便利だが、共有の開発環境 / CI ランナー /
   * マルチテナントのワークステーションに載せるには危険（ローカルのどのユーザーでも `127.0.0.1:4170` に
   * アクセスしてエージェントを操作できる）。`--require-auth` を指定すると、バインドするインターフェースに
   * 関係なく「トークン必須」になり、グローバルな `bearerAuth` ミドルウェアが `/health` を含む全ルートを
   * 保護する。
   *
   * 既定は `false` なので、既存の単一ユーザーのループバック運用はまったく同じように動き続ける。
   * 非ループバックのバインドはこのフラグに関係なく既にトークンを必須としている。
   */
  requireAuth?: boolean;
  /**
   * Opt in to direct session shell execution. The effective policy also
   * requires either a configured bearer token or trusted-loopback mode, plus
   * a session-bound client id.
   *
   * 日本語
   * セッションからの直接シェル実行を有効にする（オプトイン）。実際のポリシーでは、さらに設定済みの
   * Bearer トークンか信頼済みループバックモードのいずれかと、セッションに紐付いたクライアント ID が必要。
   */
  enableSessionShell?: boolean;
  /**
   * Path to a PEM certificate file. When both `tlsCert` and `tlsKey`
   * are set, the daemon serves over HTTPS (`https.createServer`) instead
   * of plain HTTP. Both must be provided together. The main motivation is
   * mobile/cross-device access: browsers only expose secure-context APIs
   * (`getUserMedia` for voice input, WebRTC) over HTTPS or `localhost`, so
   * a LAN IP like `192.168.x.x` needs TLS. Scope is TLS termination only —
   * no auto-generation, no ACME. TLS is orthogonal to the bearer-token
   * auth layer; both still apply on non-loopback binds.
   *
   * 日本語
   * PEM 形式の証明書ファイルのパス。`tlsCert` と `tlsKey` の両方が設定されると、デーモンは通常の HTTP
   * の代わりに HTTPS（`https.createServer`）で待ち受ける。両方を一緒に指定する必要がある。主な動機は
   * モバイル/別端末からのアクセス: ブラウザはセキュアコンテキスト専用の API（音声入力の
   * `getUserMedia`、WebRTC）を HTTPS か `localhost` でしか公開しないので、`192.168.x.x` のような LAN の
   * IP には TLS が必要になる。範囲は TLS の終端だけ — 証明書の自動生成も ACME もしない。TLS は Bearer
   * トークン認証層とは独立しており、非ループバックのバインドでは両方が適用される。
   */
  tlsCert?: string;
  /**
   * Path to a PEM private key file. See `tlsCert` — both must be set
   * together to enable HTTPS.
   *
   * 日本語
   * PEM 形式の秘密鍵ファイルのパス。`tlsCert` を参照 — HTTPS を有効にするには両方を一緒に設定する。
   */
  tlsKey?: string;
  /**
   * Serve the built Web Shell SPA at the daemon root (default true). Set
   * false (the CLI's `--no-web`) for an API-only daemon. No effect when the
   * Web Shell assets aren't present in the build.
   *
   * 日本語
   * ビルド済みの Web Shell SPA（ブラウザ UI）をデーモンのルートで配信する（既定 true）。API のみの
   * デーモンにするには false（CLI の `--no-web`）。ビルドに Web Shell のアセットが無い場合は効果なし。
   */
  serveWebShell?: boolean;
  /**
   * Cap on live MCP clients spawned inside the
   * ACP child for the bound workspace. When set, the daemon
   * forwards `QWEN_SERVE_MCP_CLIENT_BUDGET` to the child's env so
   * core's `McpClientManager` picks it up. Combined with
   * `mcpBudgetMode`:
   *   - `warn` (default when budget set): no refusal, snapshot
   *     surfaces `status: 'warning'` at >=75% of budget.
   *   - `enforce`: connects past the cap are refused, per-server
   *     cell shows `disabledReason: 'budget'`, deterministic by
   *     `Object.entries(mcpServers)` declaration order.
   *   - `off`: no accounting-driven enforcement (the implicit
   *     default when no budget is configured).
   *
   * Positive integer required; non-positive / NaN values throw at
   * boot.
   *
   * 日本語
   * バインドしたワークスペースの ACP 子プロセス内で起動される、稼働中の MCP クライアント数の上限。
   * 設定するとデーモンは子プロセスの環境変数に `QWEN_SERVE_MCP_CLIENT_BUDGET` を渡し、core の
   * `McpClientManager` がそれを読み取る。`mcpBudgetMode` と組み合わせて:
   *   - `warn`（予算設定時の既定）: 拒否はせず、予算の 75% 以上でスナップショットに
   *     `status: 'warning'` を出す。
   *   - `enforce`: 上限を超える接続は拒否され、サーバーごとの欄に `disabledReason: 'budget'` が
   *     表示される。どれが拒否されるかは `Object.entries(mcpServers)` の宣言順で決定的。
   *   - `off`: 集計に基づく強制はしない（予算未設定時の暗黙の既定）。
   *
   * 正の整数が必須。0 以下や NaN は起動時に例外になる。
   */
  mcpClientBudget?: number;
  /**
   * Enforcement mode for `mcpClientBudget`.
   * Boot rejects `enforce` without a budget; otherwise resolves to
   * `warn` when budget set / `off` when budget unset.
   *
   * 日本語
   * `mcpClientBudget` の強制モード。予算なしの `enforce` は起動時に拒否される。それ以外では、
   * 予算設定時は `warn`、未設定時は `off` に解決される。
   */
  mcpBudgetMode?: 'enforce' | 'warn' | 'off';
  /**
   * Whether the daemon advertises the
   * `mcp_workspace_pool` + `mcp_pool_restart` capability tags.
   *
   * 日本語
   * デーモンが `mcp_workspace_pool` と `mcp_pool_restart` の機能（capability）タグを公開するかどうか。
   */
  mcpPoolActive?: boolean;
  /**
   * Total memory budget in MB for the whole daemon process tree — the root
   * plus every `qwen --acp` child it spawns. When unset, derived as half of
   * the cgroup-constrained or host memory.
   *
   * `childHeapMode: 'admit'` limits child starts using the modeled slot count;
   * `observe` only reports the partition. Experimental `enforce` also applies
   * the fixed modeled old-space ceiling to each managed child. It does not
   * bound total process RSS.
   *
   * 日本語
   * デーモンのプロセスツリー全体（ルートと、それが起動するすべての `qwen --acp` 子プロセス）の
   * メモリ予算（MB）。未設定時は cgroup で制限されたメモリ、またはホストのメモリの半分から導出する。
   *
   * `childHeapMode: 'admit'` はモデル化したスロット数で子プロセスの起動を制限する。`observe` は
   * 分割結果を報告するだけ。実験的な `enforce` はさらに、管理下の各子プロセスにモデル化した固定の
   * old-space（V8 の古い世代ヒープ）上限を適用する。プロセス全体の RSS は制限しない。
   */
  memoryBudgetMb?: number;
  /**
   * Whether the daemon derives and acts on a memory-pressure level.
   *
   * `observe` (default) reports the level alongside the raw figures and raises
   * a status issue when it leaves `normal`. `off` still reports the figures —
   * the point of this phase is to gather data, including from deployments that
   * do not want the signal acting on them yet — but raises no issue, so the
   * daemon's overall `status` rollup is unchanged.
   *
   * There is deliberately no `enforce`: nothing here remediates, and a value a
   * caller can pass but never use is a dead switch. It arrives with the
   * enforcement.
   *
   * 日本語
   * デーモンがメモリ逼迫レベルを導出し、それに基づいて動くかどうか。
   *
   * `observe`（既定）は生の数値と一緒にレベルを報告し、`normal` から外れたらステータス上の問題
   * （issue）を出す。`off` でも数値は報告する — この段階の目的はデータ収集で、まだシグナルに
   * 動作させたくないデプロイからも集めるため — が問題は出さないので、デーモン全体の `status`
   * 集約は変わらない。
   *
   * `enforce` は意図的に用意していない: ここには何も是正処理が無く、呼び出し側が渡せても使われない値は
   * 無意味なスイッチ（dead switch）になる。強制機能が実装されるときに追加される。
   */
  memoryPressureMode?: 'off' | 'observe';
  /**
   * Whether the daemon models a per-child heap partition of the budget.
   *
   * `observe` (default) computes the partition and counts the spawns it would
   * have refused; nothing is applied. `admit` enforces only the child count,
   * retaining the legacy heap arguments. Experimental `enforce` also applies
   * the fixed modeled old-space ceiling to each managed child. A zero refusal
   * count does not prove the workload fits that ceiling. `off` models nothing.
   *
   * 日本語
   * デーモンが予算を子プロセスごとのヒープに分割してモデル化するかどうか。
   *
   * `observe`（既定）は分割を計算し、拒否していたはずの起動数を数えるが、何も適用しない。`admit` は
   * 子プロセス数だけを強制し、従来のヒープ引数を維持する。実験的な `enforce` はさらに、管理下の各子
   * プロセスにモデル化した固定の old-space 上限を適用する。拒否数がゼロでも、ワークロードがその上限に
   * 収まることの証明にはならない。`off` は何もモデル化しない。
   */
  childHeapMode?: ChildHeapMode;
  /**
   * Resolved once at boot by `runQwenServe` for journal growth and the child
   * policy, and reported under `limits.memory` on `GET /daemon/status`.
   * Not an operator input.
   *
   * 日本語
   * 起動時に `runQwenServe` が 1 度だけ解決し、ジャーナルの拡張と子プロセスのポリシーに使い、
   * `GET /daemon/status` の `limits.memory` に報告する。運用者が入力する値ではない。
   */
  daemonMemoryBudget?: DaemonMemoryBudget;
  /**
   * Required external pre-execution policy for managed ACP tools. Omitted
   * means fully off. The token remains daemon-local and is never forwarded to
   * the ACP child or any executor environment.
   *
   * 日本語
   * 管理下の ACP ツールに対する、必須の外部実行前ポリシー（ツール実行前に外部エンドポイントへ
   * 可否を問い合わせる）。省略時は完全に無効。トークンはデーモン内に留まり、ACP 子プロセスや
   * どの実行環境にも転送されない。
   */
  externalToolGuard?: {
    mode: 'required';
    endpoint: string;
    token: string;
    timeoutMs?: number;
  };
  /**
   * Cross-origin allowlist for browser clients
   * deployments.
   *
   * 日本語
   * ブラウザクライアントを使うデプロイ向けの、クロスオリジン（CORS）許可リスト。
   */
  allowOrigins?: string[];
  /**
   * Allow auth provider baseUrl values that point at localhost/private
   * networks. Off by default because the daemon exposes this as an HTTP
   * mutation; local development can opt in explicitly for local model
   * endpoints.
   *
   * 日本語
   * 認証プロバイダーの baseUrl に localhost やプライベートネットワークを指す値を許可する。デーモンは
   * これを HTTP の変更操作として公開するため既定ではオフ（SSRF 対策）。ローカル開発ではローカルの
   * モデルエンドポイント用に明示的にオプトインできる。
   */
  allowPrivateAuthBaseUrl?: boolean;
  /**
   * Server-side wallclock cap on a single
   * `POST /session/:id/prompt` from receipt to completion.
   *
   * 日本語
   * 1 回の `POST /session/:id/prompt` について、受信から完了までのサーバー側の実時間上限。
   */
  promptDeadlineMs?: number;
  /**
   * Build every ordinary workspace runtime's Bridge with paired Legacy and
   * Managed engines. No Managed engine exists for these hosts yet, so new
   * sessions run on Legacy with a durable owner and Managed owners are
   * refused on restore.
   *
   * 日本語
   * 通常のすべてのワークスペースランタイムの Bridge を、Legacy と Managed のペアのエンジンで構築する。
   * これらのホストにはまだ Managed エンジンが存在しないので、新規セッションは永続的な所有情報付きで
   * Legacy 上で動き、Managed 所有のセッションは復元時に拒否される。
   * 【補足】実装は session-execution-engine-selector.ts。
   */
  experimentalPairedEngines?: boolean;
  /** Mount the experimental resident Managed Gateway and Tool Runtime path. （実験的な常駐 Managed Gateway と Tool Runtime の経路をマウントする。） */
  experimentalManagedAgents?: boolean;
  /** Expose the private authenticated Tool-only Runtime worker protocol. （認証付きの非公開「ツール専用 Runtime ワーカー」プロトコルを公開する。） */
  experimentalManagedRuntimeWorker?: boolean;
  experimentalManagedRuntimeAutoLocal?: boolean;
  /** Use a remote Runtime worker origin instead of the local provider. （ローカルのプロバイダーの代わりにリモートの Runtime ワーカーのオリジンを使う。） */
  experimentalManagedRuntimeUrl?: string;
  /** Bearer credential used only for the remote Runtime worker. （リモートの Runtime ワーカーにだけ使う Bearer 資格情報。） */
  experimentalManagedRuntimeToken?: string;
  /** Java Runtime Broker origin used only by the Hosted Harness profile. （Hosted Harness プロファイルだけが使う Java 製 Runtime Broker のオリジン。） */
  managedRuntimeBrokerUrl?: string;
  /** Service credential used only for Harness-to-Broker calls. （Harness から Broker への呼び出しにだけ使うサービス資格情報。） */
  managedRuntimeBrokerToken?: string;
  /** Deployment-generated digest for the Hosted Harness private contract. （Hosted Harness の非公開契約について、デプロイ時に生成されるダイジェスト。） */
  hostedHarnessCapabilityDigest?: string;
  /**
   * Per-SSE-connection writer stall budget (ms). A stream whose write is
   * stuck waiting for `drain` (the consumer stopped reading) for longer
   * than this budget is force-evicted with a terminal `client_evicted`
   * frame. When unset, a default 60s budget applies — the reaper only
   * fires on backpressure stalls, so healthy idle streams are never
   * evicted and the normal write path pays no per-chunk timestamp cost.
   * Direct embeds may pass `0` to disable the reaper; the CLI flag
   * validates positive integers.
   *
   * 日本語
   * SSE 接続ごとの書き込み停滞の許容時間（ms）。書き込みが `drain` 待ちで（消費側が読み取りを止めて）
   * この時間より長く止まっているストリームは、終端の `client_evicted` フレーム付きで強制的に退去させられる。
   * 未設定時は既定の 60 秒が適用される — reaper はバックプレッシャーによる停滞でしか発火しないので、
   * 健全なアイドルストリームは決して退去させられず、通常の書き込み経路でチャンクごとのタイムスタンプ
   * 記録のコストもかからない。直接埋め込みでは `0` を渡して reaper を無効化できる。CLI フラグは正の整数を検証する。
   */
  writerIdleTimeoutMs?: number;
  /** ACP child auto-reap delay. Keepalive windows may extend it. （ACP 子プロセスを自動回収するまでの遅延。keepalive の期間によって延長されることがある。） */
  channelIdleTimeoutMs?: number;
  /** Session reaper scan interval in ms. 0 = disabled. Default: 60000. （セッション回収処理の走査間隔（ms）。0 で無効。既定は 60000。） */
  sessionReapIntervalMs?: number;
  /** Session idle timeout in ms. 0 = disabled. Default: 1800000 (30 min). （セッションのアイドルタイムアウト（ms）。0 で無効。既定は 1800000（30 分）。） */
  sessionIdleTimeoutMs?: number;
  /**
   * Grace period after a prompt settles before an otherwise-idle session may
   * be auto-closed, in ms. 0 = disabled (original behavior). Set to a value
   * greater than the client's max SSE poll interval to prevent session rebuilds
   * for poll-based clients. Default: 0.
   *
   * 日本語
   * プロンプトが完了してから、他にアイドルなセッションを自動クローズしてよくなるまでの猶予（ms）。
   * 0 で無効（元の挙動）。クライアントの SSE ポーリング間隔の最大値より大きな値にすると、
   * ポーリング型クライアントでセッションが作り直されるのを防げる。既定は 0。
   */
  sessionPromptSettledCloseGraceMs?: number;
  /**
   * ACP child request timeout, including the `initialize` handshake,
   * in ms. Must be a positive
   * integer. Default: 10000 (10 s).
   *
   * 日本語
   * ACP 子プロセスへのリクエストのタイムアウト（`initialize` ハンドシェイクを含む、ms）。正の整数で
   * なければならない。既定は 10000（10 秒）。
   */
  initializeTimeoutMs?: number;
  /**
   * ACP session load/resume timeout in ms. Defaults to 60000 (60 s), raised
   * to an explicitly set initialize timeout when that value is larger. An
   * explicit value here wins outright, including below the default.
   *
   * 日本語
   * ACP セッションの load/resume のタイムアウト（ms）。既定は 60000（60 秒）で、明示的に設定された
   * initialize タイムアウトの方が大きければその値まで引き上げられる。ここに明示した値は、既定より
   * 小さい場合も含めて無条件に優先される。
   */
  sessionRestoreTimeoutMs?: number;
  /**
   * Wall-clock timeout in ms for a human permission or `ask_user_question`
   * response in daemon mode. 0 = disabled. Default: 0 (wait until an explicit
   * decision or session lifecycle cancellation).
   *
   * 日本語
   * デーモンモードで、人間による権限確認や `ask_user_question` の応答を待つ実時間タイムアウト（ms）。
   * 0 で無効。既定は 0（明示的な判断か、セッションのライフサイクルによるキャンセルまで待つ）。
   */
  permissionResponseTimeoutMs?: number;
  /**
   * Enable per-tier HTTP rate limiting. Off by default. When enabled,
   * requests exceeding per-tier limits receive 429 + Retry-After.
   *
   * 日本語
   * 区分（tier）ごとの HTTP レート制限を有効にする。既定はオフ。有効時は、区分ごとの上限を超えた
   * リクエストに 429 + Retry-After を返す。
   */
  rateLimit?: boolean;
  /** Max prompt requests per window per key (default 10). Requires --rate-limit. （キーごと・時間窓ごとのプロンプト要求の最大数（既定 10）。--rate-limit が必要。） */
  rateLimitPrompt?: number;
  /** Max mutation requests per window per key (default 30). Requires --rate-limit. （キーごと・時間窓ごとの変更系要求の最大数（既定 30）。--rate-limit が必要。） */
  rateLimitMutation?: number;
  /** Max read requests per window per key (default 120). Requires --rate-limit. （キーごと・時間窓ごとの読み取り要求の最大数（既定 120）。--rate-limit が必要。） */
  rateLimitRead?: number;
  /** Rate limit window duration in ms (default 60000). Requires --rate-limit. （レート制限の時間窓の長さ（ms、既定 60000）。--rate-limit が必要。） */
  rateLimitWindowMs?: number;
  /**
   * Accept client-hosted MCP servers over the daemon WS (issue #5626,
   * Phase 2 "reverse tool channel"). When enabled, a connected WS client may
   * send `mcp_register` / `mcp_message` / `mcp_unregister` frames so the
   * daemon's agent can call tools that execute in the client (e.g. the Chrome
   * extension's browser tools). `runQwenServe` only enables this when a caller
   * or environment variable opts in.
   *
   * 日本語
   * クライアント側でホストされる MCP サーバーを、デーモンの WS 経由で受け付ける（issue #5626、
   * Phase 2「逆方向ツールチャネル」）。有効時、接続中の WS クライアントは `mcp_register` /
   * `mcp_message` / `mcp_unregister` フレームを送れるので、デーモンのエージェントはクライアント側で
   * 実行されるツール（例: Chrome 拡張のブラウザツール）を呼び出せる。`runQwenServe` がこれを有効に
   * するのは、呼び出し側か環境変数がオプトインした場合だけ。
   */
  clientMcpOverWs?: boolean;
  /**
   * Tunnel raw CDP to a real browser tab over the reverse `/acp` WS
   * (Plan C "CDP tunnel", issue #5626). When enabled, a loopback CDP client can
   * connect to a new `/cdp` WebSocket and drive ONE real tab via the extension's
   * `chrome.debugger`, reusing browser automation tools. `runQwenServe` enables this for
   * Chrome extension origins or explicit env opt-in; callers may pass `false`.
   *
   * 日本語
   * 逆方向の `/acp` WS 上で、生の CDP（Chrome DevTools Protocol）を実際のブラウザタブまでトンネルする
   * （Plan C「CDP トンネル」、issue #5626）。有効時、ループバックの CDP クライアントは新しい `/cdp`
   * WebSocket に接続し、拡張の `chrome.debugger` を介して実際のタブ 1 つを操作でき、ブラウザ自動化
   * ツールを再利用できる。`runQwenServe` は Chrome 拡張のオリジンか、環境変数による明示的なオプトインで
   * これを有効にする。呼び出し側は `false` を渡せる。
   */
  cdpTunnelOverWs?: boolean;
  /** Forward the experimental LSP opt-in to spawned ACP children. （実験的な LSP のオプトインを、起動する ACP 子プロセスに引き継ぐ。） */
  experimentalLsp?: boolean;
  /**
   * When true, load/resume re-hangs a trailing unanswered ask_user_question.
   * Default false. Forwarded to spawned ACP children.
   *
   * 日本語
   * true の場合、load/resume 時に、末尾に残った未回答の ask_user_question を再度待ち状態にする。
   * 既定は false。起動する ACP 子プロセスに引き継がれる。
   */
  restoreAskUserQuestion?: boolean;
  /**
   * Experimental: channels to host in a daemon-managed worker process.
   * Omitted means plain daemon mode with no channel worker.
   *
   * 日本語
   * 実験的: デーモン管理のワーカープロセスでホストするチャネル。省略時はチャネルワーカーなしの
   * 通常のデーモンモード。
   */
  channelSelection?: ServeChannelSelection;
}

/**
 * Capability envelope returned from `GET /capabilities`. Clients gate UI off
 * `features`, never off `mode` (per protocol-compatibility design).
 *
 * `v` is the wire schema version; bumped only on breaking frame changes.
 *
 * 日本語
 * `GET /capabilities` が返す機能情報の封筒（envelope）。クライアントは UI の出し分けを `features` で
 * 判断し、`mode` では決して判断しない（プロトコル互換性の設計方針による）。
 *
 * `v` は通信スキーマのバージョンで、フレームの互換性を壊す変更でのみ上げる。
 *
 * 【注意: 実装との差異】このコメントは直後の HostedHarnessCapabilities ではなく、その次の
 * CapabilitiesEnvelope の説明になっている（後から間に HostedHarnessCapabilities が挿入されたと
 * 思われる）【推測】。HostedHarnessCapabilities は Hosted Harness クライアント向けの非公開の
 * プロセス世代・プロトコル情報。
 */
export interface HostedHarnessCapabilities {
  readonly instanceId?: string;
  readonly features?: readonly string[];
  readonly lifecycleProtocolVersion?: 1;
  readonly lifecycleV2Profiles?: readonly string[];
  readonly titleProtocolVersion?: 1;
  readonly protocolVersions: {
    readonly current: 1;
    readonly supported: readonly [1];
  };
  readonly bootId: string;
  readonly capabilityDigest: string;
}

export interface CapabilitiesEnvelope {
  v: 1;
  /** Private process generation and protocol for the Hosted Harness client. （Hosted Harness クライアント向けの、非公開のプロセス世代とプロトコル情報。） */
  hostedHarness?: HostedHarnessCapabilities;
  /**
   * Serve protocol versions supported by this daemon. Optional because this is
   * additive to v=1; older v=1 daemons omit it.
   *
   * 日本語
   * このデーモンがサポートする serve プロトコルのバージョン。v=1 への追加項目なので任意で、
   * 古い v=1 のデーモンは省略する。
   */
  protocolVersions?: ServeProtocolVersions;
  /**
   * Qwen Code CLI/SDK version served by this daemon. Optional because this is
   * additive to v=1; older v=1 daemons omit it.
   *
   * 日本語
   * このデーモンが提供する Qwen Code CLI/SDK のバージョン。v=1 への追加項目なので任意で、
   * 古い v=1 のデーモンは省略する。
   */
  qwenCodeVersion?: string;
  /** Process-wide live-state polling interval in milliseconds; older daemons omit it. （プロセス全体で共通のライブ状態ポーリング間隔（ミリ秒）。古いデーモンは省略する。） */
  sessionLiveStatePollIntervalMs?: number;
  mode: ServeMode;
  features: string[];
  /**
   * Configured model services advertised over HTTP. **Stage 1 always
   * returns `[]`** — the agent uses its single default service and
   * doesn't enumerate it over the wire. Stage 2 will populate this
   * from the registered model adapters so SDK clients can build
   * service-pickers. Until then, SDK consumers should NOT rely on
   * this field being non-empty.
   *
   * 日本語
   * HTTP で公開する、設定済みのモデルサービス。**Stage 1 では常に `[]` を返す** — エージェントは
   * 単一の既定サービスを使い、それを通信上で列挙しない。Stage 2 では登録済みのモデルアダプターから
   * 埋めて、SDK クライアントがサービス選択 UI を作れるようにする予定。それまでは、SDK の利用者は
   * このフィールドが空でないことを前提にしてはならない。
   */
  modelServices: string[];
  /**
   * Absolute primary workspace path. Clients use this to:
   *   - Preserve single-workspace compatibility.
   *   - Omit `cwd` on `POST /session` — the route falls back to this
   *     path when the body has no `cwd` field.
   *
   * Newer daemons list every registered runtime in `workspaces[]`, including
   * the primary runtime when `multi_workspace_sessions` is absent.
   * `workspaceCwd` remains the primary entry for old clients.
   *
   * Optional at the type level (matches the SDK's `DaemonCapabilities`
   * type) because the field is an additive extension of the v=1
   * envelope. Older daemons may omit this field; additive optionality
   * is the correct shape per the protocol's versioning stance. The
   * current server code always populates it.
   *
   * 日本語
   * プライマリワークスペースの絶対パス。クライアントはこれを使って:
   *   - 単一ワークスペースとの互換性を保つ。
   *   - `POST /session` で `cwd` を省略する — 本文に `cwd` が無ければルートはこのパスにフォールバックする。
   *
   * 新しいデーモンは登録済みのすべてのランタイムを `workspaces[]` に列挙し、`multi_workspace_sessions`
   * が無い場合はプライマリランタイムも含める。`workspaceCwd` は古いクライアントのためにプライマリの
   * 項目として残している。
   *
   * 型の上では任意（SDK の `DaemonCapabilities` 型と一致させている）。このフィールドは v=1 の封筒への
   * 追加拡張だからである。古いデーモンは省略することがあり、追加項目を任意にするのがプロトコルの
   * バージョニング方針に沿った正しい形。現在のサーバーコードは常に値を入れる。
   */
  workspaceCwd?: string;
  /** Registered workspace runtimes. Older single-workspace daemons may omit it. （登録済みのワークスペースランタイム。古い単一ワークスペースのデーモンは省略することがある。） */
  workspaces?: Array<{
    id: string;
    cwd: string;
    displayName?: string;
    ssh?: { host: string; port?: number; directory: string };
    primary: boolean;
    trusted: boolean;
    /** Whether persistent Agent collaboration is enabled for this workspace. （このワークスペースで永続的なエージェント協調（Agent collaboration）が有効かどうか。） */
    agentCollaborationEnabled?: boolean;
    workflowsEnabled?: boolean;
    removable?: boolean;
    kind?: 'live';
  }>;
  /**
   * Transport families this daemon supports. Always includes `'rest'`;
   * future builds may add `'acp-http'` and/or `'acp-ws'`. SDK clients
   * use `negotiateTransport()` to auto-select the best available.
   * Additive — older daemons omit this field; SDK consumers should
   * treat absence as `['rest']`.
   *
   * 日本語
   * このデーモンがサポートするトランスポートの種類。常に `'rest'` を含み、将来のビルドでは
   * `'acp-http'` や `'acp-ws'` が加わりうる。SDK クライアントは `negotiateTransport()` で利用可能な
   * 最良のものを自動選択する。追加項目 — 古いデーモンはこのフィールドを省略するので、SDK の利用者は
   * 欠落を `['rest']` として扱うこと。
   */
  transports?: string[];
  /**
   * Daemon-policy namespace. Active values for
   * cross-cutting daemon coordination policies that don't fit on a
   * per-feature flag. Today only `permission` is populated (active
   * `PermissionMediator` strategy); future entries (e.g. `network`,
   * `audit`) extend the namespace without polluting the top-level
   * envelope. Optional / additive — daemons predating F3 omit it.
   *
   * 日本語
   * デーモンのポリシー用の名前空間。機能ごとのフラグに収まらない、横断的なデーモン協調ポリシーの
   * 現在値。現在は `permission`（有効な `PermissionMediator` の戦略）だけが入る。将来の項目
   * （例: `network`、`audit`）は、最上位の封筒を汚さずにこの名前空間を拡張する。任意 / 追加項目 —
   * F3 より前のデーモンは省略する。
   */
  policy?: {
    /**
     * Active permission mediation policy. Distinct from the
     * `permission_mediation` capability `modes` list, which
     * advertises the build-supported set; this field tells clients
     * which one is currently in effect.
     *
     * 日本語
     * 有効な権限仲介（permission mediation）ポリシー。ビルドがサポートする集合を公開する
     * `permission_mediation` 機能の `modes` 一覧とは別物で、このフィールドは現在どれが有効かを
     * クライアントに伝える。
     */
    permission?: PermissionPolicy;
  };
  /**
   * Active daemon resource limits. Additive to v=1; older daemons may omit it.
   * `null` means the operator explicitly disabled that cap.
   *
   * 日本語
   * 有効なデーモンのリソース上限。v=1 への追加項目で、古いデーモンは省略することがある。
   * `null` は運用者がその上限を明示的に無効化したことを意味する。
   * 【補足】`number | null` と「プロパティ自体が無い（undefined）」は意味が異なる点に注意
   * （null=無効化、undefined=情報なし）。
   */
  limits?: {
    maxRegisteredWorkspaces?: number;
    maxChannelControlWorkspaces?: number;
    maxPendingPromptsPerSession?: number | null;
    maxSessionsPerWorkspace?: number | null;
    maxTotalSessions?: number | null;
    sessionRestoreTimeoutMs?: number;
    /** Present when `workspace_file_upload` is advertised. （`workspace_file_upload` 機能が公開されているときに存在する。） */
    maxWorkspaceFileUploadBytes?: number;
    /** Only raw Skill archives and zip-file sources; legacy limits are unchanged. （生の Skill アーカイブと zip-file ソースにだけ適用。従来の上限は変わらない。） */
    maxSkillArchiveBytes?: number;
    maxSkillArchiveExpandedBytes?: number;
    maxSkillArchiveEntries?: number;
    maxSkillArchiveManifestBytes?: number;
  };
  /**
   * Language codes accepted by `POST /session/:id/language`.
   * Additive — older daemons omit this field; clients should
   * treat absence as "unknown" rather than "none".
   *
   * 日本語
   * `POST /session/:id/language` が受け付ける言語コード。追加項目 — 古いデーモンはこのフィールドを
   * 省略するので、クライアントは欠落を「なし」ではなく「不明」として扱うこと。
   */
  supportedLanguages?: string[];
}

// 【補足】以下は認証プロバイダー（モデル提供元）関連の API 型。Web Shell の「プロバイダー追加」
// ウィザードがカタログ（ServeAuthProviderCatalog）を取得し、steps の順に入力を集めて
// インストール要求（ServeAuthProviderInstallRequest）を送り、結果（ServeAuthProviderInstallResult）を受け取る【推測】。
export interface ServeAuthProviderModel {
  id: string;
  contextWindowSize?: number;
  enableThinking?: boolean;
  modalities?: InputModalities;
  description?: string;
}

export interface ServeAuthProviderBaseUrlOption {
  id: string;
  label: string;
  url: string;
  documentationUrl?: string;
  apiKeyUrl?: string;
}

export interface ServeAuthProviderDescriptor {
  id: string;
  label: string;
  description: string;
  uiGroup?: string;
  protocol: AuthType;
  protocolOptions?: AuthType[];
  baseUrl?: string | ServeAuthProviderBaseUrlOption[];
  envKey?: string;
  models?: ServeAuthProviderModel[];
  modelsEditable?: boolean;
  apiKeyPlaceholder?: string;
  documentationUrl?: string;
  showAdvancedConfig?: boolean;
  uiLabels?: {
    flowTitle?: string;
    baseUrlStepTitle?: string;
  };
  steps: Array<
    'protocol' | 'wireApi' | 'baseUrl' | 'apiKey' | 'models' | 'advancedConfig'
  >;
}

export interface ServeAuthProviderCatalog {
  v: 1;
  workspaceCwd: string;
  providers: ServeAuthProviderDescriptor[];
  groups: Array<{
    id: 'qwencloud' | 'alibaba' | 'third-party' | 'custom';
    label: string;
    description: string;
    providerIds: string[];
  }>;
}

export interface ServeAuthProviderInstallRequest {
  providerId: string;
  protocol?: AuthType;
  wireApi?: ModelWireApi;
  baseUrl?: string;
  apiKey: string;
  modelIds?: string[];
  advancedConfig?: {
    /** Replace all advanced form controls; omitted fields otherwise stay unchanged. （詳細フォームのすべての設定項目を置き換えます。この指定がなければ、省略したフィールドは保持します。） */
    replaceExisting?: boolean;
    purpose?: 'image' | 'voice';
    enableThinking?: boolean;
    multimodal?: InputModalities;
    contextWindowSize?: number;
    maxTokens?: number;
  };
}

export interface ServeAuthProviderInstallResult {
  v: 1;
  providerId: string;
  providerLabel: string;
  authType: AuthType;
  modelId?: string;
  baseUrl?: string;
  message: string;
  runtimeSync?: ServeModelProviderRuntimeSyncResult;
}

// 【補足】設定変更を稼働中のランタイムへ反映した結果: applied=反映済み、deferred=後で反映、failed=失敗。
export interface ServeModelProviderRuntimeSyncResult {
  status: 'applied' | 'deferred' | 'failed';
}

// 【補足】`1 as const` は型を number ではなくリテラル型 1 に固定する（Java の定数より厳密に値まで型になる）。
export const CAPABILITIES_SCHEMA_VERSION = 1 as const;

/** @deprecated Use SERVE_FEATURES from the capability registry. （非推奨。capability レジストリの SERVE_FEATURES を使うこと。） */
export const STAGE1_FEATURES = SERVE_FEATURES;

/** @deprecated Use ServeFeature from the capability registry. （非推奨。capability レジストリの ServeFeature を使うこと。） */
export type Stage1Feature = ServeFeature;
