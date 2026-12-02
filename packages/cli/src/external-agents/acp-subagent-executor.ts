/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type Client,
  type ContentBlock,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type ToolCall,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk';
import {
  AgentEventEmitter,
  AgentEventType,
  AgentTerminateMode,
  ToolConfirmationOutcome,
  renderSubagentSystemPrompt,
  type AgentExternalInput,
  type AgentStatsSummary,
  type ContextState,
  type ExternalAgentExecutor,
  type ExternalAgentExecutorParams,
  type SubagentExecutor,
  type SubagentExecutorCore,
} from '@qwen-code/qwen-code-core/subagentRuntime';
import { InputFormat, sanitizeChildEnv } from '@qwen-code/qwen-code-core';
import { createStderrForwarder } from '@qwen-code/acp-bridge/spawnChannel';
import {
  ProcessRegistry,
  type TrackedChildProcess,
} from '@qwen-code/acp-bridge/processRegistry';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

// 【補足】このファイルの役割: サブエージェントを外部の ACP（Agent Client Protocol）対応エージェント
// （Claude Code の ACP アダプター、別の qwen など）に実行させる executor。
// - 定義の executor で指定されたコマンドを子プロセスとして起動し、stdin/stdout 上の ndjson で ACP 通信する
// - qwen-code はここでは ACP の「クライアント」側（ClientSideConnection）。相手（peer）がエージェント側
// - 相手から届くストリーム（session/update）を AgentEventEmitter のイベントに変換して UI・JSONL 記録に流す
// - 相手の権限要求（session/request_permission）を、親セッションの承認ダイアログや方針に橋渡しする
// - Codex（./codex-subagent-executor.ts）と違い、同じ ACP セッションで継続ターン（常駐エージェント）を扱える
// 生成経路: packages/cli/src/config/config.ts の config.setExternalAgentExecutor() が、
// spec.kind が 'codex' 以外のときこのモジュールを動的 import し acpExternalAgentExecutor.create() を呼ぶ。
// 実際の呼び出し元は packages/core/src/subagents/subagent-manager.ts。
// コメント中の「(R11-5)」などはレビュー指摘の番号と思われる【推測】。
// 「in-process sibling」は、同じ役割を担うプロセス内実行の通常サブエージェント実装を指す。
const INIT_TIMEOUT_MS = 10_000;
const debugLogger = createDebugLogger('EXTERNAL_AGENT');

// 【補足】UI・統計に表示する「モデル名」。外部エージェントの実モデルは分からないため、
// 'external-acp:<コマンド名>'（パスの最後の要素）を代わりに使う。
export function externalModelLabel(command: string): string {
  return `external-acp:${command.split(/[\\/]/).pop() ?? command}`;
}

// 【補足】`value is Record<...>` はユーザー定義の型ガード。true を返した分岐では
// TS が value をオブジェクト型として扱えるようになる（Java の instanceof + キャストを 1 つにした形）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const EXTERNAL_ACTION_PROMPT_MAX = 300;

function stripControlChars(value: string): string {
  // Strip C0/C1 control characters and DEL; the toolCall payload is foreign-process
  // data that must never be rendered as markup or terminal escapes. Done by code
  // point rather than a control-char regex so the source carries no literal control
  // bytes.
  //
  // 日本語
  // C0/C1 制御文字と DEL を取り除く（空白に置き換える）。toolCall のペイロードは外部プロセス由来のデータであり、
  // マークアップや端末エスケープシーケンスとして描画されてはならない。ソースに制御文字のバイトそのものを
  // 含めないよう、制御文字の正規表現ではなくコードポイントで判定している。
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    out +=
      code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)
        ? ch
        : ' ';
  }
  return out;
}

/**
 * Renders an external action's arguments into the approval prompt so the user
 * sees WHAT they are authorizing, not just the option labels. `rawInput` is an
 * unvalidated payload from a foreign process, so the rendering is bounded in
 * length and control characters are stripped — never forwarded as markup (R11-5).
 *
 * 日本語
 * 外部アクションの引数を承認プロンプト用の文字列に整形し、ユーザーが選択肢のラベルだけでなく
 * 「何を」許可しようとしているのかを見られるようにする。`rawInput` は外部プロセスから来た未検証の
 * ペイロードなので、長さを制限（EXTERNAL_ACTION_PROMPT_MAX 文字）し制御文字を除去する —
 * マークアップとして渡すことは決してない（R11-5）。
 */
export function describeExternalAction(
  toolCall: RequestPermissionRequest['toolCall'],
): string {
  const title = stripControlChars(
    toolCall.title ?? toolCall.kind ?? 'External action',
  );
  const raw = toolCall.rawInput;
  if (!isRecord(raw)) return title;
  const detail = stripControlChars(JSON.stringify(raw));
  const rendered = `${title}: ${detail}`;
  return rendered.length > EXTERNAL_ACTION_PROMPT_MAX
    ? `${rendered.slice(0, EXTERNAL_ACTION_PROMPT_MAX)}…`
    : rendered;
}

/**
 * R3-1: the executor spawn is POSIX-only in this release. On Windows an
 * npm-installed launcher resolves to a `.cmd`/`.bat`, which libuv's PATH search
 * never finds (bare name + `.exe` only) and which Node >= 18.20.2 refuses to
 * spawn without a shell — and the process-tree reaping (detached process-group
 * SIGTERM/SIGKILL) is POSIX-specific. Rather than let the spawn fail with a
 * misleading `spawn <cmd> ENOENT` (reporting an installed adapter as missing),
 * fail closed here with a clear, actionable message. Windows support (a
 * cross-spawn-style PATHEXT resolution + quoted `cmd.exe` arm) is a tracked
 * follow-up.
 *
 * 日本語
 * R3-1: このリリースでは executor による起動は POSIX 専用。Windows では npm でインストールした
 * ランチャーが `.cmd`/`.bat` に解決されるが、libuv の PATH 探索はそれを見つけられず（素の名前と `.exe` のみ）、
 * Node >= 18.20.2 はシェルなしでの起動を拒否する。さらにプロセスツリーの回収
 * （detached なプロセスグループへの SIGTERM/SIGKILL）も POSIX 固有である。
 * 起動が誤解を招く `spawn <cmd> ENOENT`（インストール済みのアダプターを「無い」と報告する）で失敗するのを
 * 放置せず、ここで明確で対処可能なメッセージとともに安全側に失敗（fail closed）させる。
 * Windows 対応（cross-spawn 風の PATHEXT 解決 + クォートした `cmd.exe` 経由の起動）は追跡中の今後の課題。
 * 【補足】platform 引数はテストで任意の OS を指定できるようにするためのもの（既定は実行中の OS）。
 */
export function assertExternalAgentSpawnPlatformSupported(
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'win32') {
    throw new Error(
      'External agents are not supported on Windows in this release: the executor spawn is POSIX-only. ' +
        'An npm-installed adapter resolves to a `.cmd` launcher that cannot be spawned without a shell, and the process-tree reaping is POSIX-specific. ' +
        'Run the external agent on macOS/Linux (or WSL). Windows support is a tracked follow-up.',
    );
  }
}

/**
 * The host approval policy as a peer-vocabulary-independent token. Peer ACP mode
 * ids differ per peer (Claude: `acceptEdits` / `bypassPermissions`; qwen:
 * `auto-edit` / `auto` / `yolo`), so resolvePermissionMode maps the host policy
 * to a TOKEN and connect() picks the id the peer actually advertises via
 * `POLICY_MODE_ALIASES` (R11-3) — a new peer vocabulary needs no new case here.
 * The mapping never WIDENS the host policy: a weaker host mode must not select a
 * stronger peer mode.
 *
 * 日本語
 * ホスト（qwen-code 側）の承認ポリシーを、相手（peer）の語彙に依存しないトークンで表したもの。
 * ACP のモード ID は相手ごとに異なる（Claude: `acceptEdits` / `bypassPermissions`、qwen:
 * `auto-edit` / `auto` / `yolo`）ため、resolvePermissionMode がホストのポリシーをトークンに変換し、
 * connect() が `POLICY_MODE_ALIASES` を通じて相手が実際に提示しているモード ID を選ぶ（R11-3）。
 * そのため、新しい相手の語彙が増えてもここに case を追加する必要はない。
 * この対応付けがホストのポリシーを「広げる」ことは決してない: 弱いホストのモードが
 * 強い相手のモードを選んではならない。
 * 【補足】文字列リテラルのユニオン型は Java の enum に近いが、実体はただの文字列。
 */
export type ExternalPermissionPolicy =
  | 'default'
  | 'plan'
  | 'acceptEdits'
  | 'bypass';

// 【補足】ホストの承認モード文字列をポリシートークンに変換する。approvalMode を優先し、無ければ permissionMode を使う。
// 大文字小文字・前後の空白を無視して比較し、未知の値は最も安全な 'default' に倒す。
export function resolvePermissionMode(
  permissionMode: string | undefined,
  approvalMode: string | undefined,
): ExternalPermissionPolicy {
  switch ((approvalMode ?? permissionMode ?? '').trim().toLowerCase()) {
    case 'auto':
    case 'acceptedits':
    case 'auto-edit':
      return 'acceptEdits';
    case 'plan':
      return 'plan';
    case 'bypasspermissions':
    case 'bypass':
    case 'yolo':
      return 'bypass';
    default:
      return 'default';
  }
}

