/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config as CoreConfig } from '../config/config.js';
import type { Extension } from '../extension/extensionManager.js';
import type { IdeContextStore } from '../ide/ideContext.js';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import type {
  LspCallHierarchyIncomingCall,
  LspCallHierarchyItem,
  LspCallHierarchyOutgoingCall,
  LspCodeAction,
  LspCodeActionContext,
  LspDefinition,
  LspDiagnostic,
  LspFileDiagnostics,
  LspHoverResult,
  LspLocation,
  LspRange,
  LspReference,
  LspSymbolInformation,
  LspTextEdit,
  LspWorkspaceEdit,
} from './types.js';
import type { EventEmitter } from 'events';
import {
  DEFAULT_LSP_DOCUMENT_OPEN_DELAY_MS,
  DEFAULT_LSP_DOCUMENT_RETRY_DELAY_MS,
  DEFAULT_LSP_WORKSPACE_SYMBOL_WARMUP_DELAY_MS,
} from './constants.js';
import { LspConfigLoader } from './LspConfigLoader.js';
import { LspJsonRpcError } from './LspConnectionFactory.js';
import { LspResponseNormalizer } from './LspResponseNormalizer.js';
import { LspServerManager } from './lsp-server-manager.js';
import { sortJsonValue } from './sort-json-value.js';
import { resolveTextDocumentSync } from './types.js';
import type {
  LspConnectionInterface,
  LspServerHandle,
  LspServerConfig,
  LspServiceReinitializeResult,
  LspSkippedServer,
  LspServerStatus,
  LspStatusSnapshot,
  NativeLspServiceOptions,
} from './types.js';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import * as fs from 'node:fs';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrorMessage } from '../utils/errors.js';
import { globSync } from 'glob';

const debugLogger = createDebugLogger('LSP');

/**
 * Render one server a diagnostics query could not use, by name, state and the
 * cause the manager recorded. Every reachable FAILED transition assigns
 * `handle.error` in the same block that fails the handle, so the recorded
 * error is the whole contract: a FAILED handle's stderr tail is vendor
 * logging, not a cause, and is never rendered as one. The cause goes through
 * `getErrorMessage` like the failures arm it is joined with, then is bounded
 * to its last non-empty line (a stack-packed message must not flood the tool
 * result verbatim).
 *
 * 日本語
 * 診断の問い合わせで利用できなかったサーバー1つを、名前、状態、マネージャーが記録した原因で表示します。到達可能なすべての FAILED 遷移は、ハンドルを失敗にするのと同じブロックで `handle.error` を設定します。原因として扱うのは、そのエラーだけです。FAILED のハンドルの標準エラー出力の末尾はベンダーのログなので、原因として描画しません。結合する失敗側と同様に `getErrorMessage` を通し、空でない最後の1行に絞って、スタックが詰まったメッセージをツール結果へそのまま出さないようにします。
 */
function describeLspServerState(name: string, handle: LspServerHandle): string {
  if (handle.status === 'READY' && !handle.connection) {
    return `${name} has no active connection`;
  }
  // The recorded cause goes through `getErrorMessage` like the failures arm it
  // is joined with; the last-line bound below then keeps a stack-packed
  // message from flooding the tool result verbatim.
  //
  // 日本語
  // 記録した原因は、結合する失敗側と同様に `getErrorMessage` を通します。
  // 下で最終行に制限することで、スタック情報入りのメッセージが
  // ツール結果をそのまま埋め尽くさないようにします。
  const raw = handle.error ? getErrorMessage(handle.error) : undefined;
  const lines = raw
    ?.split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const reason =
    lines && lines.length > 0
      ? lines[lines.length - 1]!.slice(-200)
      : undefined;
  const state = handle.status.toLowerCase().replace(/_/g, ' ');
  return `${name} is ${state}${reason ? ` (${reason})` : ''}`;
}

/**
 * Aggregate budget for the `No LSP diagnostics could be retrieved (…)`
 * detail: per-entry caps (`getErrorMessage`, `describeLspServerState`) bound
 * each entry, but the join grows linearly with the number of unusable
 * servers and would otherwise break the message-level bound the tool tests
 * assert.
 *
 * 日本語
 * `No LSP diagnostics could be retrieved (…)` の詳細全体の文字数の上限です。`getErrorMessage` と `describeLspServerState` が個々の項目を制限しますが、結合した結果は利用できないサーバー数に比例して増え、ツールのテストが確認するメッセージ全体の上限を超え得ます。
 */
const MAX_DIAGNOSTIC_REJECTION_DETAIL_LENGTH = 1000;

/**
 * Join rejection entries under the aggregate budget without dropping a server
 * name: the join pays `'; '` separators and the shrink ellipsis, so the
 * per-entry share is what remains after both. When the separators alone
 * exceed the budget (hundreds of servers) a final hard cut keeps the ceiling
 * absolute.
 *
 * 日本語
 * サーバー名を消さずに、拒否の項目を全体の上限内で結合します。区切りの `'; '` と省略記号の長さを先に差し引き、残りを各項目に配分します。数百台のサーバーがあり区切りだけで上限を超える場合は、最後に長さを切り、確実に上限を守ります。
 */
function boundedRejectionDetail(entries: string[]): string {
  const detail = entries.join('; ');
  if (detail.length <= MAX_DIAGNOSTIC_REJECTION_DETAIL_LENGTH) {
    return detail;
  }
  const share = Math.max(
    1,
    Math.floor(
      (MAX_DIAGNOSTIC_REJECTION_DETAIL_LENGTH - 2 * (entries.length - 1)) /
        entries.length,
    ) - 1,
  );
  const shrunk = entries
    .map((entry) =>
      entry.length > share ? `${entry.slice(0, share)}…` : entry,
    )
    .join('; ');
  return shrunk.length > MAX_DIAGNOSTIC_REJECTION_DETAIL_LENGTH
    ? `${shrunk.slice(0, MAX_DIAGNOSTIC_REJECTION_DETAIL_LENGTH - 1)}…`
    : shrunk;
}

/**
 * Build the rejection for a diagnostics query that retrieved nothing while
 * something was wrong: a selected server whose pull failed or answered
 * unusably, or a configured server that was never queried because it is not
 * ready. Whatever was retrieved is always returned instead, so a partial
 * success survives and only an unbacked clean answer is refused.
 *
 * 日本語
 * 問題があって診断を1件も取得できなかった場合の拒否を組み立てます。選択したサーバーからの取得が失敗したか使えない応答だった場合や、設定したサーバーが準備未完了で問い合わせられなかった場合です。何か取得できた場合はその結果を返し、部分的な成功を保持します。根拠がないのに問題なしと答える場合だけ拒否します。
 */
function nothingRetrievedForDiagnostics(
  failures: Array<{ name: string; error: unknown }>,
  skipped: string[],
): Error {
  const entries = [
    ...failures.map(({ name, error }) => `${name}: ${getErrorMessage(error)}`),
    ...skipped,
  ];
  return new Error(
    `No LSP diagnostics could be retrieved (${boundedRejectionDetail(entries)})`,
  );
}

/** JSON-RPC "method not found": the server does not implement the request. （JSON-RPC の "method not found" です。サーバーは要求されたメソッドを実装していません。） */
const JSON_RPC_METHOD_NOT_FOUND = -32601;

/**
 * Whether a diagnostics pull failed because the server does not implement
 * pull diagnostics at all. The reply code is the only signal that works:
 * real servers that serve `textDocument/diagnostic` (pyright, gopls) do not
 * advertise `diagnosticProvider` for it, while servers that do not serve it
 * (typescript-language-server, clangd) answer `-32601` every time. Such a
 * server says nothing about the queried file, so it neither vetoes another
 * server's answer nor backs a clean one — and it is still named when nothing
 * else answered, with wording that says what it actually did. Every other
 * failure (a crash, a timeout, a malformed report, `-32600`) keeps vetoing.
 *
 * 日本語
 * サーバーがプル型の診断をそもそも実装していないため、診断の取得が失敗したかどうかです。応答コードだけが判定に使えます。`textDocument/diagnostic` を実装する実際のサーバー（pyright、gopls）は `diagnosticProvider` を公開せず、実装しないサーバー（typescript-language-server、clangd）は毎回 `-32601` を返します。その応答は対象ファイルの診断を示さないため、他のサーバーの答えは無効にせず、問題なしという答えの根拠にもなりません。ほかに応答したサーバーがなければ、実際の挙動が分かる文面でそのサーバーを記載します。異常終了、タイムアウト、不正な診断レポート、`-32600` など、その他の失敗は引き続き結果を無効にします。
 */
function pullUnsupported(error: unknown): boolean {
  return (
    error instanceof LspJsonRpcError && error.code === JSON_RPC_METHOD_NOT_FOUND
  );
}

/** Reason recorded for a server that does not implement the pull at all. （プル型の診断を実装していないサーバーについて記録する理由です。） */
const PULL_UNSUPPORTED_REASON = 'does not support pull diagnostics';

/**
 * Mapping from LSP language identifiers to file extensions, only for cases
 * where the language ID does NOT match the file extension directly.
 * Languages whose ID is already a valid extension (e.g. "cpp", "java", "go")
 * are handled by the fallback in getWorkspaceSymbolExtensions().
 *
 * 日本語
 * LSP の言語識別子が拡張子と直接一致しない場合の、言語識別子からファイル拡張子への対応です。"cpp"、"java"、"go" など、ID 自体が有効な拡張子の場合は getWorkspaceSymbolExtensions() のフォールバックで扱います。
 */
const LANGUAGE_ID_TO_EXTENSIONS: Record<string, string[]> = {
  typescript: ['ts', 'tsx'],
  typescriptreact: ['tsx'],
  javascript: ['js', 'jsx'],
  javascriptreact: ['jsx'],
  python: ['py'],
  csharp: ['cs'],
  ruby: ['rb'],
};

/**
 * Diagnostics-local aliases and additional served extensions. Kept OUT of
 * LANGUAGE_ID_TO_EXTENSIONS, which also feeds the warmup-file chooser — these
 * rows exist only for ownership and veto decisions and are unioned with the
 * base mapping below.
 *
 * 日本語
 * 診断専用の別名と追加の対応拡張子です。LANGUAGE_ID_TO_EXTENSIONS は準備用ファイルの選択にも使うので、その表には追加しません。これらの行は担当範囲と、診断結果を無効とするかの判断にだけ使い、下で基本の対応表と和集合を取ります。
 */
const DIAGNOSTIC_LANGUAGE_ALIASES: Record<string, string[]> = {
  typescript: ['mts', 'cts'],
  javascript: ['mjs', 'cjs'],
  javascriptreact: ['js', 'mjs', 'cjs'],
  python: ['pyi'],
  c: ['c', 'h'],
  cpp: ['cpp', 'h', 'hpp', 'cc', 'cxx', 'cu'],
  rust: ['rs', 'rust'],
  yaml: ['yml', 'yaml'],
  markdown: ['md', 'markdown'],
  kotlin: ['kt', 'kts'],
  elixir: ['ex', 'exs'],
  erlang: ['erl', 'hrl'],
  haskell: ['hs'],
  ocaml: ['ml', 'mli'],
  perl: ['pl', 'pm'],
  terraform: ['tf'],
  fortran: ['f', 'for', 'f90', 'f95'],
  'objective-c': ['m', 'mm', 'h'],
  objectivec: ['m', 'mm', 'h'],
  shellscript: ['sh', 'bash'],
  protobuf: ['proto'],
  xml: ['xml'],
  vue: ['vue'],
  svelte: ['svelte'],
  lua: ['lua'],
  r: ['r'],
  dart: ['dart'],
  swift: ['swift', 'h'],
  scala: ['scala', 'sc'],
  groovy: ['groovy', 'gvy'],
  clojure: ['clj', 'cljs'],
  zig: ['zig'],
};

function diagnosticExtensionsForLanguageId(id: string): string[] | undefined {
  const base = Object.hasOwn(LANGUAGE_ID_TO_EXTENSIONS, id)
    ? LANGUAGE_ID_TO_EXTENSIONS[id]
    : undefined;
  const aliases = Object.hasOwn(DIAGNOSTIC_LANGUAGE_ALIASES, id)
    ? DIAGNOSTIC_LANGUAGE_ALIASES[id]
    : undefined;
  return base === undefined && aliases === undefined
    ? undefined
    : [...(base ?? []), ...(aliases ?? [])];
}

/**
 * Extensions positively attributable to a language through the mapping above.
 * A declared language ID is not always an extension (`rust` serves `.rs`,
 * `yaml` serves `.yml`), which is what the alias table below carries.
 *
 * 日本語
 * 上の対応表から、言語の担当として明確に特定できる拡張子です。宣言された言語 ID は常に拡張子と一致するとは限りません。`rust` は `.rs`、`yaml` は `.yml` を扱います。この違いを下の別名の表で定義します。
 */
const KNOWN_DIAGNOSTIC_EXTENSIONS: ReadonlySet<string> = new Set(
  Object.values(LANGUAGE_ID_TO_EXTENSIONS).flat(),
);

/**
 * Language IDs the table above omits because the ID already names the
 * language, so `?? [id]` is not a guess for them: `cpp` serves `.cpp`, `go`
 * serves `.go`. A `.lsp.json` key in this set declares a real language, which
 * is what makes a veto decision possible even when the configured server has
 * the same name. An unknown ID that equals the server name still proves
 * nothing, nor does a malformed ID containing whitespace. The table itself
 * must not be widened to carry more IDs: the set derived from it also gates
 * which queried files get a relevance decision at all.
 *
 * 日本語
 * 上の表にないのは、ID 自体が拡張子になる言語です。`cpp` は `.cpp`、`go` は `.go` を扱うので、`?? [id]` は推測ではありません。この集合にある `.lsp.json` のキーは実際の言語を宣言するので、設定済みのサーバーが同名でも、診断結果を無効にする必要があるか判定できます。サーバー名と同じ未知の ID や、空白を含む不正な ID からは何も判断できません。この表から得られる集合は関連性を判定できる問い合わせ対象ファイルも決めるため、ここで ID を追加して範囲を広げてはいけません。
 */
const DIAGNOSTIC_LANGUAGE_IDS: ReadonlySet<string> = new Set([
  'c',
  'cpp',
  'css',
  'dockerfile',
  'go',
  'html',
  'java',
  'json',
  'markdown',
  'php',
  'rust',
  'swift',
  'yaml',
]);

/**
 * Every extension the diagnostics tables can place. An extension outside this
 * set can still be attributed through an explicit `extensionToLanguage` key;
 * only an extension in neither route is undecidable and falls back to the
 * relevance ledger.
 *
 * 日本語
 * 診断の表で担当言語を特定できるすべての拡張子です。集合にない拡張子も `extensionToLanguage` の明示的なキーで担当を確定できます。どちらでも判定できない拡張子だけが不明となり、関連性の記録にフォールバックします。
 */
