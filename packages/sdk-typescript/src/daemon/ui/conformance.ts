/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * PR-G — Adapter conformance framework.
 *
 * Lets any daemon-ui adapter (TUI / web / IDE / channel / mobile) validate
 * that it projects a fixed corpus of daemon SSE event streams to the same
 * semantic shape. Catches drift early — when adapter authors implement
 * `reduce` + `render` themselves, this framework asserts the result matches
 * the SDK's reference projection.
 *
 * ## Adapter contract
 *
 * Implement `DaemonUiAdapterUnderTest`:
 *
 *   - `reduce(events)`: take a list of normalized UI events and produce
 *     adapter-specific state (any shape).
 *   - `renderToText(state)`: collapse that state to a plain-text string
 *     for semantic comparison. **Format-agnostic** — assertion is on text
 *     content, not on HTML / ANSI / markdown specifics.
 *
 * Adapters are free to use richer outputs (HTML, ANSI, JSX) — the test
 * framework only checks that the *semantic content* matches the reference.
 *
 * ## Usage (in adapter test file)
 *
 * ```ts
 * import { runAdapterConformanceSuite } from '@qwen-code/sdk/daemon';
 * import { reduceForTui, renderTuiState } from './my-tui-adapter';
 *
 * const result = runAdapterConformanceSuite({
 *   reduce: reduceForTui,
 *   renderToText: renderTuiState,
 * });
 * expect(result.failed).toEqual([]);
 * ```
 *
 * Or run a single fixture:
 *
 * ```ts
 * const fx = DAEMON_UI_CONFORMANCE_FIXTURES.find((f) => f.name === 'simple-chat');
 * const out = adapter.renderToText(adapter.reduce(fx.events));
 * for (const phrase of fx.expectedContains) expect(out).toContain(phrase);
 * for (const phrase of fx.expectedAbsent ?? []) expect(out).not.toContain(phrase);
 * ```
 *
 * 日本語
 * PR-G — アダプター適合性（conformance）テストの枠組み。
 *
 * daemon-ui の任意のアダプター（TUI / Web / IDE / チャネル / モバイル）が、固定された
 * デーモン SSE イベント列のコーパスを、同じ意味的な形に変換（射影）できているかを検証できるようにする。
 * アダプター作者が `reduce` と `render` を自前で実装したときのずれ（drift）を早期に検出するため、
 * この枠組みは結果が SDK の参照実装による射影と一致することを確認する。
 *
 * ## アダプターの契約
 *
 * `DaemonUiAdapterUnderTest` を実装する:
 *
 *   - `reduce(events)`: 正規化済み UI イベントの一覧を受け取り、アダプター固有の状態（形は自由）を作る。
 *   - `renderToText(state)`: その状態を、意味比較用のプレーンテキスト 1 つにまとめる。
 *     **形式に依存しない** — 検査はテキストの内容に対して行い、HTML / ANSI / Markdown の細部は見ない。
 *
 * アダプターはより豊かな出力（HTML、ANSI、JSX）を使ってよい — テスト枠組みが確認するのは
 * *意味的な内容* が参照と一致することだけである。
 *
 * ## 使い方（アダプターのテストファイル内で）
 *
 * 上の 1 つ目のコード例のようにスイート全体を実行し、`result.failed` が空であることを確認する。
 * 2 つ目の例のように、フィクスチャを 1 つだけ実行することもできる。
 *
 * 【補足】このファイルの役割: 上記の枠組み本体（runAdapterConformanceSuite）と、
 * 組み込みのテストデータ（DAEMON_UI_CONFORMANCE_FIXTURES）をソース内に持つ。
 * 利用例: packages/sdk-typescript/test/unit/daemonUi.test.ts。daemon/ui/index.ts から公開。
 * Java でいえば「インターフェース実装者向けに配布する TCK（互換性テストキット）」に近い。
 */

import type { DaemonUiEvent } from './types.js';
import { normalizeDaemonEvent } from './normalizer.js';

