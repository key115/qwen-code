/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission analysis uses the Bash syntax tree to separate executable code
 * from data before scanning execution boundaries. Comments and heredoc data
 * do not produce executable segments; expansions in the body are checked separately.
 * A conservative scan remains available without the parser, but unanalyzed
 * heredocs cannot qualify for automatic read-only approval.
 *
 * 日本語
 * 権限判定のための解析では、まず Bash の構文木（syntax tree）を使って「実行されるコード」と
 * 「単なるデータ」を切り分け、そのうえで実行境界（execution boundary）をスキャンする。
 * コメントやヒアドキュメント（heredoc）の本文データは実行セグメントを生まない。ただし本文中の
 * 展開（`$(...)` など）は別途チェックする。
 * パーサー（tree-sitter）が使えない場合でも保守的なスキャンは可能だが、解析できなかった
 * ヒアドキュメントを含むコマンドは、読み取り専用としての自動承認の対象にはならない。
 */

// 【補足】このファイルの役割:
// シェルツールに渡されたコマンド文字列を解析し、権限判定（allow / ask / deny ルールとの照合、
// 読み取り専用判定）で使う情報（ShellCommandAnalysis）を組み立てる。
// - 主な呼び出し元: shellPermissions.ts（ルール照合の本体）、
//   permissions/agent-tool-constraints.ts、permissions/permission-modes/auto/auto-review-policy.ts。
// - 2 段構え: (1) shellSyntax.ts の readShellSyntax() で tree-sitter による構文解析（使えなければ null）、
//   (2) scanExecutableShape() による 1 文字ずつの保守的スキャン（パーサーなしでも必ず動く最低ライン）。
// - 「Bash(git status:*)」のような前方一致 / ワイルドカードの allow ルールが、
//   `git status && rm -rf /` のような複合コマンド全体にマッチしてしまわないようにするのが主目的
//   （blocksBroadAllow フラグ）。

import { splitCommands } from '../../utils/shell-utils.js';
import {
  readShellSyntax,
  removeShellContinuations,
  type ShellSyntax,
} from './shellSyntax.js';

// ============================================================================
// Types
// （型定義）
// ============================================================================

/**
 * Diagnostic features detected by the scanner.
 * （スキャナーが検出した、コマンドの構造上の特徴。診断・判定に使う）
 */
export interface ShellCommandFeatures {
  /** Top-level separator found: &&, ||, ;, \n, &, |, |& （トップレベルに区切り演算子がある） */
  hasTopLevelSeparator: boolean;
  /** A standalone top-level `&` background operator was found. （トップレベルに単独の `&`＝バックグラウンド実行がある） */
  hasBackgroundExecution: boolean;
  /** Pipeline operator | or |& at top level （トップレベルにパイプ | または |& がある） */
  hasPipeline: boolean;
  /** $() command substitution outside single quotes （シングルクォート外に $() コマンド置換がある） */
  hasCommandSubstitution: boolean;
  /** Backtick command substitution outside single quotes （シングルクォート外にバッククォートのコマンド置換がある） */
  hasBacktickSubstitution: boolean;
  /** Process substitution <() or >() outside single quotes （シングルクォート外にプロセス置換 <() / >() がある） */
  hasProcessSubstitution: boolean;
  /** Bare top-level subshell (...) outside single quotes （トップレベルに素のサブシェル (...) がある） */
  hasSubshellExecution: boolean;
  /** Nested execution boundary: $(), backticks, process substitution, or subshell （上記いずれかの入れ子の実行境界がある。派生フラグ） */
  hasNestedExecution: boolean;
  /**
   * Dynamic syntax that blocks broad allow but is not fully parsed into
   * executable segments. Currently triggered by:
   * - Process substitution (<(), >())
   * - Eval-like builtins as first token of a segment
   *
   * 日本語
   * 広い allow（前方一致・ワイルドカード）を阻止するが、実行セグメントへ完全には分解できない
   * 動的構文があることを示す。現在は次の場合に立つ:
   * - プロセス置換（<(), >()）
   * - セグメント先頭が eval 系 builtin
   */
  hasUnknownDynamicSyntax: boolean;
  /** First token of any segment is an eval-like builtin （いずれかのセグメントの先頭が eval 系 builtin） */
  hasEvalLikeBuiltin: boolean;
}