const ATTRIBUTABLE_DIAGNOSTIC_EXTENSIONS: ReadonlySet<string> = new Set([
  ...KNOWN_DIAGNOSTIC_EXTENSIONS,
  ...Object.values(DIAGNOSTIC_LANGUAGE_ALIASES).flat(),
  ...DIAGNOSTIC_LANGUAGE_IDS,
]);

/**
 * Language IDs one JS/TS-family server answers for. `warmupTypescriptServer`
 * already relies on this: it opens a `.js`/`.jsx` file with languageId
 * `javascript`/`javascriptreact` against a server it recognizes by a
 * `typescript` name or command. Extensions are derived from the table above so
 * the two cannot drift; the table itself stays untouched because
 * `getWorkspaceSymbolExtensions` and the warmup chooser also read it.
 *
 * 日本語
 * JS と TS の系列を扱うサーバー1つが応答する言語 ID です。`warmupTypescriptServer` もこの前提を使います。名前かコマンドで `typescript` と認識するサーバーで、`.js` または `.jsx` を言語 ID `javascript` または `javascriptreact` として開きます。上の表から拡張子を求めるため、2つの判断が食い違いません。`getWorkspaceSymbolExtensions` と準備用のファイル選択もその表を参照するので、表自体は変更しません。
 */
const JS_TS_FAMILY_LANGUAGE_IDS = [
  'typescript',
  'typescriptreact',
  'javascript',
  'javascriptreact',
];
const JS_TS_FAMILY_EXTENSIONS = JS_TS_FAMILY_LANGUAGE_IDS.flatMap(
  (id) => diagnosticExtensionsForLanguageId(id) ?? [],
);

/**
 * Declarations that cover the whole family, both for relevance and for
 * ownership: a `typescript` server answers for `.js`/`.jsx` too, while a
 * `javascript`-only declaration serves neither `.ts` nor `.tsx`, so widening
 * the other direction would hold that server relevant to a file it can never
 * own — and its absence would veto a healthy sibling's answer for it.
 *
 * 日本語
 * 関連性と担当範囲の両方で、系列全体を対象にする宣言です。`typescript` のサーバーは `.js` や `.jsx` にも応答し、`javascript` だけの宣言は `.ts` にも `.tsx` にも応答しません。逆方向にも拡張すると、担当できないファイルの関連サーバーとして扱われ、そのサーバーが不在だと、正常な別のサーバーの回答まで無効にします。
 */
const JS_FAMILY_WIDENING_LANGUAGE_IDS = ['typescript', 'typescriptreact'];

const DEFAULT_EXCLUDE_PATTERNS = [
  '**/node_modules/**',
  '**/.git/**',
  '**/dist/**',
  '**/build/**',
];

class StaleCallHierarchyItemError extends Error {
  constructor(uri?: string) {
    super(
      uri
        ? `Call hierarchy item is stale or has unknown provenance; prepare call hierarchy again at a current location inside ${uri}.`
        : 'Call hierarchy item is stale or has unknown provenance; prepare call hierarchy again.',
    );
  }
}

interface DocumentSnapshot {
  readonly text: string;
  readonly version: number;
}

interface DocumentLifecycle {
  version: number;
  pendingClose?: { error: unknown };
  readFailures?: number;
}

interface CallHierarchyRevision {
  checkpoint(): void;
  sign(item: LspCallHierarchyItem): string | undefined;
}

export class NativeLspService {
  private config: CoreConfig;
  private workspaceContext: WorkspaceContext;
  private fileDiscoveryService: FileDiscoveryService;
  private requireTrustedWorkspace: boolean;
  private workspaceRoot: string;
  private configLoader: LspConfigLoader;
  private serverManager: LspServerManager;
  private normalizer: LspResponseNormalizer;
  private openedDocuments = new Map<string, Map<string, DocumentSnapshot>>();
  private documentLifecycles = new Map<
    string,
    Map<string, DocumentLifecycle>
  >();
  private workspaceSymbolFiles = new WeakMap<LspConnectionInterface, string>();
  private snapshotDigests = new WeakMap<DocumentSnapshot, string>();
  private callHierarchySecrets = new WeakMap<LspConnectionInterface, Buffer>();
  private lastConnections = new Map<string, LspConnectionInterface>();
  // URIs to re-deliver after a connection swap or synchronization failure.
  // openedDocuments selects didOpen/didChange and is wiped on connection changes; this
  // set survives that wipe so a later workspaceDiagnostics can still replay them.
  //
  // 日本語
  // 接続の差し替え、または同期の失敗後に、もう一度届ける URI です。
  // openedDocuments は didOpen と didChange の選択に使い、接続変更時に消去します。
  // この集合は消去後も残るため、後の workspaceDiagnostics で対象を再送できます。
  private replayUris = new Map<string, Set<string>>();
  private reinitializeQueue: Promise<unknown> = Promise.resolve();
  private reinitializeAbortController: AbortController | undefined;
  private stopping = false;

  constructor(
    config: CoreConfig,
    workspaceContext: WorkspaceContext,
    _eventEmitter: EventEmitter,
    fileDiscoveryService: FileDiscoveryService,
    _ideContextStore: IdeContextStore,
    options: NativeLspServiceOptions = {},
  ) {
    this.config = config;
    this.workspaceContext = workspaceContext;
    this.fileDiscoveryService = fileDiscoveryService;
    this.requireTrustedWorkspace = options.requireTrustedWorkspace ?? true;
    this.workspaceRoot =
      options.workspaceRoot ??
      (config as { getProjectRoot: () => string }).getProjectRoot();
    this.configLoader = new LspConfigLoader(this.workspaceRoot);
    this.normalizer = new LspResponseNormalizer();
    this.serverManager = new LspServerManager(
      this.config,
      this.workspaceContext,
      this.fileDiscoveryService,
      {
        requireTrustedWorkspace: this.requireTrustedWorkspace,
        workspaceRoot: this.workspaceRoot,
      },
    );
  }

  /**
   * Discover and prepare LSP servers
   *
   * 日本語
   * LSP サーバーを検出して準備します。
   */
  async discoverAndPrepare(): Promise<void> {
    const workspaceTrusted = this.config.isTrustedFolder();
    this.serverManager.clearServerHandles();

    // Check if workspace is trusted
    //
    // 日本語
    // ワークスペースが信頼されているか確認します。
    if (this.requireTrustedWorkspace && !workspaceTrusted) {
      debugLogger.warn(
        'Workspace is not trusted, skipping LSP server discovery',
      );
      return;
    }

    // Load LSP configs
    //
    // 日本語
    // LSP の設定を読み込みます。
    const userConfigs = await this.configLoader.loadUserConfigs();
    const extensionConfigs = await this.configLoader.loadExtensionConfigs(
      this.getActiveExtensions(),
    );
    // Merge configs: extension LSP configs + user .lsp.json
    //
    // 日本語
    // 拡張機能の LSP 設定とユーザーの .lsp.json をマージします。
    const serverConfigs = this.configLoader.mergeConfigs(
      [],
      extensionConfigs,
      userConfigs,
    );
    const { admitted, skipped } = this.filterServerConfigs(
      serverConfigs,
      workspaceTrusted,
    );
    debugLogger.info(
      `Discovered ${admitted.length} LSP server config(s): ${formatServerNames(
        admitted.map((config) => config.name),
      )}, skipped=${formatServerNames(skipped.map((server) => server.name))}`,
    );
    this.serverManager.setServerConfigs(admitted);
  }

  async reinitialize(): Promise<LspServiceReinitializeResult> {
    if (this.stopping) {
      throw new Error('LSP reinitialize cancelled');
    }
    const controller = new AbortController();
    const run = async () => {
      this.throwIfReinitializeAborted(controller.signal);
      this.reinitializeAbortController = controller;
      try {
        return await this.doReinitialize(controller.signal);
      } finally {
        if (this.reinitializeAbortController === controller) {
          this.reinitializeAbortController = undefined;
        }
      }
    };
    const next = this.reinitializeQueue.then(run, run);
    this.reinitializeQueue = next.catch(() => undefined);
    return next;
  }

  private throwIfReinitializeAborted(signal: AbortSignal): void {
    if (this.stopping || signal.aborted) {
      throw new Error('LSP reinitialize cancelled');
    }
  }

  private async doReinitialize(
    signal: AbortSignal,
  ): Promise<LspServiceReinitializeResult> {
    this.throwIfReinitializeAborted(signal);
    const workspaceTrusted = this.config.isTrustedFolder();
    debugLogger.info(
      `Reinitializing LSP servers: workspaceRoot=${this.workspaceRoot}, trusted=${workspaceTrusted}`,
    );
    if (this.requireTrustedWorkspace && !workspaceTrusted) {
      this.throwIfReinitializeAborted(signal);
      const removed = Array.from(this.serverManager.getHandles().keys());
      await this.serverManager.stopAll();
      this.throwIfReinitializeAborted(signal);
      this.clearDocumentTrackingForServers(removed);
      const result = {
        reconcile: {
          added: [],
          removed,
          restarted: [],
          unchanged: [],
          failed: [],
        },
        skipped: [],
      };
      debugLogger.info(
        `LSP reinitialize result: added=<none>, removed=${formatServerNames(
          removed,
        )}, restarted=<none>, unchanged=<none>, failed=<none>, skipped=<none>`,
      );
      return result;
    }

    this.throwIfReinitializeAborted(signal);
    const userConfigs = await this.configLoader.loadUserConfigsStrict();
    this.throwIfReinitializeAborted(signal);
    if (!userConfigs.ok) {
      throw userConfigs.error;
    }

    const extensionConfigs = await this.configLoader.loadExtensionConfigs(
      this.getActiveExtensions(),
    );
    this.throwIfReinitializeAborted(signal);
    const serverConfigs = this.configLoader.mergeConfigs(
      [],
      extensionConfigs,
      userConfigs.configs,
    );
    const { admitted, skipped } = this.filterServerConfigs(
      serverConfigs,
      workspaceTrusted,
    );
    this.throwIfReinitializeAborted(signal);
    const reconcile = await this.serverManager.reconcileServerConfigs(admitted);
    this.throwIfReinitializeAborted(signal);
    const restartedOpenDocuments = this.snapshotOpenDocuments(
      reconcile.restarted,
    );
    this.clearDocumentTrackingForServers([
      ...reconcile.removed,
      ...reconcile.restarted,
    ]);
    await this.replayOpenDocuments(
      reconcile.restarted,
      restartedOpenDocuments,
      signal,
    );
    this.throwIfReinitializeAborted(signal);
    debugLogger.info(
      `LSP reinitialize result: added=${formatServerNames(
        reconcile.added,
      )}, removed=${formatServerNames(
        reconcile.removed,
      )}, restarted=${formatServerNames(
        reconcile.restarted,
      )}, unchanged=${formatServerNames(
        reconcile.unchanged,
      )}, failed=${formatServerNames(
        reconcile.failed,
      )}, skipped=${formatServerNames(skipped.map((server) => server.name))}`,
    );
    return { reconcile, skipped };
  }

  private filterServerConfigs(
    configs: LspServerConfig[],
    workspaceTrusted: boolean,
  ): { admitted: LspServerConfig[]; skipped: LspSkippedServer[] } {
    const admitted: LspServerConfig[] = [];
    const skipped: LspSkippedServer[] = [];
    for (const config of configs) {
      if (
        (!workspaceTrusted && config.trustRequired) ||
        (config.source === 'workspace' &&
          !this.config.isExplicitlyTrustedFolder())
      ) {
        debugLogger.warn(
          `LSP server ${config.name} requires trusted workspace, skipping. Workspace .lsp.json requires explicit trust: enable security.folderTrust.enabled in user settings and trust this folder, or grant IDE workspace trust.`,
        );
        skipped.push({ name: config.name, reason: 'server_trust_required' });
        continue;
      }
      admitted.push(config);
    }
    return { admitted, skipped };
  }

  private clearDocumentTrackingForServers(serverNames: string[]): void {
    for (const name of serverNames) {
      this.openedDocuments.delete(name);
      this.documentLifecycles.delete(name);
      this.lastConnections.delete(name);
      this.replayUris.delete(name);
    }
  }

  /** The tracked set for one server: delivered documents and durable replay obligations. （1つのサーバーについて追跡する集合です。配信した文書と、接続変更後にも残る再送対象を含みます。） */
  private trackedUrisFor(serverName: string): Set<string> {
    return new Set([
      ...(this.openedDocuments.get(serverName)?.keys() ?? []),
      ...(this.replayUris.get(serverName) ?? []),
    ]);
  }

  /**
   * Drop the delivered snapshot without dropping the obligation to re-deliver it: a
   * connection change wipes openedDocuments, but a later sweep must still know what the
   * new connection never received. Callers keep lastConnections bookkeeping themselves.
   *
   * 日本語
   * 配信済みのスナップショットを破棄し、再送が必要という情報は残します。接続が変わると openedDocuments を消去しますが、その後に再送対象を調べるとき、新しい接続でまだ受け取っていない文書を把握できる必要があります。lastConnections は呼び出し元で管理します。
   */
  private parkTrackedUris(serverName: string): void {
    const prior = this.openedDocuments.get(serverName);
    if (prior && prior.size > 0) {
      const durable = this.replayUris.get(serverName) ?? new Set<string>();
      for (const tracked of prior.keys()) durable.add(tracked);
      this.replayUris.set(serverName, durable);
    }
    this.openedDocuments.delete(serverName);
    this.documentLifecycles.delete(serverName);
  }

  private snapshotOpenDocuments(
    serverNames: string[],
  ): Map<string, Set<string>> {
    const snapshots = new Map<string, Set<string>>();
    for (const name of serverNames) {
      // A durable-only entry must still be replayed, and its presence must defeat the
      // early return in replayOpenDocuments.
      //
      // 日本語
      // 再送が必要という記録しかない項目も再送します。
      // そのような項目がある場合は replayOpenDocuments で早期に return してはいけません。
      const uris = this.trackedUrisFor(name);
      if (uris.size > 0) {
        snapshots.set(name, uris);
      }
    }
    return snapshots;
  }

  private async replayOpenDocuments(
    serverNames: string[],
    snapshots: Map<string, Set<string>>,
    signal: AbortSignal,
  ): Promise<void> {
    this.throwIfReinitializeAborted(signal);
    if (
      serverNames.length === 0 ||
      !serverNames.some((name) => snapshots.has(name))
    ) {
      return;
    }
    const readyHandles = new Map(this.getReadyHandles());
    for (const name of serverNames) {
      this.throwIfReinitializeAborted(signal);
      const handle = readyHandles.get(name);
      const documents = snapshots.get(name);
      if (!handle || !documents) {
        continue;
      }
      let openedAny = false;
      for (const uri of documents) {
        this.throwIfReinitializeAborted(signal);
        try {
          openedAny =
            this.synchronizeDocument(name, handle, uri).sent || openedAny;
        } catch (error) {
          debugLogger.warn(
            `Failed to replay document ${uri} for LSP server ${name}:`,
            error,
          );
        }
      }
      if (openedAny) {
        await this.delay(DEFAULT_LSP_DOCUMENT_OPEN_DELAY_MS, signal);
      }
    }
  }