// The ranked peer-mode-id aliases per host policy token, canonical-first.
// connect() selects the first alias the peer advertises and refuses if none is,
// so a host policy that has no peer counterpart fails loudly (naming the policy)
// instead of silently running the peer in a weaker mode.
//
// 日本語
// ホストのポリシートークンごとの、相手側モード ID の別名（優先度順、正式名が先頭）。
// connect() は相手が提示している最初の別名を選び、どれも無ければ拒否する。
// これにより、相手側に対応するモードが無いホストのポリシーは、相手を黙って別のモードで動かすのではなく、
// ポリシー名を示して明示的に失敗する。
const POLICY_MODE_ALIASES: Record<ExternalPermissionPolicy, string[]> = {
  bypass: ['bypassPermissions', 'yolo'],
  acceptEdits: ['acceptEdits', 'auto-edit', 'auto'],
  plan: ['plan'],
  default: ['default'],
};

export function selectPeerModeId(
  policy: ExternalPermissionPolicy,
  availableModeIds: readonly string[],
): string | undefined {
  return POLICY_MODE_ALIASES[policy].find((id) =>
    availableModeIds.includes(id),
  );
}

// 【補足】ホストの承認ダイアログの結果（ToolConfirmationOutcome）を、ACP の権限選択肢の種類
// （allow_once / allow_always / reject_once）に対応付ける。
// default 節の `const exhaustive: never = outcome;` は網羅性チェック: enum に新しい値が増えて
// case を書き忘れるとコンパイルエラーになる（Java の switch 式の網羅性チェックに相当）。
export function optionKindForOutcome(
  outcome: ToolConfirmationOutcome,
): 'allow_once' | 'allow_always' | 'reject_once' {
  switch (outcome) {
    case ToolConfirmationOutcome.ProceedOnce:
    case ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault:
      return 'allow_once';
    case ToolConfirmationOutcome.ProceedAlways:
    case ToolConfirmationOutcome.ProceedAlwaysServer:
    case ToolConfirmationOutcome.ProceedAlwaysTool:
    case ToolConfirmationOutcome.ProceedAlwaysProject:
    case ToolConfirmationOutcome.ProceedAlwaysUser:
      return 'allow_always';
    case ToolConfirmationOutcome.ModifyWithEditor:
    case ToolConfirmationOutcome.Cancel:
    case ToolConfirmationOutcome.RestorePrevious:
      return 'reject_once';
    default: {
      const exhaustive: never = outcome;
      void exhaustive;
      return 'reject_once';
    }
  }
}

export function selectPermissionOption(
  options: ReadonlyArray<{ optionId: string; kind: unknown }>,
  outcome: ToolConfirmationOutcome,
): string | undefined {
  if (outcome === ToolConfirmationOutcome.Cancel) return undefined;
  // An ambiguous option ID could turn a selected rejection into a grant.
  // 選択肢 ID が重複して曖昧だと、拒否を選んだつもりが許可になりかねないので、その場合は何も選ばない。
  if (
    new Set(options.map((option) => option.optionId)).size !== options.length
  ) {
    return undefined;
  }
  // 【補足】選択の優先順位: ① 求める種類と一致する選択肢 → ② allow_always を求めたが無ければ allow_once
  // （許可の範囲を狭める方向にだけフォールバック）→ ③ reject_once → ④ reject_always。
  // 許可を求めて許可の選択肢が無い場合は拒否側に倒れる（権限を広げる方向には決して倒れない）。
  const kind = optionKindForOutcome(outcome);
  return (
    options.find((option) => option.kind === kind) ??
    (kind === 'allow_always'
      ? options.find((option) => option.kind === 'allow_once')
      : undefined) ??
    options.find((option) => option.kind === 'reject_once') ??
    options.find((option) => option.kind === 'reject_always')
  )?.optionId;
}

/**
 * Picks the option that denies a single tool call without ending the turn. A
 * host-policy denial (no responder, headless, permission-avoidance, a routed
 * interactive question) must reject the TOOL, not cancel the TURN: ACP defines
 * the `cancelled` outcome as "the prompt turn was cancelled", so answering a
 * policy denial with it would abort the whole delegation on its first sensitive
 * tool instead of letting the peer continue without that one action — which is
 * what the in-process auto-deny path does. Prefers `reject_once` (deny this
 * call) over `reject_always` (deny for the session) to keep the scope narrow,
 * and returns undefined when no reject option is safely selectable so the caller
 * falls back to `cancelled` rather than guessing.
 *
 * 日本語
 * ターンを終わらせずに、1 回のツール呼び出しだけを拒否する選択肢を選ぶ。ホストのポリシーによる拒否
 * （応答者がいない、ヘッドレス、権限確認の回避設定、対話的な質問の転送など）は、ターンではなくツールを
 * 拒否しなければならない: ACP は `cancelled` の結果を「プロンプトのターンがキャンセルされた」と定義しているため、
 * ポリシーによる拒否にそれで答えると、最初の要注意ツールで委譲全体が中止されてしまう。
 * 本来は、その 1 アクションだけを諦めて相手が作業を続けるべきで、それがプロセス内の自動拒否経路の挙動でもある。
 * 範囲を狭く保つため `reject_always`（セッション全体で拒否）より `reject_once`（この呼び出しだけ拒否）を優先し、
 * 安全に選べる拒否の選択肢が無ければ undefined を返して、呼び出し側が推測せずに `cancelled` へフォールバックするようにする。
 */
export function selectRejectOption(
  options: ReadonlyArray<{ optionId: string; kind: unknown }>,
): string | undefined {
  // An ambiguous option ID could turn a denial into the wrong selection.
  // 選択肢 ID が重複して曖昧だと、拒否のつもりが誤った選択になりかねない。
  if (
    new Set(options.map((option) => option.optionId)).size !== options.length
  ) {
    return undefined;
  }
  return (
    options.find((option) => option.kind === 'reject_once') ??
    options.find((option) => option.kind === 'reject_always')
  )?.optionId;
}

/**
 * The peer's own exit status, raised by acp-bridge as `exited uncleanly during
 * shutdown (code=…, signal=…)` ONLY after it has driven every owned process
 * group to empty (`survivingGroups` empty). So it reports that a foreign agent
 * we do not own exited — a non-zero code from an uncaught exception, an OOM
 * kill, a wrapper turning SIGTERM into 143, or the signal we sent — which
 * `terminateMode` has already classified, not a cleanup failure. `dispose()`
 * tolerates it silently for any code/signal.
 *
 * Tolerating it matters: `dispose()` is awaited inside `runTurn`'s catch between
 * error classification and the return, so letting it reject here would replace
 * the turn's declared terminal state — a turn the user CANCELLED would surface
 * to the parent as `failed` with the registry's text.
 *
 * This deliberately does NOT cover the snapshot-race shape (see
 * `isUnprovenExternalAgentTreeExit`): that one means the tree was never
 * enumerated, so it is reported rather than silently swallowed. Every other
 * genuine cleanup-PROOF error still propagates from `dispose()` — a truncated
 * snapshot, a root that was absent or was not an isolated process-group leader,
 * a failed snapshot/signal/inspect, or an exit deadline exceeded — so a
 * descendant we were responsible for cannot survive disposal silently.
 *
 * 日本語
 * 相手プロセス自身の終了ステータス。acp-bridge は、所有するすべてのプロセスグループを空にした後
 * （`survivingGroups` が空）に「だけ」`exited uncleanly during shutdown (code=…, signal=…)` を発生させる。
 * つまりこれは、所有していない外部エージェントが終了したこと — 未捕捉例外による非ゼロ終了コード、
 * OOM による kill、SIGTERM を 143 に変換するラッパー、あるいはこちらが送ったシグナル — を報告しているだけで、
 * それは `terminateMode` で既に分類済みであり、後片付けの失敗ではない。
 * `dispose()` はどんな code/signal でもこれを黙って許容する。
 *
 * 許容することは重要: `dispose()` は `runTurn` の catch 内で、エラーの分類と return の間に await される。
 * ここで reject させると、ターンが宣言した終了状態が置き換わってしまう —
 * ユーザーがキャンセルしたターンが、レジストリのエラーメッセージ付きの `failed` として親に見えてしまう。
 *
 * これは意図的にスナップショット競合の形（`isUnprovenExternalAgentTreeExit` を参照）を含まない:
 * そちらはツリーが一度も列挙されなかったことを意味するので、黙って握りつぶさずに報告する。
 * それ以外の本当の「後片付けの証明」エラー — スナップショットの欠落、ルートが不在または独立した
 * プロセスグループリーダーでなかった、スナップショット/シグナル/検査の失敗、終了期限の超過 — は
 * すべて `dispose()` から伝播するので、こちらに責任のある子孫プロセスが破棄後に黙って生き残ることはない。
 * 【補足】判定はエラーメッセージを正規表現で照合して行う（acp-bridge の process-registry が出す文言に依存）。
 */
export function isExpectedExternalAgentCleanupExit(error: unknown): boolean {
  return (
    error instanceof Error &&
    /^ACP child pid=\d+ exited uncleanly during shutdown \(code=[^,]+, signal=[^)]+\)$/.test(
      error.message,
    )
  );
}

