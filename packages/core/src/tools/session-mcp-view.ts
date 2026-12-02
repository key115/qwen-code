/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP トランスポートプール（packages/core/src/tools/mcp-transport-pool.ts）で
// 複数セッションが 1 つの MCP サーバー接続（McpClient）を共有する際の「セッションごとの見え方（view）」。
// プールが発見したツール・プロンプト・リソースのスナップショットを、セッションごとの設定
// （includeTools / excludeTools / trust / alwaysLoadTools）で絞り込み・装飾して、そのセッション専用の
// ToolRegistry / PromptRegistry / ResourceRegistry に登録する。
// SessionMcpView は mcp-transport-pool.ts でセッションがサーバーを購読するときに new される。
import type { MCPServerConfig } from '../config/config.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { ResourceRegistry } from '../resources/resource-registry.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type {
  DiscoveredMCPPrompt,
  DiscoveredMCPResource,
} from './mcp-client.js';
import type { DiscoveredMCPTool } from './mcp-tool.js';
import {
  coerceMcpFilterEntries,
  mcpSessionMetadataKey,
  normalizeMcpIncludeEntry,
} from './mcp-session-config.js';
import type { ToolRegistry } from './tool-registry.js';

const debugLogger = createDebugLogger('McpPool:View');

/**
 * Precompute lookup `Set`s once per `applyTools` / `applyPrompts`
 * pass so the per-tool predicate is O(1) instead of repeating an
 * array scan for every snapshot entry. Same semantics: `excludeTools`
 * is direct-equality match (parens form not stripped — intentional
 * previous behavior preserved); `includeTools` strips the first
 * `(...)` suffix so `toolName(args)` matches `toolName`.
 *
 * PR-A-R2 #2: `passesSessionFilter` / `passesSessionPromptFilter`
 * (exported below for unit-testability) now route THROUGH
 * `compiledFilterAccepts(compileNameFilter(...))` so there is a
 * single source of truth for the predicate. Pre-fix the exports
 * called a separate `passesNameFilter` array-based implementation
 * with the same semantics, creating a drift risk where a future
 * change to one impl wouldn't be caught by tests of the other.
 * The Set construction is per-call for these exports (cheap for
 * tests / one-off probes); the bulk paths in
 * `applyTools`/`applyPrompts` still construct ONE filter per pass.
 *
 * 日本語
 * `applyTools` / `applyPrompts` の 1 回の処理ごとに検索用の `Set` を一度だけ事前計算し、ツールごとの判定を
 * スナップショットの各エントリで配列を走査し直すのではなく O(1) にする。意味は同じ: `excludeTools` は
 * 完全一致で照合する（括弧形式は除去しない — 以前の挙動を意図的に維持）。`includeTools` は最初の `(...)`
 * 接尾辞を除去するので、`toolName(args)` は `toolName` に一致する。
 *
 * PR-A-R2 #2: `passesSessionFilter` / `passesSessionPromptFilter`（単体テストのために下で export している）は
 * 今は `compiledFilterAccepts(compileNameFilter(...))` を*経由*するので、判定ロジックの唯一の拠り所
 * （single source of truth）になっている。修正前は、これらの export は同じ意味を持つ別の配列ベースの実装
 * `passesNameFilter` を呼んでおり、一方の実装を将来変更しても他方のテストでは検出されない、という
 * 乖離のリスクがあった。これらの export では Set を呼び出しごとに構築する（テストや単発の調査なら安価）。
 * `applyTools`/`applyPrompts` の一括処理の経路では、引き続き 1 回の処理につき 1 つのフィルターだけを構築する。
 */
interface CompiledNameFilter {
  excludeSet?: ReadonlySet<string>;
  includeSet?: ReadonlySet<string>;
}