  private getActiveExtensions(): Extension[] {
    // SAFETY: Partial Config fixtures may omit this method; check it before calling.
    //
    // 日本語
    // 一部の Config のテストデータにはこのメソッドがない場合があるので、存在を確認してから呼びます。
    const configWithExtensions = this.config as unknown as {
      getActiveExtensions?: () => Extension[];
    };
    return typeof configWithExtensions.getActiveExtensions === 'function'
      ? configWithExtensions.getActiveExtensions()
      : [];
  }

  /**
   * Start all LSP servers
   *
   * 日本語
   * すべての LSP サーバーを起動します。
   */
  async start(): Promise<void> {
    await this.serverManager.startAll();
  }

  /**
   * Stop all LSP servers
   *
   * 日本語
   * すべての LSP サーバーを停止します。
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.reinitializeAbortController?.abort();
    await this.serverManager.stopAll();
    this.openedDocuments.clear();
    this.documentLifecycles.clear();
    this.lastConnections.clear();
    this.replayUris.clear();
  }

  /**
   * Get LSP server status
   *
   * 日本語
   * LSP サーバーの状態を取得します。
   */
  getStatus(): Map<string, LspServerStatus> {
    return this.serverManager.getStatus();
  }

  /**
   * Get all server handles for status reporting.
   *
   * 日本語
   * 状態報告のため、すべてのサーバーハンドルを取得します。
   */
  getServerHandles(): ReadonlyMap<string, LspServerHandle> {
    return this.serverManager.getHandles();
  }

  /**
   * Get detailed LSP server status for UI and debug logging.
   *
   * 日本語
   * UI とデバッグログ用に、LSP サーバーの詳細な状態を取得します。
   */
  getStatusSnapshot(): LspStatusSnapshot {
    const servers = Array.from(this.serverManager.getHandles().entries()).map(
      ([name, handle]) => {
        const error =
          handle.error instanceof Error
            ? handle.error.message
            : handle.error
              ? String(handle.error)
              : undefined;

        return {
          name,
          status: handle.status,
          languages: handle.config.languages,
          transport: handle.config.transport,
          ...(handle.config.command ? { command: handle.config.command } : {}),
          ...(handle.config.args ? { args: handle.config.args } : {}),
          ...(handle.config.rootUri ? { rootUri: handle.config.rootUri } : {}),
          ...(handle.config.workspaceFolder
            ? { workspaceFolder: handle.config.workspaceFolder }
            : {}),
          ...(handle.process?.pid ? { pid: handle.process.pid } : {}),
          ...(handle.warmedUp === undefined
            ? {}
            : { warmedUp: handle.warmedUp }),
          ...(handle.restartAttempts === undefined
            ? {}
            : { restartAttempts: handle.restartAttempts }),
          ...(handle.processDiagnostics?.stderrTail
            ? { stderrTail: handle.processDiagnostics.stderrTail }
            : {}),
          ...(handle.processDiagnostics?.exitCode === undefined
            ? {}
            : { exitCode: handle.processDiagnostics.exitCode }),
          ...(handle.processDiagnostics?.exitSignal === undefined
            ? {}
            : { exitSignal: handle.processDiagnostics.exitSignal }),
          ...(error ? { error } : {}),
        };
      },
    );

    return {
      enabled: true,
      configuredServers: servers.length,
      readyServers: servers.filter((server) => server.status === 'READY')
        .length,
      failedServers: servers.filter((server) => server.status === 'FAILED')
        .length,
      inProgressServers: servers.filter(
        (server) => server.status === 'IN_PROGRESS',
      ).length,
      notStartedServers: servers.filter(
        (server) => server.status === 'NOT_STARTED',
      ).length,
      servers,
    };
  }

  /**
   * Get ready server handles filtered by optional server name.
   * Each handle is guaranteed to have a valid connection.
   *
   *
   * 日本語
   * 準備ができたサーバーのハンドルを取得し、任意のサーバー名で絞り込みます。各ハンドルには有効な接続があります。
   * @param serverName - Optional server name to filter by
   *
   * 絞り込みに使うサーバー名（任意）
   * @returns Array of [serverName, handle] tuples with active connections
   *
   * 有効な接続を持つ [serverName, handle] の組の配列
   */
  private getReadyHandles(
    serverName?: string,
  ): Array<[string, LspServerHandle & { connection: LspConnectionInterface }]> {
    return Array.from(this.serverManager.getHandles().entries()).filter(
      (
        entry,
      ): entry is [
        string,
        LspServerHandle & { connection: LspConnectionInterface },
      ] =>
        entry[1].status === 'READY' &&
        entry[1].connection !== undefined &&
        (!serverName || entry[0] === serverName),
    );
  }

  /**
   * Ready handles for a query. Rejects outright when nothing is ready — no
   * matching server, a server that failed or never started, a server still
   * starting up — because an empty ready set would otherwise be reported as
   * a clean (empty) result. For a document query (`uri` given) the
   * rejection names only servers the queried file does not provably exclude;
   * when every configured server is irrelevant for the file the rejection
   * says so instead of blaming a server that could never own it. Servers
   * left out of a non-empty ready set are accounted for at the decision
   * point by `unreachableDiagnosticServers`, which re-reads live handle
   * state: a snapshot taken here would be stale by the time the query loop
   * finishes. `getReadyHandles` itself must keep returning an empty array
   * for the not-ready case: `replayOpenDocuments` skips handles missing from
   * its map rather than rejecting.
   *
   * 日本語
   * 問い合わせに使える準備済みのハンドルです。一致するサーバーがない、失敗した、起動していない、または起動中で準備済みが1つもない場合は拒否します。そうしなければ、空の集合が診断なしの正常な結果として報告されます。文書の問い合わせ（`uri` 指定時）では、対象ファイルと無関係だと証明できないサーバーだけを拒否の理由に挙げます。設定済みのすべてのサーバーが対象外なら、その事実を伝え、担当できないサーバーを原因にしません。準備済みの集合が空でない場合、そこに含まれなかったサーバーは最終判断時に `unreachableDiagnosticServers` が扱います。ここで取ったスナップショットは問い合わせを終えるまでに古くなるため、そこで現在のハンドルの状態を読み直します。`replayOpenDocuments` はマップにないハンドルを拒否せず飛ばすので、`getReadyHandles` 自体は準備済みがない場合に空の配列を返します。
   */
  private requireReadyHandles(
    operation: string,
    serverName?: string,
    uri?: string,
  ): Array<[string, LspServerHandle & { connection: LspConnectionInterface }]> {
    const handles = this.getReadyHandles(serverName);
    if (handles.length > 0) {
      return handles;
    }
    const configured = Array.from(this.serverManager.getHandles()).filter(
      ([name]) => !serverName || name === serverName,
    );
    const extension = uri ? this.diagnosticFileExtension(uri) : undefined;
    const skipped = configured
      .filter(
        ([, handle]) =>
          !this.serverDeclaredIrrelevant(handle, extension, serverName),
      )
      .map(([name, handle]) => describeLspServerState(name, handle));
    if (skipped.length > 0) {
      throw new Error(
        `No LSP server is ready to provide ${operation} (${boundedRejectionDetail(skipped)})`,
      );
    }
    if (uri && configured.length > 0) {
      throw new Error(
        `No LSP server is ready to provide ${operation} (no configured server covers the queried file)`,
      );
    }
    throw new Error(
      serverName
        ? `No LSP server named ${serverName} is configured or running`
        : 'No LSP servers are configured or running',
    );
  }

  /**
   * Ready handles a diagnostics query has not asked yet, read from live state
   * so a server that finished starting while the query was in flight is asked
   * rather than reported as unreachable. Uses the same relevance test as
   * `unreachableDiagnosticServers`, so a server the queried file provably
   * excludes is neither asked nor named.
   *
   * 日本語
   * 診断でまだ問い合わせていない準備済みのハンドルを、現在の状態から取得します。問い合わせ中に起動を終えたサーバーは到達不能と報告せず問い合わせます。`unreachableDiagnosticServers` と同じ関連性の判定を使うため、対象ファイルと無関係だと証明できるサーバーには問い合わせず、理由にも挙げません。
   */
  private newlyReadyDiagnosticHandles(
    asked: ReadonlyArray<readonly [string, unknown]>,
    serverName?: string,
    uri?: string,
  ): Array<[string, LspServerHandle & { connection: LspConnectionInterface }]> {
    const extension = uri ? this.diagnosticFileExtension(uri) : undefined;
    return this.getReadyHandles(serverName).filter(
      ([name, handle]) =>
        !asked.some(([askedName]) => askedName === name) &&
        !this.serverDeclaredIrrelevant(handle, extension, serverName),
    );
  }

  /**
   * Lowercased extension of the queried file URI, or undefined when the URI
   * is unparseable or the file has no extension: an extensionless file
   * cannot prove any server irrelevant, so the veto decision fails closed.
   *
   * 日本語
   * 問い合わせ対象のファイル URI の拡張子を小文字にした値です。URI を解析できないか、ファイルに拡張子がなければ undefined です。拡張子のないファイルから、どのサーバーが無関係かは証明できないので、安全側に診断結果の無効化を維持します。
   */
  private diagnosticFileExtension(uri: string): string | undefined {
    try {
      return (
        path.extname(fileURLToPath(uri)).slice(1).toLowerCase() || undefined
      );
    } catch {
      // An unparseable URI cannot prove any server irrelevant; keep the veto.
      //
      // 日本語
      // URI を解析できない場合、どのサーバーが無関係かを証明できないため、結果の無効化を維持します。
      return undefined;
    }
  }

  /**
   * Every extension a server declares it can serve: the explicit
   * `extensionToLanguage` keys unioned with the extensions its language IDs
   * imply. Unlike `getWorkspaceSymbolExtensions` — a warmup-file chooser
   * that deliberately prefers the explicit mapping — a veto decision must
   * not let a partial user mapping (e.g. only `.tsx`) hide a declared
   * language (`typescript` still owns `.ts`). The JS/TS family widens in one
   * direction, exactly as `declaredOwnerExtensions` does: a `typescript`
   * declaration covers the family's JavaScript side, while a
   * `javascript`-only declaration serves no `.ts` at all, so it must not be
   * held relevant to a file it can never own — its absence would otherwise
   * veto a healthy sibling's answer for that file.
   *
   * 日本語
   * サーバーが対応すると宣言したすべての拡張子です。明示的な `extensionToLanguage` のキーと、言語 ID に対応する拡張子の和集合を取ります。準備用ファイルを選ぶ `getWorkspaceSymbolExtensions` は明示的な対応を優先しますが、診断結果を無効化する判断では、一部だけのユーザーマッピング（`.tsx` だけなど）で、宣言済みの言語（`typescript` は `.ts` も担当）が見えなくなってはいけません。JS と TS の系列の拡張は `declaredOwnerExtensions` と同様に一方向です。`typescript` の宣言は JavaScript 側も対象にしますが、`javascript` だけの宣言は `.ts` を扱いません。担当できないファイルの関連サーバーと判断すると、そのサーバーが不在のときに正常な別サーバーの回答まで無効になります。
   */
  private declaredDiagnosticExtensions(handle: LspServerHandle): Set<string> {
    return this.declaredOwnerExtensions(handle, true);
  }

  /**
   * The owner test for a veto: stricter than relevance — no JS/TS family
   * widening, so a javascript-only server does not own `.ts` (a family
   * widened set would let its empty answer back a refusal it knows nothing
   * about), and the diagnostics-local alias map so `rust` owns `.rs`.
   * Positive answers pass `widenTypescriptFamily` so a TypeScript server can
   * back the JavaScript side of the family without giving JavaScript-only
   * servers the reverse ownership.
   *
   * 日本語
   * 診断結果を無効とする際に、サーバーがファイルを担当するか判定します。関連性の確認より厳密で、JS と TS の系列を拡張しません。javascript 専用のサーバーは `.ts` を担当せず、系列を広げるとその空の応答が、根拠を持たない拒否を支えてしまいます。診断専用の別名の対応により `rust` は `.rs` を担当します。肯定的な回答では `widenTypescriptFamily` を渡し、TypeScript サーバーが JavaScript 側を担当できるようにします。逆方向の担当は JavaScript 専用のサーバーには与えません。
   */
  private declaredOwnerExtensions(
    handle: LspServerHandle,
    widenTypescriptFamily = false,
  ): Set<string> {
    const owned = new Set(
      Object.keys(handle.config.extensionToLanguage ?? {})
        .map((extension) =>
          extension.startsWith('.') ? extension.slice(1) : extension,
        )
        .filter((extension) => extension.length > 0),
    );
    const ids = [...handle.config.languages];
    const extMapping = handle.config.extensionToLanguage;
    if (extMapping) {
      for (const value of Object.values(extMapping)) ids.push(value);
    }
    for (const language of ids) {
      const id = language.toLowerCase();
      if (
        widenTypescriptFamily &&
        JS_FAMILY_WIDENING_LANGUAGE_IDS.includes(id)
      ) {
        for (const ext of JS_TS_FAMILY_EXTENSIONS) {
          owned.add(ext);
        }
        continue;
      }
      const mappedExtensions = diagnosticExtensionsForLanguageId(id);
      for (const ext of mappedExtensions ??
        (id.length > 0 &&
        !/\s/u.test(id) &&
        (ATTRIBUTABLE_DIAGNOSTIC_EXTENSIONS.has(id) ||
          id !== handle.config.name.toLowerCase())
          ? [id]
          : [])) {
        owned.add(ext);
      }
    }
    return owned;
  }

  private isAttributableDiagnosticExtension(
    extension: string,
    serverName?: string,
  ): boolean {
    return (
      ATTRIBUTABLE_DIAGNOSTIC_EXTENSIONS.has(extension) ||
      Array.from(this.serverManager.getHandles()).some(([name, handle]) => {
        if (serverName && name !== serverName) return false;
        const mapping = handle.config.extensionToLanguage;
        return (
          mapping !== undefined &&
          (Object.hasOwn(mapping, extension) ||
            Object.hasOwn(mapping, '.' + extension))
        );
      })
    );
  }

