/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { getTurnSkillSourcePath } from '../skills/turn-skill-snapshot.js';
import {
  parseRules,
  parseRule,
  matchesRule,
  hasAmbiguousMcpGrant,
  resolveToolName,
  splitCompoundCommand,
  SHELL_TOOL_NAMES,
  toolMatchesRuleToolName,
  warnDroppedPermissionRule,
} from './rule-parser.js';
import type { McpToolIdentity, PathMatchContext } from './rule-parser.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { extractShellOperationsAcrossCommand } from './shell-semantics.js';
import type { ShellOperation } from './shell-semantics.js';
import {
  isShellCommandReadOnlyAST,
  isShellCommandReadOnlyASTInDirectory,
} from '../utils/shellAstParser.js';
import {
  getShellConfiguration,
  normalizeMonitorCommand,
} from '../utils/shell-utils.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  findDangerousAllowRules,
  isDangerousAllowRule,
} from './dangerousRules.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolMode } from '../tools/code-mode.js';
import type {
  PermissionCheckContext,
  PermissionDecision,
  PermissionRule,
  PermissionRuleSet,
  RuleType,
  RuleWithSource,
  RuleScope,
} from './types.js';

const debugLogger = createDebugLogger('PERMISSIONS');

/**
 * How a tool participates in the registry for this session.
 *
 * - `registered`: fully registered; its schema is sent in the eager model
 *   request.
 * - `deferred`: registered but hidden from the eager model request — the
 *   same treatment `shouldDefer` tools get. The tool stays listed in
 *   `/tools`, discoverable via ToolSearch, callable through ToolCall, and a call to it
 *   goes through the normal approval flow. This is what happens to
 *   built-in tools not named in an active `settings.tools.eager`
 *   allowlist: their schemas stay out of the eager request (#9827) without
 *   the tools silently disappearing from the session (#10075).
 * - `disabled`: not registered at all (whole-tool deny rule, or unlisted in
 *   the legacy `coreTools` allowlist).
 *
 * 日本語
 * このセッションのツールレジストリでの扱い。
 * - `registered` は通常登録。最初のモデルリクエストにスキーマを送る。
 * - `deferred` は登録するが、最初のモデルリクエストには出さない。`shouldDefer` のツールと同じ扱い。`/tools` に表示され、ToolSearch で検出でき、ToolCall から呼び出せる。呼び出しは通常の承認フローを通る。`settings.tools.eager` の許可リストが有効で、そこにない組み込みツールをこの状態にする。最初のリクエストからスキーマは除くが（#9827）、セッションからツールが黙って消えることはない（#10075）。
 * - `disabled` は登録しない。ツール全体を拒否するルールに当たるか、旧形式の `coreTools` の許可リストにない場合。
 */
export type ToolRegistrationStatus = 'registered' | 'deferred' | 'disabled';

/**
 * Numeric priority for each PermissionDecision.
 * Higher number = more restrictive. Used to combine decisions by taking
 * the most restrictive result across base rules + virtual shell operations.
 *
 * 日本語
 * PermissionDecision ごとの数値による優先順位。数字が大きいほど制限が強い。基本ルールと、シェルコマンドから得た仮想操作の判定を合わせるときに、最も厳しい結果を選ぶ。
 */
const DECISION_PRIORITY: Readonly<Record<PermissionDecision, number>> = {
  deny: 3,
  ask: 2,
  default: 1,
  allow: 0,
};

/**
 * Split a command for `Bash(...)` rule matching, recognising a trailing Bash
 * comment when it is safe to do so (#11815).
 *
 * The fast path needs one property, not string equality: a `#` recognised
 * here must still begin a comment in the text the shell executes. Equality is
 * unachievable — `ShellTool.execute()` splices attribution trailers into a
 * quoted `git commit -m` / `gh pr create --body` argument after this decision,
 * and `cmd`/PowerShell execution prepends an `applyUtf8Prefix()` encoding
 * prefix. The property survives the trailer splice only because both
 * rewriters trim a trailing unquoted comment first, so the splice lands ahead
 * of the `#`; a rewriter that spliced after it would insert a newline that
 * ends the comment and revives the tail.
 *
 * `monitor` is excluded because its scanned string is not an invocation at
 * all: `normalizePermissionContext()` substitutes the quote-stripped
 * `normalizeMonitorCommand().safetyCommand` reconstruction while monitor
 * spawns `spawnCommand`, so a `#` that the spawned shell sees inside the
 * wrapper's inner quotes would be scanned here as an unquoted comment start
 * and swallow a separator the spawned command really executes. Monitor
 * therefore keeps the conservative splitter, and stays covered by `Bash(...)`
 * rules through it.
 *
 * 日本語
 * `Bash(...)` ルールとの照合のためにコマンドを分割する。安全な場合は末尾の Bash コメントも認識する（#11815）。
 * 高速経路が必要とするのは文字列の一致ではなく、ここで認識した `#` がシェルで実行されるテキストでもコメントを始めること。完全一致はできない。判定後に `ShellTool.execute()` が引用符付きの `git commit -m` や `gh pr create --body` の引数へ帰属表示を挿入し、cmd や PowerShell では `applyUtf8Prefix()` のエンコーディング用接頭辞を付けるため。二つの書き換え処理は末尾の引用されていないコメントを先に取り除き、`#` より前に挿入するので、この性質を維持できる。後ろに改行を挿入するとコメントが終わり、後続の内容が再び有効になる。
 * `monitor` は除外する。ここで解析する文字列は実際の呼び出しではない。`normalizePermissionContext()` は引用符を除いて組み直した `normalizeMonitorCommand().safetyCommand` を使う一方、monitor は `spawnCommand` を起動する。起動したシェルでは内側の引用符に囲まれている `#` が、ここでは引用されていないコメントの始まりと見えて、実際に実行する区切りを取り込んでしまう。そのため monitor は安全側の分割処理を引き続き使い、それを通して `Bash(...)` ルールの対象になる。
 */
function splitCommandForRules(command: string, toolName: string): string[] {
  if (
    toolName !== 'run_shell_command' ||
    getShellConfiguration().shell !== 'bash' ||
    command.includes('\n') ||
    command.includes('\r')
  ) {
    return splitCompoundCommand(command);
  }

  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === '\\' || ch === '$' || ch === '`' || ';&|(){}<>'.includes(ch)) {
      return splitCompoundCommand(command);
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (
      ch === '#' &&
      !inSingle &&
      !inDouble &&
      // Bash only treats ASCII space and tab as word boundaries here. A line
      // whose first non-whitespace character is `#` is deliberately not
      // collapsed — at index 0 or behind leading spaces/tabs, and regardless
      // of any later `#` in the comment text: the collapsed segment would
      // start with `#`, so no `Bash(...)` rule could match it any more and an
      // explicit user rule would silently stop applying. Testing the line
      // rather than this `#` is what makes a second word-start `#` on an
      // otherwise comment-only line split conservatively too.
      //
      // 日本語
      // ここで Bash が単語の境界と見なすのは ASCII の空白とタブだけ。
      // 最初の空白以外の文字が `#` の行は意図的にまとめない。
      // 先頭にある場合も空白やタブの後にある場合も同様で、
      // コメント本文に別の `#` があっても変わらない。まとめた部分が
      // `#` で始まると `Bash(...)` に一致しなくなり、
      // ユーザーが指定した明示ルールが黙って適用されなくなる。
      // 個々の `#` ではなく行全体を見れば、コメントだけの行に二つ目の
      // 単語先頭の `#` があっても、安全側の分割を選べる。
      (command[i - 1] === ' ' || command[i - 1] === '\t') &&
      !command.trimStart().startsWith('#')
    ) {
      return [command];
    }
  }

  return splitCompoundCommand(command);
}

/**
 * Minimal interface for the parts of Config used by PermissionManager.
 * Keeps the dependency explicit and avoids a circular import on the
 * full Config class.
 *
 * Each getter already returns a fully-merged list: persistent settings rules
 * plus any SDK / CLI params that have been folded in by the Config layer.
 * PermissionManager therefore only needs these three getters.
 *
 * 日本語
 * PermissionManager が使う Config の部分だけを表す最小限のインターフェース。依存を明示し、Config クラス全体の循環インポートを避ける。
 * 各ゲッターは、永続化された設定のルールに Config 層が SDK や CLI の引数をマージした一覧をすでに返す。したがって PermissionManager に必要なのは、この三つのゲッターだけ。
 */
export interface PermissionManagerConfig {
  getToolRegistry?(): Pick<ToolRegistry, 'getMcpToolIdentities'>;
  getShellExecutionSandbox?(): unknown;
  getToolMode?(): ToolMode;
  /** Merged allow-rules (settings + coreTools + allowedTools). （マージ済みの許可ルール。設定、coreTools、allowedTools が対象。） */
  getPermissionsAllow(): string[] | undefined;
  /** Merged ask-rules (settings only). （マージ済みの確認ルール。設定のみが対象。） */
  getPermissionsAsk(): string[] | undefined;
  /** Merged deny-rules (settings + excludeTools). （マージ済みの拒否ルール。設定と excludeTools が対象。） */
  getPermissionsDeny(): string[] | undefined;
  /** Project root directory (for resolving path patterns). （パスパターンを解決するためのプロジェクトルートディレクトリ。） */
  getProjectRoot?(): string;
  /** Current working directory (for resolving path patterns). （パスパターンを解決するための現在の作業ディレクトリ。） */
  getCwd?(): string;
  /**
   * Live folder trust. Read on every permission decision for the session
   * allow rules a project skill granted (`trustGated`): those apply only
   * while the folder is explicitly trusted. Absent denies repository grants.
   *
   * 日本語
   * 現在のフォルダーの信頼状態。プロジェクトのスキルが付与したセッションの許可ルール（`trustGated`）では毎回参照する。そのルールが適用されるのは、フォルダーを明示的に信頼している間だけ。指定がなければリポジトリ由来の許可は拒否する。
   */
  isExplicitlyTrustedFolder?(): boolean;
  /**
   * Returns the current approval mode (plan/default/auto-edit/yolo).
   * Used by `getDefaultMode()` to determine the fallback when no rule matches.
   *
   * 日本語
   * 現在の承認モード（plan、default、auto-edit、yolo）を返す。一致するルールがない場合に `getDefaultMode()` が代替値を決めるために使う。
   */
  getApprovalMode?(): string;
  /**
   * Returns the legacy coreTools allowlist.
   *
   * When non-empty, only the tools in this list will be considered enabled at
   * the registry level — all other tools will be excluded from registration.
   * This preserves the original `tools.core` whitelist semantic inside
   * PermissionManager, so `createToolRegistry` can use a single
   * `pm.isToolEnabled()` check without any legacy fallback.
   *
   *
   * 日本語
   * 旧形式の coreTools の許可リストを返す。
   * 一覧が空でなければ、そこにあるツールだけをレジストリで有効にし、ほかは登録の対象外とする。元の `tools.core` の許可リストの意味を PermissionManager の中で維持するため、`createToolRegistry` は旧経路に戻さず `pm.isToolEnabled()` 一つで検査できる。
   * @deprecated Configure tool availability via `permissions.deny` rules
   *             (e.g. `"Bash"` to block all shell commands) instead.
   *
   * 代わりに `permissions.deny` のルールでツールを使えるか設定する。たとえば `"Bash"` はシェルコマンドをすべて拒否する。
   */
  getCoreTools?(): string[] | undefined;

  /**
   * Returns the tool names from `settings.tools.eager`, the dedicated
   * eager-schema allowlist.
   *
   * When this list is present, even if explicitly empty, eager-by-default
   * built-in tools NOT named in it are demoted to deferred. Tools already
   * deferred by default stay deferred even when named; `tools.visible`
   * promotes those tools at startup. `undefined` means no restriction.
   *
   * This is deliberately a separate key from `permissions.allow`, which is
   * pure auto-approval and never affects registration (#10075).
   *
   * 日本語
   * 即時読み込みするスキーマの専用許可リストである `settings.tools.eager` のツール名を返す。
   * 一覧が指定されていれば、明示的に空の場合も、既定で即時読み込みの組み込みツールで一覧にないものを遅延対象にする。元から遅延するツールは一覧にあっても遅延したまま。そうしたツールを起動時から公開する場合は `tools.visible` を使う。`undefined` は制限なし。
   * `permissions.allow` は自動承認だけに作用し登録には影響しないので、意図的に別キーとする（#10075）。
   */
  getEagerTools?(): readonly string[] | undefined;
}