function compileNameFilter(
  includeTools?: readonly string[],
  excludeTools?: readonly string[],
): CompiledNameFilter {
  // Coerce malformed settings shapes exactly as `mcpSessionMetadataKey`
  // does: the key commits before this filter runs, so a throw here would
  // remove registrations and then block every retry with an equal key.
  // 不正な形の設定値は `mcpSessionMetadataKey` とまったく同じ方法で型変換する: キーはこのフィルターが
  // 動く前に確定しているので、ここで例外を投げると登録が削除されたうえ、同じキーでの再試行がすべて
  // 阻まれてしまう。
  // 【補足】include はリストが指定されていれば（空配列でも）許可リストとして働き、空配列なら何も通さない。
  return {
    excludeSet: excludeTools
      ? new Set(coerceMcpFilterEntries(excludeTools))
      : undefined,
    includeSet:
      includeTools != null
        ? new Set(
            coerceMcpFilterEntries(includeTools).map(normalizeMcpIncludeEntry),
          )
        : undefined,
  };
}

// 【補足】判定: exclude に含まれていれば拒否、include が未指定なら許可、指定されていれば含まれる場合だけ許可。
function compiledFilterAccepts(
  filter: CompiledNameFilter,
  name: string,
): boolean {
  if (filter.excludeSet?.has(name)) return false;
  if (!filter.includeSet) return true;
  return filter.includeSet.has(name);
}

/**
 * Decide whether a tool from a snapshot passes a session's
 * include/exclude filter. Exported for unit-testability and so the
 * future pool/F3 audit path can replay the same predicate.
 *
 * Matches the existing `isEnabled` semantics in `mcp-client.ts` but
 * works against `DiscoveredMCPTool` instead of `FunctionDeclaration`.
 * `excludeTools` wins over `includeTools` when both list the same
 * tool (previous behavior preserved).
 *
 * `serverToolName` is the bare name as advertised by the MCP server.
 * `includeTools` entries may use either the bare name or a
 * `<name>(<args>)` parenthesized form — the parens form is stripped
 * before comparing (matches `mcp-client.ts:isEnabled` history).
 * `excludeTools` is checked via direct equality — no parens-form
 * support, intentionally matching the existing previous behavior so
 * operators don't see semantic divergence between the two filter
 * lists when migrating sessions through pool mode.
 *
 * PR-A-R2 #2: routes through `compiledFilterAccepts(compileNameFilter(...))`
 * so the bulk-path predicate and the exported per-name predicate
 * share one implementation. Set construction is paid per call here
 * (negligible for unit tests / one-off audit-path probes).
 *
 * 日本語
 * スナップショット内のツールがセッションの include/exclude フィルターを通過するかを判定する。
 * 単体テストのため、また将来の pool/F3 監査経路が同じ判定を再実行できるように export している。
 *
 * `mcp-client.ts` の既存の `isEnabled` と同じ意味だが、`FunctionDeclaration` ではなく `DiscoveredMCPTool` を
 * 対象にする。両方のリストに同じツールがあれば `excludeTools` が `includeTools` に勝つ（以前の挙動を維持）。
 *
 * `serverToolName` は MCP サーバーが公表した素の名前。`includeTools` のエントリは素の名前でも
 * `<name>(<args>)` の括弧形式でもよく、括弧形式は比較前に除去される（`mcp-client.ts:isEnabled` の経緯に合わせる）。
 * `excludeTools` は完全一致で照合し、括弧形式はサポートしない。これは既存の以前の挙動に意図的に合わせたもので、
 * セッションをプールモードへ移行する際に、運用者が 2 つのフィルターリストの意味の違いに戸惑わないようにするため。
 *
 * PR-A-R2 #2: `compiledFilterAccepts(compileNameFilter(...))` を経由するので、一括処理の経路の判定と
 * export された名前ごとの判定が 1 つの実装を共有する。ここでは呼び出しごとに Set 構築のコストがかかる
 * （単体テストや単発の監査経路の調査なら無視できる）。
 */
export function passesSessionFilter(
  tool: DiscoveredMCPTool,
  includeTools?: readonly string[],
  excludeTools?: readonly string[],
): boolean {
  return compiledFilterAccepts(
    compileNameFilter(includeTools, excludeTools),
    tool.serverToolName,
  );
}

