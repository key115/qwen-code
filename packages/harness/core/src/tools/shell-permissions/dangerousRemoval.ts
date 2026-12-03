/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Catastrophic-removal detection for shell commands.
 *
 * The flag-based dangerous-command patterns (`dangerousCommandDetection.ts`)
 * make every `rm -rf` a prompt that allow rules cannot fill, and Yolo waives
 * them all. This module is the narrower, stronger tier: it looks at what an
 * `rm` / `rmdir` would actually remove and objects only when the target is
 * the workspace, the home directory, a system root, a variable that may
 * expand to nothing, or a glob that cannot be resolved statically. Its ask
 * carries `bypassImmune`, which the mode layer, the rule wrappers and the ask
 * handler all honour: Yolo keeps the prompt, rule and hook asks do not replace
 * it, and a channel with nobody to ask denies.
 *
 * The contract is the hit/miss table in
 * `docs/designs/2026-09-14-dangerous-removal-yolo-alignment.md`. Plain
 * `rm -rf ./build` is deliberately not a hit.
 *
 * 日本語
 * シェルコマンドによる壊滅的な削除（catastrophic removal）の検出。
 *
 * フラグに基づく危険コマンドパターン（`dangerousCommandDetection.ts`）は、すべての `rm -rf` を
 * 許可ルールでは承認できない確認プロンプトにするが、Yolo モード（全自動承認）ではそれらがすべて免除される。
 * このモジュールはより範囲が狭く、より強い層である: `rm` / `rmdir` が実際に何を削除するかを見て、
 * 対象がワークスペース、ホームディレクトリ、システムのルート、空に展開されうる変数、静的に解決できない
 * グロブのいずれかである場合にだけ異議を唱える。ここで返す ask（確認要求）には `bypassImmune`（バイパス不可）が付き、
 * モード層・ルールのラッパー・ask ハンドラのすべてがそれを尊重する: Yolo でも確認プロンプトは残り、
 * ルールやフックによる ask がこれを置き換えることはなく、確認できる相手がいないチャネルでは拒否（deny）になる。
 *
 * 仕様（契約）は `docs/designs/2026-09-14-dangerous-removal-yolo-alignment.md` の一致/不一致表である。
 * 単純な `rm -rf ./build` は意図的に一致しない（危険扱いしない）。
 *
 * 【補足】主な呼び出し元: shellPermissions.ts（通常の権限判定）と
 * permissions/permission-modes/auto/auto-review-policy.ts（auto モードの自動承認可否）。
 * 静的解析では、変数や置換を次の私用領域文字（sentinel）に置き換えた上でトークンを受け取る（shellExecutionAnalysis.ts）:
 *   - EMPTY_VAR: 空文字列に展開されうる変数（例: $UNSET）
 *   - POSITIONAL: 位置パラメータ（$1, $@, $*）
 *   - SUBSTITUTION: コマンド置換・プロセス置換（$(...)、`...`、<(...)）
 */

import { realpathSync } from 'node:fs';
import * as nodePath from 'node:path';
import { homedir } from '../../utils/paths.js';
import { expandTilde } from '../../utils/expandTilde.js';
import type { ShellCommandAnalysis } from './shellCommandAnalysis.js';
import type { ToolPermissionResult } from '../tool-checkers/rule-precedence.js';
import {
  collectShellExecutions,
  countSubstitutions,
  locateHead,
  MAX_SUBSTITUTIONS,
  EMPTY_VAR,
  POSITIONAL,
  SUBSTITUTION,
  REMOVAL_COMMANDS,
  DIRECTORY_CHANGERS,
} from './shellExecutionAnalysis.js';

// 【補足】Extract<T, U> はユニオン型 T のうち U に代入可能なものだけを取り出すユーティリティ型。
// ToolPermissionResult（allow / deny / ask などのユニオン）から kind: 'ask' のものだけを型として切り出している。
export type DangerousRemovalAsk = Extract<
  ToolPermissionResult,
  { kind: 'ask' }
>;

export interface DangerousRemovalOptions {
  /** Where the command runs; relative targets resolve here. （コマンドが実行されるディレクトリ。相対パスの削除対象はここを基準に解決する。） */
  executionCwd?: string;
  /** The permission boundary; workspace containment is judged against it. （権限の境界。ワークスペースに含まれるかどうかはこれを基準に判断する。） */
  permissionCwd?: string;
  // 【補足】ユーザーが追加した作業ディレクトリ群。これら（およびその祖先）を消す操作も危険とみなす。
  additionalDirectories: readonly string[];
}

