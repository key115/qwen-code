/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Read-only shell command validation.
 *
 * Classifies known read-oriented commands for automatic permission and
 * concurrency decisions; it is not a sandbox. Fail closed: ambiguity,
 * redirections, substitutions and unsafe contexts fall through to the normal
 * permission pipeline. Command specs live in `shellReadOnlyCommandConfigs.ts`;
 * flag parsing in `shellCommandValidation.ts`.
 *
 * 日本語
 * シェルコマンドの読み取り専用（read-only）判定。
 *
 * 既知の「読み取り中心のコマンド」を分類し、自動許可（承認ダイアログを出さない）や並列実行可否の判断に使う。
 * サンドボックスではない点に注意。フェイルクローズ（fail closed）方針で、曖昧なもの・リダイレクト・
 * コマンド置換・安全でない文脈はすべて「読み取り専用ではない」とし、通常の権限判定パイプラインに回す。
 * コマンドごとの仕様は `shellReadOnlyCommandConfigs.ts`、フラグ解析は `shellCommandValidation.ts` にある。
 */

// 【補足】このファイルの役割:
// 公開関数 checkReadOnlyShellCommand() が入口。主な呼び出し元:
//   - shellPermissions.ts（権限判定パイプライン内で、読み取り専用なら自動許可）
//   - tools/shell.ts（読み取り専用コマンドを他ツールと並列実行してよいかの判断）
//   - tools/shell-file-state.ts（ファイル変更監視が不要かの判断）
//   - tools/tool-checkers/fork-restrictions.ts（フォークしたサブエージェントの制限判定）
// 判定は「全部の関門を通過したら read-only」という減点方式。1 つでも怪しければ readonly: false を返す。
// ここで false になっても即拒否ではなく、ユーザー確認など通常の流れに戻るだけ。

import {
  analyzeShellCommand,
  type ShellCommandAnalysis,
} from './shellCommandAnalysis.js';
import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';
import { isDangerousShellCommand } from './dangerousCommandDetection.js';
import { matchDangerousCommand } from './dangerousCommandList.js';
import { isSingleCommandReadOnly } from './shellCommandValidation.js';

export const ENV_DISABLE_READONLY_SHELL_AUTO_ALLOW = `${BRAND_FIXED_ENV_PREFIX}DISABLE_READONLY_SHELL_AUTO_ALLOW`;
import { walkUnquoted } from './shellStringAnalysis.js';
import { isSpecialDeviceTarget } from '../../utils/specialDevicePaths.js';
import { stripSpecialDeviceRedirections } from '../../utils/shell-utils.js';
import { parse, type ParseEntry } from 'shell-quote';
import {
  collectShellExecutions,
  locateHead,
} from './shellExecutionAnalysis.js';
import {
  gitReadOnlyContextReason,
  type ShellReadOnlyContext,
} from './gitReadOnlySafety.js';

// 【補足】Pick<T, K> は「型 T から K のプロパティだけを抜き出した型」を作る TypeScript の組み込み型。
// 呼び出し側が既に解析済みの結果（ShellCommandAnalysis の一部）を渡して再解析を省けるようにするため。
type ScanResult = Pick<
  ShellCommandAnalysis,
  'topLevelSegments' | 'features' | 'blocksBroadAllow'
>;

// 【補足】インタープリターごとの「引数の文字列をコードとして評価・実行する」フラグ。
// 例: `python3 -c "import os; os.remove('x')"` は python3 自体が読み取り専用でも任意コードを実行できるため、
// これらのフラグが付いていたら読み取り専用とは認めない。Record<K, V> は Java の Map<K, V> に近い型（実体はただのオブジェクト）。
const EVALUATION_FLAGS: Record<string, readonly string[]> = {
  bash: ['-c'],
  sh: ['-c'],
  zsh: ['-c'],
  python: ['-c'],
  python3: ['-c'],
  perl: ['-e'],
  ruby: ['-e'],
  node: ['-e', '--eval'],
};

/** Check executable interpreter and argument-forwarding commands, not messages or file contents. */
// 実行されるインタープリターや引数転送コマンドを調べる（メッセージ文字列やファイル内容は対象外）。
// 【補足】collectShellExecutions() は、コマンド置換・入れ子スクリプトまで含めて「実際に実行されるコマンド」の
// トークン列を列挙する（shellExecutionAnalysis.ts）。次のいずれかなら true（= 読み取り専用ではない）:
//   1. `xargs` / `tee` が実行される（xargs は任意コマンドを起動、tee はファイルに書き込む）
//   2. インタープリターが評価フラグ（-c / -e 等）付きで実行される
//   3. curl/wget と sh/bash が両方現れる（`curl URL | sh` 型の「ダウンロードして実行」）
// locateHead() は sudo 等のラッパーを剥がして本体コマンド名と引数を得る関数。
function hasNonReadOnlyExecution(
  command: string,
  analysis: ShellCommandAnalysis,
): boolean {
  const executions = collectShellExecutions(command, analysis);
  const names: string[] = [];
  for (const { tokens } of executions) {
    if (tokens[0] === 'xargs' || tokens[0] === 'tee') return true;
    const head = locateHead(tokens);
    if (!head) continue;
    names.push(head.name);
    if (EVALUATION_FLAGS[head.name]?.some((flag) => head.args.includes(flag)))
      return true;
  }
  return (
    names.some((name) => name === 'curl' || name === 'wget') &&
    names.some((name) => name === 'sh' || name === 'bash')
  );
}