/**
 * Result of analyzing a shell command for permission decisions.
 * （権限判定のためにシェルコマンドを解析した結果）
 *
 * 【補足】syntax は tree-sitter の解析結果（使えなかった場合は undefined）。
 * analysisIncomplete が true の場合、ヒアドキュメントや行継続などを解析しきれていないため、
 * 呼び出し側（shellPermissions.ts など）は自動承認を避け、ユーザー確認に回す。
 */
export interface ShellCommandAnalysis {
  syntax?: ShellSyntax;
  analysisIncomplete?: boolean;
  /** The original command string （元のコマンド文字列） */
  original: string;

  /**
   * True when prefix/wildcard allow must not match the full original command.
   * Exact full-command rules may still match.
   *
   * 日本語
   * true のとき、前方一致 / ワイルドカードの allow ルールを元のコマンド全体に当ててはならない。
   * コマンド全体と完全一致するルールは引き続きマッチしてよい。
   */
  blocksBroadAllow: boolean;

  /**
   * Top-level executable segments split by shell control operators.
   * Used for per-subcommand allow checks.
   *
   * Nested structures ($(), backticks, parenthesized subshells) are kept
   * intact — their contents are NOT extracted as separate segments.
   *
   * 日本語
   * シェルの制御演算子（&&, ||, ;, | など）で分割したトップレベルの実行セグメント。
   * サブコマンドごとの allow チェックに使う。
   *
   * 入れ子構造（$(), バッククォート, 括弧のサブシェル）はそのまま残し、中身を別セグメントとしては
   * 取り出さない。
   */
  topLevelSegments: string[];

  /**
   * All commands that deny/ask should check.
   * Includes top-level segments plus parser-extracted commands (which may
   * include nested command substitution contents when tree-sitter is available).
   *
   * 日本語
   * deny / ask ルールでチェックすべき全コマンド。
   * トップレベルセグメントに加え、パーサーが抽出したコマンド（tree-sitter が使える場合は
   * 入れ子のコマンド置換の中身も含む）を含む。
   * 【補足】allow は「狭く」、deny/ask は「広く」当てるのが安全側の設計。
   */
  executableSegments: string[];

  /**
   * True when tree-sitter contributed additional segments beyond what the
   * synchronous scanner found. When false and the scanner detected nested
   * execution boundaries, deny/ask rules may not cover nested commands.
   *
   * 日本語
   * 同期スキャナーが見つけた以上のセグメントを tree-sitter 側が提供したとき true。
   * これが false で、かつスキャナーが入れ子の実行境界を検出している場合、
   * deny / ask ルールが入れ子のコマンドを網羅できていない可能性がある。
   * 【注意: 実装との差異】実装（analyzeShellCommand）では parserSegments.length > 0 で決まり、
   * パーサーが無い場合も splitCommands() の結果が入るため、「tree-sitter が追加分を出したか」
   * よりも広い条件で true になる。
   */
  hasParserSegments: boolean;

  /** Diagnostic features （構造上の特徴フラグ） */
  features: ShellCommandFeatures;
}

// ============================================================================
// Eval-like builtins
// （eval のようにコマンド文字列を解釈・実行する組み込みコマンド）
// ============================================================================

/**
 * Builtins that evaluate, source, replace, or reinterpret command text.
 * A broad allow rule for these is effectively arbitrary code execution.
 *
 * 日本語
 * コマンド文字列を評価・読み込み（source）・置き換え・再解釈する builtin の一覧。
 * これらに広い allow ルールを与えることは、実質的に任意コード実行を許すことになる。
 * 【補足】例: `Bash(eval:*)` を許可すると `eval "rm -rf ~"` も通ってしまう。
 */