// 【補足】権限判定の結果に付ける識別子。DECISION_POINT はどこで判断されたか（ログ・監査用）、
// KIND は安全チェックの種類（UI 等で区別するため）。
export const DANGEROUS_REMOVAL_DECISION_POINT = 'shell.dangerous_removal.ask';
export const DANGEROUS_REMOVAL_KIND = 'dangerousRemoval';

// ============================================================================
// Entry point
// （外部から呼ばれる入口）
// ============================================================================

/**
 * Objects to a removal whose target cannot be trusted statically, or would be
 * catastrophic. Returns null when every removal in the command is ordinary.
 *
 * 日本語
 * 削除対象が静的に信頼できない、または壊滅的になりうる削除に異議を唱える（ask を返す）。
 * コマンド内のすべての削除が普通のものなら null を返す。
 * 【補足】処理手順:
 *   1. コマンド文字列に rm / rmdir が含まれなければ即 null（高速経路）
 *   2. コマンド置換の数が MAX_SUBSTITUTIONS を超えたら、解析を諦めて確認を要求
 *   3. collectShellExecutions() で実行される全コマンドを列挙し、cd/pushd/popd が含まれるかを記録
 *      （ディレクトリ移動があると相対パスの基準が変わり、静的に解決できなくなるため）
 *   4. rm / rmdir の各実行について judgeRemoval() で削除対象を判定し、最初の ask を返す
 */
export function checkDangerousRemoval(
  command: string,
  analysis: ShellCommandAnalysis,
  opts: DangerousRemovalOptions,
): DangerousRemovalAsk | null {
  if (!/\brm(?:dir)?\b/i.test(command)) {
    return null;
  }

  // Exclude inert quoted heredoc data without losing executable substitutions
  // in unquoted heredocs or shell input. Fall back to the raw scan without syntax.
  // 引用符付きヒアドキュメント（実行されないただのデータ）は数えないが、引用符なしのヒアドキュメントや
  // シェル入力に含まれる実行される置換は取りこぼさない。構文解析結果が無い場合は生の文字列を走査する。
  const substitutionCount = countSubstitutions(
    analysis.syntax?.substitutionSource ?? command,
  );
  if (substitutionCount > MAX_SUBSTITUTIONS) {
    return dangerousRemovalAsk(
      'rm',
      `This command contains ${substitutionCount} command substitutions — too many to analyze for catastrophic removals. This requires explicit approval and cannot be auto-allowed by permission rules.`,
      `— too many command substitutions to analyze (${substitutionCount})`,
    );
  }

  const executions = collectShellExecutions(command, analysis);
  const changesDirectory = executions.some(({ tokens }) => {
    const head = locateHead(tokens);
    return head !== null && DIRECTORY_CHANGERS.has(head.name);
  });
  for (const { tokens } of executions) {
    const head = locateHead(tokens);
    if (!head || !REMOVAL_COMMANDS.has(head.name)) continue;
    const ask = judgeRemoval(head.name, head.args, opts, changesDirectory);
    if (ask) return ask;
  }
  return null;
}

// ============================================================================
// Target judgement
// （削除対象の判定）
// ============================================================================

/**
 * The targets of an `rm` argv: everything after `--`, and otherwise the first
 * non-option token and everything after it. Options after the first target
 * are kept as targets on purpose — losing one is worse than judging `-v`.
 *
 * 日本語
 * `rm` の引数（argv）から削除対象を取り出す: `--` 以降はすべて、それ以外では最初の非オプショントークンと
 * それ以降のすべて。最初の対象より後ろのオプションは意図的に対象として残す —
 * 対象を 1 つ取りこぼすほうが、`-v` を対象として判定してしまうより悪いため。
 * 【補足】例: `rm -rf a -v b` → ['a', '-v', 'b']。`-` 単体はオプションではなく対象として扱う。
 */