/**
 * prompt-side analog
 * of `passesSessionFilter`. Same `excludeTools` / `includeTools`
 * semantics applied to the prompt's `name` field. Reuses the
 * `excludeTools` / `includeTools` config keys rather than inventing
 * separate `excludePrompts` / `includePrompts` keys — most operators
 * intuitively want a single filter knob per server, and prompt names
 * rarely collide with tool names. If a future server advertises
 * a prompt + tool with the SAME name and the operator wants to
 * exclude only the tool (not the prompt), they can switch to the
 * parens form `excludeTools: ['toolName(args)']` which only matches
 * tools (the parens-stripping in `passesSessionFilter` matches
 * `toolName` in the include list, not the exclude list).
 *
 * PR-A-R2 #2: same delegation to the compiled path as
 * `passesSessionFilter`.
 *
 * 日本語
 * `passesSessionFilter` のプロンプト版。プロンプトの `name` フィールドに、同じ `excludeTools` / `includeTools`
 * の意味を適用する。`excludePrompts` / `includePrompts` という別のキーを作らず `excludeTools` / `includeTools`
 * の設定キーを再利用している — 多くの運用者は直感的にサーバーごとに 1 つのフィルターを望むし、プロンプト名が
 * ツール名と衝突することはまれだからである。将来、あるサーバーが*同じ*名前のプロンプトとツールを公開し、
 * 運用者がツールだけ（プロンプトは除外せず）除外したい場合は、ツールにだけ一致する括弧形式
 * `excludeTools: ['toolName(args)']` に切り替えればよい（`passesSessionFilter` の括弧除去は、除外リストではなく
 * 許可リスト中の `toolName` に一致させるもの）。
 *
 * PR-A-R2 #2: `passesSessionFilter` と同じく、コンパイル済みの経路に委譲する。
 *
 * 【注意: 実装との差異】excludeTools は括弧を除去せず完全一致で照合するため、`excludeTools: ['toolName(args)']`
 * はツール名 `toolName` にもプロンプト名にも一致しない（何も除外されない）。上記の回避策は現在の実装では機能しない。
 */
export function passesSessionPromptFilter(
  promptName: string,
  includeTools?: readonly string[],
  excludeTools?: readonly string[],
): boolean {
  return compiledFilterAccepts(
    compileNameFilter(includeTools, excludeTools),
    promptName,
  );
}

/**
 * Per-session, per-server projection of a pool entry's tool, prompt, and
 * resource snapshots into the session-owned registries.
 *
 * commit 2: one shared `McpClient` in the pool produces
 * canonical `toolsSnapshot` / `promptsSnapshot`; N `SessionMcpView`
 * instances each subscribe and call `applyTools` / `applyPrompts`
 * on `toolsChanged` / `promptsChanged` events.
 *
 * Each view:
 *   - Filters by per-session `includeTools` / `excludeTools` (cfg)
 *   - Decorates tools with per-session `trust` and `alwaysLoadTools` via
 *     `tool.withSessionConfig(...)` so two sessions on the same pool entry
 *     can have different metadata without cross-contamination
 *   - Registers into the session's own registries (does NOT touch
 *     the pool's snapshot)
 *   - `teardown()` removes all this view's registrations, used on
 *     `/mcp disable`, session close, or `disconnected` event from pool
 *
 * 日本語
 * プールのエントリが持つツール・プロンプト・リソースのスナップショットを、セッション・サーバーごとに
 * セッション所有のレジストリへ投影（projection）するもの。
 *
 * commit 2: プール内の 1 つの共有 `McpClient` が正規の `toolsSnapshot` / `promptsSnapshot` を作り、
 * N 個の `SessionMcpView` インスタンスがそれぞれ購読して、`toolsChanged` / `promptsChanged` イベントで
 * `applyTools` / `applyPrompts` を呼ぶ。
 *
 * 各 view は:
 *   - セッションごとの `includeTools` / `excludeTools`（cfg）で絞り込む
 *   - `tool.withSessionConfig(...)` でツールにセッションごとの `trust` と `alwaysLoadTools` を付け、同じ
 *     プールエントリ上の 2 つのセッションが互いに汚染し合わずに異なるメタデータを持てるようにする
 *   - セッション自身のレジストリに登録する（プールのスナップショットには触れない）
 *   - `teardown()` はこの view の登録をすべて削除する。`/mcp disable`、セッション終了、またはプールからの
 *     `disconnected` イベントで使われる
 */