const EVAL_LIKE_BUILTINS = new Set([
  'eval',
  'source',
  '.', // synonym for source （source の別名）
  'exec',
  'trap',
  'enable',
  'hash',
  'alias',
  'command',
  'builtin',
  'coproc',
]);

// ============================================================================
// Scanner
// （スキャナー: 文字単位の構造解析）
// ============================================================================

/**
 * Internal result from the synchronous scanner.
 * （同期スキャナーの内部的な結果）
 */
interface ScanResult {
  blocksBroadAllow: boolean;
  topLevelSegments: string[];
  features: ShellCommandFeatures;
}

/**
 * Synchronous, zero-dependency shell shape scanner.
 *
 * Scans the command character-by-character with quote and nesting tracking
 * to detect execution boundaries. This is the security floor — its results
 * are authoritative even when tree-sitter is unavailable.
 *
 * Design principles:
 * - Single quotes suppress ALL shell expansion (no boundaries inside).
 * - Double quotes suppress operators but NOT command substitution ($(), ``).
 * - Backslash outside single quotes escapes the next character.
 * - Backslash-newline is line continuation, not a separator.
 * - Top-level segments split only on unquoted, unnested operators.
 * - $(), ``, <(), >() are execution boundaries that block broad allow.
 *
 * 日本語
 * 同期的で外部依存のない、シェルコマンドの「形」のスキャナー。
 *
 * クォートと入れ子の状態を追跡しながらコマンドを 1 文字ずつ走査し、実行境界を検出する。
 * これはセキュリティ上の最低ライン（security floor）であり、tree-sitter が使えない場合でも
 * その結果は信頼できる判定根拠になる。
 *
 * 設計方針:
 * - シングルクォートはすべてのシェル展開を抑止する（内部に境界は存在しない）。
 * - ダブルクォートは演算子を無効化するが、コマンド置換（$(), ``）は無効化しない。
 * - シングルクォート外のバックスラッシュは次の 1 文字をエスケープする。
 * - バックスラッシュ + 改行は行継続であり、区切りではない。
 * - トップレベルのセグメントは、クォートされておらず入れ子でもない演算子でのみ分割する。
 * - $(), ``, <(), >() は広い allow を阻止する実行境界である。
 *
 * 【注意: 実装との差異】現在の実装は analyzeShellCommand() に委譲しており、
 * その中で tree-sitter（readShellSyntax）も使うため「zero-dependency」ではない。
 * 上記の文字単位スキャンの実体は下の scanExecutableShape()。
 * 呼び出し元: shellPermissions.ts（非推奨の互換関数やサブコマンドの複合判定）。
 */
export function scanShellShape(command: string): ScanResult {
  return analyzeShellCommand(command);
}