  /**
   * Whether the queried file's extension positively proves this server
   * cannot own the file. Fails closed on every uncertainty: an undefined
   * extension (extensionless or unparseable file), an extension no diagnostics
   * table or explicit mapping can place, or a server that declares nothing at
   * all can prove nothing, so the veto stands. Only an attributable extension
   * that the server's own declarations and explicit mappings do not cover
   * excuses it —
   * `python`'s `py` vs a queried `.ts` is the canonical case, and `go`'s
   * identity-mapped `.go` is the one that keeps a downed python server from
   * vetoing a clean gopls answer.
   *
   * 日本語
   * 問い合わせ対象の拡張子から、このサーバーがファイルを担当できないと証明できるか判定します。不明点があれば安全側に倒します。拡張子がないか解析不能、診断の表や明示的な対応付けにない拡張子、またはサーバーがまったく対応を宣言していない場合は担当外と証明できず、結果の無効化は維持します。担当言語を特定できる拡張子が、サーバーの宣言と明示的な対応付けのいずれにも含まれない場合だけ対象外です。`python` が担当する `py` と、問い合わせ対象の `.ts` が典型例です。`go` と `.go` のように ID 自体が拡張子である例では、停止した Python サーバーによって gopls の問題なしという回答が無効になるのを防ぎます。
   */
  private serverDeclaredIrrelevant(
    handle: LspServerHandle,
    extension: string | undefined,
    serverName?: string,
  ): boolean {
    if (
      extension === undefined ||
      !this.isAttributableDiagnosticExtension(extension, serverName)
    ) {
      return false;
    }
    const owned = this.declaredDiagnosticExtensions(handle);
    // Only explicit mappings and recognized languages contribute ownership;
    // an unrecognized server-name key still proves nothing about this file.
    //
    // 日本語
    // 担当範囲の判断に使うのは、明示的な対応付けと認識済みの言語だけです。
    // 言語として認識できないサーバー名のキーからは、このファイルについて何も証明できません。
    const mapping = handle.config.extensionToLanguage;
    const hasAttributableOwnership = [...owned].some(
      (ownedExtension) =>
        ATTRIBUTABLE_DIAGNOSTIC_EXTENSIONS.has(ownedExtension) ||
        (mapping !== undefined &&
          (Object.hasOwn(mapping, ownedExtension) ||
            Object.hasOwn(mapping, `.${ownedExtension}`))),
    );
    return hasAttributableOwnership && !owned.has(extension);
  }

  /**
   * Rendered states of the servers a diagnostics query did not reach and
   * still cannot reach, recomputed from live handle state at the decision
   * point. The query loop re-reads that state after every pull and asks
   * whatever became ready, so a server that finished starting mid-query is
   * normally queried instead of being named here; only a server whose
   * readiness becomes observable after the loop's last read can still arrive
   * as ready-and-unasked, and it is no clean bill either — it received zero
   * requests, so its slice of the answer is as unbacked as any other
   * unreachable server's, and it is named with wording that cannot be
   * mistaken for an answer. For a document query (`uri` given), only servers
   * the file does not provably exclude can veto — a server that could never
   * own the file must not discard another server's authoritative empty
   * report. For a workspace query every unreachable server vetoes, since the
   * report would otherwise certify that server's slice of the workspace as
   * clean.
   *
   * 日本語
   * 診断の問い合わせが到達せず、引き続き到達できないサーバーの状態を表示用に整えます。判定時に現在のハンドルの状態から再計算します。各プルの後で状態を読み直し、新たに準備できたサーバーへ問い合わせるので、問い合わせ中に起動したサーバーは通常、ここに報告する前に問い合わせます。ループの最後の確認後に起動が見えるようになった場合だけ、準備済みで未問い合わせの状態で届きます。そのサーバーに要求を1つも送っていないので、到達不能だった場合と同様に担当部分の根拠はなく、回答と誤解されない文面で記載します。文書単位の問い合わせ（`uri` 指定時）では、対象のファイルと無関係だと証明できないサーバーだけが結果を無効にできます。担当できないサーバーが、別のサーバーの根拠のある空の診断結果を棄却してはいけません。ワークスペース全体の場合は、到達不能なサーバーをすべて問題とします。そうしないと、そのサーバーの担当範囲まで正常だと報告してしまいます。
   */
  private unreachableDiagnosticServers(
    queried: ReadonlyArray<readonly [string, unknown]>,
    serverName: string | undefined,
    uri?: string,
  ): string[] {
    const extension = uri ? this.diagnosticFileExtension(uri) : undefined;
    return Array.from(this.serverManager.getHandles())
      .filter(
        ([name, handle]) =>
          (!serverName || name === serverName) &&
          !queried.some(([queriedName]) => queriedName === name) &&
          !this.serverDeclaredIrrelevant(handle, extension, serverName),
      )
      .map(([name, handle]) =>
        handle.status === 'READY' && handle.connection !== undefined
          ? `${name} became ready during the query and was not asked`
          : describeLspServerState(name, handle),
      );
  }

  /** Synchronize disk text before a query; only a new didOpen needs warmup delay. （問い合わせの前にディスク上のテキストを同期します。準備時間が必要なのは、新たに didOpen を送る場合だけです。） */
  private async ensureDocumentSynchronized(
    serverName: string,
    handle: LspServerHandle & { connection: LspConnectionInterface },
    uri: string,
  ): Promise<boolean> {
    const { opened: justOpened } = this.synchronizeDocument(
      serverName,
      handle,
      uri,
    );
    if (justOpened) {
      // Preserve the indexing delay for servers that cannot answer immediately.
      //
      // 日本語
      // 直ちに応答できないサーバーのため、インデックスを作成する待ち時間を維持します。
      await this.delay(DEFAULT_LSP_DOCUMENT_OPEN_DELAY_MS);
    }
    return justOpened;
  }

  private synchronizeDocument(
    serverName: string,
    handle: LspServerHandle & { connection: LspConnectionInterface },
    uri: string,
    languageId?: string,
    force = false,
  ): { sent: boolean; opened: boolean } {
    if (!uri.startsWith('file://')) {
      return { sent: false, opened: false };
    }
    if (
      !handle.connection ||
      this.serverManager.getHandles().get(serverName) !== handle
    ) {
      throw new Error(
        `LSP server ${serverName} connection is no longer active`,
      );
    }
    if (this.lastConnections.get(serverName) !== handle.connection) {
      // Preserve the replay obligation across the connection change: openedDocuments
      // must not retain stale entries (the new connection never saw them).
      //
      // 日本語
      // 接続の変更後も、再送する必要があるという情報は保持します。
      // openedDocuments に古い項目は残しません。新しい接続ではまだその文書を受け取っていないためです。
      this.parkTrackedUris(serverName);
      this.lastConnections.set(serverName, handle.connection);
    }

    const documents =
      this.openedDocuments.get(serverName) ??
      new Map<string, DocumentSnapshot>();
    const lifecycles =
      this.documentLifecycles.get(serverName) ??
      new Map<string, DocumentLifecycle>();
    this.documentLifecycles.set(serverName, lifecycles);
    const lifecycle = lifecycles.get(uri);
    if (lifecycle?.pendingClose) {
      try {
        this.closeUnsynchronizableDocument(serverName, handle, uri);
      } catch (error) {
        // Name the close that is actually holding the document shut; rethrowing the
        // retained read error would report a stale ENOENT for a file now present.
        //
        // 日本語
        // 文書を閉じた状態にしている、実際の close の処理を示します。
        // 保持していた読み込みエラーを再送出すると、現在は存在するファイルに古い ENOENT を報告します。
        throw new Error(
          `LSP server ${serverName} still cannot close ${uri}; refusing to reopen it (${(error as Error).message})`,
          { cause: error },
        );
      }
    }
    const previous = documents.get(uri);
    const { change, openClose } = resolveTextDocumentSync(
      handle.textDocumentSync,
    );
    if (!previous && !openClose) {
      return { sent: false, opened: false };
    }
    let filePath: string;
    let text: string;
    try {
      filePath = fileURLToPath(uri);
      text = fs.readFileSync(filePath, 'utf-8');
    } catch (error) {
      const replay = this.replayUris.get(serverName) ?? new Set<string>();
      if (previous || replay.has(uri)) {
        const readFailures = (lifecycle?.readFailures ?? 0) + 1;
        lifecycles.set(uri, {
          version: previous?.version ?? lifecycle?.version ?? 0,
          readFailures,
          ...(previous ? { pendingClose: { error } } : {}),
        });
        if (readFailures < 2) replay.add(uri);
        else replay.delete(uri);
        this.replayUris.set(serverName, replay);
        if (previous) {
          documents.delete(uri);
          this.closeUnsynchronizableDocument(serverName, handle, uri);
        }
      }
      throw error;
    }
    if (lifecycle) delete lifecycle.readFailures;
    if (previous?.text === text && !force) {
      return { sent: false, opened: false };
    }
    const version = (previous?.version ?? lifecycle?.version ?? 0) + 1;
    if (!previous && openClose) {
      handle.connection.send({
        jsonrpc: '2.0',
        method: 'textDocument/didOpen',
        params: {
          textDocument: {
            uri,
            languageId:
              languageId ??
              this.resolveLanguageId(filePath, handle) ??
              'plaintext',
            version,
            text,
          },
        },
      });
    } else if (previous) {
      if (change !== 1 && change !== 2) {
        if (previous.text === text) return { sent: false, opened: false };
        const error = new Error(
          `LSP server ${serverName} cannot synchronize changed document ${uri}: textDocumentSync.change is None or absent`,
        );
        lifecycles.set(uri, {
          version: previous.version,
          pendingClose: { error },
        });
        documents.delete(uri);
        const replay = this.replayUris.get(serverName) ?? new Set<string>();
        replay.add(uri);
        this.replayUris.set(serverName, replay);
        this.closeUnsynchronizableDocument(serverName, handle, uri);
        throw error;
      }
      const contentChange: { text: string; range?: LspRange } = { text };
      if (change === 2) {
        // Whole-range replacement still sends all text; use a minimal diff only
        // if large-file measurements justify it. LSP defaults to UTF-16: JS
        // length counts code units, and CRLF is one newline.
        //
        // 日本語
        // 範囲全体の置き換えは、引き続き全テキストを送ります。最小差分は
        // 大きなファイルで測定して必要と判断したときだけ使います。LSP の既定は UTF-16 です。
        // JavaScript の length はコード単位を数え、CRLF は改行1つです。
        const lines = previous.text.split(/\r\n|\r|\n/);
        contentChange.range = {
          start: { line: 0, character: 0 },
          end: {
            line: lines.length - 1,
            character: lines[lines.length - 1]!.length,
          },
        };
      }
      handle.connection.send({
        jsonrpc: '2.0',
        method: 'textDocument/didChange',
        params: {
          textDocument: { uri, version },
          contentChanges: [contentChange],
        },
      });
    }
    documents.set(uri, { text, version });
    lifecycles.set(uri, { version });
    this.openedDocuments.set(serverName, documents);
    return { sent: true, opened: !previous && openClose };
  }

  private closeUnsynchronizableDocument(
    serverName: string,
    handle: LspServerHandle & { connection: LspConnectionInterface },
    uri: string,
  ): void {
    const lifecycle = this.documentLifecycles.get(serverName)?.get(uri);
    if (!lifecycle?.pendingClose) return;
    const originalError = lifecycle.pendingClose.error;
    const connection = this.lastConnections.get(serverName);
    if (
      connection !== handle.connection ||
      this.serverManager.getHandles().get(serverName) !== handle
    ) {
      throw originalError;
    }
    try {
      connection.send({
        jsonrpc: '2.0',
        method: 'textDocument/didClose',
        params: { textDocument: { uri } },
      });
    } catch {
      // No duplicate didOpen while a close is known to have failed. A void
      // send is not an acknowledgement; transport failure reporting is separate.
      //
      // 日本語
      // close が失敗したと分かっている場合は、didOpen を重複して送りません。
      // void を返す送信は受領の確認ではありません。通信エラーは別に報告します。
      throw originalError;
    }
    delete lifecycle.pendingClose;
  }

  private resolveLanguageId(
    filePath: string,
    handle: LspServerHandle,
  ): string | undefined {
    const ext = path.extname(filePath).slice(1).toLowerCase();
    if (ext && handle.config.extensionToLanguage) {
      const mapping = handle.config.extensionToLanguage;
      return mapping[ext] ?? mapping['.' + ext];
    }
    if (handle.config.languages && handle.config.languages.length > 0) {
      return handle.config.languages[0];
    }
    return ext || undefined;
  }

  private async warmupWorkspaceSymbols(
    serverName: string,
    handle: LspServerHandle,
  ): Promise<boolean> {
    if (!handle.connection) {
      return false;
    }
    const openedForServer = this.openedDocuments.get(serverName);
    if (
      this.lastConnections.get(serverName) === handle.connection &&
      openedForServer &&
      openedForServer.size > 0
    ) {
      return true;
    }

    const connection = handle.connection;
    let filePath = this.workspaceSymbolFiles.get(connection);
    if (filePath && !this.isUsableWorkspaceSymbolFile(filePath)) {
      this.workspaceSymbolFiles.delete(connection);
      filePath = undefined;
    }
    filePath ??= this.findWorkspaceFileForServer(handle);
    if (!filePath) return false;

    const uri = pathToFileURL(filePath).toString();
    try {
      // Even disk-reading servers need a readable discovery candidate, but
      // ordinary queries need not read text that cannot be delivered.
      //
      // 日本語
      // ディスクを直接読むサーバーでも、検出の候補は読み取り可能である必要があります。
      // 通常の問い合わせで、送れないテキストまで読み取る必要はありません。
      if (!this.isUsableWorkspaceSymbolFile(filePath)) {
        throw new Error(
          'Workspace symbol warmup candidate is no longer usable.',
        );
      }
      await this.ensureDocumentSynchronized(
        serverName,
        handle as LspServerHandle & { connection: LspConnectionInterface },
        uri,
      );
    } catch (error) {
      debugLogger.warn(
        `LSP workspace symbol warmup skipped for ${uri}:`,
        error,
      );
      // Drop the failed candidate so the next call re-runs discovery instead of
      // retrying a path whose read failed after accessSync passed (EISDIR/ESTALE).
      //
      // 日本語
      // 失敗した候補を削除し、次の呼び出しで検出し直します。
      // accessSync は通ったものの EISDIR や ESTALE で読めなかったパスを再試行しないためです。
      this.workspaceSymbolFiles.delete(connection);
      return false;
    }
    this.workspaceSymbolFiles.set(connection, filePath);
    await this.delay(DEFAULT_LSP_WORKSPACE_SYMBOL_WARMUP_DELAY_MS);
    // A connection replaced inside the open or warmup delay received nothing, so
    // it must not be reported warm (mirrors the manager's post-delay guard).
    //
    // 日本語
    // ファイルを開く処理や準備の待ち時間の途中で差し替わった接続には、何も届いていません。
    // 準備済みと報告してはいけません。マネージャーが待ち時間後に行う確認と同じです。
    return handle.connection === connection;
  }