/**
 * acp-bridge raises `exited before its initial process-tree snapshot completed`
 * when the peer's root exited while the initial snapshot was in flight:
 * `mergeAsynchronousSnapshot` records this proof error and returns BEFORE
 * `collectOwnership`, so `knownGroups` holds only the root pgid and a detached
 * (`setsid`) descendant the peer started — an MCP or dev server in its own
 * process group — was never enumerated, signalled or reaped. The tree was
 * therefore NOT proven gone, and acp-bridge ranks this proof error above the
 * unclean-exit (process-registry.ts:416 before :417).
 *
 * It is not a hard cleanup failure (the root and its own group are settled), so
 * `dispose()` must not rethrow it — rethrowing would convert an already
 * classified TIMEOUT/CANCELLED turn into a thrown ERROR — but it must not be
 * swallowed silently either, or the parent is told a clean teardown happened
 * while a descendant may survive. `dispose()` reports it (debug log + an ERROR
 * event) and resolves.
 *
 * 日本語
 * acp-bridge は、初回のプロセスツリーのスナップショット取得中に相手のルートプロセスが終了すると
 * `exited before its initial process-tree snapshot completed` を発生させる。このとき
 * `mergeAsynchronousSnapshot` はこの証明エラーを記録して `collectOwnership` の「前」に戻るため、
 * `knownGroups` にはルートの pgid しか無く、相手が起動した detached（`setsid`）な子孫 —
 * 独自のプロセスグループで動く MCP サーバーや開発サーバー — は列挙も、シグナル送信も、回収もされていない。
 * よってツリーが消えたことは証明されておらず、acp-bridge はこの証明エラーを unclean-exit より優先して扱う
 * （process-registry.ts:416 が :417 より先）。
 *
 * これは致命的な後片付け失敗ではない（ルートとそのグループは片付いている）ため、`dispose()` は再スローしてはならない —
 * 再スローすると、既に TIMEOUT/CANCELLED と分類されたターンが ERROR の例外に変わってしまう。
 * しかし黙って握りつぶしてもいけない。さもないと、子孫が生き残っているかもしれないのに、
 * 親には後片付けが綺麗に済んだと伝わってしまう。`dispose()` はこれを報告（デバッグログ + ERROR イベント）して resolve する。
 */
export function isUnprovenExternalAgentTreeExit(error: unknown): boolean {
  return (
    error instanceof Error &&
    /^ACP child pid=\d+ exited before its initial process-tree snapshot completed$/.test(
      error.message,
    )
  );
}

/**
 * Thrown by `wait()` when an operation exceeds its deadline. A dedicated type
 * lets `runTurn` classify a wall-time expiry by identity instead of re-deriving
 * it from a second `Date.now()` read: the timer fires on libuv's monotonic clock
 * against a `remaining` budget computed earlier, so comparing realtime elapsed
 * with a 1ms-exact `>=` misclassifies a turn that merely reached its budget as
 * ERROR whenever the timer wins by under a millisecond.
 *
 * 日本語
 * `wait()` で処理が期限を超えたときに投げる。専用の型にすることで、`runTurn` は 2 回目の `Date.now()` の読み取りから
 * 時間切れを推定し直すのではなく、型（同一性）で実行時間切れを分類できる: タイマーは事前に計算した
 * `remaining` の予算に対して libuv の単調増加クロック（monotonic clock）で発火するので、実時間の経過を
 * 1ms 精度の `>=` で比較すると、タイマーが 1ms 未満の差で先行した場合に、予算にちょうど達しただけのターンを
 * ERROR と誤分類してしまう。
 */
class ExternalAgentTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`External ACP operation timed out after ${timeoutMs}ms`);
    this.name = 'ExternalAgentTimeoutError';
  }
}

// 【補足】SubagentExecutor インターフェース（packages/core/src/agents/runtime/subagent-executor.ts）の ACP 実装。
// インスタンスは静的ファクトリー create() でのみ作る（コンストラクターは private）。非同期の初期化
// （プロセス起動・ACP ハンドシェイク・セッション作成）が必要なため、コンストラクターではなく async な create() にしている。
// 主な状態:
// - connection / sessionId: 相手との ACP 接続とセッション ID
// - finalText / thoughtText: 現在のラウンドで受け取った回答本文と思考（thought）テキスト
// - round, durationMs, toolCalls 等: 統計。resetStats: false の継続ターンでは累積される
// - executing / started / disposed / cancelled: ターン実行中、初回ターン済み、破棄済み、キャンセル済みのフラグ
// - pendingPermissions: ユーザーの回答待ちの権限要求（callId → 拒否して終わらせる関数）
// - tools / toolNames / finishedTools: 進行中ツール呼び出しの状態、表示名、完了済み ID
// - failure: 致命的な失敗（プロセス終了・接続切断・破棄）を通知する AbortController。wait() がこれを監視する
// - provider: ターン間に届いた追加メッセージを取り出す関数（常駐エージェントへの後続入力）
class AcpSubagentExecutor implements SubagentExecutor {
  private connection!: ClientSideConnection;
  private sessionId = '';
  private finalText = '';
  private thoughtText = '';
  private terminateMode = AgentTerminateMode.ERROR;
  private round = 0;
  private durationMs = 0;
  private turnStartedAt = 0;
  private toolCalls = 0;
  private toolSucceeded = 0;
  private toolFailed = 0;
  private executing = false;
  private started = false;
  private disposed = false;
  private cancelled = false;
  private disposePromise?: Promise<void>;
  private provider?: () => AgentExternalInput[];
  private readonly pendingPermissions = new Map<string, () => void>();
  private readonly tools = new Map<string, ToolCall>();
  private readonly toolNames = new Map<string, string>();
  private readonly finishedTools = new Set<string>();
  private readonly failure = new AbortController();
  private readonly coreView: SubagentExecutorCore;

  private constructor(
    private readonly params: ExternalAgentExecutorParams,
    private readonly child: TrackedChildProcess,
    private readonly emitter: AgentEventEmitter,
  ) {
    this.coreView = {
      getEventEmitter: () => emitter,
      modelConfig: {
        ...params.modelConfig,
        model: externalModelLabel(params.spec.command),
      },
    };
    // 【補足】子プロセスが（正常・異常を問わず）終了したら失敗扱いにする。
    // 相手は常駐する前提のため、こちらが破棄する前に終了するのは異常であり、待機中の処理を即座に打ち切る。
    void child.exited.then(
      () => this.fail(new Error(`external agent "${params.name}" exited`)),
      (error: unknown) => this.fail(error),
    );
  }