// 【補足】scanShellShape の説明にある文字単位スキャンの本体。
// 状態変数（inSingle / inDouble / inBacktick / parenDepth）を持つ小さな状態機械として動き、
// トップレベルの演算子を見つけるたびに segments へ区切りを追加する。
// 例: `git status && ls | wc -l` → segments = ['git status', 'ls', 'wc -l']、
//     hasTopLevelSeparator / hasPipeline が true、blocksBroadAllow も true になる。
function scanExecutableShape(command: string): ScanResult {
  const features: ShellCommandFeatures = {
    hasTopLevelSeparator: false,
    hasBackgroundExecution: false,
    hasPipeline: false,
    hasCommandSubstitution: false,
    hasBacktickSubstitution: false,
    hasProcessSubstitution: false,
    hasSubshellExecution: false,
    hasNestedExecution: false,
    hasUnknownDynamicSyntax: false,
    hasEvalLikeBuiltin: false,
  };

  let blocksBroadAllow = false;

  // Quote/nesting state
  // クォート / 入れ子の状態
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let parenDepth = 0;

  // Segment collection
  // セグメントの収集（segStart は現在のセグメントの開始位置）
  const segments: string[] = [];
  let segStart = 0;

  const len = command.length;

  for (let i = 0; i < len; i++) {
    const ch = command[i];

    // ── Single quote tracking ──
    // Single quotes suppress everything. No escaping inside single quotes.
    // ── シングルクォートの追跡 ──
    // シングルクォート内ではすべてが無効化される。内部ではエスケープも効かない。
    if (ch === "'" && !inDouble && !inBacktick && parenDepth === 0) {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;

    // ── Backslash escaping (outside single quotes) ──
    // ── バックスラッシュによるエスケープ（シングルクォート外） ──
    if (ch === '\\') {
      if (i + 1 < len) {
        const next = command[i + 1];
        if (next === '\n') {
          // Backslash-newline is line continuation — skip both characters.
          // This is NOT a separator.
          // バックスラッシュ + 改行は行継続なので 2 文字とも読み飛ばす。区切りではない。
          i++; // skip \n （\n を読み飛ばす）
          continue;
        }
        // Any other backslash-X: the next character is escaped and should
        // not trigger boundary detection.
        // それ以外の「\X」: 次の文字はエスケープされているので、境界検出の対象にしない。
        i++; // skip next char （次の文字を読み飛ばす）
        continue;
      }
      // Trailing backslash at end of string — nothing to escape.
      // 文字列末尾のバックスラッシュ。エスケープ対象がないので何もしない。
      continue;
    }

    // ── Double quote tracking ──
    // ── ダブルクォートの追跡 ──
    if (ch === '"' && !inBacktick && parenDepth === 0) {
      inDouble = !inDouble;
      continue;
    }

    // ── Inside double quotes: only $() and `` are execution boundaries ──
    // ── ダブルクォート内: 実行境界になるのは $() と `` だけ ──
    if (inDouble) {
      // $( inside double quotes (unescaped — backslash already handled above)
      // ダブルクォート内の $(（エスケープされていないもの。バックスラッシュは上で処理済み）
      if (ch === '$' && i + 1 < len && command[i + 1] === '(') {
        features.hasCommandSubstitution = true;
        blocksBroadAllow = true;
      }
      // Backtick inside double quotes
      // ダブルクォート内のバッククォート
      if (ch === '`') {
        features.hasBacktickSubstitution = true;
        blocksBroadAllow = true;
      }
      // Operators (|, &, ;, newline) inside double quotes are literal.
      // ダブルクォート内の演算子（|, &, ;, 改行）はただの文字として扱う。
      continue;
    }

    // ── Backtick tracking (outside double quotes) ──
    // ── バッククォートの追跡（ダブルクォート外） ──
    if (ch === '`') {
      inBacktick = !inBacktick;
      if (!inBacktick) {
        // Closing backtick — boundary already set on open.
        // 閉じバッククォート。境界フラグは開いたときに設定済み。
        continue;
      }
      features.hasBacktickSubstitution = true;
      blocksBroadAllow = true;
      continue;
    }
    if (inBacktick) continue;

    // ── Nesting: $( and bare ( ──
    // ── 入れ子: $( と素の ( ──
    // 【補足】parenDepth > 0 の間（括弧の中）はトップレベル演算子の検出を行わない。
    if (ch === '$' && i + 1 < len && command[i + 1] === '(') {
      features.hasCommandSubstitution = true;
      blocksBroadAllow = true;
      parenDepth++;
      i++; // skip '(' （'(' を読み飛ばす）
      continue;
    }
    if (ch === '(' && parenDepth === 0) {
      // Bare ( at top level is a subshell — an execution boundary.
      // トップレベルの素の ( はサブシェルであり、実行境界。
      features.hasSubshellExecution = true;
      blocksBroadAllow = true;
      parenDepth++;
      continue;
    }
    if (ch === '(' && parenDepth > 0) {
      parenDepth++;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth--;
      continue;
    }
    if (parenDepth > 0) continue;

    // ── Top-level operator detection (outside all quoting and nesting) ──
    // ── トップレベル演算子の検出（すべてのクォート・入れ子の外側） ──

    // Process substitution: <( and >(
    // Must be checked BEFORE pipe detection to avoid <( being seen as < then (.
    // プロセス置換: <( と >(
    // <( を「< の後に (」と誤認しないよう、パイプ検出より前にチェックする必要がある。
    if ((ch === '<' || ch === '>') && i + 1 < len && command[i + 1] === '(') {
      features.hasProcessSubstitution = true;
      features.hasUnknownDynamicSyntax = true;
      blocksBroadAllow = true;
      // Enter the nested substitution
      // 入れ子の置換の中に入る
      parenDepth++;
      i++; // skip '(' （'(' を読み飛ばす）
      continue;
    }

    // 【補足】opLen は検出した演算子の文字数（0 なら演算子ではない）。2 文字演算子を先に判定する。
    let opLen = 0;

    if (ch === '&' && i + 1 < len && command[i + 1] === '&') {
      opLen = 2; // &&
    } else if (ch === '|' && i + 1 < len && command[i + 1] === '|') {
      opLen = 2; // ||
    } else if (ch === '|' && i + 1 < len && command[i + 1] === '&') {
      opLen = 2; // |& (bash pipe stderr) （標準エラーもパイプする bash の演算子）
      features.hasPipeline = true;
    } else if (ch === ';' || ch === '\n') {
      opLen = 1;
    } else if (ch === '|') {
      opLen = 1; // pipe （パイプ）
      features.hasPipeline = true;
    } else if (ch === '&') {
      opLen = 1; // background （バックグラウンド実行）
      features.hasBackgroundExecution = true;
    }

    if (opLen > 0) {
      features.hasTopLevelSeparator = true;
      blocksBroadAllow = true;

      const seg = command.slice(segStart, i).trim();
      if (seg) segments.push(seg);
      segStart = i + opLen;
      i += opLen - 1; // loop will i++ （残りの 1 はループの i++ で進む）
    }
  }

  // Trailing segment
  // 最後の演算子以降の残りのセグメント
  const last = command.slice(segStart).trim();
  if (last) segments.push(last);

  // Canonical segment list: scanner segments if any, otherwise the full command.
  // 正規のセグメント一覧: スキャナーが見つけたセグメントがあればそれを、なければコマンド全体を使う。
  const topLevelSegments =
    segments.length > 0 ? segments : [command.trim()].filter(Boolean);

  // ── Eval-like builtin detection ──
  // Check first token of each top-level segment.
  // ── eval 系 builtin の検出 ──
  // 各トップレベルセグメントの先頭トークンを調べる。
  for (const seg of topLevelSegments) {
    const firstToken = extractFirstToken(seg);
    if (firstToken && EVAL_LIKE_BUILTINS.has(firstToken)) {
      features.hasEvalLikeBuiltin = true;
      features.hasUnknownDynamicSyntax = true;
      blocksBroadAllow = true;
      break;
    }
  }

  // Derived: true when any nested execution boundary was detected.
  // 派生フラグ: いずれかの入れ子の実行境界が検出されたら true。
  features.hasNestedExecution =
    features.hasCommandSubstitution ||
    features.hasBacktickSubstitution ||
    features.hasProcessSubstitution ||
    features.hasSubshellExecution;

  return {
    blocksBroadAllow,
    topLevelSegments,
    features,
  };
}

/**
 * Extracts the first whitespace-delimited token from a command segment.
 * Skips leading environment variable assignments (VAR=value).
 * Returns null if the segment is empty or only contains env assignments.
 *
 * 日本語
 * コマンドセグメントから、空白区切りの最初のトークン（コマンド名）を取り出す。
 * 先頭の環境変数代入（VAR=value）は読み飛ばす。
 * セグメントが空、または環境変数代入しかない場合は null を返す。
 * 【補足】`FOO=1 /usr/bin/eval x` のような書き方で eval 検出をすり抜けられないようにするため。
 */
function extractFirstToken(segment: string): string | null {
  const tokens = segment.trim().split(/\s+/);

  for (const token of tokens) {
    // Skip env var assignments: VAR=value, VAR+=value, VAR[0]=value
    // 環境変数代入（VAR=value, VAR+=value, VAR[0]=value）は読み飛ばす
    if (/^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(token)) {
      continue;
    }
    // Strip any leading path: /usr/bin/eval → eval
    // 先頭のパスを取り除く（/usr/bin/eval → eval）
    const basename = token.includes('/') ? token.split('/').pop()! : token;
    return basename || null;
  }

  return null;
}

// ============================================================================
// Analyzer (composition of scanner + parser)
// （アナライザー: スキャナーとパーサーの組み合わせ）
// ============================================================================

/** Collect control flow, executable commands, and redirected scripts for permission and safety checks. （権限・安全性チェックのために、制御構造・実行されるコマンド・リダイレクトで渡されるスクリプトを収集する） */
// 【補足】このモジュールの公開エントリポイント。処理の流れ:
// 1. readShellSyntax() で tree-sitter 解析（失敗時は null）。行継続を除去したソースをスキャナーに渡す。
// 2. ヒアドキュメント内の展開や、シェルに渡される埋め込みスクリプト（例: `bash <<'EOF' ... EOF`）があれば
//    入れ子の実行ありとして広い allow を阻止する。
// 3. 埋め込みスクリプトは最大 3 段まで再帰的に解析し、そのコマンドも executableSegments に加える。
// 4. スキャナーとパーサーのセグメントを結合し、前後の空白を除いて重複排除する。
// depth は再帰の深さ（外部からの呼び出しでは省略して 0）。
export function analyzeShellCommand(
  command: string,
  depth = 0,
): ShellCommandAnalysis {
  const syntax = readShellSyntax(command);
  const scan = scanExecutableShape(
    syntax?.source ?? removeShellContinuations(command),
  );
  if (syntax?.hasHeredocExpansion || syntax?.embeddedScripts.length) {
    scan.features.hasNestedExecution = true;
    scan.blocksBroadAllow = true;
  }

  // A quoted heredoc passed to a shell is still a script whose commands need recursive checks.
  // シェルに渡されるクォート付きヒアドキュメントも、中身はスクリプトなので再帰的にチェックが必要。
  const embedded =
    depth < 3
      ? (syntax?.embeddedScripts ?? []).map((script) =>
          analyzeShellCommand(script, depth + 1),
        )
      : [];
  const parserSegments = [
    ...(syntax?.commands ?? splitCommands(command, 'bash')),
    ...embedded.flatMap((item) => item.executableSegments),
  ];

  // 【補足】パーサーが無く、ヒアドキュメント（<<）を含む場合は、本文データまでセグメント扱いして
  // しまう恐れがあるため、トップレベルセグメントを空にする（＝サブコマンド単位の allow を使わせない）。
  const topLevelSegments =
    !syntax && /<</.test(command) ? [] : scan.topLevelSegments;

  // De-duplicate after trimming: scanner and parser may produce the same
  // segment with minor whitespace differences.
  // 前後の空白を除いてから重複排除する。スキャナーとパーサーが、空白の違いだけの
  // 同じセグメントを出すことがあるため。
  const allSegments = [...topLevelSegments, ...parserSegments]
    .map((s) => s.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const executableSegments: string[] = [];
  for (const seg of allSegments) {
    if (!seen.has(seg)) {
      seen.add(seg);
      executableSegments.push(seg);
    }
  }

  return {
    syntax: syntax ?? undefined,
    // 【補足】解析が不完全とみなす条件: パーサー無しでヒアドキュメント / 行継続がある、
    // 埋め込みスクリプトの解析が不完全、または再帰上限（3 段）に達してなお埋め込みがある。
    analysisIncomplete:
      (!syntax && /<<|\\\n/.test(command)) ||
      embedded.some((item) => item.analysisIncomplete) ||
      (depth >= 3 && !!syntax?.embeddedScripts.length),
    original: command,
    blocksBroadAllow: scan.blocksBroadAllow,
    topLevelSegments,
    executableSegments,
    hasParserSegments: parserSegments.length > 0,
    features: scan.features,
  };
}