/**
 * Manages tool and command permissions by evaluating a set of
 * prioritised rules against allow / ask / deny lists.
 *
 * Rule evaluation order (highest priority first):
 *   1. deny rules  → PermissionDecision.deny
 *   2. ask  rules  → PermissionDecision.ask
 *   3. allow rules → PermissionDecision.allow
 *   4. (no match)  → PermissionDecision.default
 *
 * Rules can come from three sources, checked in order within each type:
 *   - Session rules  (in-memory only, added during the current session)
 *   - Persistent rules (from settings files, passed via ConfigParameters)
 *
 * Legacy params (coreTools / allowedTools / excludeTools) are converted
 * to in-memory rules for backward compatibility with the SDK API.
 *
 * 日本語
 * 優先順位のあるルールを許可、確認、拒否の一覧に照合し、ツールとコマンドの権限を管理する。
 * 高い順に、拒否ルールは PermissionDecision.deny、確認ルールは PermissionDecision.ask、許可ルールは PermissionDecision.allow、一致なしは PermissionDecision.default。
 * 各種別の中では、現在のセッションで追加したメモリ内のルールを先に、ConfigParameters を通して受け取る設定ファイルの永続ルールを後に確認する。旧形式の coreTools、allowedTools、excludeTools は、SDK API の後方互換性のためにメモリ内のルールへ変換する。
 */
export class PermissionManager {
  /** Persistent rules loaded from settings (all scopes merged). （設定から読み込んだ、全スコープのマージ済み永続ルール。） */
  private persistentRules: PermissionRuleSet = {
    allow: [],
    ask: [],
    deny: [],
  };

  /** In-memory rules added for the current session only. （現在のセッションだけで有効な、メモリ内の追加ルール。） */
  private sessionRules: PermissionRuleSet = {
    allow: [],
    ask: [],
    deny: [],
  };

  /**
   * Allow rules temporarily removed while the user is in AUTO mode.
   * Populated by `stripDangerousRulesForAutoMode` (called from
   * `Config.setApprovalMode` on AUTO entry) and drained by
   * `restoreDangerousRules` (called on AUTO exit). `undefined` means
   * "not currently in AUTO mode" — distinct from "no rules stripped".
   *
   * 日本語
   * ユーザーが AUTO モードの間、一時的に取り除く許可ルール。AUTO へ入る際に `Config.setApprovalMode` が呼ぶ `stripDangerousRulesForAutoMode` で保存し、出る際に呼ぶ `restoreDangerousRules` で戻す。`undefined` は AUTO モードではないことを示し、取り除くルールがなかった場合とは区別する。
   */
  private strippedAllowRules?: {
    persistent: PermissionRule[];
    session: PermissionRule[];
  };

  /**
   * Canonical tool names from the legacy `coreTools` allowlist.
   * When non-null, `isToolEnabled()` rejects any tool not in this set.
   * Populated during `initialize()` from `config.getCoreTools()`.
   *
   * 日本語
   * 旧形式の `coreTools` 許可リストの正規化済みツール名。null でなければ、`isToolEnabled()` はこの集合にないツールを拒否する。`initialize()` で `config.getCoreTools()` から取り込む。
   */
  private coreToolsAllowList: Set<string> | null = null;

  /**
   * Canonical tool names from the `settings.tools.eager` allowlist, or
   * `null` when the setting is absent (the default — every tool keeps its
   * normal registration). An empty array is NOT null: it is an active
   * allowlist naming nothing, which defers every non-exempt tool.
   *
   * Matching goes through `toolMatchesRuleToolName`, the same helper the
   * permission rules use, so aliases (`ListFiles`) and meta-categories
   * (`Read` covers grep/glob/..., `Bash` covers `monitor`) behave exactly
   * as they do in a rule — one less thing for users to learn.
   *
   * Snapshotted once in `initialize()`. Membership decides only whether a
   * tool's schema rides in the EAGER model request; an omitted tool is
   * `deferred`, never `disabled`, so nothing loses capability (#9827,
   * #10075). Registry composition is a startup decision, consistent with
   * the "Requires restart" semantics of the other tool-availability
   * settings.
   *
   * Permission rules deliberately do NOT feed this set: `permissions.allow`
   * is pure auto-approval and cannot demote, hide, or remove a tool.
   *
   * 日本語
   * `settings.tools.eager` の許可リストの正規化済みツール名。設定なしの既定は `null` で、各ツールは通常どおり登録する。空配列は null ではなく、何も許可しない有効な一覧。例外を除きすべてのツールを遅延対象にする。
   * 照合は権限ルールと同じ `toolMatchesRuleToolName` を通す。別名（`ListFiles`）や、`Read` が grep や glob を含み、`Bash` が `monitor` を含む分類も、ルール中と同じように扱う。
   * `initialize()` で一度だけ読み取る。一覧への包含で決めるのは、ツールのスキーマを最初のモデルリクエストに含めるかどうかだけ。一覧にないツールは `deferred` になり、`disabled` にはならないので機能は失われない（#9827、#10075）。レジストリの構成は起動時に決め、ツールの可用性に関する他の設定の「再起動が必要」という仕様と揃える。
   * 権限ルールは意図的にこの集合へ入れない。`permissions.allow` は自動承認だけで、ツールを遅延、非表示、削除にできない。
   */
  private eagerToolAllowList: string[] | null = null;

  constructor(private readonly config: PermissionManagerConfig) {}

