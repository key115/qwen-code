/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DiscoveredMCPTool } from './mcp-tool.js';
import type {
  DiscoveredMCPPrompt,
  DiscoveredMCPResource,
} from './mcp-client.js';

// 【補足】このファイルの役割: MCP トランスポートプール（複数セッションで 1 つの
// MCP サーバープロセス/接続を共有する仕組み）で使う型とイベント定義を集めたもの。
//   - ConnectionId: プールエントリの識別子（`サーバー名::指紋`）
//   - PoolEntryState: PoolEntry の内部ライフサイクル状態
//   - PoolEvent: プールエントリ → 購読者（セッション側ビュー）へ通知するイベント
//   - MCPCallInterruptedError: 実行中のツール呼び出しが切断で中断されたときのエラー
// 主な利用箇所: packages/core/src/tools/mcp-pool-entry.ts（イベント発行）、
// packages/core/src/tools/mcp-client-manager.ts、mcp-pool-key.ts（ConnectionId 生成）、
// packages/harness/core/src/mcp/sessionMcpManager/sessionMcpManager.ts（イベント購読）。
// 設計は docs/design/f2-mcp-transport-pool.md を参照。

/**
 * Opaque identifier for a pooled connection, of the form
 * `${serverName}::${fingerprint}`. Two pool entries with the same
 * server name but different fingerprints (e.g. divergent OAuth
 * tokens) carry distinct ConnectionIds — see
 * `docs/design/f2-mcp-transport-pool.md` fingerprint key.
 *
 * 日本語
 * プール接続の不透明な（中身を解釈しない前提の）識別子で、
 * `${serverName}::${fingerprint}` の形をとる。サーバー名が同じでも指紋
 * （fingerprint）が異なる（例: OAuth トークンが食い違う）2 つのプールエントリは
 * 別々の ConnectionId を持つ。指紋キーについては
 * `docs/design/f2-mcp-transport-pool.md` を参照。
 * 【補足】テンプレートリテラル型（template literal type）により、`::` を含む文字列だけが
 * この型に代入できる。Java には無い、文字列の形を型レベルで縛る TypeScript 固有の機能。
 * 生成は mcp-pool-key.ts の connectionIdOf()。
 */
export type ConnectionId = `${string}::${string}`;

/**
 * Internal `PoolEntry` lifecycle states. Public consumers only
 * observe `active` / `failed` / `disconnected` transitions via events;
 * `spawning` and `draining` are intermediate and not surfaced to
 * subscribers.
 *
 * 日本語
 * `PoolEntry` の内部ライフサイクル状態。外部の利用者はイベント経由で
 * `active` / `failed` / `disconnected` への遷移だけを観測する。
 * `spawning` と `draining` は中間状態であり、購読者には通知されない。
 * 【補足】文字列リテラルのユニオン型（union type）で、Java の enum に相当する使い方。
 * 典型的な遷移: spawning → active →（参照 0 で）draining →（タイマー満了で）closed。
 * draining 中に新たな acquire が来れば active に戻る。
 */
export type PoolEntryState =
  | 'spawning' // initial async spawn in progress （初回の非同期起動中）
  | 'active' // ready, refs ≥ 0 (may be in grace period if refs=0) （利用可能。参照数 ≥ 0。refs=0 なら猶予期間中の場合もある）
  | 'draining' // refs=0 and drain timer running; new acquire cancels （refs=0 でドレインタイマー稼働中。新たな acquire でキャンセルされる）
  | 'closed' // transport disconnected; entry is GC-able （トランスポート切断済み。エントリは GC 可能）
  | 'failed'; // permanent failure — see PoolEvent['failed'] for the two causes （恒久的な失敗。2 つの原因は PoolEvent['failed'] を参照）