export class SessionMcpView {
  private metadataKey: string;

  /**
   * @param sessionToolRegistry The session-owned ToolRegistry; receives
   *   filtered + trust-decorated `DiscoveredMCPTool` instances.
   * @param sessionPromptRegistry The session-owned PromptRegistry; receives
   *   prompts selected by the same name filter as tools.
   * @param sessionResourceRegistry The session-owned ResourceRegistry;
   *   receives the full resource snapshot because tool-name filters do not
   *   apply to resource URIs.
   * @param sessionId Stamped onto debug logs for cross-session
   *   correlation; not used for routing (pool's reverse index handles that).
   * @param serverName Server name as advertised in the per-session
   *   merged mcpServers map; used as the key into the registries'
   *   `removeMcpToolsByServer` / `removePromptsByServer` cleanup paths.
   * @param cfg The session's view of this server's config, source of
   *   `includeTools` / `excludeTools` / `trust` / `alwaysLoadTools`.
   *
   * 日本語（各引数）
   * - sessionToolRegistry: セッション所有の ToolRegistry。絞り込み・trust 装飾済みの `DiscoveredMCPTool` を受け取る。
   * - sessionPromptRegistry: セッション所有の PromptRegistry。ツールと同じ名前フィルターで選ばれたプロンプトを受け取る。
   * - sessionResourceRegistry: セッション所有の ResourceRegistry。ツール名フィルターはリソース URI には
   *   適用されないので、リソースのスナップショット全体を受け取る。
   * - sessionId: セッション横断で突き合わせるためにデバッグログへ記録する。ルーティングには使わない
   *   （それはプールの逆引きインデックスが担う）。
   * - serverName: セッションごとにマージされた mcpServers マップ上のサーバー名。レジストリの
   *   `removeMcpToolsByServer` / `removePromptsByServer` による後始末のキーとして使う。
   * - cfg: このサーバー設定のセッション側の見え方。`includeTools` / `excludeTools` / `trust` /
   *   `alwaysLoadTools` の取得元。
   * 【補足】`private readonly x: T` のようにコンストラクタ引数に修飾子を付けると、同名フィールドの宣言と
   * 代入が自動で行われる（TypeScript のパラメータプロパティ）。
   */
  constructor(
    private readonly sessionToolRegistry: ToolRegistry,
    private readonly sessionPromptRegistry: PromptRegistry,
    private readonly sessionResourceRegistry: ResourceRegistry,
    readonly sessionId: string,
    readonly serverName: string,
    private cfg: MCPServerConfig,
  ) {
    // Capture the key independently of the caller-owned config object. Runtime
    // settings reconciliation may mutate that object in place.
    // 呼び出し側が所有する設定オブジェクトとは独立にキーを取り込んでおく。実行時の設定の再調整で、
    // そのオブジェクトがその場で書き換えられることがあるため。
    this.metadataKey = mcpSessionMetadataKey(cfg);
  }