  /**
   * Initialise from the config's permission parameters.
   * Must be called once before any rule lookups.
   *
   * The config getters already return fully-merged lists (settings + SDK params),
   * so we simply parse them into typed rules.
   *
   * 日本語
   * Config の権限パラメーターから初期化する。ルールを検索する前に一度だけ呼ぶ必要がある。
   * Config のゲッターが設定と SDK パラメーターをすでにマージして返すため、ここでは型付きのルールに解析するだけ。
   */
  initialize(): void {
    this.persistentRules = {
      allow: parseRules(this.config.getPermissionsAllow() ?? []),
      ask: parseRules(this.config.getPermissionsAsk() ?? []),
      deny: parseRules(this.config.getPermissionsDeny() ?? []),
    };

    // Build the coreTools allowlist (legacy whitelist semantic).
    // Each entry may be a bare name ("Bash", "read_file") or include a specifier
    // ("Bash(ls -l)") – we normalise to canonical tool names and ignore specifiers
    // because the registry check is at the tool level, not the invocation level.
    //
    // 日本語
    // 旧形式の coreTools の許可リストを構築する。
    // 各項目は名前だけ（"Bash"、"read_file" など）でも、指定子付きでもよい。
    // `Bash(ls -l)` のような指定子は無視し、正式なツール名に正規化する。
    // レジストリで見るのは個々の呼び出しではなく、ツール単位の可否だからである。
    const rawCoreTools = this.config.getCoreTools?.();
    if (rawCoreTools && rawCoreTools.length > 0) {
      this.coreToolsAllowList = new Set(
        rawCoreTools.map((t) => parseRule(t).toolName),
      );
    }

    // When the session starts in AUTO (via `tools.approvalMode: 'auto'` in
    // settings.json or `--approval-mode auto` on the CLI), the constructor
    // sets approvalMode before PermissionManager is wired up. Catch that
    // case here so AUTO-on-startup sessions get dangerous allow rules
    // stripped, same as sessions that switch to AUTO via Shift+Tab.
    //
    // 日本語
    // settings.json の `tools.approvalMode: 'auto'` や CLI の `--approval-mode auto` で
    // AUTO としてセッションを始めると、コンストラクターは
    // PermissionManager が設定される前に approvalMode を決める。
    // ここでそのケースを扱い、起動時から AUTO のセッションでも
    // Shift+Tab で AUTO に切り替えた場合と同様に、危険な許可ルールを除く。
    if (this.config.getApprovalMode?.() === 'auto') {
      this.stripDangerousRulesForAutoMode();
    }

    // Snapshot the `settings.tools.eager` allowlist. Only an ARRAY
    // activates it: `undefined`, `null`, or any non-array value means no
    // restriction, while an explicitly empty array is an active allowlist
    // that names nothing and therefore defers every non-exempt tool.
    // `tools.core` differs: its empty list is treated as unset.
    //
    // Entries are parsed with the same rule parser the permission rules
    // use so alias forms (`ListFiles`) and stray specifiers
    // (`Bash(npm test)`) normalise to a canonical tool name; the eager
    // gate is tool-level, not invocation-level. Empty/whitespace-only and
    // malformed entries are dropped, which can leave an active allowlist
    // matching nothing — deferring more than intended is recoverable
    // (ToolSearch still reaches every tool), whereas silently ignoring a
    // configured list would resend exactly the schemas the user asked to
    // keep out (#9827). Dropped entries are warned on the console because
    // the debug log file is off in default runs.
    //
    // 日本語
    // `settings.tools.eager` の許可リストを取得して固定する。有効になるのは配列だけ。
    // `undefined`、`null`、または配列以外は制限なし。
    // 明示的な空配列は何も許可しない有効な一覧になり、
    // 例外を除く全ツールを遅延対象にする。
    // `tools.core` は異なり、空の一覧を未設定として扱う。
    //
    // 権限ルールと同じ解析処理で項目を読む。
    // `ListFiles` のような別名や、`Bash(npm test)` のように付けられた指定子も
    // 正式なツール名に正規化する。即時読み込みの判定は
    // 呼び出しではなくツール単位で行う。空、空白のみ、
    // または不正な項目は除くため、一致がない有効な一覧になることもある。
    // 意図より多く遅延しても ToolSearch で全ツールに到達できる。
    // 設定済みの一覧を黙って無視すると、
    // ユーザーが除外したかったスキーマを再び送ってしまう（#9827）。
    // 除外した項目はコンソールで警告する。
    // 既定の実行ではデバッグログファイルが無効だからである。
    const rawEagerTools = this.config.getEagerTools?.();
    if (Array.isArray(rawEagerTools)) {
      const canonicalNames: string[] = [];
      const droppedEntries: string[] = [];
      for (const entry of rawEagerTools) {
        if (typeof entry !== 'string' || entry.trim() === '') {
          droppedEntries.push(JSON.stringify(entry));
          continue;
        }
        const rule = parseRule(entry);
        if (rule.invalid) {
          droppedEntries.push(JSON.stringify(entry));
          continue;
        }
        canonicalNames.push(rule.toolName);
      }
      if (droppedEntries.length > 0) {
        // eslint-disable-next-line no-console -- operator-facing breadcrumb; the debug log file is off in default runs, where this reshaping would otherwise be invisible
        console.warn(
          `tools.eager: ignoring ${droppedEntries.length} unusable entr${
            droppedEntries.length === 1 ? 'y' : 'ies'
          } (${droppedEntries.join(', ')}). ` +
            `The allowlist stays active with ${canonicalNames.length} entr${
              canonicalNames.length === 1 ? 'y' : 'ies'
            }, so every other non-exempt tool is deferred to tool_search.`,
        );
      }
      this.eagerToolAllowList = canonicalNames;
    } else {
      this.eagerToolAllowList = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Core evaluation
  // ---------------------------------------------------------------------------
  //
  // 日本語
  // 権限評価の中心処理。

  /**
   * Evaluate the permission decision for a given tool invocation context.
   *
   *
   * 日本語
   * 指定されたツール呼び出しの文脈について、権限を判定する。
   * @param ctx - The context containing the tool name and optional command.
   *
   * ツール名と、任意のコマンドを含む文脈。
   * @returns A PermissionDecision indicating how to handle this tool call.
   *
   * ツール呼び出しをどう扱うかを示す PermissionDecision。
   */
  async evaluate(ctx: PermissionCheckContext): Promise<PermissionDecision> {
    ctx = this.normalizePermissionContext(ctx);
    const { command, toolName } = ctx;

    // ── Cross-command virtual-op pass (shell tools only) ─────────────────
    // Run the compound-aware extractor on the FULL original command before
    // splitting. This is the single source of truth for cd tracking and
    // recursive shell-wrapper unwrapping — without it, splitting first
    // would discard the cd context, so a rule like
    // `deny: ["Write(.qwen/settings.json)"]` would miss
    // `cd .qwen && bash -lc 'echo > settings.json'`.
    //
    // Virtual-op verdicts can only ESCALATE the overall decision; a
    // 'default' here means "shell semantics have no opinion" and we still
    // need to consult Bash rules below.
    //
    // 日本語
    // 複合コマンド全体の仮想操作を判定する。シェルツールだけが対象。
    // 個々に分割する前に、複合コマンドを扱える抽出処理を元のコマンド全体に実行する。
    // cd による移動の追跡と、入れ子になったシェルラッパーの展開はここで一貫して扱う。
    // 先に分割すると cd の文脈が失われるので、
    // `deny: ["Write(.qwen/settings.json)"]` のようなルールで
    // 対象の書き込みを見落としてしまう。
    //
    // 仮想操作の結果が全体の判定を変える場合は、制限を強める方向だけ。
    // ここで 'default' は、シェルの意味解析から判定が出ないことを示すため、
    // 引き続き下の Bash ルールを確認する。
    let virtualDecision: PermissionDecision = 'default';
    if (command !== undefined && SHELL_TOOL_NAMES.has(toolName)) {
      const pathCtx: PathMatchContext | undefined =
        this.config.getProjectRoot && this.config.getCwd
          ? {
              projectRoot: this.config.getProjectRoot(),
              cwd: ctx.cwd ?? this.config.getCwd(),
            }
          : undefined;
      const cwd = pathCtx?.cwd ?? process.cwd();
      const ops = extractShellOperationsAcrossCommand(command, cwd);
      virtualDecision = this.evaluateShellVirtualOps(ops, pathCtx);
      // deny short-circuits — most restrictive verdict possible.
      //
      // 日本語
      // deny は最も制限が強いため、そこで判定を打ち切る。
      if (virtualDecision === 'deny') return 'deny';
    }

    // ── Bash-rule pass: split compound commands and evaluate each
    // sub-command independently against Bash(...) patterns, returning the
    // most restrictive result. Priority: deny > ask > allow.
    //
    // 日本語
    // Bash ルールの処理では、複合コマンドを分割し、
    // サブコマンドごとに Bash(...) のパターンと照合して、
    // 最も厳しい結果を返す。優先順は deny、ask、allow。
    let bashDecision: PermissionDecision;
    if (command !== undefined) {
      const subCommands = splitCommandForRules(command, toolName);
      if (subCommands.length > 1) {
        bashDecision = await this.evaluateCompoundCommand(ctx, subCommands);
      } else {
        bashDecision = this.evaluateSingle(ctx);
        // For shell commands, resolve 'default' to actual permission via AST
        // analysis so the caller always sees a concrete verdict.
        //
        // 日本語
        // シェルコマンドの 'default' は、AST の解析で実際の権限に解決する。
        // 呼び出し元は常に具体的な判定を受け取る。
        if (
          bashDecision === 'default' &&
          SHELL_TOOL_NAMES.has(toolName) &&
          command !== undefined
        ) {
          bashDecision = await this.resolveDefaultPermission(
            command,
            ctx.cwd ?? this.config.getCwd?.(),
          );
        }
      }
    } else {
      bashDecision = this.evaluateSingle(ctx);
    }

    // ── Merge: virtual-op verdict can ESCALATE the bash verdict (to ask /
    // deny) but a 'default' virtual result means "shell semantics have no
    // opinion" and must never override an explicit allow from a Bash
    // rule. (DECISION_PRIORITY.default > DECISION_PRIORITY.allow so the
    // guard is load-bearing.)
    //
    // 日本語
    // 結果を統合する。仮想操作は Bash の判定を ask または deny へ厳しくできる。
    // ただし仮想結果の 'default' はシェルの意味解析で判断が出ないことを示す。
    // Bash ルールの明示的な許可を上書きしてはいけない。
    // DECISION_PRIORITY.default が DECISION_PRIORITY.allow より大きいため、
    // この保護条件は必須である。
    if (
      virtualDecision !== 'default' &&
      DECISION_PRIORITY[virtualDecision] > DECISION_PRIORITY[bashDecision]
    ) {
      return virtualDecision;
    }
    return bashDecision;
  }

  private isMcpAllowAmbiguous(
    pattern: string,
    identity: McpToolIdentity | undefined,
  ): boolean {
    if (identity === undefined) return false;
    const registry = this.config.getToolRegistry?.();
    if (registry === undefined) return false;
    return hasAmbiguousMcpGrant(
      pattern,
      identity,
      registry.getMcpToolIdentities(),
    );
  }

  /**
   * Evaluate a single (non-compound) context against all rules.
   *
   * For shell commands (run_shell_command), the result is the most restrictive
   * of:
   *   1. The base decision from Bash / command-pattern rules.
   *   2. The decision derived from virtual file / network operations extracted
   *      via `extractShellOperationsAcrossCommand` — allows Read/Edit/Write/WebFetch rules
   *      to match equivalent shell commands (e.g. `cat` → Read, `curl` → WebFetch).
   *
   * 日本語
   * 一つの単純な呼び出しの文脈を、全ルールで評価する。
   * シェルコマンド（run_shell_command）では、Bash やコマンドパターンの基本判定と、`extractShellOperationsAcrossCommand` が抽出する仮想のファイル操作やネットワーク操作の判定のうち、厳しい方を採用する。これによりたとえば `cat` に Read、`curl` に WebFetch のように、同等のシェルコマンドへ Read、Edit、Write、WebFetch のルールを適用できる。
   */
  private evaluateSingle(ctx: PermissionCheckContext): PermissionDecision {
    const { toolName, mcpIdentity, command, cwd } = ctx;

    const pathCtx: PathMatchContext | undefined =
      this.config.getProjectRoot && this.config.getCwd
        ? {
            projectRoot: this.config.getProjectRoot(),
            cwd: cwd ?? this.config.getCwd(),
          }
        : undefined;

    const matches = this.createRuleMatcher(ctx, pathCtx);

    // Compute the base decision from explicit Bash/file/domain rules.
    // Using an IIFE to keep the priority-cascade logic clean.
    //
    // 日本語
    // 明示的な Bash、ファイル、ドメインのルールから基本判定を求める。
    // 優先順位に従う分岐をまとめるため、即時実行関数を使う。
    const baseDecision: PermissionDecision = (() => {
      // Restrictive rules follow canonical destinations; allow rules stay
      // lexical so a symlink cannot widen what the user explicitly allowed.
      // Priority 1: deny rules (session first, then persistent)
      //
      // 日本語
      // 制限をかけるルールは正規化した宛先を参照し、許可のルールは指定されたパス表記のまま照合する。
      // シンボリックリンクで、ユーザーが明示的に許可した範囲を広げないため。
      // 優先順位1。拒否ルールを、セッション、永続化済みの順に評価する。
      for (const rule of [
        ...this.sessionRules.deny,
        ...this.persistentRules.deny,
      ]) {
        if (matches(rule, true)) return 'deny';
      }
      // Priority 2: ask rules
      //
      // 日本語
      // 優先順位2。確認ルール。
      for (const rule of [
        ...this.sessionRules.ask,
        ...this.persistentRules.ask,
      ]) {
        if (matches(rule, true)) return 'ask';
      }
      // Priority 3: allow rules
      //
      // 日本語
      // 優先順位3。許可ルール。
      for (const rule of [
        ...this.activeSessionAllowRules(),
        ...this.persistentRules.allow,
      ]) {
        if (
          matches(rule) &&
          !this.isMcpAllowAmbiguous(rule.toolName, mcpIdentity)
        ) {
          return 'allow';
        }
      }
      return 'default';
    })();

    // `deny` is the most restrictive result — no further checks needed.
    //
    // 日本語
    // `deny` は最も制限が強いため、追加の確認は不要。
    if (baseDecision === 'deny') return 'deny';

    // For shell commands: evaluate virtual file/network operations extracted
    // from the command string against Read/Edit/Write/WebFetch/ListFiles rules.
    //
    // Virtual ops can only ESCALATE a decision (to 'ask' or 'deny').
    // A 'default' virtual result means "shell semantics have no opinion" — it
    // must never downgrade an explicit 'allow' decision from a Bash rule.
    // Example: `git status` has no file ops; an allow rule for `Bash(git *)`
    // should return 'allow', not be downgraded to 'default'.
    //
    // 日本語
    // シェルコマンドでは、コマンド文字列から抽出した仮想のファイル操作や
    // ネットワーク操作を Read、Edit、Write、WebFetch、ListFiles のルールで評価する。
    //
    // 仮想操作は判定の制限を強めることしかできない。結果は 'ask' または 'deny'。
    // 仮想操作の 'default' は、シェルの意味解析から判定が出ないことを示す。
    // Bash ルールによる明示的な 'allow' の判定を弱めてはいけない。
    // たとえば `git status` にファイル操作がなくても、`Bash(git *)` の許可ルールがあれば
    // 'default' ではなく 'allow' を返す。
    if (SHELL_TOOL_NAMES.has(toolName) && command !== undefined) {
      const cwd = pathCtx?.cwd ?? process.cwd();
      // Use the compound-aware extractor here too so a single
      // `evaluateSingle` call on a segment like
      // `bash -lc 'echo > .qwen/settings.json'` still surfaces the inner
      // write to virtual-op rules. The cross-command cd-tracking pass at
      // the top of `evaluate()` handles `cd && wrapper` patterns —
      // per-segment unwrapping handles wrappers in isolation.
      //
      // 日本語
      // ここでも複合コマンドに対応する抽出処理を使う。
      // 個別の区間に対する `evaluateSingle` でも、
      // シェルラッパーの内側で設定ファイルに書き込む場合に
      // 仮想操作のルールへ書き込みを渡せるようにする。
      // `evaluate()` 冒頭でコマンドをまたいで cd を追う処理は `cd && wrapper` を扱い、
      // 各区間内の展開はラッパーを個別に扱う。
      const virtualDecision = this.evaluateShellVirtualOps(
        extractShellOperationsAcrossCommand(command, cwd),
        pathCtx,
      );
      if (
        virtualDecision !== 'default' &&
        DECISION_PRIORITY[virtualDecision] > DECISION_PRIORITY[baseDecision]
      ) {
        return virtualDecision;
      }
    }

    return baseDecision;
  }

  private createRuleMatcher(
    ctx: PermissionCheckContext,
    pathCtx: PathMatchContext | undefined,
  ): (rule: PermissionRule, restrictive?: boolean) => boolean {
    const {
      toolName,
      command,
      filePath,
      domain,
      specifier,
      toolParams,
      toolAliases,
      mcpIdentity,
    } = ctx;
    const sourcePath =
      filePath &&
      getTurnSkillSourcePath(
        path.resolve(pathCtx?.cwd ?? process.cwd(), filePath),
      );
    const filePaths = sourcePath ? [filePath, sourcePath] : [filePath];
    return (rule, restrictive = false) =>
      filePaths.some((permissionPath) =>
        matchesRule(
          rule,
          toolName,
          command,
          permissionPath,
          domain,
          pathCtx,
          specifier,
          toolParams,
          toolAliases,
          restrictive ? 'canonical' : 'lexical',
          mcpIdentity,
          restrictive,
        ),
      );
  }

  /**
   * Evaluate a list of virtual operations (derived from shell command analysis)
   * against all current rules.  Returns the most restrictive matching decision,
   * or `'default'` if no rule matches any operation.
   *
   * Each operation is evaluated as if it were a direct invocation of its
   * `virtualTool` (e.g. `read_file`, `web_fetch`, `edit`), so Read/Edit/etc.
   * rules are applied naturally.
   *
   * 日本語
   * シェルコマンドの解析から得た仮想操作の一覧を、現在の全ルールで評価する。一致した中で最も厳しい判定を返す。どの操作にも一致するルールがなければ `'default'`。
   * 各操作は、その `virtualTool`（`read_file`、`web_fetch`、`edit` など）が直接呼ばれたものとして評価し、Read や Edit などのルールをそのまま適用できる。
   */
  private evaluateShellVirtualOps(
    ops: ShellOperation[],
    pathCtx: PathMatchContext | undefined,
  ): PermissionDecision {
    if (ops.length === 0) return 'default';

    let worst: PermissionDecision = 'default';

    for (const op of ops) {
      // Evaluate the virtual operation using the standard rule-matching path.
      // Since op.virtualTool ≠ 'run_shell_command', this will not recurse back
      // into the shell-semantics branch.
      //
      // 日本語
      // 標準のルール照合の経路で、仮想操作を評価する。
      // op.virtualTool は 'run_shell_command' ではないので、
      // 再帰してシェルの意味解析の分岐へ戻ることはない。
      let opDecision = this.evaluateSingle({
        toolName: op.virtualTool,
        cwd: pathCtx?.cwd,
        filePath: op.filePath,
        domain: op.domain,
      });

      if (
        op.cwdUnknown &&
        op.pathMayDependOnCwd &&
        DECISION_PRIORITY[opDecision] < DECISION_PRIORITY.ask &&
        this.hasDenyOrAskRuleForTool(op.virtualTool)
      ) {
        debugLogger.info(
          `PermissionManager: cwdUnknown escalation to 'ask' for virtualTool=${op.virtualTool} filePath=${op.filePath}`,
        );
        opDecision = 'ask';
      }

      if (DECISION_PRIORITY[opDecision] > DECISION_PRIORITY[worst]) {
        worst = opDecision;
        if (worst === 'deny') return 'deny'; // short-circuit（ここで後続の評価を打ち切る。）
      }
    }

    return worst;
  }

  private hasDenyOrAskRuleForTool(toolName: string): boolean {
    return [
      ...this.sessionRules.ask,
      ...this.persistentRules.ask,
      ...this.sessionRules.deny,
      ...this.persistentRules.deny,
    ].some(
      (rule) =>
        !rule.invalid && toolMatchesRuleToolName(rule.toolName, toolName),
    );
  }

  /**
   * Evaluate a compound command by splitting it into sub-commands,
   * evaluating each independently, and returning the most restrictive result.
   *
   * Restriction order: deny > ask > allow
   *
   * When a sub-command returns 'default' (no rule matches), it is resolved to
   * the actual default permission using AST analysis:
   *   - Read-only command (cd, ls, git status, etc.) → 'allow'
   *   - Otherwise (including command substitution) → 'ask'
   *
   * Example: with rules `allow: [git checkout *]`
   *   - "cd /path && git checkout -b feature" → allow (cd) + allow (rule) → allow
   *   - "rm /path && git checkout -b feature" → ask (rm) + allow (rule) → ask
   *   - "evil-cmd && git checkout" (deny: [evil-cmd]) → deny + allow → deny
   *
   * 日本語
   * 複合コマンドをサブコマンドに分け、それぞれを独立して評価し、最も厳しい結果を返す。優先順は deny、ask、allow。
   * サブコマンドに一致するルールがなく 'default' が返ったら、AST を解析して実際の既定権限に解決する。cd、ls、git status などの読み取り専用コマンドは 'allow'、コマンド置換を含むそれ以外は 'ask'。
   * `allow: [git checkout *]` の例では、cd の後に許可された git checkout を行う複合コマンドは allow。rm の後に同じ git checkout を行う場合は、rm が ask なので全体も ask。先頭のコマンドが拒否ルールに一致すれば、後続が許可されていても全体は deny。
   */
  private async evaluateCompoundCommand(
    ctx: PermissionCheckContext,
    subCommands: string[],
  ): Promise<PermissionDecision> {
    // Type for resolved decisions (excludes 'default' since it's resolved)
    //
    // 日本語
    // 解決済みの判定の型。具体的な値に変換するため 'default' は含めない。
    type ResolvedDecision = 'allow' | 'ask' | 'deny';
    const PRIORITY: Record<ResolvedDecision, number> = {
      deny: 3,
      ask: 2,
      allow: 0,
    };

    let mostRestrictive: ResolvedDecision = 'allow';
    const changesDirectory = subCommands.some((command) =>
      /^\s*(?:cd|pushd)(?:\s|$)/.test(command),
    );

    for (const subCmd of subCommands) {
      const subCtx: PermissionCheckContext = {
        ...ctx,
        command: subCmd,
      };
      const rawDecision = this.evaluateSingle(subCtx);

      // Resolve 'default' to actual permission using AST analysis
      // (same logic as ShellToolInvocation.getDefaultPermission)
      //
      // 日本語
      // AST の解析で 'default' を実際の権限に解決する。
      // ShellToolInvocation.getDefaultPermission と同じ処理。
      const decision: ResolvedDecision =
        rawDecision === 'default'
          ? await this.resolveDefaultPermission(
              changesDirectory ? ctx.command! : subCmd,
              ctx.cwd ?? this.config.getCwd?.(),
            )
          : (rawDecision as ResolvedDecision);

      if (PRIORITY[decision] > PRIORITY[mostRestrictive]) {
        mostRestrictive = decision;
      }

      // Short-circuit: deny is the most restrictive possible
      //
      // 日本語
      // 最も厳しい判定の deny が出た時点で打ち切る。
      if (mostRestrictive === 'deny') {
        return 'deny';
      }
    }

    return mostRestrictive;
  }

  /**
   * Resolve 'default' permission to actual permission using AST analysis.
   * This mirrors the logic in ShellToolInvocation.getDefaultPermission().
   *
   * Command substitution ($(), ``, <(), >()) is NOT a hard deny here — it
   * falls through to 'ask' along with every other non-read-only command, so
   * the user (or YOLO mode) can decide. The user-facing warning is surfaced
   * by ShellToolInvocation.getConfirmationDetails so the confirmation prompt
   * still flags the substitution clearly. See issue #4093 for why a hard
   * deny here is wrong: it (a) cannot be overridden by YOLO mode and (b)
   * fires inconsistently based on whether the PermissionManager has
   * "relevant" rules for the surrounding compound command.
   *
   *
   * 日本語
   * AST の解析で 'default' を実際の権限に解決する。ShellToolInvocation.getDefaultPermission() と同じ判定を使う。
   * コマンド置換は、ここでは一律に拒否しない。読み取り専用ではないほかのコマンドと同様に 'ask' とし、ユーザーまたは YOLO モードが決める。ユーザーへの警告は ShellToolInvocation.getConfirmationDetails から出すため、確認画面では置換を明示できる。一律に拒否すると YOLO モードでも上書きできず、PermissionManager に周囲の複合コマンドと関連するルールがあるかによって判定も不統一になる。#4093 を参照。
   * @param command - The shell command to analyze.
   *
   * 解析するシェルコマンド。
   * @returns 'allow' for read-only, 'ask' otherwise.
   *
   * 読み取り専用なら 'allow'、それ以外は 'ask'。
   */
  private async resolveDefaultPermission(
    command: string,
    cwd?: string,
  ): Promise<'allow' | 'ask'> {
    if (this.config.getShellExecutionSandbox?.()) return 'ask';
    try {
      const isReadOnly = cwd
        ? await isShellCommandReadOnlyASTInDirectory(command, cwd)
        : await isShellCommandReadOnlyAST(command);
      if (isReadOnly) {
        return 'allow';
      }
    } catch (e) {
      // Mirror the equivalent logging in `ShellToolInvocation.getDefaultPermission`
      // (shell.ts) and `MonitorToolInvocation.getDefaultPermission` (monitor.ts).
      // Pre-#4386 we had a regex `detectCommandSubstitution` safety net here;
      // with that gone, the AST check is the sole gatekeeper, so a silent
      // catch makes parser regressions invisible.
      //
      // 日本語
      // `ShellToolInvocation.getDefaultPermission`（shell.ts）および
      // `MonitorToolInvocation.getDefaultPermission`（monitor.ts）と同じログ出力にする。
      // #4386 より前は、正規表現の `detectCommandSubstitution` を予備の判定に使っていた。
      // 廃止後は AST の検査だけで判定するため、
      // 例外を黙って無視するとパーサーの回帰が見えなくなる。
      debugLogger.warn('AST read-only check failed, falling back to ask:', e);
    }

    return 'ask';
  }

  private normalizePermissionContext(
    ctx: PermissionCheckContext,
  ): PermissionCheckContext {
    if (ctx.toolName !== 'monitor' || ctx.command === undefined) {
      return ctx;
    }

    // Note on cwd: callers wired through `buildPermissionCheckContext`
    // already populate `ctx.cwd` from the monitor's `directory` parameter
    // (see permission-helpers.ts), and the spread below preserves it. That
    // is what makes relative-path rules — including those derived from
    // virtual shell ops in evaluateSingle() — resolve against the monitor's
    // working directory rather than the global config cwd. Direct callers
    // of `evaluate()` that bypass that helper must pass `cwd` themselves.
    //
    // 日本語
    // 作業ディレクトリについて。`buildPermissionCheckContext` を通る呼び出し元は
    // monitor の `directory` 引数から `ctx.cwd` を設定済みである。
    // permission-helpers.ts を参照。以下のスプレッドはその値を保つ。
    // このため相対パスのルールは、evaluateSingle() 内の仮想シェル操作に由来するものも含め、
    // グローバル設定の cwd ではなく、monitor の作業ディレクトリから解決される。
    // ヘルパーを経由せずに `evaluate()` を直接呼ぶ場合は、
    // 呼び出し元が `cwd` を渡す必要がある。
    return {
      ...ctx,
      command: normalizeMonitorCommand(ctx.command).safetyCommand,
    };
  }

  // ---------------------------------------------------------------------------
  // Registry-level helper
  // ---------------------------------------------------------------------------
  //
  // 日本語
  // レジストリ単位の補助処理。

  /**
   * Core tools that are subject to the coreTools allowlist check.
   *
   * Tools NOT in this set bypass the check. Two categories live outside:
   * - Dynamically discovered tools (MCP, Skill).
   * - Synthetic system tools that the framework injects when a feature is
   *   opted into and that have no meaning when missing — `agent`,
   *   `exit_plan_mode`, `ask_user_question`, `task_stop`, `send_message`,
   *   `structured_output` (registered only when `--json-schema` is set).
   *   Excluding `structured_output` from `--core-tools` would leave a
   *   `--json-schema` run with no terminal contract, so the synthetic
   *   tool stays available regardless of the allowlist (deny rules still
   *   apply).
   *
   * 日本語
   * coreTools の許可リストで検査するコアツール。
   * この集合にないツールは検査を通さない。MCP や Skill など動的に検出するツールと、機能を有効にしたときにフレームワークが追加する仮想のシステムツールが該当する。後者は欠けると機能が成り立たない。対象は `agent`、`exit_plan_mode`、`ask_user_question`、`task_stop`、`send_message` と、`--json-schema` 指定時だけ登録する `structured_output`。`--core-tools` から `structured_output` を除くと `--json-schema` の実行を終える手段がなくなるため、許可リストにかかわらず使えるようにする。拒否ルールは引き続き適用する。
   */
  private static readonly CORE_TOOLS = new Set([
    'read_file',
    'zoom_image',
    'write_file',
    'edit',
    'notebook_edit',
    'glob',
    'grep_search',
    'run_shell_command',
    'list_directory',
    'read_mcp_resource',
    'web_fetch',
    'web_search',
    'todo_write',
    'save_memory',
    'manage_memory',
    'search_memory',
    'lsp',
    'cron_create',
    'cron_list',
    'cron_delete',
    'loop_wakeup',
    'create_sub_session',
    'monitor',
    'autofix_pr',
  ]);

  /**
   * Synthetic plan-mode lifecycle tools that must stay registered even under
   * an active `settings.tools.eager` allowlist. The plan-mode system
   * reminder instructs the model to present its plan by calling
   * `exit_plan_mode`, and `enter_plan_mode` / `ask_user_question` are the
   * sanctioned plan-flow entry and clarification tools; dropping their
   * schemas makes the plan flow impossible to complete (#9827). They belong
   * to the same exemption class as `structured_output` and the "synthetic
   * system tools" the CORE_TOOLS docstring names — deny rules still apply.
   *
   * 日本語
   * 有効な `settings.tools.eager` の許可リストがあっても登録を維持する、プランモードのライフサイクル用の仮想ツール。プランモードのシステム通知は、プランを提示するために `exit_plan_mode` を呼ぶようモデルに案内する。`enter_plan_mode` と `ask_user_question` は、認められた開始と確認の手段。スキーマを除くとプランの手順を完了できない（#9827）。`structured_output` や、CORE_TOOLS の説明にある仮想のシステムツールと同じ例外にする。拒否ルールは引き続き適用する。
   */
  private static readonly PLAN_LIFECYCLE_TOOLS: ReadonlySet<string> = new Set([
    ToolNames.EXIT_PLAN_MODE,
    ToolNames.ENTER_PLAN_MODE,
    ToolNames.ASK_USER_QUESTION,
  ]);

  /**
   * Check if a tool is a core tool subject to the coreTools allowlist check.
   *
   * 日本語
   * coreTools の許可リストで検査するコアツールかを判定する。
   */
  private isCoreTool(toolName: string): boolean {
    return PermissionManager.CORE_TOOLS.has(toolName);
  }

  /**
   * Determine whether a tool is callable in this session.
   *
   * Returns `true` for `registered` AND `deferred` tools: a deferred tool
   * is still registered — it is merely hidden from the eager model request
   * and reachable via ToolSearch + ToolCall — so a call to it must flow
   * through the normal approval evaluation, not a permission error (#10075). Only
   * `disabled` tools (whole-tool deny rule, or unlisted in the legacy
   * `coreTools` allowlist) return `false`.
   *
   * Specifier-based deny rules such as `"Bash(rm -rf *)"` never disable the
   * tool — they only deny specific invocations at runtime. Likewise,
   * specifier-based allow rules such as `"Bash(npm test)"` cover the tool
   * for allowlist membership — the allowlist is tool-level, not
   * invocation-level.
   *
   * Non-core tools (MCP, Skill, Agent, etc.) skip the coreTools allowlist
   * check because they are dynamically discovered or essential for system
   * operation. The `settings.tools.eager` allowlist does apply to them
   * (except the exempt families, see {@link getToolRegistrationStatus}),
   * which is how e.g. `send_message` / `update_goal` schemas are kept out
   * of the eager model request (#9827) — but it only ever demotes them to
   * `deferred`, so this method still reports them enabled.
   *
   * 日本語
   * このセッションでツールを呼び出せるか調べる。
   * `registered` と `deferred` はともに `true`。遅延ツールも登録済みで、最初のモデルリクエストから隠し、ToolSearch と ToolCall から使えるようにしている。呼び出しは権限エラーにせず、通常の承認判定を通す（#10075）。ツール全体の拒否か、旧形式の `coreTools` の許可リストにないことで `disabled` となる場合だけ `false`。
   * `"Bash(rm -rf *)"` のような指定子付きの拒否は、実行時の該当する呼び出しだけを拒否し、ツールを無効にしない。`"Bash(npm test)"` など指定子付きの許可も、一覧への照合ではツール自体を対象にする。許可リストは呼び出しではなくツール単位である。
   * MCP、Skill、Agent などコア以外のツールは、動的に検出するかシステムの動作に必須なので coreTools の判定を通さない。`settings.tools.eager` は、{@link getToolRegistrationStatus} の例外を除いて適用する。これにより `send_message` や `update_goal` のスキーマを最初のリクエストから外せる（#9827）。ただし `deferred` にするだけなので、このメソッドは有効と判定する。
   */
  async isToolEnabled(
    toolName: string,
    toolAliases?: readonly string[],
    mcpIdentity?: { serverName: string; serverToolName: string },
  ): Promise<boolean> {
    return (
      (await this.getToolRegistrationStatus(
        toolName,
        toolAliases,
        mcpIdentity,
      )) !== 'disabled'
    );
  }

  /**
   * Whether a tool is excluded by the legacy `coreTools` allowlist
   * (`--core-tools` / `tools.core`). Unlike `settings.tools.eager` — which
   * demotes unlisted tools to `deferred` — the legacy coreTools knob keeps
   * its documented hard-disable semantic: an unlisted core tool is not
   * registered at all.
   *
   * 日本語
   * 旧形式の `coreTools` 許可リスト（`--core-tools` または `tools.core`）で除外されるツールかどうか。`settings.tools.eager` は一覧にないツールを `deferred` にするが、旧形式の coreTools は文書どおり厳格に無効化し、一覧にないコアツールは登録しない。
   */
  isToolDisabledByCoreToolsAllowList(toolName: string): boolean {
    const canonicalName = resolveToolName(toolName);
    return (
      this.isCoreTool(canonicalName) &&
      this.coreToolsAllowList !== null &&
      this.coreToolsAllowList.size > 0 &&
      !this.coreToolsAllowList.has(canonicalName)
    );
  }

  /**
   * Built-in/system tools that are exempt from the `settings.tools.eager`
   * allowlist — always `registered` (subject to deny rules). See
   * {@link getToolRegistrationStatus} for the per-family rationale.
   *
   * 日本語
   * `settings.tools.eager` の許可リストの対象外である、組み込みまたはシステム用のツール。拒否ルールに当たらなければ常に `registered`。種類ごとの根拠は {@link getToolRegistrationStatus} を参照。
   */
  private isExemptFromEagerAllowList(canonicalName: string): boolean {
    return (
      canonicalName === ToolNames.STRUCTURED_OUTPUT ||
      PermissionManager.PLAN_LIFECYCLE_TOOLS.has(canonicalName) ||
      canonicalName === ToolNames.TASK_STOP ||
      canonicalName === ToolNames.TOOL_CALL ||
      canonicalName === ToolNames.TOOL_SEARCH ||
      canonicalName.startsWith('mcp__') ||
      canonicalName.startsWith('computer_use__')
    );
  }

  /**
   * Determine how a tool participates in the registry for this session.
   *
   * While the `settings.tools.eager` allowlist is active (see
   * `isEagerToolAllowListActive`), a built-in tool not named in it is
   * `deferred`, NOT `disabled`: it stays registered — listed in `/tools`,
   * discoverable and callable through the ToolSearch + ToolCall bridge — but its schema is kept out
   * of the eager model request, which is the #9827 guarantee. Call-time
   * approval for such a tool falls back to the normal permission
   * evaluation (ask / approval-mode), so nothing loses capability
   * silently (#10075).
   *
   * Permission rules are NOT consulted here. `permissions.allow` is pure
   * auto-approval: it never demotes, hides, or removes a tool, which is
   * the #10075 decoupling. Restricting the eager tool surface is the job
   * of the dedicated `tools.eager` key.
   *
   * Exempt from the allowlist (always `registered` unless denied):
   * - MCP tools (`mcp__*`): dynamically discovered and filtered via the
   *   per-server `includeTools` / `excludeTools` and `tools.disabled`
   *   knobs instead — same bypass the legacy coreTools allowlist had.
   * - `structured_output`: the synthetic terminal contract for
   *   `--json-schema` runs; removing it leaves such runs with no way to
   *   finish (deny rules still apply to it).
   * - Plan-mode lifecycle tools (`exit_plan_mode` / `enter_plan_mode` /
   *   `ask_user_question`): the plan-mode system reminder tells the model
   *   to call `exit_plan_mode` to present a plan, so their schemas must
   *   reach the model for the sanctioned plan flow to complete (#9827).
   * - `task_stop`: registered tools advertise it to the model —
   *   `run_shell_command`'s schema says to use `task_stop` to stop a
   *   background command (and not to use broad process-name kills), and
   *   the background-promotion result instructs `task_stop({ task_id })`
   *   verbatim. It is `shouldDefer=true` (task-stop.ts), the exact
   *   property the computer_use__* exemption below cites: deferred
   *   schemas never enter the eager model request, so gating it buys
   *   nothing for the schema-shrink goal and only strips the sanctioned
   *   stop flow while the tool that advertises it stays listed (#9827).
   * - Computer Use tools (`computer_use__*`): the generated cua-driver
   *   surface (35 tools, `computerUseEnabled` defaults to true) has no
   *   alias entry, meta-category, or wildcard rule form — the wire names
   *   churn on every cua-driver version bump (see tool-names.ts), so no
   *   concise allow rule can keep the family listed. Every member is
   *   `shouldDefer=true`, so the schemas never enter the eager model
   *   request anyway: gating them buys nothing for the schema-shrink
   *   goal and only strips capability, including ToolSearch
   *   discoverability. The legacy `tools.core` gate never dropped them
   *   either (non-core tools bypassed it) (#9827).
   * - `tool_search` and `tool_call`: the deferred-tool discovery and
   *   invocation surfaces. When either bridge is absent from the registry,
   *   client.ts
   *   (`resolveDeferredToolsForReminder`) eagerly force-reveals EVERY
   *   registered deferred tool — all `mcp__*` tools and the deferred
   *   `computer_use__*` family — into the eager model request, and
   *   `preloadDeferredToolsWithinBudget` early-returns without it, so
   *   gating either bridge under a narrow allowlist inverts the
   *   schema-shrink goal into maximal schema bloat for exactly the
   *   deferred families the exemptions above preserve for ToolSearch
   *   discoverability. The bridge tools are never `shouldDefer`, so their
   *   own schema cost is unchanged by keeping them listed. ToolSearch and
   *   ToolCall together make the deferred-not-disabled semantic usable
   *   (#10075).
   *
   * `disabled` is reserved for the hard gates: a whole-tool deny rule
   * (deny always wins over eager-allowlist membership), or the legacy
   * `coreTools` allowlist, whose documented semantic is hard exclusion
   * and which — unlike `tools.eager` — predates the deferred demotion and
   * is set deliberately (#9827).
   *
   * 日本語
   * このセッションのレジストリでツールをどう扱うか決める。
   * `settings.tools.eager` の許可リストが有効（`isEagerToolAllowListActive` を参照）で、組み込みツールが一覧にない場合は、無効化せず `deferred` にする。登録は残り、`/tools` に表示され、ToolSearch と ToolCall のブリッジから検出と呼び出しができる。#9827 の保証どおり、スキーマだけを最初のモデルリクエストから除く。呼び出し時は通常の承認判定（確認、承認モード）に戻るので、通知なしで機能を失わない（#10075）。
   * `permissions.allow` を参照する処理ではない。これは純粋な自動承認で、遅延、非表示、削除には使わない。#10075 で役割を分け、最初に公開するツールの制限には専用の `tools.eager` を使う。
   * 次のツールは許可リストの対象外で、拒否されていなければ常に `registered`。
   * - MCP ツール（`mcp__*`）は動的に検出し、サーバー別の `includeTools`、`excludeTools` や `tools.disabled` で絞る。旧形式の coreTools でも許可リストを通さなかった。
   * - `structured_output` は `--json-schema` の実行を終える仮想ツール。除外すると完了できない。拒否ルールは適用する。
   * - プランモードの `exit_plan_mode`、`enter_plan_mode`、`ask_user_question`。システム通知はモデルに `exit_plan_mode` でプランを提示するよう指示するため、決められたプラン手順を完了するにはこれらのスキーマが必要（#9827）。
   * - `task_stop` は登録済みツールから案内される。`run_shell_command` のスキーマは、バックグラウンドコマンドを止める際にプロセス名で広く停止せず、`task_stop` を使うよう伝える。コマンドをバックグラウンドへ移した結果も `task_stop({ task_id })` をそのまま案内する。task-stop.ts では `shouldDefer=true` で、下の Computer Use と同様にスキーマは最初のリクエストに含まれない。ここで制限してもスキーマは減らず、案内するツールを残したまま、認められた停止手順だけを失う（#9827）。
   * - Computer Use ツール（`computer_use__*`）。自動生成された cua-driver のツール群（35個、`computerUseEnabled` の既定値は true）には、別名、上位分類、ワイルドカードルールがない。通信上の名前は cua-driver のバージョン更新ごとに変わる（tool-names.ts を参照）ので、すべてを残せる簡潔な許可ルールはない。全ツールが `shouldDefer=true` で初回リクエストにスキーマを含めないため、制限してもスキーマは減らず、ToolSearch での検出を含む機能だけを失う。旧形式の `tools.core` でもコア以外のツールは対象外だった（#9827）。
   * - `tool_search` と `tool_call` は遅延ツールの検出と呼び出しの窓口。どちらかがなければ、client.ts の `resolveDeferredToolsForReminder` は、すべての `mcp__*` や遅延する `computer_use__*` を含む登録済みの全遅延ツールを最初のリクエストに強制公開する。`preloadDeferredToolsWithinBudget` も早期リターンする。狭い許可リストでブリッジを外すと、ToolSearch で検出できるよう例外にしたこれらのツールのスキーマがすべて入り、スキーマを減らす目的と逆になる。ブリッジ自体は `shouldDefer` にならないため、残してもそれ自身のスキーマの負担は変わらない。ToolSearch と ToolCall が揃うことで、無効化せず遅延する仕様を使える（#10075）。
   * `disabled` は厳格な制限に限る。ツール全体の拒否ルールは常に即時許可リストより優先する。旧形式の `coreTools` 許可リストも文書どおり未掲載のツールを除外する。`tools.eager` と異なり、遅延への切り替えを導入する前からあり、利用者が意図的に設定する（#9827）。
   */
  async getToolRegistrationStatus(
    toolName: string,
    toolAliases?: readonly string[],
    mcpIdentity?: { serverName: string; serverToolName: string },
  ): Promise<ToolRegistrationStatus> {
    const canonicalName = resolveToolName(toolName);

    // Deny rules win over everything: a whole-tool deny removes the tool
    // from the session regardless of eager-allowlist membership.
    // evaluate({ toolName }) without a command will only match rules that
    // have no specifier, which is the correct registry-level check.
    // `toolAliases` carries the tool's advertised permissionAliases so a
    // deny written in a legacy MCP spelling still matches; without them the
    // registered name alone cannot recover an unsafe raw prefix (#10199).
    //
    // 日本語
    // 拒否ルールが最優先。ツール全体の拒否は、即時読み込みの許可リストにあっても
    // セッションからツールを除く。
    // コマンドなしの evaluate({ toolName }) は指定子のないルールにだけ一致し、
    // レジストリ単位の判定として正しい。
    // `toolAliases` が、ツールが宣言した permissionAliases を保持する。
    // 旧表記の MCP 名で書かれた拒否ルールにも一致する。
    // 別名がなければ、登録名だけから安全でない未加工の接頭辞は復元できない（#10199）。
    const decision = await this.evaluate({
      toolName: canonicalName,
      toolAliases,
      mcpIdentity,
    });
    if (decision === 'deny') {
      return 'disabled';
    }

    // The legacy coreTools allowlist keeps its hard-disable semantic.
    //
    // 日本語
    // 旧形式の coreTools 許可リストは、対象外を完全に無効化する挙動を保つ。
    if (this.isToolDisabledByCoreToolsAllowList(canonicalName)) {
      return 'disabled';
    }

    if (
      this.eagerToolAllowList &&
      !this.isExemptFromEagerAllowList(canonicalName) &&
      !this.eagerToolAllowList.some((eagerName) =>
        toolMatchesRuleToolName(eagerName, canonicalName),
      )
    ) {
      return 'deferred';
    }

    // Review can enable workflow mid-session. Defer its Code Mode description
    // to keep the cached declaration stable unless an eager list was supplied.
    //
    // 日本語
    // レビュー中にワークフローを有効にできる。即時読み込みの一覧を設定しない限り、
    // Code Mode の説明を遅延し、キャッシュした宣言を変えない。
    if (
      canonicalName === ToolNames.WORKFLOW &&
      this.config.getToolMode?.() === ToolMode.CodeModeOnly &&
      this.eagerToolAllowList === null
    ) {
      return 'deferred';
    }

    return 'registered';
  }

  /**
   * Whether the `settings.tools.eager` allowlist is active for this session.
   * See the `eagerToolAllowList` field for the activation contract
   * (snapshot at `initialize()`, restart-scoped).
   *
   * 日本語
   * このセッションで `settings.tools.eager` の許可リストが有効かどうか。適用条件は `eagerToolAllowList` フィールドを参照。`initialize()` で一度取得し、再起動まで有効。
   */
  isEagerToolAllowListActive(): boolean {
    return this.eagerToolAllowList !== null;
  }

  /**
   * Find the first deny rule that matches the given context.
   * Returns the raw rule string if found, or undefined if no deny rule matches.
   *
   * Useful for providing user-visible feedback about which rule caused a denial.
   *
   * 日本語
   * 指定された文脈に一致する最初の拒否ルールを探す。見つかれば未加工のルール文字列を、なければ undefined を返す。どのルールで拒否されたかをユーザーに伝える際に使う。
   */
  findMatchingDenyRule(ctx: PermissionCheckContext): string | undefined {
    ctx = this.normalizePermissionContext(ctx);
    const {
      toolName,
      toolAliases,
      mcpIdentity,
      command,
      cwd,
      filePath,
      domain,
      specifier,
      toolParams,
    } = ctx;

    const pathCtx: PathMatchContext | undefined =
      this.config.getProjectRoot && this.config.getCwd
        ? {
            projectRoot: this.config.getProjectRoot(),
            cwd: cwd ?? this.config.getCwd(),
          }
        : undefined;

    const denyRules = [...this.sessionRules.deny, ...this.persistentRules.deny];

    // ── Cross-command virtual-op pass (shell tools only) ─────────────────
    // Mirrors evaluate(): a shell command can be denied by a Read/Edit/Write/
    // WebFetch rule matching an operation extracted from the command, even
    // though the deny rule's toolName (e.g. `read_file`) never matches the
    // shell tool name. Without this pass the citation silently drops.
    //
    // 日本語
    // 複合コマンド全体の仮想操作を判定する。シェルツールだけが対象。
    // evaluate() と同様。Read、Edit、Write、WebFetch のルールが
    // コマンドから抽出した操作に一致すれば、シェルコマンドを拒否する場合がある。
    // 拒否ルールの toolName（`read_file` など）がシェルツール名と一致しなくても同じ。
    // この処理を省くと、そのルールを理由として表示できない。
    if (SHELL_TOOL_NAMES.has(toolName) && command !== undefined) {
      const cwdForOps = pathCtx?.cwd ?? process.cwd();
      const ops = extractShellOperationsAcrossCommand(command, cwdForOps);
      for (const op of ops) {
        const opMatchArgs = [
          op.virtualTool,
          undefined,
          op.filePath,
          op.domain,
          pathCtx,
          undefined,
        ] as const;
        for (const rule of denyRules) {
          if (
            matchesRule(rule, ...opMatchArgs, undefined, undefined, 'canonical')
          ) {
            return rule.raw;
          }
        }
      }
    }

    // ── Compound-command pass ────────────────────────────────────────────
    // Mirrors evaluate(): each segment is evaluated independently, so a deny
    // rule matching any segment is the deciding rule. Recurse per segment so
    // nested compounds and per-segment virtual ops are covered.
    //
    // 日本語
    // 複合コマンドの評価。
    // evaluate() と同様に区間を独立して評価するため、どの区間でも拒否ルールに一致すれば、
    // そのルールが結果を決める。区間ごとに再帰し、
    // 入れ子の複合コマンドと、各区間の仮想操作を確認する。
    if (SHELL_TOOL_NAMES.has(toolName) && command !== undefined) {
      const subCommands = splitCommandForRules(command, toolName);
      if (subCommands.length > 1) {
        for (const subCmd of subCommands) {
          const rule = this.findMatchingDenyRule({ ...ctx, command: subCmd });
          if (rule) {
            return rule;
          }
        }
      }
    }

    // ── Single-context match ─────────────────────────────────────────────
    //
    // 日本語
    // 単一の呼び出しの文脈との照合。
    const matchArgs = [
      toolName,
      command,
      filePath,
      domain,
      pathCtx,
      specifier,
      toolParams,
      toolAliases,
    ] as const;

    for (const rule of denyRules) {
      if (matchesRule(rule, ...matchArgs, 'canonical', mcpIdentity, true)) {
        return rule.raw;
      }
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Shell command helper
  // ---------------------------------------------------------------------------
  //
  // 日本語
  // シェルコマンドの補助処理。

  /**
   * Determine the permission decision for a specific shell command string.
   *
   * This hardcodes `toolName: 'run_shell_command'`, so the Bash comment fast
   * path in `splitCommandForRules` applies to whatever string a caller passes,
   * not only to text the shell will literally execute. Three production
   * callers pass something other than the original command:
   * `checkCommandPermissions` (utils/shell-utils.ts) and
   * `ShellTool.getConfirmationDetails` (tools/shell.ts) pass
   * `splitCommands()` fragments, while
   * `packages/cli/src/services/prompt-processors/shellProcessor.ts` passes a
   * whole un-split `!{...}` injection.
   *
   * The one-physical-line guard in `splitCommandForRules` is load-bearing, not
   * unreachable, and must stay: `splitCommands` splits `\n`/`\r\n` only outside
   * quotes, backticks and substitutions, so a fragment can still contain one —
   * `splitCommands("git status # don't\nrm -rf /tmp/x")` returns a single
   * fragment. `checkCommandPermissions` additionally normalizes with
   * `trim().replace(/\s+/g, ' ')`, which folds a lone `\r`, `\v`, `\f`, NBSP or
   * U+2028 into a space — so on that path the `\r` disjunct is not what keeps
   * the result sound; its pre-split and `detectCommandSubstitution`'s hard
   * denial are (see #12089). A future caller that passes a reconstruction
   * which was NOT split that way — the `monitor` failure mode documented on
   * `splitCommandForRules` — would inherit the comment fast path with no
   * guard. Gate such a caller on the invocation instead of routing another
   * reconstruction through here.
   *
   *
   * 日本語
   * 指定されたシェルコマンド文字列について権限を判定する。
   * `toolName: 'run_shell_command'` に固定しているため、`splitCommandForRules` の Bash コメント向け高速経路は、実際にシェルが実行する文字列に限らず、呼び出し元が渡した文字列に適用される。本番では三つの呼び出し元が元のコマンド以外を渡す。utils/shell-utils.ts の `checkCommandPermissions` と tools/shell.ts の `ShellTool.getConfirmationDetails` は `splitCommands()` の断片を、packages/cli/src/services/prompt-processors/shellProcessor.ts は分割前の `!{...}` の挿入全体を渡す。
   * `splitCommandForRules` の物理的に一行かどうかの判定は、実際に到達する必要な処理なので残す。`splitCommands` は引用符、バッククォート、置換の外にある LF または CRLF でだけ分割し、断片に改行が残る場合がある。`checkCommandPermissions` ではさらに前後をトリムし、連続する空白類を一個の空白にまとめる。単独の CR、垂直タブ、フォームフィード、NBSP、U+2028 も置き換える。その経路の安全性を保つのは CR の条件ではなく、事前の分割と `detectCommandSubstitution` の強制拒否である（#12089）。将来、そのような分割をせず再構築した文字列を渡すと、`splitCommandForRules` に記載した `monitor` の問題と同じく、保護なしでコメントの高速経路を使うことになる。そのような呼び出し元は、この処理に別の再構築文字列を渡さず、実際の呼び出し内容で判定する。
   * @param command - The shell command to evaluate.
   *
   * 評価するシェルコマンド。
   * @returns The PermissionDecision for this command.
   *
   * このコマンドの PermissionDecision。
   */
  async isCommandAllowed(
    command: string,
    cwd?: string,
  ): Promise<PermissionDecision> {
    return this.evaluate({
      toolName: 'run_shell_command',
      command,
      cwd,
    });
  }

  // ---------------------------------------------------------------------------
  // Relevance check
  // ---------------------------------------------------------------------------
  //
  // 日本語
  // 関連するルールの確認。

  /**
   * Check whether any rule (allow, ask, or deny) in the current rule set
   * matches the given invocation context.
   *
   * This allows the scheduler to skip the full `evaluate()` call when no
   * rules are relevant, preserving the tool's `getDefaultPermission()` result
   * as-is.
   *
   * "Relevant" means at least one rule's toolName matches AND, if the rule
   * has a specifier, it also matches the context's command/filePath/domain.
   *
   * Examples for Shell executing `git clone xxx`:
   *   - "Bash"               → matches (tool-level rule, no specifier)
   *   - "Bash(git *)"        → matches (git sub-command wildcard)
   *   - "Bash(git clone *)"  → matches (exact sub-command wildcard)
   *   - "Bash(git add *)"    → no match (different sub-command)
   *   - "Edit"               → no match (different tool)
   *
   *
   * 日本語
   * 現在の許可、確認、拒否ルールのうち、指定された呼び出しの文脈に一致するものがあるか確かめる。
   * 関連ルールがなければ、スケジューラーは `evaluate()` 全体を省き、ツールの `getDefaultPermission()` の結果をそのまま使える。
   * 関連ルールとは、toolName が一致し、指定子がある場合はコマンド、ファイルパス、ドメインにも一致するルールを指す。`git clone xxx` をシェルで実行する例では、ツール全体の Bash、git のサブコマンドに一致する Bash(git *)、git clone に一致する Bash(git clone *) は該当する。サブコマンドが異なる Bash(git add *) や、別ツールの Edit は該当しない。
   * @param ctx - Permission check context.
   *
   * 権限確認の文脈。
   * @returns true if at least one rule matches.
   *
   * 一つ以上のルールが一致した場合は true。
   */
  hasRelevantRules(ctx: PermissionCheckContext): boolean {
    ctx = this.normalizePermissionContext(ctx);
    const { toolName, mcpIdentity, command, cwd } = ctx;

    const pathCtx: PathMatchContext | undefined =
      this.config.getProjectRoot && this.config.getCwd
        ? {
            projectRoot: this.config.getProjectRoot(),
            cwd: cwd ?? this.config.getCwd(),
          }
        : undefined;

    const allowRules = [
      ...this.activeSessionAllowRules(),
      ...this.persistentRules.allow,
    ];
    const restrictiveRules = [
      ...this.sessionRules.ask,
      ...this.persistentRules.ask,
      ...this.sessionRules.deny,
      ...this.persistentRules.deny,
    ];

    // ── Cross-command virtual-op pass (shell tools only) ─────────────────
    // Run before the splitCompound recursion so cd tracking and recursive
    // wrapper unwrapping see the FULL original command. Required so
    // rules like `Write(.qwen/settings.json)` are recognised as relevant
    // for `cd .qwen && bash -lc 'echo > settings.json'`.
    //
    // 日本語
    // 複合コマンド全体の仮想操作を判定する。シェルツールだけが対象。
    // splitCompound の再帰処理より先に実行し、cd の追跡と
    // ラッパーの再帰的な展開が元のコマンド全体を参照できるようにする。
    // これにより、`Write(.qwen/settings.json)` のようなルールが、
    // ディレクトリを移動した後のシェル内の書き込みにも関係すると分かる。
    if (SHELL_TOOL_NAMES.has(toolName) && command !== undefined) {
      const cwdForOps = pathCtx?.cwd ?? process.cwd();
      const ops = extractShellOperationsAcrossCommand(command, cwdForOps);
      if (
        ops.some((op) => {
          if (
            op.cwdUnknown &&
            op.pathMayDependOnCwd &&
            this.hasDenyOrAskRuleForTool(op.virtualTool)
          ) {
            return true;
          }

          const matches = this.createRuleMatcher(
            {
              toolName: op.virtualTool,
              filePath: op.filePath,
              domain: op.domain,
            },
            pathCtx,
          );
          return (
            restrictiveRules.some((rule) => matches(rule, true)) ||
            allowRules.some((rule) => matches(rule))
          );
        })
      ) {
        return true;
      }
    }

    if (SHELL_TOOL_NAMES.has(ctx.toolName) && command !== undefined) {
      const subCommands = splitCommandForRules(command, toolName);
      if (subCommands.length > 1) {
        return subCommands.some((subCmd) =>
          this.hasRelevantRules({ ...ctx, command: subCmd }),
        );
      }
    }

    const matches = this.createRuleMatcher(ctx, pathCtx);
    return (
      restrictiveRules.some((rule) => matches(rule, true)) ||
      allowRules.some(
        (rule) =>
          matches(rule) &&
          !this.isMcpAllowAmbiguous(rule.toolName, mcpIdentity),
      )
    );
  }

  /**
   * Returns true when the invocation is matched by an explicit `ask` rule.
   *
   * This is intentionally narrower than `evaluate(ctx) === 'ask'`. Shell
   * commands can resolve to `ask` simply because they are non-read-only and no
   * explicit allow/deny rule matched. That fallback should still allow users to
   * create new allow rules, so callers must only hide "Always allow" when a
   * real ask rule matched.
   *
   * 日本語
   * 呼び出しが明示的な `ask` ルールに一致すると true を返す。
   * 意図的に `evaluate(ctx) === 'ask'` より範囲を狭める。シェルコマンドは、読み取り専用ではなく明示的な許可や拒否にも一致しないという理由だけでも `ask` になる。その既定の動作では、ユーザーが新しい許可ルールを作成できる必要があるため、「常に許可」を隠すのは実際の確認ルールに一致した場合だけ。
   */
  hasMatchingAskRule(ctx: PermissionCheckContext): boolean {
    ctx = this.normalizePermissionContext(ctx);
    const { toolName, command, cwd } = ctx;

    const pathCtx: PathMatchContext | undefined =
      this.config.getProjectRoot && this.config.getCwd
        ? {
            projectRoot: this.config.getProjectRoot(),
            cwd: cwd ?? this.config.getCwd(),
          }
        : undefined;

    const askRules = [...this.sessionRules.ask, ...this.persistentRules.ask];

    // ── Cross-command virtual-op pass (shell tools only) ─────────────────
    // See `hasRelevantRules` for the rationale; same cd-tracking and
    // wrapper-unwrapping requirement applies to ask rules.
    //
    // 日本語
    // 複合コマンド全体の仮想操作を判定する。シェルツールだけが対象。
    // 理由は `hasRelevantRules` を参照。確認ルールでも、cd の追跡と
    // ラッパーの展開が同じように必要。
    if (SHELL_TOOL_NAMES.has(toolName) && command !== undefined) {
      const cwdForOps = pathCtx?.cwd ?? process.cwd();
      const ops = extractShellOperationsAcrossCommand(command, cwdForOps);
      if (
        ops.some((op) => {
          if (
            op.cwdUnknown &&
            op.pathMayDependOnCwd &&
            this.hasAskRuleForTool(op.virtualTool)
          ) {
            return true;
          }

          const matches = this.createRuleMatcher(
            {
              toolName: op.virtualTool,
              filePath: op.filePath,
              domain: op.domain,
            },
            pathCtx,
          );
          return askRules.some((rule) => matches(rule, true));
        })
      ) {
        return true;
      }
    }

    if (SHELL_TOOL_NAMES.has(ctx.toolName) && command !== undefined) {
      const subCommands = splitCommandForRules(command, toolName);
      if (subCommands.length > 1) {
        return subCommands.some((subCmd) =>
          this.hasMatchingAskRule({ ...ctx, command: subCmd }),
        );
      }
    }

    const matches = this.createRuleMatcher(ctx, pathCtx);
    return askRules.some((rule) => matches(rule, true));
  }

  private hasAskRuleForTool(toolName: string): boolean {
    return [...this.sessionRules.ask, ...this.persistentRules.ask].some(
      (rule) =>
        !rule.invalid && toolMatchesRuleToolName(rule.toolName, toolName),
    );
  }

  // ---------------------------------------------------------------------------
  // Session rule management
  // ---------------------------------------------------------------------------
  //
  // 日本語
  // セッションルールの管理。

  /**
   * The session allow rules in force right now: every rule the user granted,
   * plus the repository-granted (`trustGated`) ones only while the folder is
   * trusted. Trust is re-read on every call — `Config.isExplicitlyTrustedFolder()` is
   * live under an IDE connection — so a revocation mid-session suspends a
   * project skill's grants at the next decision, and a later grant of trust
   * restores them, the second side of the gate `applySideEffects` enforces
   * on the way in.
   *
   * 日本語
   * 現在有効なセッションの許可ルール。ユーザーが付与したすべてのルールと、フォルダーを信頼している間だけ有効な、リポジトリが付与したルール（`trustGated`）を含む。IDE と接続していると `Config.isExplicitlyTrustedFolder()` が最新の状態を返すため、呼び出しごとに読み直す。セッション途中で信頼を取り消した場合は次の判定からプロジェクトスキルの許可を停止し、信頼を付与し直せば復元する。`applySideEffects` が登録時に行う判定と対になる。
   */
  private activeSessionAllowRules(): PermissionRule[] {
    const trusted = this.config.isExplicitlyTrustedFolder?.() ?? false;
    return trusted
      ? this.sessionRules.allow
      : this.sessionRules.allow.filter((rule) => !rule.trustGated);
  }

  /**
   * Add a session-level allow rule (in-memory, cleared when the session ends).
   * Used when the user clicks "Always allow for this session".
   *
   * Purely an auto-approval grant: allow rules never affect registration, so
   * this can neither reveal nor hide a tool (#10075).
   *
   *
   * 日本語
   * セッション単位の許可ルールを追加する。メモリ内に保存し、セッション終了時に消去する。ユーザーが「このセッションでは常に許可」を選んだときに使う。
   * 自動承認だけを付与する。許可ルールは登録に影響しないため、ツールの公開や非表示は行わない（#10075）。
   * @param raw - The raw rule string, e.g. "Bash(git status)".
   *
   * "Bash(git status)" など、未加工のルール文字列。
   * @param options - `trustGated`: the grant came from repository-controlled
   *   configuration (a project skill's `allowedTools`) and applies only
   *   while the folder is trusted — see `PermissionRule.trustGated`.
   *
   * `trustGated` はリポジトリ側の設定（プロジェクトスキルの `allowedTools`）が許可を付与したことを示す。フォルダーが信頼済みの間だけ有効。`PermissionRule.trustGated` を参照。
   */
  addSessionAllowRule(raw: string, options?: { trustGated?: boolean }): void {
    if (raw && raw.trim()) {
      const rule = parseRule(raw);
      if (options?.trustGated) rule.trustGated = true;
      if (rule.invalid) {
        debugLogger.warn(
          `Ignoring malformed allow rule (unbalanced parentheses): ${rule.raw}`,
        );
        warnDroppedPermissionRule(rule.raw, 'allow');
        return;
      }
      // AUTO mode invariant: while dangerous allow rules are stripped,
      // any newly added allow rule that is itself dangerous must be
      // stashed alongside the strip rather than made active. Without
      // this, a user clicking "Always allow" on a fallback prompt for
      // a Bash invocation could persist `Bash` or `Bash(python *)` and
      // every subsequent AUTO call would bypass the classifier. See
      // dangerousRules.ts for the classifier-bypass criteria.
      //
      // 日本語
      // AUTO モードで危険な許可ルールを除いている間は、
      // 新たに追加した許可ルールがそれ自体危険な場合も、
      // 有効にせず、一緒に保留する。
      // これがなければ、Bash の呼び出しが手動確認に切り替わった際に「常に許可」を選ぶと、
      // `Bash` や `Bash(python *)` が残り、
      // 以降の AUTO の呼び出しがすべて分類器を通らなくなる。
      // 分類器を迂回できるルールの判定は dangerousRules.ts を参照。
      if (this.strippedAllowRules && isDangerousAllowRule(rule)) {
        // Deduplicate on raw string — matches the persistent-stash branch
        // in addPersistentRule. A repeated "Always allow" choice for the
        // same rule must not pile copies into the session stash.
        //
        // 日本語
        // addPersistentRule の永続ルールの保留分岐と同様に、未加工の文字列で重複を除く。
        // 同じルールで「常に許可」を繰り返し選んでも、
        // セッション用の保留一覧にコピーを増やさない。
        const exists = this.strippedAllowRules.session.some(
          (r) => r.raw === rule.raw,
        );
        if (!exists) {
          this.strippedAllowRules.session.push(rule);
        }
        debugLogger.info(
          `Stashed newly added dangerous allow rule while in AUTO mode: ${rule.raw}`,
        );
        return;
      }
      // Deduplicate on raw string — mirrors addPersistentRule and the
      // dangerous-stash branch above. Reload cycles (e.g. /unskill +
      // re-invoke) re-run applySkillAllowedTools; without this guard the
      // skill's allowedTools list would accumulate on every cycle.
      // The kept entry's trust gating takes the WIDER of the two grants: a
      // user grant of the same raw outranks a repo grant, so an ungated
      // arrival clears the flag on the kept entry — otherwise the user's
      // grant would inherit the repo grant's suspension when folder trust
      // is revoked. A gated re-arrival (a skill reload) stays an
      // idempotent skip and never re-gates a rule the user holds.
      //
      // 日本語
      // addPersistentRule と上の危険なルールの保留分岐と同じく、未加工の文字列で重複を除く。
      // /unskill の後に呼び直すなどの再読み込みで、
      // applySkillAllowedTools が再実行される。
      // この判定がなければ、スキルの allowedTools が再読み込みのたびに増える。
      // 残す項目の信頼条件は、二つの許可のうち範囲が広い方に合わせる。
      // 同じ未加工ルールでは、ユーザーの許可がリポジトリの許可より優先する。
      // 信頼条件のない許可が届いたら、保持する項目のフラグを解除する。
      // そうしないとフォルダーの信頼を取り消した際に、
      // リポジトリ由来の許可と一緒にユーザーの許可まで停止する。
      // 信頼条件付きの許可がスキルの再読み込みで再度届いても、既存のユーザーの許可に条件は付け直さない。
      const existing = this.sessionRules.allow.find((r) => r.raw === rule.raw);
      if (existing) {
        if (!options?.trustGated) existing.trustGated = false;
        return;
      }
      this.sessionRules.allow.push(rule);
    }
  }

  /**
   * Add a session-level deny rule (in-memory, cleared when the session ends).
   *
   * 日本語
   * セッション単位の拒否ルールを追加する。メモリ内に保持し、セッション終了時に消去する。
   */
  addSessionDenyRule(raw: string): void {
    if (raw && raw.trim()) {
      const rule = parseRule(raw);
      if (rule.invalid) {
        debugLogger.warn(
          `Ignoring malformed deny rule (unbalanced parentheses): ${rule.raw}`,
        );
        warnDroppedPermissionRule(rule.raw, 'deny');
        return;
      }
      this.sessionRules.deny.push(rule);
    }
  }

  /**
   * Add a session-level ask rule (in-memory, cleared when the session ends).
   *
   * 日本語
   * セッション単位の確認ルールを追加する。メモリ内に保持し、セッション終了時に消去する。
   */
  addSessionAskRule(raw: string): void {
    if (raw && raw.trim()) {
      const rule = parseRule(raw);
      if (rule.invalid) {
        debugLogger.warn(
          `Ignoring malformed ask rule (unbalanced parentheses): ${rule.raw}`,
        );
        warnDroppedPermissionRule(rule.raw, 'ask');
        return;
      }
      this.sessionRules.ask.push(rule);
    }
  }

  // ---------------------------------------------------------------------------
  // Persistent rule management
  // ---------------------------------------------------------------------------
  //
  // 日本語
  // 永続ルールの管理。

  /**
   * Add a single persistent rule to the specified type.
   * This modifies the in-memory rule set; the caller is responsible for
   * persisting the change to disk (e.g. by writing to settings.json).
   *
   *
   * 日本語
   * 指定された種類の永続ルールを一件追加する。ここで変更するのはメモリ内のルール集合。settings.json への書き込みなど、ディスクへの永続化は呼び出し元が行う。
   * @param raw - The raw rule string, e.g. "Bash(git *)"
   *
   * "Bash(git *)" など、未加工のルール文字列。
   * @param type - 'allow' | 'ask' | 'deny'
   *
   * 'allow'、'ask'、'deny' のいずれか。
   * @returns The parsed rule that was added.
   *
   * 解析して追加したルール。
   */
  addPersistentRule(raw: string, type: RuleType): PermissionRule {
    const rule = parseRule(raw);
    if (rule.invalid) {
      debugLogger.warn(
        `Ignoring malformed ${type} rule (unbalanced parentheses): ${rule.raw}`,
      );
      warnDroppedPermissionRule(rule.raw, type);
      return rule;
    }
    // AUTO mode invariant: see addSessionAllowRule above. A dangerous
    // allow rule persisted while in AUTO must not become active until
    // the user exits AUTO — otherwise an "Always allow" choice on a
    // fallback prompt would bypass the classifier from that point on.
    // The settings.json write is still performed by the caller (this
    // method only manages the in-memory ruleset), so the rule reaches
    // disk and will activate normally on the next non-AUTO start.
    //
    // 日本語
    // AUTO モードの規則は上の addSessionAllowRule を参照。AUTO 中に
    // 保存した危険な許可ルールは、ユーザーが AUTO を終了するまで有効化しない。
    // そうしないと、手動確認で「常に許可」を選んだ時点から
    // 分類器による判定を経なくなる。
    // このメソッドはメモリ内のルールだけを管理するので、
    // settings.json には引き続き呼び出し元が書き込む。
    // ディスクに保存したルールは、次に AUTO 以外で起動したとき通常どおり有効になる。
    if (
      type === 'allow' &&
      this.strippedAllowRules &&
      isDangerousAllowRule(rule)
    ) {
      const exists = this.strippedAllowRules.persistent.some(
        (r) => r.raw === rule.raw,
      );
      if (!exists) {
        this.strippedAllowRules.persistent.push(rule);
      }
      debugLogger.info(
        `Stashed newly added dangerous persistent allow rule while in AUTO mode: ${rule.raw}`,
      );
      return rule;
    }
    // Deduplicate: skip if a rule with the same raw string already exists
    //
    // 日本語
    // 重複を除く。同じ未加工の文字列を持つルールがあれば追加しない。
    const exists = this.persistentRules[type].some((r) => r.raw === rule.raw);
    if (!exists) {
      this.persistentRules[type].push(rule);
    }
    return rule;
  }

  /**
   * Remove a persistent rule matching the given raw string from the
   * specified type.  Removes the first match only.
   *
   *
   * 日本語
   * 指定した種別の永続ルールから、指定の未加工文字列に一致するものを取り除く。最初の一致だけを削除する。
   * @returns true if a rule was removed, false if no matching rule was found.
   *
   * 削除したら true、一致するルールがなければ false。
   */
  removePersistentRule(raw: string, type: RuleType): boolean {
    const rules = this.persistentRules[type];
    const idx = rules.findIndex((r) => r.raw === raw);
    if (idx !== -1) {
      rules.splice(idx, 1);
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Default mode
  // ---------------------------------------------------------------------------
  //
  // 日本語
  // 既定のモード。

  /**
   * Return the current default approval mode from config.
   * This is used by the UI layer when `evaluate()` returns 'default' to
   * determine the actual behavior (ask vs allow).
   *
   * 日本語
   * 現在の既定の承認モードを設定から取得する。`evaluate()` が 'default' を返したときに、実際に確認または許可のどちらになるかを UI 層が判断するために使う。
   */
  getDefaultMode(): string {
    return this.config.getApprovalMode?.() ?? 'default';
  }

  /**
   * Update the persistent deny rules (called after migrating settings).
   * Replaces the persistent deny rule set entirely.
   *
   * 日本語
   * 永続化した拒否ルールを更新する。設定の移行後に呼び、永続的な拒否ルールの集合全体を置き換える。
   */
  updatePersistentRules(ruleSet: Partial<PermissionRuleSet>): void {
    if (ruleSet.allow !== undefined) {
      this.persistentRules.allow = ruleSet.allow;
    }
    if (ruleSet.ask !== undefined) {
      this.persistentRules.ask = ruleSet.ask;
    }
    if (ruleSet.deny !== undefined) {
      this.persistentRules.deny = ruleSet.deny;
    }
  }

  // ---------------------------------------------------------------------------
  // Listing rules (for /permissions UI)
  // ---------------------------------------------------------------------------
  //
  // 日本語
  // /permissions の画面に出すルール一覧。

  /**
   * Return all active rules with their types and scopes, suitable for
   * display in the /permissions dialog.
   *
   * 日本語
   * 有効な全ルールを、種別とスコープと共に返す。/permissions ダイアログでの表示に使う。
   */
  listRules(): RuleWithSource[] {
    const result: RuleWithSource[] = [];

    const addRules = (
      rules: PermissionRule[],
      type: RuleType,
      scope: RuleScope,
    ) => {
      for (const rule of rules) {
        if (!rule.invalid) {
          result.push({ rule, type, scope });
        }
      }
    };

    addRules(this.sessionRules.deny, 'deny', 'session');
    addRules(this.persistentRules.deny, 'deny', 'user');
    addRules(this.sessionRules.ask, 'ask', 'session');
    addRules(this.persistentRules.ask, 'ask', 'user');
    addRules(this.activeSessionAllowRules(), 'allow', 'session');
    addRules(this.persistentRules.allow, 'allow', 'user');

    return result;
  }

  /**
   * Return a summary of active allow rules (raw strings), including
   * both session and persistent rules.  Used for telemetry.
   *
   * 日本語
   * セッションと永続のルールを含め、有効な許可ルールの未加工文字列の概要を返す。テレメトリーに使う。
   */
  getAllowRawStrings(): string[] {
    return [
      ...this.sessionRules.allow.map((r) => r.raw),
      ...this.persistentRules.allow.map((r) => r.raw),
    ];
  }

  // ---------------------------------------------------------------------------
  // AUTO mode dangerous-rule stash
  // ---------------------------------------------------------------------------
  //
  // 日本語
  // AUTO モードで危険なルールを一時保留する処理。

  /**
   * Remove any allow rules whose breadth would defeat the AUTO classifier
   * (see {@link findDangerousAllowRules}) and stash them for restore.
   * Idempotent — calling twice while in AUTO is a no-op. Deny rules are
   * never stripped; users intend deny rules as hard blocks regardless of
   * mode.
   *
   * 日本語
   * 範囲が広すぎて AUTO の分類器を迂回する許可ルールを取り除き、復元用に保留する。{@link findDangerousAllowRules} を参照。AUTO 中に二度呼んでも結果は変わらない。拒否ルールはどのモードでも確実な拒否を意図しているため、取り除かない。
   */
  stripDangerousRulesForAutoMode(): {
    persistent: PermissionRule[];
    session: PermissionRule[];
  } {
    if (this.strippedAllowRules) {
      return this.strippedAllowRules;
    }

    const persistentDangerous = findDangerousAllowRules(
      this.persistentRules.allow,
    );
    const sessionDangerous = findDangerousAllowRules(this.sessionRules.allow);

    if (persistentDangerous.length === 0 && sessionDangerous.length === 0) {
      this.strippedAllowRules = { persistent: [], session: [] };
      return this.strippedAllowRules;
    }

    const persistentDangerousSet = new Set(persistentDangerous);
    const sessionDangerousSet = new Set(sessionDangerous);

    this.persistentRules.allow = this.persistentRules.allow.filter(
      (r) => !persistentDangerousSet.has(r),
    );
    this.sessionRules.allow = this.sessionRules.allow.filter(
      (r) => !sessionDangerousSet.has(r),
    );

    this.strippedAllowRules = {
      persistent: persistentDangerous,
      session: sessionDangerous,
    };
    return this.strippedAllowRules;
  }

  /**
   * Reverse of {@link stripDangerousRulesForAutoMode}: re-attach previously
   * stripped allow rules to their original scope. Idempotent when not
   * currently in AUTO.
   *
   * 日本語
   * {@link stripDangerousRulesForAutoMode} の逆操作。取り除いた許可ルールを元のスコープへ戻す。AUTO モードでなければ、何度呼んでも状態は変わらない。
   */
  restoreDangerousRules(): void {
    if (!this.strippedAllowRules) return;
    if (this.strippedAllowRules.persistent.length > 0) {
      this.persistentRules.allow = [
        ...this.persistentRules.allow,
        ...this.strippedAllowRules.persistent,
      ];
    }
    if (this.strippedAllowRules.session.length > 0) {
      this.sessionRules.allow = [
        ...this.sessionRules.allow,
        ...this.strippedAllowRules.session,
      ];
    }
    this.strippedAllowRules = undefined;
  }

  /**
   * Drop every session allow rule, including any stashed by AUTO mode.
   * Called when the process swaps sessions: `PermissionManager` outlives the
   * swap, so a skill's `allowedTools` granted for one session would otherwise
   * keep auto-approving in the next.
   *
   * 日本語
   * AUTO モードで保留したものも含め、セッションの許可ルールをすべて消す。プロセスが別のセッションへ切り替わるときに呼ぶ。`PermissionManager` は切り替え後も残るため、消去しなければ元のセッションでスキルが付与した `allowedTools` が次のセッションでも自動承認を続けてしまう。
   */
  clearSessionAllowRules(): void {
    this.sessionRules.allow = [];
    if (this.strippedAllowRules) {
      this.strippedAllowRules.session = [];
    }
  }

  /**
   * Return a snapshot of currently-stashed dangerous allow rules.
   * Used by the UI to surface a "the following rules are disabled in AUTO
   * mode" notice. Returns `undefined` when not currently in AUTO.
   *
   * 日本語
   * 現在保留している危険な許可ルールのスナップショットを返す。AUTO モードで無効になるルールの通知を UI に出すために使う。AUTO モードでなければ `undefined`。
   */
  getStrippedDangerousRules():
    | {
        persistent: readonly PermissionRule[];
        session: readonly PermissionRule[];
      }
    | undefined {
    return this.strippedAllowRules;
  }
}