// ============================================================================
// Types
// （型定義）
// ============================================================================

/**
 * Result of read-only validation for a shell command.
 *
 * 日本語
 * シェルコマンドの読み取り専用判定の結果。
 * 【補足】readonly の値で形が変わる判別ユニオン型。true のときだけ segments（検証済みのトップレベル区間）を持つ。
 * reason は判定理由で、デバッグやユーザーへの説明に使われる。
 */
export type ShellReadOnlyDecision =
  | { readonly: true; reason: string; segments: string[] }
  | { readonly: false; reason: string };

// ============================================================================
// Shell structure safety checks
// （シェル構造の安全性チェック）
// ============================================================================

/**
 * Checks if a command string has any output redirections (>, >>, 2>, etc.)
 * that write to a real file. Returns true if real redirections are detected.
 * Skips fd-duplication (2>&1) and special device targets (2>/dev/null).
 *
 * 日本語
 * コマンド文字列に、実ファイルへ書き込む出力リダイレクト（>, >>, 2> など）があるか調べる。あれば true。
 * ファイルディスクリプタの複製（2>&1）や特殊デバイス宛て（2>/dev/null）は無害なので除外する。
 * 【補足】walkUnquoted() を使うので、引用符内の `>`（例: `echo "a > b"`）は対象外。
 * `cat x > out.txt` は cat 自体が読み取り専用でもファイルを書き換えるため、読み取り専用とは言えない。
 */
function hasOutputRedirection(command: string): boolean {
  return walkUnquoted(command, (ch, i, _inDouble) => {
    if (ch === '>') {
      // Safe: N>&M fd-duplication (e.g., 2>&1)
      // 安全: N>&M 形式のファイルディスクリプタ複製（例: 2>&1）
      if (i > 0 && /\d/.test(command[i - 1])) {
        if (i + 1 < command.length && command[i + 1] === '&') {
          return false;
        }
      }
      // Safe: >&N (stdout fd dup)
      // 安全: >&N（標準出力のディスクリプタ複製）
      if (
        i + 1 < command.length &&
        command[i + 1] === '&' &&
        i + 2 < command.length &&
        /\d/.test(command[i + 2])
      ) {
        return false;
      }
      // Extract the redirect target token after > or >>.
      // > または >> の後ろにあるリダイレクト先のトークンを取り出す。
      let targetStart = i + 1;
      if (command[targetStart] === '>') targetStart++; // >> case （>> の場合）
      // Skip spaces between operator and target.
      // 演算子とリダイレクト先の間の空白を読み飛ばす。
      while (targetStart < command.length && command[targetStart] === ' ') {
        targetStart++;
      }
      // Extract the target word (until space, |, &, ;, newline, or end).
      // リダイレクト先の単語を取り出す（空白・|・&・;・改行・末尾のいずれかまで）。
      let targetEnd = targetStart;
      while (
        targetEnd < command.length &&
        !/\s|[|;&]/.test(command[targetEnd])
      ) {
        targetEnd++;
      }
      const target = command.slice(targetStart, targetEnd);
      // Safe: redirect to a special device (e.g. /dev/null, NUL).
      // 安全: 特殊デバイスへのリダイレクト（例: /dev/null、Windows の NUL）。
      if (isSpecialDeviceTarget(target)) {
        return false;
      }
      return true; // real redirection to a file （実ファイルへのリダイレクト）
    }
    return false;
  });
}

// ============================================================================
// Public API
// （公開する API）
// ============================================================================