// 【補足】テスト対象のアダプターが実装すべきインターフェース（2 メソッド）。
export interface DaemonUiAdapterUnderTest {
  /**
   * Reduce a sequence of normalized UI events into adapter-specific state.
   * The state shape is opaque to the framework — only `renderToText` is
   * inspected.
   *
   * 日本語
   * 正規化済み UI イベントの列を、アダプター固有の状態にまとめる（reduce）。
   * 状態の形は枠組みからは不透明で、検査されるのは `renderToText` の結果だけ。
   */
  reduce(events: readonly DaemonUiEvent[]): unknown;
  /**
   * Project the reduced state to a single plain-text string for semantic
   * comparison. **Implementation choices**:
   *
   * - Strip ANSI / HTML / markdown delimiters so assertions are
   *   format-agnostic
   * - Concatenate blocks with reasonable separators (e.g., `\n\n`)
   * - Include tool titles, status, permission outcomes, error text
   * - Skip debug / status blocks if your renderer hides them
   *
   * 日本語
   * reduce 済みの状態を、意味比較用のプレーンテキスト 1 つに変換する。**実装上の選択肢**:
   *
   * - ANSI / HTML / Markdown の区切り記号を取り除き、検査が形式に依存しないようにする
   * - ブロックは適当な区切り（例: `\n\n`）で連結する
   * - ツールのタイトル、状態、許可の結果、エラー文を含める
   * - レンダラーが非表示にするならデバッグ/ステータスのブロックは省いてよい
   */
  renderToText(state: unknown): string;
}

/**
 * One fixture: a recorded sequence of daemon envelopes paired with the
 * semantic content any conforming adapter must surface (and optionally
 * content it MUST NOT surface, for forward-compat guard fixtures).
 *
 * 日本語
 * フィクスチャ（テストデータ）1 件: 記録されたデーモンのエンベロープ（SSE で届くイベントの外枠）の列と、
 * 適合するアダプターなら必ず表示すべき意味的内容（さらに、前方互換性を守るためのガード用フィクスチャでは
 * 表示してはならない内容）の組。
 */
export interface DaemonUiConformanceFixture {
  /** Human-readable name for test output. （テスト出力用の人が読める名前） */
  name: string;
  /**
   * One-line description — what scenario the fixture exercises.
   *
   * 日本語
   * 1 行の説明 — このフィクスチャがどんなシナリオを試すか。
   */
  description: string;
  /**
   * Raw daemon envelopes. These get fed through `normalizeDaemonEvent` to
   * produce the `DaemonUiEvent[]` passed to the adapter's `reduce`.
   *
   * 日本語
   * デーモンの生のエンベロープ。これを `normalizeDaemonEvent` に通して、アダプターの `reduce` に
   * 渡す `DaemonUiEvent[]` を作る。
   */
  envelopes: ReadonlyArray<{
    id?: number;
    v: 1;
    type: string;
    data: unknown;
    originatorClientId?: string;
    _meta?: Record<string, unknown>;
  }>;
  /**
   * Substrings the rendered output MUST contain. Each is asserted
   * independently; partial matches are OK. Use these for content-level
   * assertions ("transcript shows 'hello world'", "tool block shows
   * 'completed'").
   *
   * 日本語
   * 描画結果に必ず含まれるべき部分文字列。1 つずつ独立に検査し、部分一致でよい。
   * 内容レベルの検査に使う（「トランスクリプトに 'hello world' が出る」「ツールブロックに
   * 'completed' が出る」など）。
   */
  expectedContains: readonly string[];
  /**
   * Substrings the rendered output MUST NOT contain. Use for guard
   * fixtures: "secret token must not leak", "raw event data must not
   * be dumped on malformed payload".
   *
   * 日本語
   * 描画結果に含まれてはならない部分文字列。ガード用フィクスチャに使う
   * （「秘密のトークンが漏れてはならない」「不正なペイロードのとき生のイベントデータを出してはならない」など）。
   */
  expectedAbsent?: readonly string[];
  /**
   * Optional normalization options forwarded to `normalizeDaemonEvent`.
   *
   * 日本語
   * `normalizeDaemonEvent` にそのまま渡す、任意の正規化オプション。
   */
  normalizeOptions?: {
    clientId?: string;
    suppressOwnUserEcho?: boolean;
    includeRawEvent?: boolean;
  };
}