function removalTargets(args: readonly string[]): string[] {
  const targets: string[] = [];
  let afterDoubleDash = false;
  let sawTarget = false;
  for (const arg of args) {
    if (afterDoubleDash || sawTarget) {
      targets.push(arg);
    } else if (arg === '--') {
      afterDoubleDash = true;
    } else if (arg === '-' || !arg.startsWith('-')) {
      targets.push(arg);
      sawTarget = true;
    }
  }
  return targets;
}

// 【補足】rmdir の -p / --parents（空になった親ディレクトリも順に削除する）指定があるか。
// 指定があると祖先ディレクトリまで消えうるため、祖先側も判定対象にする。
function hasParentsFlag(args: readonly string[]): boolean {
  return args.some((arg) => arg === '--parents' || /^-[a-zA-Z]*p/.test(arg));
}

// 【補足】1 つの rm / rmdir 実行について、各削除対象を判定する中心ロジック。
// 対象ごとの判定手順:
//   1. 空文字列はスキップ。表示用に sentinel を $VAR / $N / $(...) に置き換えた文字列 displayed を作る
//   2. コマンド置換を含む → 解決不能として ask
//   3. Pass A: 空になりうる変数を空にした場合にファイルシステムのルートを指すなら ask（例: $UNSET/* → /*）
//   4. Pass B: 変数を不透明な非空文字列とみなし、リテラル部分でパスを解決して判定
//      - 展開できない `~user` 形式 → 解決不能
//      - UNC パス（//server/...）→ 別の仕組みで拒否されるのでここでは扱わない
//      - グロブ（末尾の /* や /**）を含む場合、cd を伴う相対グロブ、`..` を含む相対グロブ、
//        `*/` で終わるもの、rmdir -p との組み合わせは解決不能
//      - 重要パス（judgePath の 'critical'）またはワークスペース自身・その祖先（'workspace'）なら ask
//        （シンボリックリンクを解決した実体パスでも判定する）
//      - 複数階層をまたぐグロブ（例: /a/*/b/*）は静的に列挙できないので ask
function judgeRemoval(
  command: string,
  args: readonly string[],
  opts: DangerousRemovalOptions,
  changesDirectory: boolean,
): DangerousRemovalAsk | null {
  const workspaceDirs = [
    ...(opts.permissionCwd ? [opts.permissionCwd] : []),
    ...opts.additionalDirectories,
  ].map((dir) => nodePath.resolve(dir));
  const parents = command === 'rmdir' && hasParentsFlag(args);

  for (const rawTarget of removalTargets(args)) {
    // An explicit empty path is not the working directory; rm does not resolve it as one.
    // 明示的な空パス（rm ''）は作業ディレクトリではない。rm はそれを作業ディレクトリとして解決しない。
    if (rawTarget === '') continue;
    const displayed = rawTarget
      .replaceAll(EMPTY_VAR, '$VAR')
      .replaceAll(POSITIONAL, '$N')
      .replaceAll(SUBSTITUTION, '$(...)');

    if (rawTarget.includes(SUBSTITUTION)) {
      return unresolvable(command, displayed);
    }

    // Pass A: what the shell removes when every possibly-empty variable is
    // empty. Only a root wipe counts — `$UNSET/*` becoming `/*` — so an
    // ordinary `$OUT/build` is not a prompt in anyone's mode.
    // パス A: 空になりうる変数がすべて空だった場合にシェルが削除するもの。対象にするのはルートの全消去だけ
    // — `$UNSET/*` が `/*` になるケース — なので、普通の `$OUT/build` はどのモードでも確認対象にならない。
    if (rawTarget.includes(EMPTY_VAR)) {
      const emptied = rawTarget
        .replaceAll(EMPTY_VAR, '')
        .replaceAll(POSITIONAL, '');
      if (emptied !== '') {
        const stripped = stripGlobTail(
          resolveTarget(emptied, opts.executionCwd),
        );
        if (stripped && isFilesystemRoot(stripped.base)) {
          return dangerousRemovalAsk(
            command,
            `Dangerous ${command} operation detected: '${displayed}'\n\nThis target is a shell variable expansion that points at the filesystem root when the variable is unset or empty — e.g. \`rm -rf $UNSET/*\` becomes \`rm -rf /*\`. This requires explicit approval and cannot be auto-allowed by permission rules.`,
            `on possibly-empty variable path: ${displayed}`,
          );
        }
      }
    }

    // Pass B: the variable is opaque and non-empty; judge the literal part.
    // パス B: 変数は中身不明だが空ではないとみなし、リテラル（固定文字列）部分で判定する。
    const opaque = rawTarget
      .replaceAll(EMPTY_VAR, '__var__')
      .replaceAll(POSITIONAL, '__positional__');
    const tilded = expandTilde(opaque);
    if (tilded.startsWith('~')) {
      return unresolvable(command, displayed);
    }
    if (/^[\\/]{2}/.test(tilded)) {
      // UNC and extended-length paths are refused elsewhere; not ours.
      // UNC パスや拡張長パス（\\?\ 形式）は別の場所で拒否されるので、ここの担当ではない。
      continue;
    }

    const resolved = resolveTarget(tilded, opts.executionCwd);
    if (resolved === null) {
      continue;
    }
    const absolute = isAbsoluteTarget(tilded);
    // 【補足】resolved は上で null チェック済みなので、stripGlobTail() も null を返さない（`!` で明示）。
    const stripped = stripGlobTail(resolved)!;
    const { base, strippedSegments } = stripped;
    const globbed = strippedSegments > 0;

    if (globbed) {
      if (changesDirectory && !absolute) {
        return dangerousRemovalAsk(
          command,
          `Dangerous ${command} operation detected: '${displayed}'\n\nThis command changes directories before the removal, so the relative glob target cannot be statically resolved. This requires explicit approval and cannot be auto-allowed by permission rules.`,
          `on statically-unresolvable target: ${displayed}`,
        );
      }
      const unresolvableGlob =
        (!absolute && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(tilded)) ||
        /\*[\\/]+$/.test(tilded) ||
        parents;
      if (unresolvableGlob) {
        return unresolvable(command, displayed);
      }
    }

    // 【補足】判定候補: 解決済みパスそのものと、シンボリックリンクを解決した実体パス（異なる場合のみ）。
    // リンク経由でホームディレクトリ等を消す抜け道を防ぐ。
    const candidates = [base];
    const real = safeRealpath(base);
    if (real !== null && real !== base) candidates.push(real);

    // 【補足】base にまだワイルドカード（* ? [）が残っている場合は具体的なパスではないので、ここでの判定を省く。
    if (!globbed || !/[*?[]/.test(base)) {
      for (const candidate of candidates) {
        const hit = judgePath(candidate, workspaceDirs);
        if (hit) return describeHit(command, displayed, hit);
      }
      if (parents) {
        let ancestor = nodePath.dirname(base);
        while (ancestor !== nodePath.dirname(ancestor)) {
          const hit = judgePath(ancestor, workspaceDirs);
          if (hit) return describeHit(command, displayed, hit);
          ancestor = nodePath.dirname(ancestor);
        }
      }
    }

    if (globbed) {
      const wildcardSegments = base
        .split(/[\\/]+/)
        .filter((segment) => /[*?[]/.test(segment)).length;
      if (strippedSegments + wildcardSegments > 1) {
        return dangerousRemovalAsk(
          command,
          `Dangerous ${command} operation detected: '${displayed}'\n\nThis command's glob pattern traverses directories that cannot be statically enumerated. This requires explicit approval and cannot be auto-allowed by permission rules.`,
          `on statically-unresolvable target: ${displayed}`,
        );
      }
    }
  }
  return null;
}

// 【補足】POSIX の絶対パスに加え、`C:\` / `C:/` のような Windows ドライブ付きパスも絶対パスとして扱う
// （Linux 上で動いていても Windows 形式のパスを正しく判定するため）。
function isAbsoluteTarget(target: string): boolean {
  return nodePath.isAbsolute(target) || /^[A-Za-z]:[\\/]/.test(target);
}

/** The target as an absolute path, or null when it is relative and cwd-less. （対象を絶対パスにしたもの。相対パスで cwd も無い場合は null。） */
function resolveTarget(target: string, cwd: string | undefined): string | null {
  if (isAbsoluteTarget(target)) return nodePath.normalize(target);
  if (!cwd) return null;
  return nodePath.resolve(cwd, target);
}

/**
 * Peel trailing `/*` and `/**` segments off a resolved path: the directory
 * whose contents the glob would take, and how many levels were peeled.
 *
 * 日本語
 * 解決済みパスの末尾から `/*` や `/**` のセグメントを剥がす: グロブが中身を削除するディレクトリと、
 * 何階層剥がしたかを返す。
 * 【補足】例: `/home/me/*` → { base: '/home/me', strippedSegments: 1 }、`/*` → { base: '/', strippedSegments: 1 }。
 */
function stripGlobTail(
  resolved: string | null,
): { base: string; strippedSegments: number } | null {
  if (resolved === null) return null;
  let base = stripTrailingSeparators(resolved);
  let strippedSegments = 0;
  for (;;) {
    const match = /[\\/]\*+$/.exec(base);
    if (!match) break;
    base = base.slice(0, match.index) || '/';
    strippedSegments++;
  }
  return { base, strippedSegments };
}

// 【補足】`/` または `C:` / `C:/` のようなドライブのルートか。
function isFilesystemRoot(path: string): boolean {
  const canonical = canonicalForComparison(path);
  return canonical === '/' || /^[A-Za-z]:\/?$/.test(canonical);
}

// 【補足】判定結果の種類: 'critical'＝システム上の重要パス、'workspace'＝ワークスペースまたはその祖先。
type PathHit = 'critical' | 'workspace';

function judgePath(
  candidate: string,
  workspaceDirs: readonly string[],
): PathHit | null {
  if (isCriticalPath(candidate)) return 'critical';
  if (workspaceDirs.some((dir) => isSameOrAncestor(candidate, dir))) {
    return 'workspace';
  }
  return null;
}

// 【補足】判定結果の種類に応じて、ユーザー向けの確認メッセージ付き ask を組み立てる。
function describeHit(
  command: string,
  displayed: string,
  hit: PathHit,
): DangerousRemovalAsk {
  if (hit === 'critical') {
    return dangerousRemovalAsk(
      command,
      `Dangerous ${command} operation detected: '${displayed}'\n\nThis command would remove a critical system directory. This requires explicit approval and cannot be auto-allowed by permission rules.`,
      `on critical path: ${displayed}`,
    );
  }
  return dangerousRemovalAsk(
    command,
    `Dangerous ${command} operation detected: '${displayed}'\n\nThis command would remove a workspace directory (the working directory, an additional working directory, or one of their parent directories). This requires explicit approval and cannot be auto-allowed by permission rules.`,
    `on working directory or its ancestor: ${displayed}`,
  );
}

// 【補足】「削除対象を静的に解決できない」ことを理由とする ask を作る共通関数。
function unresolvable(command: string, displayed: string): DangerousRemovalAsk {
  return dangerousRemovalAsk(
    command,
    `Dangerous ${command} operation detected: '${displayed}'\n\nThis command's removal target cannot be statically resolved to a directory. This requires explicit approval and cannot be auto-allowed by permission rules.`,
    `on statically-unresolvable target: ${displayed}`,
  );
}

// ============================================================================
// Path predicates
// （パスに関する判定関数群）
// ============================================================================

// 【補足】末尾の区切り文字を除去する。ただしルート `/` や `C:/` は区切り文字を残して意味を保つ。
function stripTrailingSeparators(path: string): string {
  const stripped = path.replace(/[\\/]+$/, '');
  return stripped === ''
    ? '/'
    : /^[A-Za-z]:$/.test(stripped)
      ? stripped + '/'
      : stripped;
}

function safeRealpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    // Missing, unreadable, or a path that is not real on this machine: judge
    // the resolved spelling alone.
    // 存在しない・読めない・このマシン上に実在しないパス（例: Windows 形式のパス）の場合は、
    // 解決済みの表記だけで判定する。
    return null;
  }
}