  /**
   * Replace this session's registered tools for `serverName` with a
   * filtered+decorated copy of `snapshot`. Idempotent: re-apply on
   * `toolsChanged` first removes any prior registration then registers
   * the new set, so a server that hot-removes a tool propagates correctly.
   *
   * 日本語
   * このセッションに `serverName` として登録されたツールを、`snapshot` を絞り込み・装飾したコピーで置き換える。
   * 冪等: `toolsChanged` での再適用では、まず以前の登録をすべて削除してから新しい集合を登録するので、
   * サーバーが実行中にツールを削除しても正しく反映される。
   * 【補足】登録に失敗したツールはログに出してスキップし、他のツールの登録は続ける。
   */
  applyTools(snapshot: readonly DiscoveredMCPTool[]): void {
    this.sessionToolRegistry.removeMcpToolsByServer(this.serverName);
    // Precompute filter Sets once per pass so the per-tool
    // predicate is O(1). Pre-fix `passesSessionFilter` re-scanned the
    // includeTools / excludeTools arrays inside every iteration
    // O(M tools × N filter entries) per pass. Same semantics applied.
    // 1 回の処理につきフィルター用の Set を一度だけ事前計算し、ツールごとの判定を O(1) にする。修正前の
    // `passesSessionFilter` は毎回のループで includeTools / excludeTools の配列を走査し直しており、1 回の処理で
    // O(M ツール × N フィルターエントリ) かかっていた。意味は同じ。
    const filter = compileNameFilter(
      this.cfg.includeTools,
      this.cfg.excludeTools,
    );
    let registered = 0;
    for (const tool of snapshot) {
      if (!compiledFilterAccepts(filter, tool.serverToolName)) {
        continue;
      }
      // Per-session metadata copy. The shared snapshot must not bake in the
      // first subscriber's trust or eager-loading choice. The helper returns
      // the same instance when both values already match, so the common case
      // pays zero allocation.
      // セッションごとのメタデータのコピー。共有スナップショットに、最初の購読者の trust や
      // 先行ロード（eager-loading）の選択を焼き付けてはならない。ヘルパーは両方の値が既に一致していれば
      // 同じインスタンスを返すので、よくあるケースではメモリ割り当てが発生しない。
      const sessionTool = tool.withSessionConfig(
        this.cfg.trust,
        this.cfg.alwaysLoadTools === true,
      );
      try {
        this.sessionToolRegistry.registerTool(sessionTool);
        registered += 1;
      } catch (err) {
        debugLogger.error(
          `SessionMcpView[${this.sessionId}/${this.serverName}] failed to register tool ${tool.serverToolName}: ${String(
            err instanceof Error ? err.message : err,
          )}`,
        );
      }
    }
    // Pre-fix this string contained literal "N" instead
    // of an interpolation; operators saw a meaningless placeholder.
    // 修正前、この文字列には埋め込み式ではなくリテラルの "N" が入っており、運用者には意味のない
    // プレースホルダーが見えていた。
    debugLogger.debug(
      `SessionMcpView[${this.sessionId}/${this.serverName}] applied ${snapshot.length} tools (filtered to ${registered} registered)`,
    );
  }