/**
 * Checks whether a shell command is provably read-only.
 *
 * This is the main entry point for the read-only validation module.
 * It validates the entire command (including compound commands) and returns
 * a decision indicating whether the command can be auto-allowed.
 *
 *
 * 日本語
 * シェルコマンドが「読み取り専用であると証明できるか」を調べる。
 *
 * 読み取り専用判定モジュールの主な入口。複合コマンド（`a && b`、`a | b` 等）を含めてコマンド全体を検証し、
 * 自動許可できるかどうかを示す判定結果を返す。
 *
 * 【補足】判定の流れ（どこかで引っかかれば即 readonly: false）:
 *   1. 環境変数で機能が無効化されていないか / 空コマンドでないか
 *   2. 構文解析が不完全でないか（analysisIncomplete）
 *   3. コマンドを正規化（`2>&1` や `2>/dev/null` を除去）
 *   4. 任意コード実行（hasNonReadOnlyExecution）や危険パターン（isDangerousShellCommand）がないか
 *   5. コマンド置換・サブシェル・バックグラウンド実行・出力リダイレクトがないか
 *   6. git を含む場合: cd との組み合わせ禁止、作業ディレクトリのリポジトリが安全か（gitReadOnlyContextReason）
 *   7. トップレベルの各区間（segment）が危険コマンドでなく、isSingleCommandReadOnly() を満たすか
 * 例: `ls -la && git status 2>&1` → 正規化で `2>&1` を除去 → `ls -la` と `git status` を個別に検証 → 両方 OK なら readonly: true。
 *
 * @param command The shell command string to validate （検証するシェルコマンド文字列）
 * @param precomputedScan Optional pre-computed scan result from the caller.
 *   It is reused only when normalization leaves the command unchanged.
 *   （呼び出し側が事前に計算した解析結果。省略可。正規化でコマンドが変わらなかった場合だけ再利用する）
 * @returns A decision indicating whether the command is read-only （読み取り専用かどうかを示す判定結果）
 * 【補足】context は git コマンドの安全確認に使う作業ディレクトリ（cwd）情報。省略時は git の文脈チェックを行わない。
 */