// 【補足】macOS と Windows のファイルシステムは通常、大文字小文字を区別しないので比較前に小文字化する。
// 区別すると `/USERS/me` のような表記で判定をすり抜けられてしまう。
const CASE_INSENSITIVE =
  process.platform === 'darwin' || process.platform === 'win32';

function foldCase(path: string): string {
  return CASE_INSENSITIVE ? path.toLowerCase() : path;
}

/** Forward slashes, macOS `/private` aliases folded, no trailing slash. （区切りをスラッシュに統一し、macOS の `/private` 別名を畳み込み、末尾スラッシュを除いた比較用の表記。） */
// 【補足】macOS では /etc /var /tmp は /private/etc などへのシンボリックリンクなので、
// realpath 後の `/private/etc` を `/etc` と同一視するため。
function canonicalForComparison(path: string): string {
  let out = path.replace(/[\\/]+/g, '/');
  out = out.replace(/^\/private\/(etc|var|tmp|home)(\/|$)/i, '/$1$2');
  if (out.length > 1 && out.endsWith('/') && !/^[A-Za-z]:\/$/.test(out)) {
    out = out.slice(0, -1);
  }
  return out;
}

// 【補足】ホームディレクトリの表記（そのまま＋realpath 後）のキャッシュ。判定のたびに realpath を呼ばないため。
let cachedHomes: string[] | null = null;
function homeDirectories(): string[] {
  if (cachedHomes) return cachedHomes;
  const home = canonicalForComparison(homedir());
  const homes = [home];
  const real = safeRealpath(homedir());
  if (real !== null) {
    const canonicalReal = canonicalForComparison(real);
    if (canonicalReal !== home) homes.push(canonicalReal);
  }
  cachedHomes = homes.map(foldCase);
  return cachedHomes;
}