/**
 * Discriminated union of events emitted by a `PooledConnection` to
 * subscribed `SessionMcpView`s.
 *
 * See `docs/design/f2-mcp-transport-pool.md` for the full lifecycle
 * (toolsChanged on `notifications/tools/list_changed` and on reconnect;
 * promptsChanged analog; disconnected → reconnected on restart success;
 * disconnected → failed on restart's reconnect-budget exhaustion;
 * active/draining → failed directly on silent transport drop via
 * `statusChangeListener` — / path, no preceding `disconnected`).
 *
 * 日本語
 * `PooledConnection` から購読中の `SessionMcpView` に送られるイベントの
 * 判別可能ユニオン（discriminated union）。
 *
 * ライフサイクル全体は `docs/design/f2-mcp-transport-pool.md` を参照
 * （toolsChanged は `notifications/tools/list_changed` 受信時と再接続時に発生。
 * promptsChanged も同様。再起動成功時は disconnected → reconnected。
 * 再起動で再接続予算を使い果たすと disconnected → failed。
 * トランスポートが黙って切れた場合は `statusChangeListener` 経由で
 * active/draining → failed に直接遷移し、先行する `disconnected` は無い）。
 * 【補足】`kind` フィールドで種類を判別する。`switch (event.kind)` と書くと、各 case 内で
 * TypeScript が型を自動的に絞り込む（Java のパターンマッチング付き sealed interface に近い）。
 */
export type PoolEvent =
  | {
      kind: 'toolsChanged';
      serverName: string;
      snapshot: DiscoveredMCPTool[];
      /** Pool entry generation counter (incremented on reconnect). （プールエントリの世代カウンター。再接続ごとに増える） */
      generation: number;
    }
  | {
      kind: 'promptsChanged';
      serverName: string;
      snapshot: DiscoveredMCPPrompt[];
      generation: number;
    }
  | {
      kind: 'resourcesChanged';
      serverName: string;
      snapshot: DiscoveredMCPResource[];
      generation: number;
    }
  | {
      kind: 'disconnected';
      serverName: string;
      /**
       * Generation in effect at the time the disconnect was observed.
       * Used by `MCPCallInterruptedError` so subscribers can correlate
       * an in-flight tool-call rejection with the eventual
       * `reconnected` event.
       *
       * 日本語
       * 切断を観測した時点で有効だった世代番号。`MCPCallInterruptedError` で使われ、
       * 購読者が実行中ツール呼び出しの reject と、その後の `reconnected` イベントを
       * 対応付けられるようにする。
       */
      generation: number;
      reason: 'transport_closed' | 'transport_error' | 'restart';
    }
  | {
      kind: 'reconnected';
      serverName: string;
      /** New generation post-reconnect. （再接続後の新しい世代番号） */
      generation: number;
    }
  | {
      kind: 'failed';
      serverName: string;
      generation: number;
      /**
       * Cause of the terminal failure. Two upstream sources today:
       *   - **Reconnect-budget exhaustion** — `doRestart`'s catch path
       *     after an explicit operator-triggered restart fails to
       *     reconnect (carries the `client.connect()` / discoverAndReturn
       *     error).
       *   - **Silent transport drop** — `statusChangeListener` in
       *     `mcp-pool-entry.ts` observes `McpClient.onerror` writing
       *     DISCONNECTED to the global registry from outside our
       *     restart machinery (server crash, EPIPE, network reset).
       *     Pool mode has no health monitor so there is no
       *     reconnect-budget concept; this case carries a synthetic
       *     marker string instead of the upstream cause (threading
       *     the real `McpClient` error to this emit is tracked as a
       *     follow-up.
       * SDK consumers writing reducers around `'failed'` should NOT
       * assume "reconnect was attempted and exhausted"; the entry is
       * simply terminal and the manager-side `onFailed` listener has
       * evicted it from `pooledConnections`.
       *
       * 日本語
       * 終端的な失敗の原因。現時点で上流の発生源は 2 つ:
       *   - **再接続予算の枯渇** — 運用者が明示的に再起動を指示した後、
       *     `doRestart` の catch 経路で再接続に失敗した場合
       *     （`client.connect()` / discoverAndReturn のエラーを持つ）。
       *   - **トランスポートの無言切断** — `mcp-pool-entry.ts` の
       *     `statusChangeListener` が、再起動処理の外側で `McpClient.onerror` が
       *     グローバルレジストリに DISCONNECTED を書き込んだのを観測した場合
       *     （サーバーのクラッシュ、EPIPE、ネットワークリセットなど）。
       *     プールモードにはヘルスモニターが無いので再接続予算という概念も無く、
       *     このケースでは上流の原因の代わりに合成したマーカー文字列を持つ
       *     （実際の `McpClient` のエラーをここまで受け渡すのは今後の課題）。
       * `'failed'` を扱うリデューサーを書く SDK 利用者は「再接続を試みて使い果たした」
       * と仮定してはならない。エントリは単に終端状態であり、マネージャー側の
       * `onFailed` リスナーが `pooledConnections` から既に除去している。
       */
      lastError: string;
    };