  static async create(
    params: ExternalAgentExecutorParams,
  ): Promise<AcpSubagentExecutor> {
    // Fail closed with a clear message on Windows rather than letting the spawn
    // below fail with a misleading `spawn <cmd> ENOENT` (an npm-installed
    // launcher resolves to a `.cmd`, which libuv's PATH search never finds and
    // Node refuses to spawn without a shell). The executor's spawn and its
    // process-tree reaping are POSIX-only in this release. (R3-1)
    //
    // 日本語
    // Windows では、下の spawn が誤解を招く `spawn <cmd> ENOENT` で失敗するのに任せず、明確なメッセージで
    // 安全側に失敗させる（npm でインストールしたランチャーは `.cmd` に解決され、libuv の PATH 探索では見つからず、
    // Node もシェルなしでは起動を拒否する）。このリリースでは executor の起動とプロセスツリーの回収は POSIX 専用。(R3-1)
    // 【補足】create() の手順:
    //   1. プラットフォームと runConfig（max_turns 非対応、max_time_minutes の範囲）を検証
    //   2. 子プロセスを detached（新しいプロセスグループ）で起動し、ProcessRegistry にツリーごと登録
    //   3. エラー・stderr の転送を設定し、stdin/stdout を Web Streams に変換して ACP 接続を作る
    //   4. connect()（initialize → newSession → setSessionMode）を INIT_TIMEOUT_MS 以内に完了させる
    //   失敗時は dispose() でプロセスを片付けてから例外を投げ直す。
    assertExternalAgentSpawnPlatformSupported();
    if (params.runConfig.max_turns !== undefined) {
      throw new Error('External ACP agents cannot enforce max_turns.');
    }
    const minutes = params.runConfig.max_time_minutes;
    if (
      minutes !== undefined &&
      (!Number.isFinite(minutes) ||
        minutes <= 0 ||
        minutes * 60_000 > 2_147_483_647)
    ) {
      throw new Error(
        'External ACP max_time_minutes must be positive, finite, and within the Node timer range.',
      );
    }
    const child = spawn(params.spec.command, params.spec.args ?? [], {
      cwd: params.runtimeContext.getTargetDir(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: sanitizeChildEnv(process.env),
    });
    const tracked = new ProcessRegistry()
      .reserve()
      .attach(child, { ownsProcessTree: true });
    const executor = new AcpSubagentExecutor(
      params,
      tracked,
      params.eventEmitter ?? new AgentEventEmitter(),
    );
    // 【補足】`child.stdin!` の `!` は非 null アサーション。stdio: 'pipe' 指定なので必ず存在するとコンパイラーに伝える。
    // 相手の stderr は行単位でプレフィックスを付けて親の stderr に転送する（createStderrForwarder）。
    child.on('error', (error) => executor.fail(error));
    child.stdin!.on('error', (error) => executor.fail(error));
    child.stdout!.on('error', (error) => executor.fail(error));
    const forwarder = createStderrForwarder({
      prefix: `[external-agent ${params.name}] `,
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', forwarder.onData);
    child.stderr!.on('end', forwarder.onEnd);
    child.stderr!.on('error', () => {});
    try {
      // 【補足】ClientSideConnection は @agentclientprotocol/sdk のクライアント側接続。
      // 第 1 引数は相手からのリクエスト・通知を処理する Client 実装を返す関数、
      // 第 2 引数は ndjson（改行区切り JSON）ストリーム。Node のストリームを Web Streams API に変換して渡す。
      // 接続が閉じたら（相手の終了など）失敗扱いにする。
      executor.connection = new ClientSideConnection(
        () => executor.buildClient(),
        ndJsonStream(
          Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
          Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
        ),
      );
      void executor.connection.closed.then(() =>
        executor.fail(new Error('External ACP connection closed')),
      );
      await executor.wait(executor.connect(), INIT_TIMEOUT_MS);
      return executor;
    } catch (error) {
      await executor.dispose();
      throw error;
    }
  }

  // 【補足】相手（エージェント）から呼ばれるクライアント側メソッドの実装。
  // セッション更新と権限要求だけを処理し、ファイル読み書き（fs/*）や拡張メソッドは Method not found で拒否する。
  // initialize で fs 能力を false と申告しているので、通常は相手からこれらが呼ばれることはない。
  private buildClient(): Client {
    return {
      sessionUpdate: async (params) => this.onSessionUpdate(params),
      requestPermission: (params) => this.onRequestPermission(params),
      readTextFile: async () => {
        throw RequestError.methodNotFound('fs/read_text_file');
      },
      writeTextFile: async () => {
        throw RequestError.methodNotFound('fs/write_text_file');
      },
      extMethod: async (method) => {
        throw RequestError.methodNotFound(method);
      },
      extNotification: async () => {},
    };
  }

  // 【補足】ACP のハンドシェイクとセッション準備:
  //   1. initialize: プロトコルバージョンを交渉。一致しなければ非対応として失敗
  //   2. newSession: 作業ディレクトリを指定してセッションを作成（MCP サーバーは渡さない）
  //   3. ホストの承認ポリシーに対応する相手側モード ID を選び、setSessionMode で設定。
  //      対応するモードが無ければ、より緩いモードで動かさないよう失敗させる
  private async connect(): Promise<void> {
    const initialized = await this.connection.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    });
    if (initialized.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error('Unsupported external ACP protocol version');
    }
    const session = await this.connection.newSession({
      cwd: this.params.runtimeContext.getTargetDir(),
      mcpServers: [],
    });
    if (!session.sessionId)
      throw new Error('External ACP agent returned no sessionId');
    this.sessionId = session.sessionId;
    const policy = resolvePermissionMode(
      this.params.permissionMode,
      this.params.approvalMode,
    );
    const availableIds =
      session.modes?.availableModes.map((mode: { id: string }) => mode.id) ??
      [];
    const modeId = selectPeerModeId(policy, availableIds);
    if (!modeId) {
      throw new Error(
        `External ACP agent does not advertise any mode for the host's ${policy} approval policy (advertised: ${availableIds.join(', ') || 'none'})`,
      );
    }
    await this.connection.setSessionMode({ sessionId: this.sessionId, modeId });
  }

  // 【補足】致命的な失敗を記録する。failure を中断状態にして、待機中の wait() を一斉に reject させ、
  // ユーザーの回答待ちになっている権限要求もすべて打ち切る。2 回目以降の呼び出しでは理由は上書きされない。
  private fail(error: unknown): void {
    this.failure.abort(error);
    this.drainPermissions();
  }

  // 【補足】operation を「致命的失敗・外部からの中断・タイムアウト」のいずれかと競争させて待つ汎用ヘルパー。
  // - failure が中断されたら failure.signal.reason で reject
  // - signal が中断されたらその理由で reject
  // - timeoutMs を過ぎたら ExternalAgentTimeoutError で reject（undefined ならタイマーなし）
  // finally でタイマーとリスナーを必ず解除し、リークを防ぐ。
  // `<T>` はジェネリクス（Java と同様）。operation の結果型をそのまま戻り値型にする。
  private async wait<T>(
    operation: Promise<T>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onFailure = () => {};
    let onAbort = () => {};
    const stopped = new Promise<never>((_resolve, reject) => {
      onFailure = () => reject(this.failure.signal.reason);
      onAbort = () =>
        reject(signal?.reason ?? new Error('External agent cancelled'));
      this.failure.signal.addEventListener('abort', onFailure, { once: true });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (this.failure.signal.aborted) onFailure();
      if (signal?.aborted) onAbort();
      if (timeoutMs !== undefined) {
        timer = setTimeout(
          () => reject(new ExternalAgentTimeoutError(timeoutMs)),
          timeoutMs,
        );
      }
    });
    try {
      return await Promise.race([operation, stopped]);
    } finally {
      clearTimeout(timer);
      this.failure.signal.removeEventListener('abort', onFailure);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async execute(
    context: ContextState,
    signal?: AbortSignal,
    options: { resetStats?: boolean } = {},
  ): Promise<void> {
    if (context.get('initial_messages_override') !== undefined) {
      throw new Error(
        'External ACP agents cannot import in-process conversation history',
      );
    }
    // A continuation turn re-enters on the same live ACP session, which has held
    // the system-prompt bundle since turn 1 (NewSessionRequest carries only cwd/
    // mcpServers — the prompt content block is the bundle's only channel, so the
    // FIRST turn must still send it). Re-rendering and re-sending it on every
    // continuation would duplicate the whole bundle (system prompt + rules +
    // memory hierarchy) per turn, billed by the peer and pushing its context
    // toward compaction. Continuations send only the task. (R12-1)
    //
    // 日本語
    // 継続ターンは同じ生きた ACP セッションに再入する。そのセッションは 1 ターン目から
    // システムプロンプト一式（bundle）を保持している（NewSessionRequest は cwd と mcpServers しか運ばず、
    // プロンプトのコンテンツブロックが一式を渡す唯一の経路なので、「最初の」ターンでは必ず送る必要がある）。
    // 継続のたびに再描画・再送信すると、一式（システムプロンプト + ルール + メモリー階層）が毎ターン重複し、
    // 相手側で課金され、相手のコンテキストを圧縮（compaction）に近づけてしまう。継続ではタスクだけを送る。(R12-1)
    const continuation = this.started;
    const system = continuation
      ? ''
      : renderSubagentSystemPrompt(
          this.params.promptConfig,
          context,
          this.params.runtimeContext,
        );
    const task = String(context.get('task_prompt') ?? 'Get Started!');
    // The rendered memory policy promises the legacy catalog at the request
    // tail, which only LlmChat appends. A peer never goes through LlmChat, so
    // the first turn carries it after the task; continuations keep the
    // turn-1 copy, as the bundle itself does.
    //
    // 日本語
    // 描画済みのメモリーポリシーは「リクエスト末尾に従来のカタログが付く」ことを前提にしているが、
    // それを付け足すのは LlmChat だけ。相手は LlmChat を通らないので、最初のターンではタスクの後にカタログを付ける。
    // 継続ターンでは、一式そのものと同様に 1 ターン目のコピーを使い続ける。
    const catalog = system
      ? this.params.runtimeContext.getAutoMemoryContext()
      : '';
    // The first turn's task is seeded into the transcript as the initial user
    // prompt by the dispatcher; a continuation turn (a resident external agent
    // re-invoked per incoming user message) has no such seed, so emit the task
    // as a user-side record here or the JSONL transcript loses every message
    // after the first — the in-process sibling emits the same EXTERNAL_MESSAGE
    // on continuation.
    //
    // 日本語
    // 最初のターンのタスクは、ディスパッチャーが最初のユーザープロンプトとしてトランスクリプトに記録する。
    // 継続ターン（ユーザーのメッセージが来るたびに再起動される常駐の外部エージェント）にはその記録が無いので、
    // ここでタスクをユーザー側の記録として送出しないと、JSONL トランスクリプトから 2 件目以降のメッセージが
    // すべて失われる — プロセス内の兄弟実装も継続時に同じ EXTERNAL_MESSAGE を送出している。
    // 【補足】`...(cond ? [x] : [])` は条件付きで配列要素を含めるスプレッドの書き方。
    // `'text' as const` は型を string ではなくリテラル 'text' に固定し、ContentBlock 型に適合させるため。
    await this.runTurn(
      [
        ...(system ? [{ type: 'text' as const, text: system }] : []),
        { type: 'text', text: task },
        ...(catalog ? [{ type: 'text' as const, text: catalog }] : []),
      ],
      signal,
      options,
      continuation ? [task] : undefined,
    );
  }

  // 【補足】外部入力（ユーザーからの追加メッセージなど）だけで新しいターンを実行する。
  // inputPrompt() で ACP のテキストブロックに変換し、runTurn() に inputs として渡す。
  // トランスクリプトへの記録（emitInputs()）は runTurn() 内で、予算チェック後・送信直前に行われる。
  async executeExternalInputs(
    inputs: AgentExternalInput[],
    signal?: AbortSignal,
    options: { resetStats?: boolean } = {},
  ): Promise<void> {
    if (inputs.length === 0) return;
    await this.runTurn(this.inputPrompt(inputs), signal, options, inputs);
  }

  private inputPrompt(inputs: AgentExternalInput[]): ContentBlock[] {
    return inputs.map((input) => ({
      type: 'text',
      text: typeof input === 'string' ? input : input.text,
    }));
  }

  private emitInputs(inputs: AgentExternalInput[]): void {
    for (const input of inputs) {
      this.emitter.emit(AgentEventType.EXTERNAL_MESSAGE, {
        subagentId: this.id,
        kind: typeof input === 'string' ? 'message' : input.kind,
        text: typeof input === 'string' ? input : input.text,
        timestamp: Date.now(),
      });
    }
  }

  // 【補足】1 ターン（相手へのプロンプト送信の繰り返し）を実行する中核メソッド。
  // 流れ:
  //   1. 同時実行・破棄済みを拒否し、状態と（resetStats が false でなければ）統計をリセット
  //   2. signal の中断時に cancel()（ACP の session/cancel 送信と権限要求の打ち切り）が走るよう登録
  //   3. START イベントを送出し、ループ:
  //      a. 残り時間を計算し、使い切っていれば TIMEOUT で抜ける（送信前に止める）
  //      b. 入口のラウンドなら入力をトランスクリプトに記録し、connection.prompt() を wait() で待つ
  //      c. stopReason を終了状態に変換。GOAL（end_turn）以外なら抜ける
  //      d. 中断・時間切れを再確認してから、provider() でキューに溜まった追加メッセージを取り出す。
  //         無ければ終了、あれば現ラウンドの ROUND_TEXT を送出し、それを次のプロンプトとして続行
  //   4. 例外時: 中断 → CANCELLED、ExternalAgentTimeoutError → TIMEOUT、それ以外 → ERROR に分類し、
  //      相手プロセスを dispose() で片付ける。ERROR のときだけ例外を呼び出し元に再スローする
  //   5. finally: 経過時間の加算、残った権限要求の打ち切り、ROUND_TEXT・未完了ツールの締め・FINISH の送出
  private async runTurn(
    prompt: ContentBlock[],
    signal?: AbortSignal,
    options: { resetStats?: boolean } = {},
    inputs?: AgentExternalInput[],
  ): Promise<void> {
    if (this.executing)
      throw new Error('External ACP agents do not support concurrent turns');
    if (this.disposed || this.failure.signal.aborted)
      throw new Error('External ACP agent is closed');
    this.executing = true;
    this.started = true;
    this.cancelled = false;
    this.finalText = '';
    this.thoughtText = '';
    this.terminateMode = AgentTerminateMode.ERROR;
    if (options.resetStats !== false) {
      this.round =
        this.durationMs =
        this.toolCalls =
        this.toolSucceeded =
        this.toolFailed =
          0;
    }
    this.tools.clear();
    this.toolNames.clear();
    this.finishedTools.clear();
    this.turnStartedAt = Date.now();
    // An absent max_time_minutes means "no wall-time cap", matching the
    // in-process sibling (agent-core installs no timer when maxTimeMinutes is
    // falsy) and the rest of the codebase. Do NOT borrow a default from
    // DEFAULT_WORKFLOW_SUBAGENT_MAX_TIME_MINUTES: workflow agent() hard-rejects
    // external-executor definitions upstream, so that constant provably never
    // reaches this path — the only route here is the Agent tool, which sets no
    // default. A borrowed 10-minute cap would make the same definition behave
    // differently based only on whether it declares an executor, and would make
    // a TIMEOUT turn (presented to the parent as the answer) reachable by
    // default. `wait` already treats an undefined budget as "no timer".
    //
    // 日本語
    // max_time_minutes が無いことは「実行時間の上限なし」を意味する。これはプロセス内の兄弟実装
    // （agent-core は maxTimeMinutes が falsy ならタイマーを設定しない）やコードベースの他の部分と一致する。
    // DEFAULT_WORKFLOW_SUBAGENT_MAX_TIME_MINUTES から既定値を借りてはいけない: ワークフローの agent() は
    // 上流で外部 executor の定義を強制的に拒否するので、その定数がこの経路に届かないことは証明済みであり、
    // ここへ来る唯一の経路は既定値を設定しない Agent ツールである。10 分の上限を借りてしまうと、
    // 同じ定義が executor を宣言しているかどうかだけで挙動が変わり、さらに（親には回答として提示される）
    // TIMEOUT のターンが既定で起こりうるようになってしまう。`wait` は既に undefined の予算を「タイマーなし」として扱う。
    const timeoutMs =
      this.params.runConfig.max_time_minutes === undefined
        ? undefined
        : this.params.runConfig.max_time_minutes * 60_000;
    const cancel = () => {
      this.cancelled = true;
      this.drainPermissions();
      void this.connection
        .cancel({ sessionId: this.sessionId })
        .catch(() => {});
    };
    signal?.addEventListener('abort', cancel, { once: true });
    let timedOut = false;
    try {
      this.emitter.emit(AgentEventType.START, {
        subagentId: this.id,
        name: this.params.name,
        model: this.coreView.modelConfig.model,
        tools: [],
        timestamp: Date.now(),
      });
      if (signal?.aborted) {
        this.terminateMode = AgentTerminateMode.CANCELLED;
        return;
      }
      // R12-2: the entry inputs are emitted at the loop's commit point (after
      // the round-top budget guard), not here — emitting now would record them
      // as delivered even when the guard breaks an over-budget continuation
      // without ever dispatching the prompt.
      //
      // 日本語
      // R12-2: 入口の入力は、ここではなくループのコミット地点（ラウンド冒頭の予算チェックの後）で送出する —
      // ここで送出すると、予算超過の継続ターンをチェックがプロンプト送信前に打ち切った場合でも、
      // 「配信済み」として記録されてしまうため。
      const entryRound = this.round;
      let next = prompt;
      do {
        this.round++;
        // The wall-time budget is CUMULATIVE across a resident agent's
        // continuation turns, matching the in-process sibling's preserveStats
        // base: `durationMs` holds prior turns' elapsed time (reset only when
        // `resetStats` is not false), so subtracting it makes max_time_minutes a
        // cap on the whole delegation rather than a fresh per-turn budget that a
        // continued agent could overrun. (R11-2)
        //
        // 日本語
        // 実行時間の予算は、常駐エージェントの継続ターン全体で「累積」する。これはプロセス内の兄弟実装の
        // preserveStats の基準と一致する: `durationMs` は前のターンまでの経過時間を保持しており
        // （`resetStats` が false でないときだけリセット）、それを差し引くことで max_time_minutes は
        // ターンごとに新しく与えられる予算ではなく、委譲全体の上限になる。そうでなければ継続したエージェントが上限を超えうる。(R11-2)
        const remaining =
          timeoutMs === undefined
            ? undefined
            : Math.max(
                0,
                timeoutMs - this.durationMs - (Date.now() - this.turnStartedAt),
              );
        // Stop before dispatching a round whose budget is already spent. Without
        // this, `remaining` clamps to 0 and `connection.prompt(...)` is evaluated
        // — a new, billed model turn really reaches the peer — one tick before
        // `wait`'s 0ms timer rejects with ExternalAgentTimeoutError; the catch
        // then disposes (SIGTERM/SIGKILL) a peer that just started work, and the
        // message this round already drained and recorded as delivered is never
        // processed. Mirrors the in-process sibling, which checks the budget at
        // the top of every round and breaks with TIMEOUT before dispatching. Set
        // terminateMode directly rather than throwing: the catch classifies
        // wall-time expiry by ExternalAgentTimeoutError identity, so a plain
        // Error here would be reclassified ERROR and rethrown to the parent.
        //
        // 日本語
        // 予算を使い切ったラウンドは送信前に止める。これが無いと `remaining` は 0 に丸められて
        // `connection.prompt(...)` が評価され — 課金される新しいモデルのターンが実際に相手へ届き —
        // その 1 tick 後に `wait` の 0ms タイマーが ExternalAgentTimeoutError で reject する。すると catch が
        // 作業を始めたばかりの相手を dispose（SIGTERM/SIGKILL）し、このラウンドで取り出して配信済みと記録した
        // メッセージは処理されないままになる。プロセス内の兄弟実装も毎ラウンドの冒頭で予算を確認し、
        // 送信前に TIMEOUT で抜けるので、それに合わせている。例外を投げずに terminateMode を直接設定するのは、
        // catch が実行時間切れを ExternalAgentTimeoutError の型で分類するため — ここで普通の Error を投げると
        // ERROR と再分類されて親に再スローされてしまう。
        if (remaining !== undefined && remaining <= 0) {
          this.terminateMode = AgentTerminateMode.TIMEOUT;
          break;
        }
        // Record the caller's entry messages as delivered only now that the
        // budget guard has committed to dispatching this round, and only on the
        // entry round. Keyed on entryRound, NOT this.round === 1, because
        // resetStats:false preserves this.round across continuations, so a
        // continuation's first round is >= 2. Emitting before the prompt keeps
        // user-before-assistant order in the JSONL transcript. (R12-2)
        //
        // 日本語
        // 呼び出し側の入口メッセージを「配信済み」として記録するのは、予算チェックがこのラウンドの送信を
        // 確定させた今この時点で、かつ入口のラウンドだけに限る。判定は this.round === 1 ではなく entryRound で行う。
        // resetStats:false では継続ターンをまたいで this.round が保持されるので、継続ターンの最初のラウンドは 2 以上になるため。
        // プロンプト送信前に送出することで、JSONL トランスクリプト上で「ユーザー → アシスタント」の順序が保たれる。(R12-2)
        if (inputs && this.round === entryRound + 1) this.emitInputs(inputs);
        const result = await this.wait(
          this.connection.prompt({ sessionId: this.sessionId, prompt: next }),
          remaining,
          signal,
        );
        this.terminateMode = this.stopMode(result.stopReason);
        if (this.terminateMode !== AgentTerminateMode.GOAL) break;
        // Gate the destructive drain on the budget and the abort signal BEFORE
        // recording anything as delivered — mirroring the in-process sibling,
        // which checks the wall-time budget before drainExternalInputs. The
        // provider splices the queued messages out of the registry and
        // emitInputs writes them to the transcript as delivered; if the budget
        // is already spent (the round-top guard would break the next round) or
        // the signal aborted (the loop-bottom condition), `next` is discarded
        // without ever reaching connection.prompt — the transcript would
        // certify delivery of a message that was never sent, and the registry
        // has already lost it. Only drain once committed to dispatching.
        //
        // 日本語
        // 破壊的な取り出し（drain）の前に、何かを配信済みと記録する前に、予算と中断シグナルで関門を設ける —
        // プロセス内の兄弟実装が drainExternalInputs の前に実行時間の予算を確認しているのと同じ。
        // provider はキューに溜まったメッセージをレジストリから切り取り（splice）、emitInputs はそれを
        // 配信済みとしてトランスクリプトに書く。予算を既に使い切っている（次のラウンドの冒頭チェックで抜ける）か、
        // シグナルが中断されている（ループ末尾の条件）と、`next` は connection.prompt に届かないまま捨てられる —
        // トランスクリプトは送られていないメッセージの配信を証明してしまい、レジストリからは既に失われている。
        // 送信が確定してから取り出すこと。
        if (signal?.aborted) {
          this.terminateMode = AgentTerminateMode.CANCELLED;
          break;
        }
        const remainingNext =
          timeoutMs === undefined
            ? undefined
            : Math.max(
                0,
                timeoutMs - this.durationMs - (Date.now() - this.turnStartedAt),
              );
        if (remainingNext !== undefined && remainingNext <= 0) {
          this.terminateMode = AgentTerminateMode.TIMEOUT;
          break;
        }
        const queued = this.provider?.() ?? [];
        if (queued.length === 0) break;
        this.emitter.emit(AgentEventType.ROUND_TEXT, {
          subagentId: this.id,
          round: this.round,
          text: this.finalText,
          thoughtText: this.thoughtText,
          timestamp: Date.now(),
        });
        this.finalText = '';
        this.thoughtText = '';
        this.emitInputs(queued);
        next = this.inputPrompt(queued);
      } while (!signal?.aborted);
      if (signal?.aborted) this.terminateMode = AgentTerminateMode.CANCELLED;
    } catch (error) {
      // Classify the wall-time expiry by the timer's own error identity, not by
      // re-reading Date.now(): a second clock can miss the monotonic deadline by
      // <1ms and misreport a budget-reaching turn as ERROR. See
      // ExternalAgentTimeoutError.
      //
      // 日本語
      // 実行時間切れは Date.now() を読み直すのではなく、タイマー自身のエラーの型で分類する:
      // 2 つ目の時計は単調増加クロックの期限と 1ms 未満ずれることがあり、予算にちょうど達したターンを
      // ERROR と誤報告しかねない。ExternalAgentTimeoutError を参照。
      // 【補足】ERROR イベントは、リスナーが登録されていて、かつユーザーの中断ではない場合だけ送出する。
      // その後 dispose() で相手プロセスを片付け、中断でも時間切れでもない場合だけ例外を再スローする。
      timedOut = error instanceof ExternalAgentTimeoutError;
      this.terminateMode = signal?.aborted
        ? AgentTerminateMode.CANCELLED
        : timedOut
          ? AgentTerminateMode.TIMEOUT
          : AgentTerminateMode.ERROR;
      if (
        this.emitter.rawListeners(AgentEventType.ERROR).length > 0 &&
        !signal?.aborted
      ) {
        this.emitter.emit(AgentEventType.ERROR, {
          subagentId: this.id,
          error: error instanceof Error ? error.message : String(error),
          timestamp: Date.now(),
        });
      }
      await this.dispose();
      if (!signal?.aborted && !timedOut) throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.durationMs += Date.now() - this.turnStartedAt;
      this.executing = false;
      this.drainPermissions();
      this.emitter.emit(AgentEventType.ROUND_TEXT, {
        subagentId: this.id,
        round: this.round,
        text: this.finalText,
        thoughtText: this.thoughtText,
        timestamp: Date.now(),
      });
      // Close out any tool call left open by cancel/timeout/crash before FINISH
      // reports the totals, so the counts sum and no consumer is left showing a
      // tool that never terminated (R7-3).
      //
      // 日本語
      // FINISH が合計を報告する前に、キャンセル・時間切れ・クラッシュで開いたまま残ったツール呼び出しを締める。
      // これにより件数の合計が合い、終わらないツールを表示し続ける利用者がいなくなる (R7-3)。
      this.flushOpenTools();
      this.emitter.emit(AgentEventType.FINISH, {
        subagentId: this.id,
        terminateReason: this.terminateMode,
        rounds: this.round,
        totalDurationMs: this.durationMs,
        totalToolCalls: this.toolCalls,
        successfulToolCalls: this.toolSucceeded,
        failedToolCalls: this.toolFailed,
        timestamp: Date.now(),
      });
    }
  }

  // 【補足】ACP の stopReason（プロンプト応答の終了理由）を、サブエージェントの終了状態に変換する。
  // end_turn → GOAL（正常完了）、max_turn_requests → MAX_TURNS、cancelled → CANCELLED、それ以外 → ERROR。
  private stopMode(reason: string): AgentTerminateMode {
    switch (reason) {
      case 'end_turn':
        return AgentTerminateMode.GOAL;
      case 'max_turn_requests':
        return AgentTerminateMode.MAX_TURNS;
      case 'cancelled':
        return AgentTerminateMode.CANCELLED;
      case 'refusal':
        // A peer that refused the task neither achieved the goal nor was
        // cancelled by the user. CANCELLED renders as "cancelled by the user"
        // — a false statement about the user that also hides the refusal from
        // telemetry — so report it as a failure the parent can react to. The
        // ACP schema asks that a refusal be reflected rather than relabelled.
        //
        // 日本語
        // タスクを拒否（refusal）した相手は、目標を達成してもいないし、ユーザーにキャンセルされてもいない。
        // CANCELLED は「ユーザーによりキャンセル」と表示されるので、ユーザーについて誤った記述になるうえ、
        // 拒否をテレメトリーから隠してしまう。そこで親が対処できる失敗として報告する。
        // ACP のスキーマも、拒否は別のラベルに付け替えずにそのまま反映するよう求めている。
        return AgentTerminateMode.ERROR;
      default:
        return AgentTerminateMode.ERROR;
    }
  }

  private get id(): string {
    return this.params.subagentId ?? this.params.name;
  }
  getFinalText(): string {
    return this.finalText;
  }
  getTerminateMode(): AgentTerminateMode {
    return this.terminateMode;
  }
  getCore(): SubagentExecutorCore {
    return this.coreView;
  }
  setExternalMessageProvider(provider: () => AgentExternalInput[]): void {
    this.provider = provider;
  }
  // This executor deliberately does NOT implement `setExternalMessageWaiter` /
  // `setExternalMessageWaitPredicate`: ACP v1 has no mid-turn injection
  // primitive (no `session/steer`), so input that arrives while a prompt is in
  // flight cannot be delivered until that prompt resolves. Queued input is
  // drained between prompts via the provider above (next-turn-boundary
  // delivery). Implementing true mid-turn steering would require cancel +
  // re-prompt — re-billing the whole in-flight turn — which is a protocol/billing
  // decision, not a safe default. The delegation result surfaces this
  // limitation (see agent.ts EXTERNAL_MID_TURN_INPUT_NOTICE). (R3-6)
  //
  // 日本語
  // この executor は意図的に `setExternalMessageWaiter` / `setExternalMessageWaitPredicate` を実装しない:
  // ACP v1 にはターン途中に入力を差し込むプリミティブ（`session/steer` のようなもの）が無いため、
  // プロンプトの処理中に届いた入力は、そのプロンプトが完了するまで配信できない。キューに溜まった入力は
  // 上の provider を通じてプロンプトの合間に取り出される（次のターン境界での配信）。
  // 本当のターン途中での誘導（steering）を実装するには、キャンセルして再プロンプトする必要があり
  // — 処理中のターン全体を再課金することになる — それはプロトコル/課金上の判断であって、安全な既定動作ではない。
  // 委譲の結果はこの制約を利用者に示す（agent.ts の EXTERNAL_MID_TURN_INPUT_NOTICE を参照）。(R3-6)
  getExecutionSummary(): AgentStatsSummary {
    return {
      rounds: this.round,
      totalDurationMs:
        this.durationMs +
        (this.executing ? Date.now() - this.turnStartedAt : 0),
      totalToolCalls: this.toolCalls,
      successfulToolCalls: this.toolSucceeded,
      failedToolCalls: this.toolFailed,
      successRate: this.toolCalls
        ? (this.toolSucceeded / this.toolCalls) * 100
        : 0,
      inputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      toolUsage: [],
    };
  }

  // 【補足】破棄: 破棄済みにして失敗を通知（待機中の処理と権限要求を打ち切る）し、プロセスツリーを終了させる。
  // `??=`（null 合体代入）で terminate() の Promise を 1 度だけ作り、2 回目以降は同じ Promise を返す（冪等）。
  // 後片付けのエラーは、ツリー未証明なら報告のみ、想定内の終了なら無視、それ以外は reject として伝える。
  dispose(): Promise<void> {
    this.disposed = true;
    this.fail(new Error('External ACP agent disposed'));
    return (this.disposePromise ??= this.child
      .terminate()
      .catch((error: unknown) => {
        if (isUnprovenExternalAgentTreeExit(error)) {
          // The peer's root exited before its process tree was enumerated, so a
          // detached descendant may survive. Report it — do NOT rethrow:
          // dispose() is awaited between the turn's terminal-state classification
          // and its return, so rethrowing would replace a classified
          // TIMEOUT/CANCELLED with a thrown ERROR.
          //
          // 日本語
          // 相手のルートプロセスがツリーの列挙前に終了したので、detached な子孫が生き残っているかもしれない。
          // 報告はするが再スローはしない: dispose() はターンの終了状態の分類と return の間で await されるので、
          // 再スローすると分類済みの TIMEOUT/CANCELLED が ERROR の例外に置き換わってしまう。
          const detail = error instanceof Error ? error.message : String(error);
          debugLogger.warn(
            `External ACP agent process tree was not proven gone after disposal: ${detail}`,
          );
          if (this.emitter.rawListeners(AgentEventType.ERROR).length > 0) {
            this.emitter.emit(AgentEventType.ERROR, {
              subagentId: this.id,
              error: `External agent process tree not proven gone after disposal: ${detail}`,
              timestamp: Date.now(),
            });
          }
          return;
        }
        if (!isExpectedExternalAgentCleanupExit(error)) throw error;
      }));
  }

  // 【補足】回答待ちの権限要求をすべて「回答なし（cancelled）」で終わらせる。
  // ターン終了・キャンセル・失敗時に呼ばれ、相手が永遠に権限の回答を待ち続けないようにする。
  private drainPermissions(): void {
    for (const cancel of this.pendingPermissions.values()) cancel();
    this.pendingPermissions.clear();
  }

  private onSessionUpdate({ sessionId, update }: SessionNotification): void {
    // Drop updates once the turn is over for ANY reason, not just user cancel.
    // On timeout or peer crash the catch awaits dispose() before the finally
    // clears `executing`, and `cancelled` stays false, so without the
    // disposed/aborted checks the peer's still-flowing stdout would be appended
    // to finalText, emitted as STREAM_TEXT/ROUND_TEXT and counted into the
    // FINISH totals for up to EXIT_DEADLINE_MS after termination — a false
    // transcript record and a partial result handed to the parent verbatim on
    // the non-rethrowing TIMEOUT path (R8-1).
    //
    // 日本語
    // ターンが終わったら、ユーザーのキャンセルに限らず「どんな理由でも」更新を捨てる。
    // 時間切れや相手のクラッシュでは、finally が `executing` を下ろす前に catch が dispose() を await し、
    // `cancelled` は false のままなので、disposed/aborted のチェックが無いと、終了後も最大 EXIT_DEADLINE_MS の間、
    // 相手から流れ続ける stdout が finalText に追記され、STREAM_TEXT/ROUND_TEXT として送出され、
    // FINISH の合計にも数えられてしまう — トランスクリプトの誤った記録となり、再スローしない TIMEOUT 経路では
    // 部分的な結果がそのまま親に渡される (R8-1)。
    // 【補足】ここで扱う更新は、回答・思考テキストの断片（chunk）とツール呼び出しの開始/更新のみ。
    // テキストは蓄積しつつ STREAM_TEXT イベントとして逐次 UI に流す（ストリーミング表示）。
    if (
      sessionId !== this.sessionId ||
      !this.executing ||
      this.cancelled ||
      this.disposed ||
      this.failure.signal.aborted
    )
      return;
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const thought = update.sessionUpdate === 'agent_thought_chunk';
        const text =
          update.content.type === 'text'
            ? update.content.text
            : JSON.stringify(update.content);
        if (thought) this.thoughtText += text;
        else this.finalText += text;
        this.emitter.emit(AgentEventType.STREAM_TEXT, {
          subagentId: this.id,
          round: this.round,
          text,
          thought,
          timestamp: Date.now(),
        });
        break;
      }
      case 'tool_call':
        this.updateTool(update);
        break;
      case 'tool_call_update':
        this.updateTool(update);
        break;
      default:
        break;
    }
  }

  // 【補足】ACP のツール呼び出し通知（tool_call / tool_call_update）を、サブエージェントのツールイベントに変換する。
  // 1. 状態も内容も持たないライフサイクル用メタデータだけの更新は無視する
  // 2. 完了済みの callId への遅れて届いた更新は無視する
  // 3. 前回の状態に、今回の更新のうち null/undefined でない項目だけを上書きマージする
  // 4. 初めて見る callId なら TOOL_CALL を送出（名前は Claude Code の _meta.claudeCode.toolName を優先、
  //    無ければ kind）。名前は初回に確定させ、以降の更新で変わらないようにする
  // 5. status が completed/failed になったら TOOL_RESULT と TOOL_RESPONSES_FINALIZED を送出して統計を更新する
  //    （functionResponse 形式に揃えることで、JSONL トランスクリプト上で functionCall と対になる）
  private updateTool(update: ToolCall | ToolCallUpdate): void {
    if (
      update._meta?.['toolLifecycle'] !== undefined &&
      update.status === undefined &&
      update.content === undefined
    )
      return;
    const callId = update.toolCallId;
    if (this.finishedTools.has(callId)) return;
    const previous = this.tools.get(callId);
    const tool: ToolCall = {
      toolCallId: callId,
      title: previous?.title ?? 'External tool',
      ...previous,
      ...Object.fromEntries(
        Object.entries(update).filter(
          ([, value]) => value !== null && value !== undefined,
        ),
      ),
    };
    this.tools.set(callId, tool);
    const meta = tool._meta?.['claudeCode'];
    const reportedName =
      isRecord(meta) && typeof meta['toolName'] === 'string'
        ? meta['toolName']
        : (tool.kind ?? 'external_tool');
    const name = this.toolNames.get(callId) ?? reportedName;
    if (!previous) {
      this.toolNames.set(callId, name);
      this.toolCalls++;
      this.emitter.emit(AgentEventType.TOOL_CALL, {
        subagentId: this.id,
        round: this.round,
        callId,
        name,
        args: isRecord(tool.rawInput)
          ? tool.rawInput
          : { input: tool.rawInput },
        description: tool.title,
        timestamp: Date.now(),
      });
    }
    if (tool.status !== 'completed' && tool.status !== 'failed') return;
    this.finishedTools.add(callId);
    this.tools.delete(callId);
    const success = tool.status === 'completed';
    if (success) this.toolSucceeded++;
    else this.toolFailed++;
    this.toolNames.delete(callId);
    const response = {
      input: tool.rawInput ?? null,
      toolName: reportedName,
      output: tool.rawOutput ?? null,
      content: tool.content ?? null,
      status: tool.status,
    };
    const responseParts = [
      { functionResponse: { id: callId, name, response } },
    ];
    this.emitter.emit(AgentEventType.TOOL_RESULT, {
      subagentId: this.id,
      round: this.round,
      callId,
      name,
      success,
      responseParts,
      resultDisplay: JSON.stringify(tool.rawOutput ?? tool.content ?? null),
      timestamp: Date.now(),
    });
    this.emitter.emit(AgentEventType.TOOL_RESPONSES_FINALIZED, {
      subagentId: this.id,
      round: this.round,
      responses: [{ callId, responseParts }],
      timestamp: Date.now(),
    });
  }

  /**
   * Emit a terminal TOOL_RESULT + TOOL_RESPONSES_FINALIZED for every tool call
   * still open when the turn ends. Cancel, timeout and peer crash all leave
   * entries in `this.tools`: `cancel()` sets `this.cancelled` before the peer's
   * own terminal `tool_call_update` can arrive (so `onSessionUpdate` drops it),
   * and the next `runTurn` clears the map. Without this flush three consumers
   * keep a false record — the inline frame and Web Shell row show the tool
   * executing forever (TOOL_RESULT is the only writer of their status), the
   * JSONL transcript holds a permanently unpaired `functionCall`
   * (TOOL_RESPONSES_FINALIZED is the only writer of its `tool_result`), and
   * FINISH's totals do not sum. The in-process sibling closes the same gap via
   * `onAllToolCallsComplete`.
   *
   * 日本語
   * ターン終了時にまだ開いているすべてのツール呼び出しについて、終端の TOOL_RESULT + TOOL_RESPONSES_FINALIZED を送出する。
   * キャンセル・時間切れ・相手のクラッシュはどれも `this.tools` にエントリーを残す: `cancel()` は相手自身の終端の
   * `tool_call_update` が届く前に `this.cancelled` を立てる（そのため `onSessionUpdate` がそれを捨てる）し、
   * 次の `runTurn` はマップをクリアしてしまう。このフラッシュが無いと 3 つの利用者が誤った記録を持ち続ける —
   * インラインの枠と Web Shell の行はツールが永遠に実行中と表示し（それらの状態を書くのは TOOL_RESULT だけ）、
   * JSONL トランスクリプトには対になる応答の無い `functionCall` が永久に残り（その `tool_result` を書くのは
   * TOOL_RESPONSES_FINALIZED だけ）、FINISH の合計も合わなくなる。
   * プロセス内の兄弟実装は同じ隙間を `onAllToolCallsComplete` で塞いでいる。
   * 【補足】開いたままのツールはすべて失敗（failed）として数え、出力は null で報告する。
   */
  private flushOpenTools(): void {
    for (const [callId, tool] of this.tools) {
      const meta = tool._meta?.['claudeCode'];
      const reportedName =
        isRecord(meta) && typeof meta['toolName'] === 'string'
          ? meta['toolName']
          : (tool.kind ?? 'external_tool');
      const name = this.toolNames.get(callId) ?? reportedName;
      this.toolFailed++;
      const response = {
        input: tool.rawInput ?? null,
        toolName: reportedName,
        output: null,
        content: tool.content ?? null,
        status: 'failed',
      };
      const responseParts = [
        { functionResponse: { id: callId, name, response } },
      ];
      this.emitter.emit(AgentEventType.TOOL_RESULT, {
        subagentId: this.id,
        round: this.round,
        callId,
        name,
        success: false,
        responseParts,
        resultDisplay: JSON.stringify(tool.content ?? null),
        timestamp: Date.now(),
      });
      this.emitter.emit(AgentEventType.TOOL_RESPONSES_FINALIZED, {
        subagentId: this.id,
        round: this.round,
        responses: [{ callId, responseParts }],
        timestamp: Date.now(),
      });
    }
    this.tools.clear();
    this.toolNames.clear();
  }

  // 【補足】相手からの権限要求（session/request_permission）への応答。判断は 3 段階:
  //   1. ターン外・他セッション宛て・重複・選択肢が無いか曖昧 → `cancelled`（拒否すべき単一のツールが無いため）
  //   2. ホストの方針で人に聞けない場合（AskUserQuestion 系のツール、権限確認を避ける設定、
  //      非対話かつ Zed 連携でも stream-json 入力でもない、承認待ちイベントのリスナーがいない）
  //      → そのツールだけを拒否する選択肢を返す（ターンは継続させる）
  //   3. それ以外 → TOOL_WAITING_APPROVAL イベントで親の UI（承認ダイアログ）に問い合わせ、
  //      ユーザーの回答（respond コールバック）を ACP の選択肢 ID に変換して返す
  // 回答待ちの間は pendingPermissions に登録しておき、ターン終了・失敗時に drainPermissions() で打ち切れるようにする。
  private async onRequestPermission(
    params: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    const cancelled: RequestPermissionResponse = {
      outcome: { outcome: 'cancelled' },
    };
    const runtime = this.params.runtimeContext;
    const callId = params.toolCall.toolCallId;
    const meta = params.toolCall._meta?.['claudeCode'];
    const name =
      isRecord(meta) && typeof meta['toolName'] === 'string'
        ? meta['toolName']
        : (params.toolCall.kind ?? 'external_tool');
    // Turn-level and request-integrity states: the turn is already over, the
    // request is not ours, or it cannot be answered safely (no options, or
    // ambiguous duplicate option IDs). ACP `cancelled` is the right response —
    // there is no single tool call to deny.
    //
    // 日本語
    // ターン単位・要求の整合性に関わる状態: ターンが既に終わっている、要求がこちら宛てではない、
    // あるいは安全に答えられない（選択肢が無い、選択肢 ID が重複して曖昧）。ACP の `cancelled` が正しい応答である —
    // 拒否すべき単一のツール呼び出しが存在しないため。
    if (
      params.sessionId !== this.sessionId ||
      !this.executing ||
      this.cancelled ||
      this.disposed ||
      this.failure.signal.aborted ||
      this.pendingPermissions.has(callId) ||
      params.options.length === 0 ||
      new Set(params.options.map((option) => option.optionId)).size !==
        params.options.length
    )
      return cancelled;
    // Host-policy denials: reject the TOOL, not the TURN, so the peer continues
    // without this one action (see selectRejectOption). Falls back to
    // `cancelled` only when the peer offered no reject option to select.
    //
    // 日本語
    // ホストの方針による拒否: ターンではなくツールを拒否し、相手がその 1 アクションなしで作業を続けられるようにする
    // （selectRejectOption を参照）。相手が選べる拒否の選択肢を提示していない場合に限り `cancelled` にフォールバックする。
    if (
      name.replaceAll('_', '').toLowerCase() === 'askuserquestion' ||
      runtime.getShouldAvoidPermissionPrompts() ||
      (!runtime.isInteractive() &&
        !runtime.getExperimentalZedIntegration() &&
        runtime.getInputFormat() !== InputFormat.STREAM_JSON) ||
      this.emitter.rawListeners(AgentEventType.TOOL_WAITING_APPROVAL).length ===
        0
    ) {
      const rejectOptionId = selectRejectOption(params.options);
      return rejectOptionId
        ? { outcome: { outcome: 'selected', optionId: rejectOptionId } }
        : cancelled;
    }
    // 【補足】finish は 1 回だけ有効になるよう、pendingPermissions に登録された deny が自分自身であるかを確認する
    // （ダイアログの回答と drainPermissions() のどちらが先に来ても、二重に resolve しない）。
    // イベント送出が例外を投げた場合は即座に拒否（cancelled）で終える。
    return new Promise<RequestPermissionResponse>((resolve) => {
      const finish = (optionId?: string) => {
        if (this.pendingPermissions.get(callId) !== deny) return;
        this.pendingPermissions.delete(callId);
        resolve(
          optionId ? { outcome: { outcome: 'selected', optionId } } : cancelled,
        );
      };
      const deny = () => finish();
      this.pendingPermissions.set(callId, deny);
      try {
        this.emitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, {
          subagentId: this.id,
          round: this.round,
          callId,
          name,
          args: isRecord(params.toolCall.rawInput)
            ? params.toolCall.rawInput
            : {},
          description: params.toolCall.title ?? 'External action',
          confirmationDetails: {
            type: 'info',
            title: params.toolCall.title ?? 'External action',
            // Carry the action's arguments so the user sees WHAT they are
            // authorizing — not just the option labels the dialog already
            // renders as buttons (R11-5). Bounded and control-stripped.
            // アクションの引数を載せ、ダイアログがボタンとして既に表示している選択肢のラベルだけでなく、
            // ユーザーが「何を」許可しようとしているのかを見られるようにする (R11-5)。長さ制限・制御文字除去済み。
            prompt: describeExternalAction(params.toolCall),
            // The prompt is a foreign-process payload; render it as plain text,
            // never markdown — otherwise the dialog would eat glob `**` and
            // render links, misrepresenting what the user approves. (R11-5 fix)
            // プロンプトは外部プロセス由来のペイロードなので、Markdown ではなくプレーンテキストとして描画する —
            // さもないとダイアログが glob の `**` を消費したりリンクを描画したりして、ユーザーが承認する内容を
            // 偽って見せてしまう。(R11-5 の修正)
            // 【補足】hideAlwaysAllow: 外部エージェントには「常に許可」を提示しない（毎回確認させる）。
            renderPromptAsPlainText: true,
            hideAlwaysAllow: true,
          },
          respond: async (outcome) =>
            finish(
              selectPermissionOption(params.options, outcome) ??
                // An explicit user rejection of THIS tool must deny the tool,
                // not cancel the whole turn: `selectPermissionOption` maps
                // Cancel to undefined, and ACP `cancelled` ends the prompt turn
                // (abandoning the remaining work and billing a fresh prompt to
                // re-delegate). Select the peer's `reject_once` option so the
                // turn continues without this one action, matching the dialog's
                // "suggest changes" promise and the in-process sibling. Fall
                // back to `cancelled` only when no reject option is selectable.
                //
                // 日本語
                // ユーザーがこのツールを明示的に拒否した場合は、ターン全体をキャンセルするのではなくツールを拒否すべき:
                // `selectPermissionOption` は Cancel を undefined に対応付け、ACP の `cancelled` はプロンプトのターンを終わらせる
                // （残りの作業を放棄し、再委譲のために新たなプロンプトを課金することになる）。
                // 相手の `reject_once` を選び、この 1 アクションなしでターンが続くようにする。これはダイアログの
                // 「変更を提案」の約束やプロセス内の兄弟実装とも一致する。選べる拒否の選択肢が無い場合に限り `cancelled` にフォールバックする。
                (outcome === ToolConfirmationOutcome.Cancel
                  ? selectRejectOption(params.options)
                  : undefined),
            ),
          timestamp: Date.now(),
        });
      } catch {
        deny();
      }
    });
  }
}

// 【補足】外部に公開するファクトリー。config.ts の setExternalAgentExecutor() から動的 import 経由で使われる。
export const acpExternalAgentExecutor: ExternalAgentExecutor = {
  create: (params) => AcpSubagentExecutor.create(params),
};