/** For tests: forget the cached home directory spellings. （テスト用: キャッシュしたホームディレクトリの表記を破棄する。） */
export function resetDangerousRemovalCaches(): void {
  cachedHomes = null;
}

/**
 * `/`, a drive root, the home directory, or any directory directly under the
 * root — `/etc`, `/usr`, `/Users`, `C:\Windows`.
 *
 * 日本語
 * `/`、ドライブのルート、ホームディレクトリ、またはルート直下の任意のディレクトリ
 * — `/etc`、`/usr`、`/Users`、`C:\Windows` など — であれば true（重要パス）。
 */
export function isCriticalPath(path: string): boolean {
  const canonical = canonicalForComparison(path);
  if (canonical === '/') return true;
  if (/^[A-Za-z]:\/?$/.test(canonical)) return true;
  if (homeDirectories().includes(foldCase(canonical))) return true;
  if (/^\/[^/]+$/.test(canonical)) return true;
  if (/^[A-Za-z]:\/[^/]+$/.test(canonical)) return true;
  return false;
}

/** `target` is `dir` itself or one of its ancestors. （`target` が `dir` 自身またはその祖先なら true。） */
// 【補足】path.relative(target, dir) が '' なら同一、'..' で始まらない相対パスなら target は dir の祖先。
// 例: target=/home/me, dir=/home/me/proj → 'proj' → true（プロジェクトの親を消すとプロジェクトも消える）。
export function isSameOrAncestor(target: string, dir: string): boolean {
  const relativePath = nodePath.relative(
    foldCase(canonicalForComparison(target)),
    foldCase(canonicalForComparison(dir)),
  );
  if (relativePath === '') return true;
  if (relativePath.startsWith('..') || nodePath.isAbsolute(relativePath)) {
    return false;
  }
  return true;
}