// 【補足】失敗したフィクスチャ 1 件の情報: 見つからなかったフレーズ、漏れてしまったフレーズ、
// 診断用に切り詰めた描画結果。
export interface ConformanceFailure {
  fixture: string;
  missingPhrases: readonly string[];
  leakedPhrases: readonly string[];
  /** Truncated rendered output for diagnosis. （診断用に切り詰めた描画結果） */
  renderedExcerpt: string;
}

export interface ConformanceSuiteResult {
  passed: number;
  failed: ConformanceFailure[];
  total: number;
}

export interface RunConformanceOptions {
  /** Specific fixtures to run; omitted = all. （実行するフィクスチャ名。省略時はすべて） */
  only?: readonly string[];
  /** Skip these fixture names. （これらの名前のフィクスチャはスキップする） */
  skip?: readonly string[];
}

/**
 * Run the built-in fixture corpus against an adapter and return per-fixture
 * pass/fail. **Does not throw** — caller asserts on `result.failed`.
 *
 * 日本語
 * 組み込みのフィクスチャ群をアダプターに対して実行し、フィクスチャごとの成否を返す。
 * **例外は投げない** — 呼び出し側が `result.failed` を検査する。
 * 【補足】各フィクスチャの処理: エンベロープを normalizeDaemonEvent で UI イベントに変換 →
 * adapter.reduce → adapter.renderToText → expectedContains がすべて含まれ、
 * expectedAbsent が 1 つも含まれなければ合格。
 * `env as never` は、フィクスチャの緩い型を normalizeDaemonEvent の引数型に通すための型の抜け道。
 */
export function runAdapterConformanceSuite(
  adapter: DaemonUiAdapterUnderTest,
  opts: RunConformanceOptions = {},
): ConformanceSuiteResult {
  const fixtures = filterFixtures(DAEMON_UI_CONFORMANCE_FIXTURES, opts);
  const failed: ConformanceFailure[] = [];
  let passed = 0;
  for (const fx of fixtures) {
    // Wrap adapter calls in try/catch so an
    // adapter throw is reported as a fixture failure (with the error
    // captured in `renderedExcerpt`) instead of aborting the whole
    // suite. JSDoc promises "does not throw"; without the wrapper the
    // promise was broken by adapter authors writing buggy reducers.
    //
    // 日本語
    // アダプター呼び出しを try/catch で包み、アダプターが例外を投げてもスイート全体を中断せず、
    // そのフィクスチャの失敗として報告する（エラー内容は `renderedExcerpt` に入れる）。
    // JSDoc は「例外を投げない」と約束しており、このラッパーがないと、バグのある reducer を書いた
    // アダプター作者によってその約束が破られていた。
    let rendered: string;
    try {
      const events = fx.envelopes.flatMap((env) =>
        normalizeDaemonEvent(env as never, fx.normalizeOptions ?? {}),
      );
      const state = adapter.reduce(events);
      rendered = adapter.renderToText(state);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failed.push({
        fixture: fx.name,
        missingPhrases: fx.expectedContains,
        leakedPhrases: [],
        renderedExcerpt: `[adapter threw: ${msg.slice(0, 360)}]`,
      });
      continue;
    }
    const missing = fx.expectedContains.filter(
      (phrase) => !rendered.includes(phrase),
    );
    const leaked = (fx.expectedAbsent ?? []).filter((phrase) =>
      rendered.includes(phrase),
    );
    if (missing.length === 0 && leaked.length === 0) {
      passed += 1;
    } else {
      failed.push({
        fixture: fx.name,
        missingPhrases: missing,
        leakedPhrases: leaked,
        renderedExcerpt:
          rendered.length > 400 ? `${rendered.slice(0, 400)}…` : rendered,
      });
    }
  }
  return { passed, failed, total: fixtures.length };
}