  private isUsableWorkspaceSymbolFile(filePath: string): boolean {
    try {
      if (!fs.statSync(filePath).isFile()) return false;
      fs.accessSync(filePath, fs.constants.R_OK);
    } catch {
      return false;
    }
    // A cached candidate must still live under a current workspace root: removing
    // a directory at runtime does not replace the connection, so without this the
    // stale entry would re-open a file inside a root the user just revoked.
    //
    // 日本語
    // キャッシュした候補は、現在も有効なワークスペースルートに属する必要があります。
    // 実行中にディレクトリを削除しても接続は差し替わらないため、この確認がなければ
    // ユーザーが除外したルート内のファイルを、古い項目から再び開いてしまいます。
    return this.workspaceContext
      .getDirectories()
      .some((root) =>
        filePath.startsWith(root.endsWith(path.sep) ? root : root + path.sep),
      );
  }

  /**
   * Find the first source file in the workspace that matches the server's
   * language extensions. Used to open a file for workspace symbol warmup.
   *
   *
   * 日本語
   * サーバーが対応する言語の拡張子に一致する最初のソースファイルを、ワークスペースから探します。ワークスペースのシンボル検索の準備に、ファイルを開くために使います。
   * @param handle - The LSP server handle to determine target extensions
   *
   * 対象となる拡張子を確認する LSP サーバーのハンドル
   * @returns Absolute path of the first matching file, or undefined
   *
   * 最初に一致したファイルの絶対パス。なければ undefined
   */
  private findWorkspaceFileForServer(
    handle: LspServerHandle,
  ): string | undefined {
    const extensions = this.getWorkspaceSymbolExtensions(handle);
    if (extensions.length === 0) {
      return undefined;
    }
    // Brace expansion requires at least 2 items; use plain glob for a single ext
    //
    // 日本語
    // ブレース展開は2項目以上が必要なので、拡張子が1つなら通常のグロブを使います。
    const extGlob =
      extensions.length === 1 ? extensions[0]! : `{${extensions.join(',')}}`;
    const pattern = `**/*.${extGlob}`;
    const roots = this.workspaceContext.getDirectories();

    for (const root of roots) {
      try {
        // Use maxDepth to avoid scanning deeply nested directories;
        // we only need one file to trigger server indexing.
        //
        // 日本語
        // 深く入れ子になったディレクトリを走査しないよう maxDepth を使います。
        // サーバーのインデックス構築を始めるには1ファイルで十分です。
        const matches = globSync(pattern, {
          cwd: root,
          ignore: DEFAULT_EXCLUDE_PATTERNS,
          absolute: true,
          nodir: true,
          maxDepth: 5,
        });
        for (const match of matches) {
          if (this.fileDiscoveryService.shouldIgnoreFile(match)) {
            continue;
          }
          return match;
        }
      } catch {
        // ignore glob errors
        //
        // 日本語
        // glob のエラーは無視します。
      }
    }

    return undefined;
  }

  /**
   * Determine file extensions this server can handle, used to find a workspace
   * file to open for warmup. Resolution order:
   *   1. Keys from config.extensionToLanguage (explicit user/extension mapping)
   *   2. Derived from config.languages via LANGUAGE_ID_TO_EXTENSIONS, falling
   *      back to treating the language ID itself as a file extension
   *
   * 日本語
   * このサーバーが扱える拡張子を求めます。準備用にワークスペースで開くファイルを探すために使います。
   * 1. config.extensionToLanguage のキー（ユーザーまたは拡張機能が明示した対応付け）。
   * 2. LANGUAGE_ID_TO_EXTENSIONS を使って config.languages から求めた拡張子。表にない場合は言語 ID 自体を拡張子として扱います。
   */
  private getWorkspaceSymbolExtensions(handle: LspServerHandle): string[] {
    const extensions = new Set<string>();

    // Prefer explicit extension-to-language mapping from server config
    //
    // 日本語
    // サーバー設定にある、明示的な拡張子と言語の対応付けを優先します。
    const extMapping = handle.config.extensionToLanguage;
    if (extMapping) {
      for (const key of Object.keys(extMapping)) {
        const normalized = key.startsWith('.') ? key.slice(1) : key;
        if (normalized) {
          extensions.add(normalized.toLowerCase());
        }
      }
    }

    // Fall back to deriving extensions from language identifiers
    //
    // 日本語
    // 指定がなければ、言語識別子から拡張子を求めます。
    if (extensions.size === 0) {
      for (const language of handle.config.languages) {
        const mapped = Object.hasOwn(LANGUAGE_ID_TO_EXTENSIONS, language)
          ? LANGUAGE_ID_TO_EXTENSIONS[language]
          : undefined;
        if (mapped) {
          for (const ext of mapped) {
            extensions.add(ext);
          }
        } else {
          // For languages like "cpp", "java", "go", "rust" etc.,
          // the language ID itself is a valid file extension
          //
          // 日本語
          // "cpp"、"java"、"go"、"rust" などの言語では、
          // 言語 ID 自体が有効なファイル拡張子です。
          extensions.add(language.toLowerCase());
        }
      }
    }

    return Array.from(extensions);
  }

  /**
   * Run TypeScript server warmup and track the opened URI to prevent
   * duplicate didOpen notifications.
   *
   *
   * 日本語
   * TypeScript サーバーの準備を行い、開いた URI を追跡して didOpen の重複通知を防ぎます。
   * @param serverName - The name of the LSP server
   *
   * LSP サーバーの名前
   * @param handle - The server handle
   *
   * サーバーのハンドル
   * @param force - Force re-warmup even if already warmed up
   *
   * 準備済みでも再度準備するかどうか
   */
  private async warmupAndTrack(
    serverName: string,
    handle: LspServerHandle,
    force = false,
  ): Promise<void> {
    if (!handle.connection) {
      return;
    }
    const connectedHandle = handle as LspServerHandle & {
      connection: LspConnectionInterface;
    };
    await this.serverManager.warmupTypescriptServer(
      handle,
      (uri, languageId) =>
        this.synchronizeDocument(
          serverName,
          connectedHandle,
          uri,
          languageId,
          force,
        ).sent,
      force,
    );
  }

  /**
   * Whether we should retry a document-level operation that returned empty
   * results. We retry when a textDocument/didOpen was just sent (the server
   * may still be indexing) AND the server is not a fast TypeScript server.
   *
   * 日本語
   * 空の結果を返した文書単位の処理を再試行するかどうかです。textDocument/didOpen を送った直後で、サーバーがまだインデックスを作成している可能性があり、かつ高速な TypeScript サーバーではない場合に、再試行します。
   */
  private shouldRetryAfterOpen(
    justOpened: boolean,
    handle: LspServerHandle,
  ): boolean {
    return justOpened && !this.serverManager.isTypescriptServer(handle);
  }