// ============================================================================
// Result
// （判定結果の生成）
// ============================================================================

// 【補足】ToolPermissionResult の 'ask' 形式の結果を組み立てる。message はユーザーに見せる詳細文、
// shortReason は attribution.reason（短い理由）に使う。bypassImmune: true により、Yolo モードや
// 許可ルールでもこの確認は省略されない。
function dangerousRemovalAsk(
  command: string,
  message: string,
  shortReason: string,
): DangerousRemovalAsk {
  return {
    kind: 'ask',
    reason: {
      message,
      attribution: {
        type: 'safetyCheck',
        reason: `Dangerous ${command} operation ${shortReason}`,
        safetyCheckKind: DANGEROUS_REMOVAL_KIND,
        // Auto mode routes this to the classifier, as the reference does.
        // auto モードでは、参照実装と同様にこれを分類器（classifier）に回して承認可否を判断させる。
        classifierApprovable: true,
        bypassImmune: true,
      },
      decisionPoint: DANGEROUS_REMOVAL_DECISION_POINT,
    },
    // No "always allow": there is no rule that should cover this. The
    // channels read `persistable` off the prompt to hide the option too.
    // 「常に許可」の提案は出さない: これを包括すべきルールは存在しないため。
    // 各チャネル（UI）もプロンプトの `persistable` を見て、その選択肢を隠す。
    suggestions: [],
  };
}