  /**
   * Replace this session's registered prompts for `serverName` with
   * `snapshot`. Apply the same `excludeTools` / `includeTools`
   * filter the tool path uses. Pre-fix prompts were
   * registered unconditionally — a session restricting tools to a
   * subset still received every prompt the server advertised, AND
   * each prompt's bound `invoke` closure over the pool's shared
   * `Client` reached the same server state/credentials as the
   * more-trusted sibling. Now the filter rejects prompts the
   * session has explicitly excluded; un-listed prompts pass when
   * `includeTools` is unset (matching the tool path's lenient default).
   *
   * Note: prompts carry a bound `invoke` closure over the pool's
   * shared `Client`. When the pool reconnects (new client instance),
   * the snapshot is re-emitted via `promptsChanged`, and this method
   * re-registers with the new bound invokes — stale invokes from a
   * prior generation are dropped via `removePromptsByServer`.
   *
   * 日本語
   * このセッションに `serverName` として登録されたプロンプトを `snapshot` で置き換える。ツールの経路と同じ
   * `excludeTools` / `includeTools` フィルターを適用する。修正前はプロンプトが無条件に登録されていた —
   * ツールを一部に制限したセッションでも、サーバーが公開するすべてのプロンプトを受け取り、しかも各プロンプトの
   * `invoke` クロージャーはプールの共有 `Client` に束縛されていたため、より信頼された兄弟セッションと同じ
   * サーバーの状態や資格情報に到達できた。現在は、セッションが明示的に除外したプロンプトをフィルターが拒否する。
   * `includeTools` が未設定なら、リストに無いプロンプトも通過する（ツール経路の寛容な既定値と同じ）。
   *
   * 注: プロンプトはプールの共有 `Client` に束縛された `invoke` クロージャーを持つ。プールが再接続する
   * （新しいクライアントインスタンスになる）と、スナップショットが `promptsChanged` で再送出され、このメソッドが
   * 新しく束縛された invoke で再登録する — 以前の世代の古い invoke は `removePromptsByServer` で破棄される。
   */
  applyPrompts(snapshot: readonly DiscoveredMCPPrompt[]): void {
    this.sessionPromptRegistry.removePromptsByServer(this.serverName);
    // Same Set precompute as applyTools.
    // applyTools と同じく Set を事前計算する。
    const filter = compileNameFilter(
      this.cfg.includeTools,
      this.cfg.excludeTools,
    );
    let registered = 0;
    for (const prompt of snapshot) {
      if (!compiledFilterAccepts(filter, prompt.name)) {
        continue;
      }
      try {
        this.sessionPromptRegistry.registerPrompt(prompt);
        registered += 1;
      } catch (err) {
        debugLogger.error(
          `SessionMcpView[${this.sessionId}/${this.serverName}] failed to register prompt ${prompt.name}: ${String(
            err instanceof Error ? err.message : err,
          )}`,
        );
      }
    }
    debugLogger.debug(
      `SessionMcpView[${this.sessionId}/${this.serverName}] applied ${snapshot.length} prompts (filtered to ${registered} registered)`,
    );
  }

  /**
   * Replace this session's registered resources for `serverName` with
   * `snapshot`. Idempotent (removes prior registration first), mirroring
   * `applyPrompts` / `applyTools` so a hot-changed or reconnected server
   * propagates correctly.
   *
   * Unlike `applyTools` / `applyPrompts`, resources are NOT run through the
   * `includeTools` / `excludeTools` filter: those knobs match tool (and
   * prompt) NAMES, whereas a resource's identity is its URI. Filtering URIs
   * by a tool-name allow/deny list is semantically meaningless and would
   * only ever drop a resource whose URI coincidentally equalled a filtered
   * tool name. The full set is fanned out to every session.
   *
   * An EMPTY snapshot is a no-op (does not clear): `discoverAndReturn` /
   * `listMcpResources` swallow a transient `resources/list` failure to `[]`,
   * so on a pool restart the snapshot may be empty because the list call
   * failed, not because the server has no resources. Wiping the session's
   * resources on every failed re-read would be silent data loss. This mirrors
   * the `resources.length > 0` guard in the non-pool `McpClient.discover()`.
   * (`applyTools` / `applyPrompts` keep their pre-existing clear-on-empty
   * behavior — the transient-failure exposure there is out of scope for the
   * resource feature this PR adds.) Trade-off: a server that legitimately
   * drops to zero resources keeps the prior set until a non-empty snapshot.
   *
   * 日本語
   * このセッションに `serverName` として登録されたリソースを `snapshot` で置き換える。冪等（先に以前の登録を
   * 削除する）で、`applyPrompts` / `applyTools` と同様に、実行中に変化したサーバーや再接続したサーバーが
   * 正しく反映される。
   *
   * `applyTools` / `applyPrompts` と異なり、リソースは `includeTools` / `excludeTools` フィルターを通さない:
   * それらはツール（とプロンプト）の*名前*に一致させるものだが、リソースの識別子は URI である。ツール名の
   * 許可/拒否リストで URI を絞り込むことは意味をなさず、たまたまフィルター対象のツール名と同じ URI を持つ
   * リソースを落とすだけになる。集合全体をすべてのセッションに配る。
   *
   * *空の*スナップショットは何もしない（消去しない）: `discoverAndReturn` / `listMcpResources` は一時的な
   * `resources/list` の失敗を握りつぶして `[]` にするので、プールの再起動時にスナップショットが空なのは、
   * サーバーにリソースが無いからではなく一覧取得が失敗したからかもしれない。再読み込みが失敗するたびに
   * セッションのリソースを消すと、黙ってデータを失うことになる。これはプールを使わない `McpClient.discover()` の
   * `resources.length > 0` ガードと同じ扱いである。（`applyTools` / `applyPrompts` は以前からの「空なら消去」の
   * 挙動を維持している — そちらの一時的な失敗への影響は、この PR が追加するリソース機能の範囲外。）
   * トレードオフ: 本当にリソースが 0 件になったサーバーは、空でないスナップショットが来るまで以前の集合が残る。
   */
  applyResources(snapshot: readonly DiscoveredMCPResource[]): void {
    if (snapshot.length === 0) {
      return;
    }
    this.sessionResourceRegistry.removeResourcesByServer(this.serverName);
    for (const resource of snapshot) {
      try {
        this.sessionResourceRegistry.registerResource(resource);
      } catch (err) {
        debugLogger.error(
          `SessionMcpView[${this.sessionId}/${this.serverName}] failed to register resource ${resource.uri}: ${String(
            err instanceof Error ? err.message : err,
          )}`,
        );
      }
    }
    debugLogger.debug(
      `SessionMcpView[${this.sessionId}/${this.serverName}] applied ${snapshot.length} resources`,
    );
  }