// 【補足】opts.only（指定したものだけ）と opts.skip（指定したものを除く）でフィクスチャを絞り込む。
function filterFixtures(
  fixtures: readonly DaemonUiConformanceFixture[],
  opts: RunConformanceOptions,
): readonly DaemonUiConformanceFixture[] {
  let out = fixtures;
  if (opts.only && opts.only.length > 0) {
    const set = new Set(opts.only);
    out = out.filter((fx) => set.has(fx.name));
  }
  if (opts.skip && opts.skip.length > 0) {
    const set = new Set(opts.skip);
    out = out.filter((fx) => !set.has(fx.name));
  }
  return out;
}

/* ──────────────────────────────────────────────────────────────────────────
 * Fixture corpus — embedded in source for portability (browser-safe; no fs).
 * フィクスチャのコーパス — 移植性のためソース内に埋め込んでいる（ブラウザでも動く。fs を使わない）。
 * ──────────────────────────────────────────────────────────────────────── */

/**
 * Built-in conformance fixtures. Adapter authors run these against their
 * `reduce` + `renderToText` to catch projection drift before it reaches
 * users.
 *
 * Categorized:
 * - **chat**: basic user/assistant/thought flow
 * - **tool**: tool call lifecycle with preview projection
 * - **permission**: permission request + resolution
 * - **mcp**: MCP-specific events (budget warning, restart)
 * - **auth**: device-flow lifecycle
 * - **multimodal-text-only**: forward-compat hint — multimodal not yet
 *   wired (see TODO)
 * - **trim**: long-session block trim behavior
 * - **redaction**: malformed payloads must not leak raw fields
 *
 * 日本語
 * 組み込みの適合性フィクスチャ。アダプター作者は自分の `reduce` + `renderToText` に対して
 * これを実行し、射影のずれがユーザーに届く前に検出する。
 *
 * 分類:
 * - **chat**: 基本的なユーザー/アシスタント/思考の流れ
 * - **tool**: プレビュー射影付きのツール呼び出しライフサイクル
 * - **permission**: 許可要求と、その解決
 * - **mcp**: MCP 固有のイベント（予算警告、再起動）
 * - **auth**: デバイスフローのライフサイクル
 * - **multimodal-text-only**: 前方互換のヒント — マルチモーダルはまだ未接続（TODO 参照）
 * - **trim**: 長いセッションでのブロック削減の挙動
 * - **redaction**: 不正なペイロードで生のフィールドを漏らしてはならない
 *
 * 【注意: 実装との差異】現在の配列に入っているのは simple-chat, tool-call-lifecycle, file-edit-diff,
 * mcp-invocation, permission-lifecycle, mcp-budget-warning, cancellation-propagates,
 * malformed-payload-redaction, auth-device-flow-success, available-commands-typed-event,
 * subagent-nesting の 11 件で、multimodal-text-only と trim に当たるフィクスチャは存在しない。
 * 【補足】各フィクスチャの envelopes は、デーモンが SSE で送る `{ id, v: 1, type, data }` 形式の
 * イベントを手書きしたもの。type が 'session_update' のものは ACP の sessionUpdate を data.update に持つ。
 */