  private async delay(ms: number, signal?: AbortSignal): Promise<void> {
    if (!signal) {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return;
    }
    this.throwIfReinitializeAborted(signal);
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(new Error('LSP reinitialize cancelled'));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Workspace symbol search across all ready LSP servers.
   *
   * 日本語
   * 準備済みのすべての LSP サーバーで、ワークスペースのシンボルを検索します。
   */
  async workspaceSymbols(
    query: string,
    limit = 50,
  ): Promise<LspSymbolInformation[]> {
    const results: LspSymbolInformation[] = [];

    for (const [serverName, handle] of this.requireReadyHandles(
      'workspace symbols',
    )) {
      try {
        await this.warmupAndTrack(serverName, handle);
        const warmedUp = this.serverManager.isTypescriptServer(handle)
          ? false
          : await this.warmupWorkspaceSymbols(serverName, handle);
        let response = await handle.connection.request('workspace/symbol', {
          query,
        });
        if (
          !this.serverManager.isTypescriptServer(handle) &&
          Array.isArray(response) &&
          response.length === 0 &&
          warmedUp
        ) {
          await this.delay(DEFAULT_LSP_WORKSPACE_SYMBOL_WARMUP_DELAY_MS);
          response = await handle.connection.request('workspace/symbol', {
            query,
          });
        }
        if (
          this.serverManager.isTypescriptServer(handle) &&
          this.isNoProjectErrorResponse(response)
        ) {
          await this.warmupAndTrack(serverName, handle, true);
          response = await handle.connection.request('workspace/symbol', {
            query,
          });
        }
        if (!Array.isArray(response)) {
          continue;
        }
        for (const item of response) {
          const symbol = this.normalizer.normalizeSymbolResult(
            item,
            serverName,
          );
          if (symbol) {
            results.push(symbol);
          }
          if (results.length >= limit) {
            return results.slice(0, limit);
          }
        }
      } catch (error) {
        debugLogger.warn(
          `LSP workspace/symbol failed for ${serverName}:`,
          error,
        );
      }
    }

    return results.slice(0, limit);
  }

  /**
   * Go to definition
   *
   * 日本語
   * 定義へ移動します。
   */
  async definitions(
    location: LspLocation,
    serverName?: string,
    limit = 50,
  ): Promise<LspDefinition[]> {
    const handles = this.requireReadyHandles(
      'definitions',
      serverName,
      location.uri,
    );
    const requestParams = {
      textDocument: { uri: location.uri },
      position: location.range.start,
    };

    for (const [name, handle] of handles) {
      try {
        await this.warmupAndTrack(name, handle);
        const justOpened = await this.ensureDocumentSynchronized(
          name,
          handle,
          location.uri,
        );

        let response = await handle.connection.request(
          'textDocument/definition',
          requestParams,
        );

        if (
          this.isEmptyResponse(response) &&
          this.shouldRetryAfterOpen(justOpened, handle)
        ) {
          await this.delay(DEFAULT_LSP_DOCUMENT_RETRY_DELAY_MS);
          response = await handle.connection.request(
            'textDocument/definition',
            requestParams,
          );
        }

        const candidates = Array.isArray(response)
          ? response
          : response
            ? [response]
            : [];
        const definitions: LspDefinition[] = [];
        for (const def of candidates) {
          const normalized = this.normalizer.normalizeLocationResult(def, name);
          if (normalized) {
            definitions.push(normalized);
            if (definitions.length >= limit) {
              return definitions.slice(0, limit);
            }
          }
        }
        if (definitions.length > 0) {
          return definitions.slice(0, limit);
        }
      } catch (error) {
        debugLogger.warn(
          `LSP textDocument/definition failed for ${name}:`,
          error,
        );
      }
    }

    return [];
  }

  /**
   * Find references
   *
   * 日本語
   * 参照を探します。
   */
  async references(
    location: LspLocation,
    serverName?: string,
    includeDeclaration = false,
    limit = 200,
  ): Promise<LspReference[]> {
    const handles = this.requireReadyHandles(
      'references',
      serverName,
      location.uri,
    );
    const requestParams = {
      textDocument: { uri: location.uri },
      position: location.range.start,
      context: { includeDeclaration },
    };

    for (const [name, handle] of handles) {
      try {
        await this.warmupAndTrack(name, handle);
        const justOpened = await this.ensureDocumentSynchronized(
          name,
          handle,
          location.uri,
        );

        let response = await handle.connection.request(
          'textDocument/references',
          requestParams,
        );

        if (
          this.isEmptyResponse(response) &&
          this.shouldRetryAfterOpen(justOpened, handle)
        ) {
          await this.delay(DEFAULT_LSP_DOCUMENT_RETRY_DELAY_MS);
          response = await handle.connection.request(
            'textDocument/references',
            requestParams,
          );
        }

        if (!Array.isArray(response)) {
          continue;
        }
        const refs: LspReference[] = [];
        for (const ref of response) {
          const normalized = this.normalizer.normalizeLocationResult(ref, name);
          if (normalized) {
            refs.push(normalized);
          }
          if (refs.length >= limit) {
            return refs.slice(0, limit);
          }
        }
        if (refs.length > 0) {
          return refs.slice(0, limit);
        }
      } catch (error) {
        debugLogger.warn(
          `LSP textDocument/references failed for ${name}:`,
          error,
        );
      }
    }

    return [];
  }

  /**
   * Get hover information
   *
   * 日本語
   * ホバー情報を取得します。
   */
  async hover(
    location: LspLocation,
    serverName?: string,
  ): Promise<LspHoverResult | null> {
    const handles = this.requireReadyHandles('hover', serverName, location.uri);
    const requestParams = {
      textDocument: { uri: location.uri },
      position: location.range.start,
    };

    for (const [name, handle] of handles) {
      try {
        await this.warmupAndTrack(name, handle);
        const justOpened = await this.ensureDocumentSynchronized(
          name,
          handle,
          location.uri,
        );

        let response = await handle.connection.request(
          'textDocument/hover',
          requestParams,
        );

        if (
          this.isEmptyResponse(response) &&
          this.shouldRetryAfterOpen(justOpened, handle)
        ) {
          await this.delay(DEFAULT_LSP_DOCUMENT_RETRY_DELAY_MS);
          response = await handle.connection.request(
            'textDocument/hover',
            requestParams,
          );
        }

        const normalized = this.normalizer.normalizeHoverResult(response, name);
        if (normalized) {
          return normalized;
        }
      } catch (error) {
        debugLogger.warn(`LSP textDocument/hover failed for ${name}:`, error);
      }
    }

    return null;
  }

  /**
   * Get document symbols
   *
   * 日本語
   * 文書のシンボルを取得します。
   */
  async documentSymbols(
    uri: string,
    serverName?: string,
    limit = 200,
  ): Promise<LspSymbolInformation[]> {
    const handles = this.requireReadyHandles(
      'document symbols',
      serverName,
      uri,
    );
    const requestParams = { textDocument: { uri } };

    for (const [name, handle] of handles) {
      try {
        await this.warmupAndTrack(name, handle);
        const justOpened = await this.ensureDocumentSynchronized(
          name,
          handle,
          uri,
        );

        let response = await handle.connection.request(
          'textDocument/documentSymbol',
          requestParams,
        );

        if (
          this.isEmptyResponse(response) &&
          this.shouldRetryAfterOpen(justOpened, handle)
        ) {
          await this.delay(DEFAULT_LSP_DOCUMENT_RETRY_DELAY_MS);
          response = await handle.connection.request(
            'textDocument/documentSymbol',
            requestParams,
          );
        }

        if (!Array.isArray(response)) {
          continue;
        }
        const symbols: LspSymbolInformation[] = [];
        for (const item of response) {
          if (!item || typeof item !== 'object') {
            continue;
          }
          const itemObj = item as Record<string, unknown>;
          if (this.normalizer.isDocumentSymbol(itemObj)) {
            this.normalizer.collectDocumentSymbol(
              itemObj,
              uri,
              name,
              symbols,
              limit,
            );
          } else {
            const normalized = this.normalizer.normalizeSymbolResult(
              itemObj,
              name,
            );
            if (normalized) {
              symbols.push(normalized);
            }
          }
          if (symbols.length >= limit) {
            return symbols.slice(0, limit);
          }
        }
        if (symbols.length > 0) {
          return symbols.slice(0, limit);
        }
      } catch (error) {
        debugLogger.warn(
          `LSP textDocument/documentSymbol failed for ${name}:`,
          error,
        );
      }
    }

    return [];
  }

  /**
   * Find implementations
   *
   * 日本語
   * 実装を探します。
   */
  async implementations(
    location: LspLocation,
    serverName?: string,
    limit = 50,
  ): Promise<LspDefinition[]> {
    const handles = this.requireReadyHandles(
      'implementations',
      serverName,
      location.uri,
    );
    const requestParams = {
      textDocument: { uri: location.uri },
      position: location.range.start,
    };

    for (const [name, handle] of handles) {
      try {
        await this.warmupAndTrack(name, handle);
        const justOpened = await this.ensureDocumentSynchronized(
          name,
          handle,
          location.uri,
        );

        let response = await handle.connection.request(
          'textDocument/implementation',
          requestParams,
        );

        if (
          this.isEmptyResponse(response) &&
          this.shouldRetryAfterOpen(justOpened, handle)
        ) {
          await this.delay(DEFAULT_LSP_DOCUMENT_RETRY_DELAY_MS);
          response = await handle.connection.request(
            'textDocument/implementation',
            requestParams,
          );
        }

        const candidates = Array.isArray(response)
          ? response
          : response
            ? [response]
            : [];
        const implementations: LspDefinition[] = [];
        for (const item of candidates) {
          const normalized = this.normalizer.normalizeLocationResult(
            item,
            name,
          );
          if (normalized) {
            implementations.push(normalized);
            if (implementations.length >= limit) {
              return implementations.slice(0, limit);
            }
          }
        }
        if (implementations.length > 0) {
          return implementations.slice(0, limit);
        }
      } catch (error) {
        debugLogger.warn(
          `LSP textDocument/implementation failed for ${name}:`,
          error,
        );
      }
    }

    return [];
  }

  private captureCallHierarchyRevision(
    name: string,
    handle: LspServerHandle & { connection: LspConnectionInterface },
    uri: string,
  ): CallHierarchyRevision {
    const connection = handle.connection;
    const assertActive = () => {
      if (
        !connection ||
        handle.connection !== connection ||
        handle.status !== 'READY' ||
        this.serverManager.getHandles().get(name) !== handle
      ) {
        throw new StaleCallHierarchyItemError();
      }
    };
    assertActive();
    const readText = (target: string): string | undefined => {
      try {
        return fs.readFileSync(fileURLToPath(target), 'utf-8');
      } catch {
        return undefined;
      }
    };
    const snapshots = new Map(
      this.lastConnections.get(name) === connection
        ? this.openedDocuments.get(name)
        : undefined,
    );
    // Observations are shared only within one synchronous checkpoint/batch.
    //
    // 日本語
    // 観測結果を共有するのは、1つの同期チェックポイントまたはバッチの中だけです。
    const observations = new Map<string, string | undefined>();
    if (!snapshots.has(uri) && uri.startsWith('file://')) {
      const text = readText(uri);
      observations.set(uri, text);
      if (text !== undefined)
        snapshots.set(uri, {
          text,
          version:
            this.lastConnections.get(name) === connection
              ? (this.documentLifecycles.get(name)?.get(uri)?.version ?? 0)
              : 0,
        });
    }
    const isFresh = (target: string): boolean => {
      assertActive();
      const snapshot = snapshots.get(target);
      if (!snapshot) return false;
      const current =
        this.lastConnections.get(name) === connection
          ? this.openedDocuments.get(name)?.get(target)
          : undefined;
      const lifecycle =
        this.lastConnections.get(name) === connection
          ? this.documentLifecycles.get(name)?.get(target)
          : undefined;
      if (!observations.has(target)) observations.set(target, readText(target));
      return (
        !lifecycle?.pendingClose &&
        (current?.version ?? lifecycle?.version ?? 0) === snapshot.version &&
        (!current || current.text === snapshot.text) &&
        // A previously delivered snapshot must still be open, not just identical on disk.
        //
        // 日本語
        // 以前に渡したスナップショットは、ディスク上の内容が一致するだけでなく、開いたままである必要があります。
        (snapshot.version === 0 || current === snapshot) &&
        observations.get(target) === snapshot.text
      );
    };
    const assertRoot = () => {
      assertActive();
      // Name the root file so a cross-file item whose own file was delivered then
      // closed guides the model to re-prepare there, instead of a generic stale
      // error that only re-syncs the original root and reproduces the same item.
      //
      // 日本語
      // ルートのファイル名を示します。ファイルをまたぐ項目が持つファイルが配信後に閉じられた場合、
      // そこで準備をやり直すようモデルに伝えるためです。単に古い状態だと報告すると、
      // 最初のルートだけを再同期して同じ項目を再現します。
      if (uri.startsWith('file://') && !isFresh(uri))
        throw new StaleCallHierarchyItemError(uri);
    };
    assertRoot();
    let secret = this.callHierarchySecrets.get(connection);
    if (!secret) {
      secret = randomBytes(32);
      this.callHierarchySecrets.set(connection, secret);
    }
    return {
      checkpoint: () => {
        observations.clear();
        assertRoot();
      },
      sign: (item) => {
        assertActive();
        if (!item.uri.startsWith('file://')) return undefined;
        if (!isFresh(item.uri)) {
          if (item.uri === uri) throw new StaleCallHierarchyItemError();
          return undefined;
        }
        const snapshot = snapshots.get(item.uri)!;
        let digest = this.snapshotDigests.get(snapshot);
        if (!digest) {
          digest = createHash('sha256').update(snapshot.text).digest('hex');
          this.snapshotDigests.set(snapshot, digest);
        }
        return createHmac('sha256', secret)
          .update(
            JSON.stringify(
              sortJsonValue([
                name,
                this.normalizer.toCallHierarchyItemParams(item),
                { digest, version: snapshot.version },
              ]),
            ),
          )
          .digest('hex');
      },
    };
  }

  private validateCallHierarchyItem(
    item: LspCallHierarchyItem,
    revision: CallHierarchyRevision,
  ): void {
    if (!item.uri.startsWith('file://')) {
      throw new Error(
        `Call hierarchy item ${item.uri} has no verifiable disk snapshot and cannot be traversed; prepare call hierarchy at a file location instead.`,
      );
    }
    if (
      !item.documentRevision ||
      item.documentRevision !== revision.sign(item)
    ) {
      throw new StaleCallHierarchyItemError(item.uri);
    }
  }

  /**
   * Prepare call hierarchy
   *
   * 日本語
   * 呼び出し階層を準備します。
   */
  async prepareCallHierarchy(
    location: LspLocation,
    serverName?: string,
    limit = 50,
  ): Promise<LspCallHierarchyItem[]> {
    const handles = this.requireReadyHandles(
      'call hierarchy',
      serverName,
      location.uri,
    );
    const requestParams = {
      textDocument: { uri: location.uri },
      position: location.range.start,
    };

    for (const [name, handle] of handles) {
      const connection = handle.connection;
      let revision: CallHierarchyRevision | undefined;
      try {
        let originalText: string | undefined;
        if (location.uri.startsWith('file://')) {
          try {
            originalText = fs.readFileSync(
              fileURLToPath(location.uri),
              'utf-8',
            );
          } catch (error) {
            // Shared synchronization owns cleanup of previously opened targets.
            //
            // 日本語
            // 以前に開いた対象の後始末は、共通の同期処理が担当します。
            this.synchronizeDocument(name, handle, location.uri);
            throw error;
          }
        }
        const assertOriginal = () => {
          if (
            handle.connection !== connection ||
            handle.status !== 'READY' ||
            this.serverManager.getHandles().get(name) !== handle
          ) {
            throw new StaleCallHierarchyItemError();
          }
          if (originalText !== undefined) {
            let current: string;
            try {
              current = fs.readFileSync(fileURLToPath(location.uri), 'utf-8');
            } catch {
              throw new StaleCallHierarchyItemError();
            }
            if (current !== originalText)
              throw new StaleCallHierarchyItemError();
          }
        };
        await this.warmupAndTrack(name, handle);
        assertOriginal();
        const justOpened = await this.ensureDocumentSynchronized(
          name,
          handle,
          location.uri,
        );
        assertOriginal();
        revision = this.captureCallHierarchyRevision(
          name,
          handle,
          location.uri,
        );
        let response = await connection.request(
          'textDocument/prepareCallHierarchy',
          requestParams,
        );
        revision.checkpoint();
        if (
          this.isEmptyResponse(response) &&
          this.shouldRetryAfterOpen(justOpened, handle)
        ) {
          await this.delay(DEFAULT_LSP_DOCUMENT_RETRY_DELAY_MS);
          revision.checkpoint();
          response = await connection.request(
            'textDocument/prepareCallHierarchy',
            requestParams,
          );
          revision.checkpoint();
        }
        const normalize = (value: unknown): LspCallHierarchyItem[] => {
          const items: LspCallHierarchyItem[] = [];
          for (const candidate of Array.isArray(value)
            ? value
            : value
              ? [value]
              : []) {
            const item = this.normalizer.normalizeCallHierarchyItem(
              candidate,
              name,
            );
            if (item) items.push(item);
            if (items.length >= limit) break;
          }
          return items.slice(0, limit);
        };
        const items = normalize(response);
        for (const item of items) item.documentRevision = revision.sign(item);
        if (items.length > 0) return items;
      } catch (error) {
        revision?.checkpoint();
        if (error instanceof StaleCallHierarchyItemError) throw error;
        debugLogger.warn(
          `LSP textDocument/prepareCallHierarchy failed for ${name}:`,
          error,
        );
      }
    }

    return [];
  }

  /**
   * Find callers of the current function
   *
   * 日本語
   * 現在の関数を呼び出す関数を探します。
   */
  async incomingCalls(
    item: LspCallHierarchyItem,
    serverName?: string,
    limit = 50,
  ): Promise<LspCallHierarchyIncomingCall[]> {
    const targetServer = serverName ?? item.serverName;
    const handles = this.getReadyHandles(targetServer);
    if (handles.length !== 1) throw new StaleCallHierarchyItemError();

    for (const [name, handle] of handles) {
      const revision = this.captureCallHierarchyRevision(
        name,
        handle,
        item.uri,
      );
      this.validateCallHierarchyItem(item, revision);
      await this.warmupAndTrack(name, handle);
      revision.checkpoint();
      this.validateCallHierarchyItem(item, revision);
      try {
        const response = await handle.connection.request(
          'callHierarchy/incomingCalls',
          {
            item: this.normalizer.toCallHierarchyItemParams(item),
          },
        );
        revision.checkpoint();
        this.validateCallHierarchyItem(item, revision);
        if (!Array.isArray(response)) {
          continue;
        }
        const calls: LspCallHierarchyIncomingCall[] = [];
        for (const call of response) {
          const normalized = this.normalizer.normalizeIncomingCall(call, name);
          if (normalized) {
            normalized.from.documentRevision = revision.sign(normalized.from);
            calls.push(normalized);
            if (calls.length >= limit) {
              return calls.slice(0, limit);
            }
          }
        }
        if (calls.length > 0) {
          return calls.slice(0, limit);
        }
      } catch (error) {
        revision.checkpoint();
        this.validateCallHierarchyItem(item, revision);
        if (error instanceof StaleCallHierarchyItemError) throw error;
        debugLogger.warn(
          `LSP callHierarchy/incomingCalls failed for ${name}:`,
          error,
        );
      }
    }

    return [];
  }

  /**
   * Find functions called by the current function
   *
   * 日本語
   * 現在の関数が呼び出す関数を探します。
   */
  async outgoingCalls(
    item: LspCallHierarchyItem,
    serverName?: string,
    limit = 50,
  ): Promise<LspCallHierarchyOutgoingCall[]> {
    const targetServer = serverName ?? item.serverName;
    const handles = this.getReadyHandles(targetServer);
    if (handles.length !== 1) throw new StaleCallHierarchyItemError();

    for (const [name, handle] of handles) {
      const revision = this.captureCallHierarchyRevision(
        name,
        handle,
        item.uri,
      );
      this.validateCallHierarchyItem(item, revision);
      await this.warmupAndTrack(name, handle);
      revision.checkpoint();
      this.validateCallHierarchyItem(item, revision);
      try {
        const response = await handle.connection.request(
          'callHierarchy/outgoingCalls',
          {
            item: this.normalizer.toCallHierarchyItemParams(item),
          },
        );
        revision.checkpoint();
        this.validateCallHierarchyItem(item, revision);
        if (!Array.isArray(response)) {
          continue;
        }
        const calls: LspCallHierarchyOutgoingCall[] = [];
        for (const call of response) {
          const normalized = this.normalizer.normalizeOutgoingCall(call, name);
          if (normalized) {
            normalized.to.documentRevision = revision.sign(normalized.to);
            calls.push(normalized);
            if (calls.length >= limit) {
              return calls.slice(0, limit);
            }
          }
        }
        if (calls.length > 0) {
          return calls.slice(0, limit);
        }
      } catch (error) {
        revision.checkpoint();
        this.validateCallHierarchyItem(item, revision);
        if (error instanceof StaleCallHierarchyItemError) throw error;
        debugLogger.warn(
          `LSP callHierarchy/outgoingCalls failed for ${name}:`,
          error,
        );
      }
    }

    return [];
  }

  /**
   * Get diagnostics for a document
   *
   * 日本語
   * 文書の診断情報を取得します。
   */
  async diagnostics(
    uri: string,
    serverName?: string,
  ): Promise<LspDiagnostic[]> {
    const handles = this.requireReadyHandles('diagnostics', serverName, uri);
    const extension = this.diagnosticFileExtension(uri);
    const allDiagnostics: LspDiagnostic[] = [];
    const failures: Array<{
      name: string;
      error: unknown;
      handle: LspServerHandle;
    }> = [];
    // Queried servers that answered `-32601`: they do not implement the pull
    // at all, so unlike `failures` they never veto a sibling's answer. They
    // are kept apart to be named when no positively attributable answer exists;
    // their handles let the error name only a refusal whose declaration proves
    // ownership of a document query.
    //
    // 日本語
    // 問い合わせて `-32601` を返したサーバーはプル型の診断を実装していません。
    // `failures` と異なり、他のサーバーの回答を無効にしません。
    // 担当範囲が確認できる回答がないときに名前を記載できるよう、別に保持します。
    // ハンドルを使い、文書の問い合わせでは、対応するという宣言で
    // 担当範囲を証明できるサーバーの拒否だけをエラーで示します。
    const unsupported: Array<{
      name: string;
      error: unknown;
      handle: LspServerHandle;
    }> = [];
    // Queried servers that answered with a usable report, including an
    // authoritative empty one, before ownership relevance is considered.
    //
    // 日本語
    // 根拠のある空のレポートも含め、利用可能なレポートを返したサーバーです。
    // この時点では担当範囲との関連性は考慮しません。
    let answeredAny = 0;
    // Queried servers that answered with a usable report, including an
    // authoritative empty one, and that `serverDeclaredIrrelevant` does not
    // exclude. This backs an extension neither the tables nor an explicit
    // mapping can place, where no declaration can prove ownership.
    //
    // 日本語
    // 根拠のある空のレポートも含め、利用可能なレポートを返したサーバーです。
    // 根拠のある空のレポートも含めます。また `serverDeclaredIrrelevant` が除外しないレポートに限ります。
    // 診断の表も明示的な対応付けも拡張子の担当を特定できない場合、
    // どの宣言でも担当範囲が証明できないため、この結果を根拠にします。
    let answeredRelevant = 0;
    // Of those, the answers that positively own an attributable queried
    // extension. TypeScript answers widen directionally to the JS/TS family;
    // JavaScript answers stay strict so they cannot back a TypeScript refusal.
    // Only this ledger can certify an attributable extension clean.
    //
    // 日本語
    // そのうち、担当言語を特定できる問い合わせ対象の拡張子について、自身が担当することを証明できる回答です。
    // TypeScript の回答は JS と TS の系列のうち、JavaScript 側にも適用されます。
    // JavaScript の回答にはこの拡張をせず、TypeScript の拒否の根拠にしません。
    // 担当言語を特定できる拡張子に問題がないと証明できるのは、この記録だけです。
    let answeredOwner = 0;

    // Every pull re-reads live handle state and appends whatever became ready,
    // so a server that finishes starting while this query is in flight is
    // asked too instead of vetoing as unasked at the decision point.
    //
    // 日本語
    // プルのたびに現在のハンドルの状態を読み直し、新しく準備できたものを追加します。
    // 問い合わせ中に起動を終えたサーバーにも問い合わせるため、
    // 最終判断時に未問い合わせを理由として結果を無効にしません。
    const queried: Array<
      [string, LspServerHandle & { connection: LspConnectionInterface }]
    > = [];
    const pending = [...handles];
    for (let index = 0; index < pending.length; index++) {
      const [name, handle] = pending[index]!;
      queried.push([name, handle]);
      // A sync failure must reject, not report incomplete diagnostics as clean.
      //
      // 日本語
      // 同期に失敗したら拒否します。不完全な診断を、問題なしと報告してはいけません。
      await this.warmupAndTrack(name, handle);
      await this.ensureDocumentSynchronized(name, handle, uri);

      try {
        // Request pull diagnostics if the server supports it
        //
        // 日本語
        // サーバーが対応していればプル型の診断を要求します。
        const response = await handle.connection.request(
          'textDocument/diagnostic',
          {
            textDocument: { uri },
          },
        );

        if (response == null) {
          // A disposed connection resolves `undefined` instead of rejecting,
          // and a JSON-RPC success can carry `result: null`; both would
          // otherwise count as a clean empty answer and never reach the
          // ledger below.
          //
          // 日本語
          // 破棄済みの接続は拒否せず `undefined` に解決します。
          // JSON-RPC の成功応答にも `result: null` があり得ます。
          // どちらも、この確認がなければ診断なしの正常な空の回答として数えられ、
          // 下の記録に届きません。
          failures.push({
            name,
            handle,
            error: new Error('server returned no response'),
          });
        } else if (typeof response === 'object') {
          const responseObj = response as Record<string, unknown>;
          const items = responseObj['items'];
          if (Array.isArray(items)) {
            let kept = 0;
            for (const item of items) {
              const normalized = this.normalizer.normalizeDiagnostic(
                item,
                name,
              );
              if (normalized) {
                allDiagnostics.push(normalized);
                kept++;
              }
            }
            if (items.length > 0 && kept === 0) {
              // The server did report problems but none survived
              // normalization (e.g. no range); that is not a clean report.
              //
              // 日本語
              // サーバーは問題を報告しましたが、
              // 正規化で残った項目はありません。範囲がない場合などが該当し、問題なしのレポートとして扱いません。
              failures.push({
                name,
                handle,
                error: new Error('server returned only unusable diagnostics'),
              });
            } else {
              answeredAny++;
              if (
                !this.serverDeclaredIrrelevant(handle, extension, serverName)
              ) {
                answeredRelevant++;
                if (
                  extension !== undefined &&
                  this.declaredOwnerExtensions(handle, true).has(extension)
                ) {
                  answeredOwner++;
                }
              }
            }
          } else {
            // A report without an `items` array (or a bare array) answered
            // nothing usable; it must not be certified as a clean report.
            //
            // 日本語
            // `items` 配列がないレポート、または配列そのものを返す応答には、
            // 使える診断情報がなく、問題なしと判断してはいけません。
            failures.push({
              name,
              handle,
              error: new Error('server returned an unusable diagnostic report'),
            });
          }
        } else {
          failures.push({
            name,
            handle,
            error: new Error('server returned an unusable diagnostic report'),
          });
        }
      } catch (error) {
        // A failed pull is not a clean result: keep partial results from
        // healthier servers, but reject when nothing was retrieved.
        //
        // 日本語
        // プルに失敗した場合は正常な結果として扱いません。他の正常なサーバーから
        // 得た部分結果は保持し、何も取得できなければ拒否します。
        debugLogger.warn(
          `LSP textDocument/diagnostic failed for ${name}:`,
          error,
        );
        if (pullUnsupported(error)) {
          unsupported.push({
            name,
            handle,
            error: new Error(PULL_UNSUPPORTED_REASON),
          });
        } else {
          failures.push({ name, handle, error });
        }
      }
      pending.push(
        ...this.newlyReadyDiagnosticHandles(pending, serverName, uri),
      );
    }

    if (allDiagnostics.length === 0) {
      // Explicit owners can appear while a pull is in flight. Use the same
      // live configuration as relevance, without discarding their answers
      // merely because the extension was unknown when the query began.
      // Unmapped unknown extensions, extensionless files and virtual URIs
      // still use relevance alone; requiring an unprovable owner would break
      // the existing pass-through documented in the diagnostic design.
      //
      // 日本語
      // プルの実行中に明示的な担当サーバーが現れることがあります。関連性の判定と同じ現在の設定を使い、
      // 問い合わせの開始時点で拡張子が不明だったという理由だけで、
      // そのサーバーの回答を破棄しません。
      // 対応付けがない未知の拡張子、拡張子のないファイル、仮想 URI では、
      // 引き続き関連性だけを判定します。証明できない担当範囲を必須にすると、
      // 診断の設計に記載された従来の通過処理が壊れます。
      const attributable =
        extension !== undefined &&
        this.isAttributableDiagnosticExtension(extension);
      // A server the queried file provably excludes cannot veto the answer —
      // its failure says nothing about this file — and neither can a server
      // that answered `-32601`, which never implemented the pull in the first
      // place (and so is already out of `failures`). A failure or unusable
      // answer from a server that could own the file must still veto.
      //
      // 日本語
      // 問い合わせ先のファイルを担当できないと証明できるサーバーは、回答を無効にできません。
      // そのサーバーの失敗は対象ファイルについて何も示さないためです。
      // プルを実装しておらず `-32601` を返すサーバーも同様で、
      // すでに `failures` から除外されています。ファイルを担当できる可能性があるサーバーの
      // 失敗や利用できない応答では、引き続き結果を無効にします。
      const relevantFailures = failures.filter(
        ({ handle }) =>
          !this.serverDeclaredIrrelevant(handle, extension, serverName),
      );
      const unreachable = this.unreachableDiagnosticServers(
        queried,
        serverName,
        uri,
      );
      if (relevantFailures.length > 0 || unreachable.length > 0) {
        throw nothingRetrievedForDiagnostics(relevantFailures, unreachable);
      }
      // A -32601 refusal is excluded from `failures`, but an empty result is
      // clean only when a relevant answer is also positively attributable —
      // and only an attributable extension can be attributed at all. Relevance
      // may excuse one server from vetoing another's answer; it cannot make an
      // unknown or unowned answer certify the file.
      //
      // 日本語
      // -32601 による拒否は `failures` に含めません。空の結果を問題なしと判断できるのは、
      // 関連する回答を担当サーバーに確実に帰属できる場合です。
      // 帰属を判断するには、担当言語を特定できる拡張子が必要です。
      // 関連性によって、あるサーバーの失敗が他の回答を無効にしないと判断できますが、
      // 担当が不明な回答や担当外の回答から、ファイルに問題がないと証明することはできません。
      if (answeredRelevant === 0 || (attributable && answeredOwner === 0)) {
        // For a document query, name a refusal only when the server's
        // declaration can own the queried extension, using the same
        // TypeScript-family widening as `answeredOwner`: a `typescript`
        // declaration answers for the JS family, so its refusal explains the
        // empty result, while a JavaScript-only declaration cannot claim
        // TypeScript. A server-name key or an unplaceable alias still cannot
        // explain why this file has no backing answer. Workspace queries have
        // no extension to attribute, so retain their existing refusal details.
        //
        // 日本語
        // 文書の問い合わせでは、サーバーの宣言が対象の拡張子を担当できる場合だけ、拒否の理由に挙げます。
        // `answeredOwner` と同じように TypeScript 系列の担当範囲を広げます。
        // `typescript` の宣言は JavaScript 系列にも応答するため、
        // その拒否で空の結果になった理由を説明できます。一方、
        // JavaScript 専用の宣言は TypeScript を担当できません。
        // サーバー名のキーや対応付けられない別名では、
        // ファイルについて根拠のある応答がない理由を説明できません。
        // ワークスペース全体の問い合わせは拡張子に帰属させられないため、従来の拒否の詳細を維持します。
        const blame = [
          ...relevantFailures,
          ...unsupported.filter(
            ({ handle }) =>
              extension === undefined ||
              this.declaredOwnerExtensions(handle, true).has(extension),
          ),
        ];
        throw blame.length > 0
          ? nothingRetrievedForDiagnostics(blame, unreachable)
          : new Error(
              answeredAny > 0
                ? 'No LSP diagnostics could be retrieved (a server answered but its answer could not be attributed to the queried file)'
                : 'No LSP diagnostics could be retrieved (no configured server covers the queried file)',
            );
      }
    }
    return allDiagnostics;
  }

  /**
   * Get diagnostics for all documents in the workspace. A pull that failed on
   * a server which never implemented the optional `workspace/diagnostic`
   * request (`-32601`) says nothing about the workspace and cannot veto a
   * sibling's report; a failed pull from any other cause, and a configured
   * server that was never queried, still can.
   *
   * 日本語
   * ワークスペース内の全ドキュメントの診断情報を取得します。任意の `workspace/diagnostic` リクエストを実装しておらず `-32601` を返したサーバーでプルに失敗しても、ワークスペースについて何も分からないため、別のサーバーのレポートを無効にできません。それ以外の原因で失敗した場合や、設定済みのサーバーに問い合わせられなかった場合は、引き続き結果を無効にできます。
   */
  async workspaceDiagnostics(
    serverName?: string,
    limit = 100,
  ): Promise<LspFileDiagnostics[]> {
    const handles = this.requireReadyHandles('diagnostics', serverName);
    const results: LspFileDiagnostics[] = [];
    const failures: Array<{ name: string; error: unknown }> = [];
    const unsupported: Array<{ name: string; error: unknown }> = [];

    // Same worklist as the document leg: a server that finishes starting while
    // this sweep is in flight is asked, so its slice of the workspace is
    // queried instead of vetoing the report as unasked.
    //
    // 日本語
    // 文書の問い合わせと同じ作業リストを使います。この処理中に起動を終えたサーバーには
    // ワークスペースの担当範囲について問い合わせます。
    // 未問い合わせを理由にレポートを無効にすることはありません。
    const queried: Array<
      [string, LspServerHandle & { connection: LspConnectionInterface }]
    > = [];
    const pending = [...handles];
    for (let index = 0; index < pending.length; index++) {
      const [name, handle] = pending[index]!;
      queried.push([name, handle]);
      const connection = handle.connection;
      // Capture the tracked set before warmup: for a TypeScript server the warmup's
      // own connection-change reset would otherwise wipe it first, including the
      // durable URIs parked by a swap triggered by an earlier query.
      //
      // 日本語
      // 準備処理の前に、追跡している文書の集合を取得します。
      // TypeScript サーバーでは準備処理自体が接続変更に伴い先に状態をリセットし、
      // 以前の問い合わせが起こした差し替えで保持した、再送が必要な URI も消えるためです。
      const trackedUris = [...this.trackedUrisFor(name)];
      await this.warmupAndTrack(name, handle);
      // Querying a connection that never received the replayed documents can
      // return empty diagnostics, which the tool would display as clean.
      //
      // 日本語
      // 再送文書を受け取っていない接続に問い合わせると診断が空になり、
      // ツールが問題なしと表示する場合があります。
      if (
        handle.connection !== connection ||
        handle.status !== 'READY' ||
        this.serverManager.getHandles().get(name) !== handle
      ) {
        throw new Error(`LSP server ${name} connection is no longer active`);
      }
      if (this.lastConnections.get(name) !== connection) {
        this.parkTrackedUris(name);
        this.lastConnections.set(name, connection);
      }
      for (const [uri, lifecycle] of this.documentLifecycles.get(name) ?? []) {
        if (lifecycle.pendingClose) {
          try {
            this.closeUnsynchronizableDocument(name, handle, uri);
          } catch (error) {
            // Name the close that is actually holding the document shut; rethrowing
            // the retained read error reports a stale ENOENT for a file now present.
            //
            // 日本語
            // 文書を閉じた状態にしている実際の close の処理を示します。
            // 保持していた読み込みエラーを再送出すると、現在は存在するファイルに古い ENOENT を報告します。
            throw new Error(
              `LSP server ${name} still cannot close ${uri}; refusing to reopen it (${(error as Error).message})`,
              { cause: error },
            );
          }
        }
      }
      let openedAny = false;
      let syncError: unknown;
      for (const uri of trackedUris) {
        // Isolate per URI so one unreadable tracked file still lets the survivors
        // re-deliver before the call rejects; a survivor stranded behind a throw
        // would leave the connection queried with zero documents and report clean.
        // The shared helper bounds consecutive read failures; a URI whose send
        // threw stays parked for the next sweep.
        //
        // 日本語
        // URI ごとに処理を分け、追跡中のファイル1つを読み取れなくても、
        // 呼び出しを拒否する前に、他のファイルを再送できるようにします。
        // 例外で後続まで止まると、接続は文書を1つも受け取らないまま問い合わせられ、問題なしと報告します。
        // 共通の補助処理は読み込み失敗の連続回数を制限します。
        // 送信で例外が出た URI は次の再送まで保持します。
        try {
          openedAny =
            this.synchronizeDocument(name, handle, uri).opened || openedAny;
          this.replayUris.get(name)?.delete(uri);
        } catch (error) {
          syncError ??= error;
        }
      }
      // A sync failure must reject, not report incomplete diagnostics as clean.
      //
      // 日本語
      // 同期に失敗したら拒否します。不完全な診断を、問題なしと報告してはいけません。
      if (syncError) throw syncError;
      if (openedAny) await this.delay(DEFAULT_LSP_DOCUMENT_OPEN_DELAY_MS);
      if (
        handle.connection !== connection ||
        handle.status !== 'READY' ||
        this.serverManager.getHandles().get(name) !== handle
      ) {
        throw new Error(`LSP server ${name} connection is no longer active`);
      }

      try {
        // Request workspace diagnostics if supported
        //
        // 日本語
        // 対応していればワークスペースの診断情報を要求します。
        const response = await handle.connection.request(
          'workspace/diagnostic',
          {
            previousResultIds: [],
          },
        );

        if (response == null) {
          // A disposed connection resolves `undefined` instead of rejecting,
          // and a JSON-RPC success can carry `result: null`; both would
          // otherwise count as a clean empty answer and never reach the
          // ledger below. The staleness guard above cannot see the disposed
          // case: identity, status and map membership are unchanged.
          //
          // 日本語
          // 破棄済みの接続は拒否せず `undefined` に解決します。
          // JSON-RPC の成功応答にも `result: null` があり得ます。
          // どちらも、この確認がなければ診断なしの正常な空の回答として数えられ、
          // 下の記録に反映されます。上で古い状態を確認する処理は、
          // 識別情報、状態、マップへの登録が変わらないため、接続が破棄された場合を判別できません。
          failures.push({
            name,
            error: new Error('server returned no response'),
          });
        } else if (typeof response === 'object') {
          const responseObj = response as Record<string, unknown>;
          const items = responseObj['items'];
          if (Array.isArray(items)) {
            let dropped = 0;
            let pushed = 0;
            for (const item of items) {
              if (results.length >= limit) {
                break;
              }
              const reported =
                item !== null &&
                typeof item === 'object' &&
                Array.isArray((item as Record<string, unknown>)['items'])
                  ? ((item as Record<string, unknown>)['items'] as unknown[])
                      .length
                  : 0;
              const normalized = this.normalizer.normalizeFileDiagnostics(
                item,
                name,
              );
              if (!normalized) {
                dropped++;
              } else if (normalized.diagnostics.length > 0) {
                results.push(normalized);
                pushed++;
              } else if (reported > 0) {
                // The file entry carried problems but none survived
                // normalization (e.g. no range); a sibling clean entry must
                // not absorb that loss.
                //
                // 日本語
                // ファイルの項目には問題が含まれていましたが、範囲がない場合など、
                // 正規化後に1件も残りませんでした。他の項目が問題なしであっても、
                // この欠落を覆い隠してはいけません。
                dropped++;
              }
            }
            if (dropped > 0 && pushed === 0) {
              // The server reported files or problems but contributed
              // nothing usable; that is not a clean report. Keyed on
              // "dropped something, kept nothing" rather than a total
              // wipeout so a clean sibling entry cannot mask the loss.
              //
              // 日本語
              // サーバーはファイルや問題を報告しましたが、
              // 使える情報を返しませんでした。その応答を問題なしと判断してはいけません。
              // 全項目が消えたかではなく、何かを除外したうえで何も残らなかったかで判定します。
              // 他の問題なしの項目が欠落を隠さないようにするためです。
              failures.push({
                name,
                error: new Error('server returned only unusable diagnostics'),
              });
            }
          } else {
            // A report without an `items` array (or a bare array) answered
            // nothing usable; it must not be certified as a clean report.
            //
            // 日本語
            // `items` 配列がないレポート、または配列そのものを返す応答には、
            // 使える診断情報がなく、問題なしと判断してはいけません。
            failures.push({
              name,
              error: new Error('server returned an unusable diagnostic report'),
            });
          }
        } else {
          failures.push({
            name,
            error: new Error('server returned an unusable diagnostic report'),
          });
        }
      } catch (error) {
        // A failed pull is not a clean result: keep partial results from
        // healthier servers, but reject when nothing was retrieved. A server
        // that answered `-32601` never implemented the optional request, so
        // its refusal cannot veto a sibling's report — the document leg's
        // bucket, on a query with no extension to attribute it to.
        //
        // 日本語
        // プルに失敗した場合は正常な結果として扱いません。他の正常なサーバーから
        // 正常なサーバーから取得した部分結果は保持し、何も取得できなければ拒否します。
        // `-32601` を返したサーバーは任意のリクエストを初めから実装していないため、
        // その拒否は別のサーバーのレポートを無効にしません。
        // 文書の問い合わせと同じ分類ですが、ここでは帰属先になる拡張子がありません。
        debugLogger.warn(`LSP workspace/diagnostic failed for ${name}:`, error);
        if (pullUnsupported(error)) {
          unsupported.push({ name, error: new Error(PULL_UNSUPPORTED_REASON) });
        } else {
          failures.push({ name, error });
        }
      }

      pending.push(...this.newlyReadyDiagnosticHandles(pending, serverName));

      if (results.length >= limit) {
        break;
      }
    }

    if (results.length === 0) {
      const unreachable = this.unreachableDiagnosticServers(
        queried,
        serverName,
      );
      if (failures.length > 0 || unreachable.length > 0) {
        // A workspace query covers every file, so no extension can attribute
        // a refusal to one: every collected `-32601` refusal is named beside
        // the failures and the unreachable servers, unfiltered.
        //
        // 日本語
        // ワークスペースの問い合わせは全ファイルを対象とするため、拡張子によって拒否を帰属させられません。
        // 集めた `-32601` の拒否はすべて、
        // 失敗と到達不能のサーバーとともに、絞り込まず表示します。
        throw nothingRetrievedForDiagnostics(
          [...failures, ...unsupported],
          unreachable,
        );
      }
    }
    return results.slice(0, limit);
  }

  /**
   * Get code actions at the specified position
   *
   * 日本語
   * 指定した位置のコードアクションを取得します。
   */
  async codeActions(
    uri: string,
    range: LspRange,
    context: LspCodeActionContext,
    serverName?: string,
    limit = 20,
  ): Promise<LspCodeAction[]> {
    const handles = this.requireReadyHandles('code actions', serverName, uri);

    for (const [name, handle] of handles) {
      try {
        await this.warmupAndTrack(name, handle);
        await this.ensureDocumentSynchronized(name, handle, uri);

        // Convert context diagnostics to LSP format
        //
        // 日本語
        // コンテキスト内の診断情報を LSP 形式に変換します。
        const lspDiagnostics = context.diagnostics.map((d: LspDiagnostic) =>
          this.normalizer.denormalizeDiagnostic(d),
        );

        const response = await handle.connection.request(
          'textDocument/codeAction',
          {
            textDocument: { uri },
            range,
            context: {
              diagnostics: lspDiagnostics,
              only: context.only,
              triggerKind:
                context.triggerKind === 'automatic'
                  ? 2 // CodeActionTriggerKind.Automatic
                  : 1, // CodeActionTriggerKind.Invoked
            },
          },
        );

        if (!Array.isArray(response)) {
          continue;
        }

        const actions: LspCodeAction[] = [];
        for (const item of response) {
          const normalized = this.normalizer.normalizeCodeAction(item, name);
          if (normalized) {
            actions.push(normalized);
            if (actions.length >= limit) {
              break;
            }
          }
        }

        if (actions.length > 0) {
          return actions.slice(0, limit);
        }
      } catch (error) {
        debugLogger.warn(
          `LSP textDocument/codeAction failed for ${name}:`,
          error,
        );
      }
    }

    return [];
  }

  /**
   * Apply workspace edit
   *
   * 日本語
   * ワークスペース編集を適用します。
   */
  async applyWorkspaceEdit(
    edit: LspWorkspaceEdit,
    _serverName?: string,
  ): Promise<boolean> {
    // Apply edits locally - this doesn't go through LSP server
    // Instead, it applies the edits to the file system
    //
    // 日本語
    // 編集は LSP サーバーを経由せず、ローカルで適用します。
    // ファイルシステムに直接変更を反映します。
    try {
      if (edit.changes) {
        for (const [uri, edits] of Object.entries(edit.changes)) {
          await this.applyTextEdits(uri, edits as LspTextEdit[]);
        }
      }

      if (edit.documentChanges) {
        for (const docChange of edit.documentChanges) {
          await this.applyTextEdits(
            docChange.textDocument.uri,
            docChange.edits,
          );
        }
      }

      return true;
    } catch (error) {
      debugLogger.error('Failed to apply workspace edit:', error);
      return false;
    }
  }

  /**
   * Apply text edits to a file
   *
   * 日本語
   * ファイルにテキスト編集を適用します。
   */
  private async applyTextEdits(
    uri: string,
    edits: LspTextEdit[],
  ): Promise<void> {
    let filePath = uri.startsWith('file://') ? fileURLToPath(uri) : uri;
    if (!path.isAbsolute(filePath)) {
      filePath = path.resolve(this.workspaceRoot, filePath);
    }
    if (!this.workspaceContext.isPathWithinWorkspace(filePath)) {
      throw new Error(`Refusing to apply edits outside workspace: ${filePath}`);
    }

    // Concurrency: this is an async read-modify-write (readFile → splice →
    // access(W_OK) → atomicWriteFile) with await points between read and
    // write. atomicWriteFile keeps the file from being torn, but does NOT
    // serialize writers — two overlapping applyTextEdits calls for the SAME
    // path can both read the same base content and the second rename clobbers
    // the first (lost update). Latent today: applyWorkspaceEdit has no
    // production caller and no workspace/applyEdit handler is wired. Before
    // wiring one, serialize per resolved filePath (see jsonl-utils getFileLock).
    //
    // 日本語
    // 並行実行時の注意です。readFile、splice、access(W_OK)、atomicWriteFile の順に進む非同期の読み取り・変更・書き込みです。
    // 読み取りと書き込みの間に await があります。atomicWriteFile により
    // 書き込み途中の状態は残りませんが、複数の書き込みを直列化しません。
    // 同じパスに対する applyTextEdits が重なると、
    // 両方が同じ内容を読み、2回目の rename が最初の変更を上書きすることがあります。
    // 現在は潜在的な問題です。applyWorkspaceEdit を本番で呼ぶ処理はなく、
    // workspace/applyEdit のハンドラーも未接続です。
    // 接続する場合は、解決済みの filePath ごとに直列化します（jsonl-utils の getFileLock を参照）。

    // Read the current file content. Only treat ENOENT as "new file"; any
    // other read failure (EACCES on a read-protected file, EISDIR, etc.)
    // must propagate — otherwise the atomic rename below would silently
    // replace the unreadable target with edits applied to an empty buffer.
    //
    // 日本語
    // 現在のファイル内容を読み取ります。新規ファイルとして扱うのは ENOENT だけです。
    // 読み取りが保護されたファイルの EACCES や、EISDIR など、
    // それ以外の読み取り失敗は呼び出し元に伝えます。そうしないと下のアトミックな名前変更が、
    // 読み取れないファイルを、空のバッファーに編集を適用した結果で気付かれず置き換えます。
    let content: string;
    try {
      content = await fsp.readFile(filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
      content = '';
    }

    // Sort edits in reverse order to apply from end to start
    //
    // 日本語
    // ファイルの末尾から適用できるよう、編集を逆順に並べ替えます。
    const sortedEdits = [...edits].sort((a, b) => {
      if (a.range.start.line !== b.range.start.line) {
        return b.range.start.line - a.range.start.line;
      }
      return b.range.start.character - a.range.start.character;
    });

    const lines = content.split('\n');

    for (const edit of sortedEdits) {
      const { range, newText } = edit;
      const startLine = range.start.line;
      const endLine = range.end.line;
      const startChar = range.start.character;
      const endChar = range.end.character;

      // Get the affected lines
      //
      // 日本語
      // 影響を受ける行を取得します。
      const startLineText = lines[startLine] ?? '';
      const endLineText = lines[endLine] ?? '';

      // Build the new content
      //
      // 日本語
      // 新しい内容を組み立てます。
      const before = startLineText.slice(0, startChar);
      const after = endLineText.slice(endChar);

      // Replace the range with new text
      //
      // 日本語
      // 範囲を新しいテキストで置き換えます。
      const newLines = (before + newText + after).split('\n');

      // Replace affected lines
      //
      // 日本語
      // 影響を受ける行を置き換えます。
      lines.splice(startLine, endLine - startLine + 1, ...newLines);
    }

    // Honor file-level write permissions. Atomic rename (tmp + rename)
    // would otherwise bypass a chmod 0444 lock because rename only needs
    // parent-directory write access. ENOENT is fine — LSP may be creating
    // the file via edits.
    //
    // 日本語
    // ファイル単位の書き込み権限を守ります。一時ファイルからアトミックに名前を変更する操作は、
    // 親ディレクトリへの書き込み権限だけで可能なため、そのままでは chmod 0444 による保護を通過します。
    // LSP が編集で新しいファイルを作る場合があるため、
    // ENOENT は許容します。
    try {
      await fsp.access(filePath, fs.constants.W_OK);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }

    // Atomic write so a crash mid-edit can't leave the user file half-written.
    // Async variant avoids blocking the event loop on the LSP edit hot path
    // (sync renameWithRetry can stall up to 350ms under Atomics.wait backoff).
    //
    // 日本語
    // アトミックに書き込むため、編集中に異常終了しても、ユーザーのファイルが途中まで書かれた状態で残りません。
    // 非同期版を使い、頻繁に通る LSP の編集処理でイベントループを止めないようにします。
    // 同期版の renameWithRetry は Atomics.wait で再試行を待つ際に、最大350ミリ秒停止します。
    await atomicWriteFile(filePath, lines.join('\n'), { encoding: 'utf-8' });
  }

  /**
   * Check if an LSP response represents an empty/null result, used to decide
   * whether a retry is worthwhile after a freshly opened document.
   *
   * 日本語
   * LSP の応答が空または null の結果か確認します。文書を開いた直後に再試行する価値があるかを判断するために使います。
   */
  private isEmptyResponse(response: unknown): boolean {
    if (response === null || response === undefined) {
      return true;
    }
    if (Array.isArray(response) && response.length === 0) {
      return true;
    }
    return false;
  }

  private isNoProjectErrorResponse(response: unknown): boolean {
    if (!response) {
      return false;
    }
    const message =
      typeof response === 'string'
        ? response
        : typeof (response as Record<string, unknown>)['message'] === 'string'
          ? ((response as Record<string, unknown>)['message'] as string)
          : '';
    return message.includes('No Project');
  }
}

function formatServerNames(names: readonly string[]): string {
  return names.length === 0 ? '<none>' : names.join(',');
}