  /**
   * Update the session's view of this server's config (e.g. when
   * `/mcp` tweaks `includeTools` at runtime). Re-apply uses the new
   * filter against the most recent snapshot.
   *
   * The caller is responsible for invoking `applyTools` / `applyPrompts` /
   * `applyResources` with the current snapshots when this method returns true.
   * The captured key also detects callers that mutate and resubmit the same
   * config object.
   *
   * 日本語
   * このサーバー設定のセッション側の見え方を更新する（例: `/mcp` が実行時に `includeTools` を変更したとき）。
   * 再適用では、直近のスナップショットに新しいフィルターを適用する。
   *
   * このメソッドが true を返したときは、呼び出し側が現在のスナップショットで `applyTools` / `applyPrompts` /
   * `applyResources` を呼ぶ責任を持つ。取り込んだキーにより、同じ設定オブジェクトを書き換えて再提出する
   * 呼び出し側も検出できる。
   * 【補足】戻り値は「メタデータキー（フィルター・trust 等から計算）が変わったか」。
   */
  updateConfig(cfg: MCPServerConfig): boolean {
    const nextKey = mcpSessionMetadataKey(cfg);
    const changed = this.metadataKey !== nextKey;
    this.cfg = cfg;
    this.metadataKey = nextKey;
    return changed;
  }

  /**
   * Tear down this view's registrations. Called on:
   *   - Session close (full teardown via pool's `releaseSession`)
   *   - `/mcp disable <serverName>` for this session
   *   - Permanent pool entry failure (subscribers should drop the
   *     server from their UI rather than show stale tools)
   *
   * Safe to call multiple times (delegates to idempotent
   * `removeMcpToolsByServer` / `removePromptsByServer`).
   *
   * 日本語
   * この view の登録を取り除く。次の場合に呼ばれる:
   *   - セッション終了（プールの `releaseSession` による完全な後始末）
   *   - このセッションでの `/mcp disable <serverName>`
   *   - プールエントリの恒久的な失敗（購読側は古いツールを表示し続けるのではなく、UI からサーバーを外すべき）
   *
   * 複数回呼んでも安全（冪等な `removeMcpToolsByServer` / `removePromptsByServer` に委譲する）。
   * 【補足】リソースも removeResourcesByServer で同様に削除している。
   */
  teardown(): void {
    this.sessionToolRegistry.removeMcpToolsByServer(this.serverName);
    this.sessionPromptRegistry.removePromptsByServer(this.serverName);
    this.sessionResourceRegistry.removeResourcesByServer(this.serverName);
    debugLogger.debug(
      `SessionMcpView[${this.sessionId}/${this.serverName}] torn down`,
    );
  }
}