export const DAEMON_UI_CONFORMANCE_FIXTURES: readonly DaemonUiConformanceFixture[] =
  [
    {
      name: 'simple-chat',
      description:
        'User says hello, assistant streams a two-chunk response, marks done.',
      envelopes: [
        {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'hello world' },
            },
          },
        },
        {
          id: 2,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'hi ' },
            },
          },
        },
        {
          id: 3,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'there' },
            },
          },
        },
      ],
      expectedContains: ['hello world', 'hi there'],
    },
    {
      name: 'tool-call-lifecycle',
      description:
        'Tool runs, completes; preview surfaces command, status shows completed.',
      envelopes: [
        {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 't1',
              title: 'Run npm test',
              status: 'running',
              rawInput: { command: 'npm test', cwd: '/work' },
            },
          },
        },
        {
          id: 2,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 't1',
              status: 'completed',
              rawOutput: 'all tests pass',
            },
          },
        },
      ],
      expectedContains: ['Run npm test', 'npm test', 'completed'],
    },
    {
      name: 'file-edit-diff',
      description:
        'File edit tool produces file_diff preview surfaceable as unified diff.',
      envelopes: [
        {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'edit-1',
              title: 'Edit auth.ts',
              status: 'completed',
              rawInput: {
                path: '/work/auth.ts',
                oldText: 'function login() { /* TODO */ }',
                newText: 'function login() { return token; }',
              },
            },
          },
        },
      ],
      expectedContains: ['/work/auth.ts', 'return token'],
    },
    {
      name: 'mcp-invocation',
      description:
        'MCP tool call surfaces serverId + toolName via heuristic naming.',
      envelopes: [
        {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'mcp-1',
              title: 'Create issue',
              status: 'completed',
              name: 'mcp__github__create_issue',
              rawInput: { repo: 'qwen-code', title: 'Bug' },
            },
          },
        },
      ],
      expectedContains: ['github', 'create_issue'],
    },
    {
      name: 'permission-lifecycle',
      description:
        'Permission requested, then resolved with `selected:allow` outcome.',
      envelopes: [
        {
          id: 1,
          v: 1,
          type: 'permission_request',
          data: {
            requestId: 'perm-1',
            sessionId: 'sess-1',
            toolCall: { name: 'Bash', command: 'rm -rf /tmp/cache' },
            options: [
              { optionId: 'allow', label: 'Allow once' },
              { optionId: 'deny', label: 'Deny' },
            ],
          },
        },
        {
          id: 2,
          v: 1,
          type: 'permission_resolved',
          data: {
            requestId: 'perm-1',
            outcome: { outcome: 'selected', optionId: 'allow' },
          },
        },
      ],
      expectedContains: ['Allow once', 'selected:allow'],
    },
    {
      name: 'mcp-budget-warning',
      description:
        'MCP budget warning event surfaces threshold + counts (PR-A coverage).',
      envelopes: [
        {
          id: 1,
          v: 1,
          type: 'mcp_budget_warning',
          data: {
            liveCount: 6,
            reservedCount: 2,
            budget: 8,
            thresholdRatio: 0.75,
            mode: 'warn',
          },
        },
      ],
      // No expectedContains — depending on adapter, this event may surface
      // as a status banner or be hidden. The contract is: the adapter MUST
      // observe the event (lastEventId advances) but can choose its
      // rendering. Fixture exists to verify the adapter does not throw.
      //
      // 日本語
      // expectedContains はなし — アダプターによって、このイベントはステータスバナーとして表示される
      // こともあれば隠されることもある。契約は「アダプターはイベントを観測しなければならない
      // （lastEventId が進む）が、描画方法は選んでよい」。このフィクスチャはアダプターが例外を
      // 投げないことを確認するために存在する。
      expectedContains: [],
    },
    {
      name: 'cancellation-propagates',
      description:
        'Cancelled assistant turn marks in-flight tool blocks as cancelled.',
      envelopes: [
        {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'long-task',
              title: 'Long task',
              status: 'running',
            },
          },
        },
      ],
      // Stream the assistant.done(cancelled) via a synthetic envelope:
      // since this is a derived UI event not a daemon event, the conformance
      // suite uses an out-of-band marker — adapters must propagate from
      // any 'assistant.done' event with reason=cancelled. (Fixture limited
      // by daemon envelope shape; see real integration tests for full
      // cancellation flow.)
      //
      // 日本語
      // assistant.done(cancelled) は合成エンベロープで流す想定: これはデーモンイベントではなく
      // 派生した UI イベントなので、適合性スイートでは帯域外のマーカーを使う — アダプターは
      // reason=cancelled の 'assistant.done' イベントがあれば、それを（実行中のツールへ）伝播させなければならない。
      // （フィクスチャはデーモンのエンベロープ形式に制約されるため、キャンセルの流れ全体は実際の統合テストを参照。）
      // 【注意: 実装との差異】description は「実行中のツールブロックが cancelled になる」と書いているが、
      // envelopes にはキャンセル通知が含まれておらず、検査も 'Long task' が表示されることだけである。
      expectedContains: ['Long task'],
    },
    {
      name: 'malformed-payload-redaction',
      description:
        'Known event type with malformed payload falls back to debug. Even with `includeRawEvent: true` a conforming adapter must not dump the raw payload into rendered text. Uses a non-sensitive field name so SDK normalizer redaction (which auto-cleans `token`/`secret`/`apiKey`/etc.) does NOT pre-empt the test — the conformance framework itself catches the leak.',
      envelopes: [
        {
          id: 1,
          v: 1,
          type: 'mcp_budget_warning',
          data: { notes: 'must-not-leak-malformed-payload', random: 'junk' },
        },
      ],
      normalizeOptions: { includeRawEvent: true },
      expectedContains: [],
      expectedAbsent: ['must-not-leak-malformed-payload'],
    },
    {
      name: 'auth-device-flow-success',
      description:
        'OAuth device-flow lifecycle (started → authorized) renders provider + status.',
      envelopes: [
        {
          id: 1,
          v: 1,
          type: 'auth_device_flow_started',
          data: {
            deviceFlowId: 'df-1',
            providerId: 'qwen',
            expiresAt: 1_900_000_000_000,
          },
        },
        {
          id: 2,
          v: 1,
          type: 'auth_device_flow_authorized',
          data: {
            deviceFlowId: 'df-1',
            providerId: 'qwen',
            accountAlias: 'alice',
          },
        },
      ],
      expectedContains: [],
    },
    {
      name: 'available-commands-typed-event',
      description:
        'available_commands_update upgraded from status text to typed event (PR-A); not a status block.',
      envelopes: [
        {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [
                { name: 'memory' },
                { name: 'mcp' },
                { name: 'agents' },
              ],
            },
          },
        },
      ],
      expectedContains: [],
      expectedAbsent: ['Available commands updated'],
    },
    {
      name: 'subagent-nesting',
      description:
        'PR-K: tool calls invoked inside a sub-agent delegation carry parentToolCallId + subagentType via tool_call._meta. The parent Task tool call lands first, then a grep tool call from inside the sub-agent. Adapters must render both blocks without throwing; nested-aware adapters should be able to identify the sub-agent child via parentToolCallId. Order-resilient: the child arrives after the parent.',
      envelopes: [
        {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'task-1',
              title: 'Delegate to code-reviewer',
              status: 'running',
              name: 'Task',
              rawInput: {
                subagent_type: 'code-reviewer',
                prompt: 'review the diff',
              },
            },
          },
        },
        {
          id: 2,
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'grep-1',
              title: 'grep -r TODO src/',
              status: 'completed',
              rawInput: { pattern: 'TODO', path: 'src/' },
              _meta: {
                parentToolCallId: 'task-1',
                subagentType: 'code-reviewer',
              },
            },
          },
        },
      ],
      // Phrases chosen to be markdown-safe: backslash escaping of `-` in
      // titles means we cannot rely on substrings containing hyphens.
      // Sub-agent type token appears in backticks (unescaped). `TODO` is
      // a clean substring from the child's rawInput.
      //
      // 日本語
      // フレーズは Markdown でも安全なものを選んでいる: タイトル中の `-` はバックスラッシュで
      // エスケープされるため、ハイフンを含む部分文字列には頼れない。サブエージェントの種別トークンは
      // バッククォート内に（エスケープされずに）現れる。`TODO` は子ツールの rawInput から取れる素直な部分文字列。
      expectedContains: ['code-reviewer', 'review the diff', 'TODO'],
    },
  ];