/**
 * Error thrown when an in-flight `callTool` is interrupted by a
 * transport disconnect mid-call. Pool does NOT auto-retry — semantics
 * are unsafe for writes (commit, file edit, etc.) and the pool can't
 * distinguish read from write. Caller decides retry policy.
 *
 * See `docs/design/f2-mcp-transport-pool.md`.
 *
 * the throw
 * site lives in the pool's `callTool` wrapper which is scheduled
 * for a later follow-up (the design's in-flight call
 * interception). Type guards (`isToolsChangedEvent`, etc.),
 * `PoolEntryConnectionStatus`, and the `Prompt` re-export were
 * removed in the same change — none had any callers and they
 * were premature public surface. `MCPCallInterruptedError` stays
 * because the design doc declares it as the user-facing contract;
 * removing it now would lose the invariant carrier across the
 * pool's lifecycle. Re-introduce the type guards alongside their
 * first concrete consumer.
 *
 * 日本語
 * 実行中の `callTool` が呼び出しの途中でトランスポート切断により中断されたときに
 * 投げられるエラー。プールは自動リトライしない — 書き込み系（commit やファイル編集など）
 * では安全でなく、プールには読み取りと書き込みの区別がつかないため。
 * リトライ方針は呼び出し側が決める。
 *
 * `docs/design/f2-mcp-transport-pool.md` を参照。
 *
 * これを throw する箇所はプールの `callTool` ラッパーにあり、後続の対応
 * （設計にある実行中呼び出しの横取り処理）として予定されている。型ガード
 * （`isToolsChangedEvent` など）、`PoolEntryConnectionStatus`、`Prompt` の再エクスポートは
 * 同じ変更で削除された — いずれも呼び出し元が無く、時期尚早な公開 API だったため。
 * `MCPCallInterruptedError` は設計文書がユーザー向けの契約として宣言しているので残す。
 * 今消すとプールのライフサイクルを通じた不変条件の担い手が失われる。
 * 型ガードは最初の具体的な利用者と一緒に再導入すること。
 * 【補足】現時点ではこのクラスを throw するコードはまだ無い（契約として型だけ先に存在する）。
 */
export class MCPCallInterruptedError extends Error {
  override readonly name = 'MCPCallInterruptedError';
  readonly serverName: string;
  readonly entryIndex: number;
  /** Pool entry generation at the time the call was started. （呼び出し開始時点のプールエントリ世代番号） */
  readonly clientGeneration: number;
  /** Original args, surfaced so the caller can retry if the call is idempotent. （元の引数。呼び出しが冪等ならリトライできるよう呼び出し側に公開する） */
  readonly args: unknown;

  constructor(
    serverName: string,
    entryIndex: number,
    clientGeneration: number,
    args: unknown,
    message?: string,
  ) {
    super(
      message ??
        `MCP call to server '${serverName}' (entry ${entryIndex}, ` +
          `generation ${clientGeneration}) was interrupted by transport ` +
          `disconnect. Pool does not auto-retry; caller must decide.`,
    );
    this.serverName = serverName;
    this.entryIndex = entryIndex;
    this.clientGeneration = clientGeneration;
    this.args = args;
  }
}