export function checkReadOnlyShellCommand(
  command: string,
  precomputedScan?: ScanResult,
  context?: ShellReadOnlyContext,
): ShellReadOnlyDecision {
  // Early exit: check rollback env var
  // 早期リターン: 機能を無効化（ロールバック）する環境変数を確認する
  // 【補足】<ブランド接頭辞>DISABLE_READONLY_SHELL_AUTO_ALLOW=1 で、読み取り専用コマンドの自動許可を全面的に止められる。
  // 判定に不具合があった場合の緊急回避用のスイッチ。
  if (process.env[ENV_DISABLE_READONLY_SHELL_AUTO_ALLOW] === '1') {
    return {
      readonly: false,
      reason: 'Read-only auto-allow disabled by env var',
    };
  }

  // Empty command is not read-only
  // 空のコマンドは読み取り専用とみなさない
  if (!command.trim()) {
    return { readonly: false, reason: 'Empty command' };
  }

  // Strip safe stderr-to-stdout redirections before analysis.
  // These are semantically safe (just routing stderr) but confuse the shell
  // scanner which interprets `&` in `2>&1` as a background operator.
  // 解析前に、安全な「標準エラーを標準出力へ」のリダイレクトを取り除く。
  // これらは意味的には安全（stderr の行き先を変えるだけ）だが、シェルスキャナーが `2>&1` の `&` を
  // バックグラウンド実行演算子と誤解してしまうため。
  // 【補足】`'original' in precomputedScan` は、渡された解析結果が完全な ShellCommandAnalysis か
  // （Pick した一部だけではないか）を実行時に確かめる型の絞り込み。完全ならそれを再利用、そうでなければ解析し直す。
  // normalizedCommand は構文解析済みのソース（コメント等を除去済み）を起点にし、
  // 末尾または `|` `;` `&` の直前にある `N>&M` を削除する。
  const originalCommand = command.trim();
  const originalAnalysis =
    precomputedScan && 'original' in precomputedScan
      ? (precomputedScan as ShellCommandAnalysis)
      : analyzeShellCommand(command);
  if (originalAnalysis.analysisIncomplete)
    return {
      readonly: false,
      reason: 'Shell syntax could not be fully analyzed',
    };
  let normalizedCommand = originalAnalysis.syntax?.source ?? originalCommand;
  const hadFdRedirect = /\s+\d+>&\d+/.test(normalizedCommand);
  if (hadFdRedirect) {
    normalizedCommand = normalizedCommand
      .replace(/\s+\d+>&\d+\s*$/g, '')
      .trim();
    normalizedCommand = normalizedCommand.replace(
      /\s+\d+>&\d+(?=\s*[|;&])/g,
      '',
    );
  }

  // Strip redirections to special devices (e.g. 2>/dev/null, > NUL).
  // These don't write to the real filesystem and should not affect
  // read-only classification.
  // 特殊デバイスへのリダイレクト（例: 2>/dev/null、> NUL）を取り除く。
  // これらは実際のファイルシステムに書き込まないため、読み取り専用の判定に影響させない。
  normalizedCommand = stripSpecialDeviceRedirections(normalizedCommand);

  if (!normalizedCommand) {
    return { readonly: false, reason: 'Empty command after normalization' };
  }

  // Check dangerous command list
  // 危険コマンドの一覧と照合する
  // 【補足】ここでは正規化前の元の command を渡している点に注意（正規化で危険な部分が隠れないようにするため）。
  if (hasNonReadOnlyExecution(command, originalAnalysis)) {
    return {
      readonly: false,
      reason:
        'Command contains an execution that cannot be auto-allowed as read-only',
    };
  }
  if (isDangerousShellCommand({ command }, originalAnalysis)) {
    return { readonly: false, reason: 'Command matches dangerous pattern' };
  }

  // A scan is tied to the exact command text it analyzed. Reuse the caller's
  // scan only when normalization did not alter that text; otherwise rescan the
  // normalized command so segment validation cannot see stripped redirects.
  // 解析結果は、解析した正確なコマンド文字列と結び付いている。呼び出し側の解析結果は、正規化で文字列が
  // 変わらなかったときだけ再利用する。変わった場合は正規化後のコマンドを解析し直し、区間検証が
  // 除去済みのリダイレクトを見ないようにする。
  const commandWasNormalized = normalizedCommand !== originalCommand;
  const analysis =
    !commandWasNormalized && precomputedScan
      ? precomputedScan
      : analyzeShellCommand(normalizedCommand);

  // Reject commands with nested execution boundaries
  // ($(), backticks, process substitution, subshell)
  // 入れ子の実行境界を含むコマンドは拒否する
  // （$()、バッククォート、プロセス置換、サブシェル）
  // 【補足】`ls $(rm -rf x)` のように、外側が読み取り専用でも内側で何でも実行できるため。
  // 正規化前・後の両方の解析結果で確認している。
  if (
    originalAnalysis.features.hasNestedExecution ||
    analysis.features.hasNestedExecution
  ) {
    return {
      readonly: false,
      reason:
        'Command contains nested execution (command substitution, subshell, etc.)',
    };
  }

  // A read-only command still changes process/lifecycle semantics when it is
  // detached into the background. Keep auto-allow limited to invocations that
  // complete within the tool execution boundary.
  // 読み取り専用コマンドでも、バックグラウンドに切り離すとプロセスのライフサイクルの意味が変わる。
  // 自動許可は、ツールの実行範囲内で完了する呼び出しに限定する。
  if (analysis.features.hasBackgroundExecution) {
    return {
      readonly: false,
      reason: 'Command contains background execution',
    };
  }

  // Check for output redirections in the full command
  // コマンド全体に出力リダイレクトがないか確認する
  if (hasOutputRedirection(normalizedCommand)) {
    return { readonly: false, reason: 'Command contains output redirection' };
  }

  // Split into top-level segments and validate each one
  // トップレベルの区間（`&&` `||` `;` `|` で区切られた各コマンド）に分割し、それぞれを検証する
  const segments = analysis.topLevelSegments;

  // Parse command heads rather than matching "git" in arguments or filenames.
  // 引数やファイル名に含まれる "git" に反応しないよう、各区間の先頭語（コマンド名）を解析して判定する。
  // 【補足】`cd dir && git status` のような組み合わせは、cd 先の（未検証の）リポジトリの設定
  // （例: core.fsmonitor 等の任意コマンドを実行しうる設定）で git が動くため自動許可しない。
  // git 単独の場合も、context（cwd）のリポジトリが信頼できるかを gitReadOnlyContextReason() で確認する。
  let heads: Array<ParseEntry | undefined>;
  try {
    heads = segments.map((segment) => parse(segment)[0]);
  } catch {
    return { readonly: false, reason: 'Command could not be parsed' };
  }
  if (heads.includes('git')) {
    if (heads.includes('cd')) {
      return {
        readonly: false,
        reason: 'Compound cd and Git commands require permission checks',
      };
    }
    const reason = context && gitReadOnlyContextReason(context);
    if (reason) return { readonly: false, reason };
  }

  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;

    // Check the base command against the dangerous command set
    // 区間の基本コマンド（先頭語）を危険コマンド集合と照合する
    const firstWord = trimmed.split(/\s+/)[0]?.toLowerCase() ?? '';
    if (matchDangerousCommand(firstWord)) {
      return {
        readonly: false,
        reason: `Segment contains dangerous command: ${firstWord}`,
      };
    }

    // Validate each subcommand via the mature command validation module
    // 各サブコマンドを、実績のあるコマンド検証モジュール（shellCommandValidation.ts）で検証する
    // 【補足】isSingleCommandReadOnly() は shellReadOnlyCommandConfigs.ts のコマンド別仕様
    // （許可されたフラグ等）に照らして、単一コマンドが読み取り専用かを判定する。
    if (!isSingleCommandReadOnly(trimmed)) {
      return {
        readonly: false,
        reason: `Segment is not provably read-only: ${trimmed.slice(0, 60)}`,
      };
    }
  }

  return {
    readonly: true,
    reason: 'All segments validated as read-only',
    segments,
  };
}
