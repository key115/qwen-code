/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Which packages a diff actually touches, and what a review must therefore build.
//
// Agent 7 was told, in prose, to run `npm run build` and then `npm test`, each
// with a 120-second timeout. Measured against the harness's own subagent
// transcripts: **139 command timeouts across 89 review sessions, 71 of them
// `npm run build`**. On this repo the full build takes 98 seconds with a warm
// tree and longer from the cold one a review works in, so the command the skill
// mandates is one that cannot finish inside the deadline the skill sets. Every
// high-effort review spent two minutes on it, learned nothing, and then spent
// several more model turns discovering the timeout, deciding it was
// "environmental", and improvising a narrower command — which is the command it
// should have been handed.
//
// A two-file PR in one package does not need the other fifteen built. The plan
// report already names every changed file and the root `package.json` already
// names the workspaces, so the scope is *derivable*. It is derived here, in code,
// rather than left to an agent to rediscover under a deadline it cannot meet.
//
// Scope is deliberately widened in one direction: a changed workspace's
// **dependents** are built too. A change to a package everything imports can only
// break its consumers at their compile, and a build that skipped them would
// report a green compile for code it never compiled. Narrowing to the changed
// package alone would be fast and wrong; that is the trade this module refuses.
// 差分が実際に触れるパッケージと、そのレビューでビルドすべき範囲を求める。
// 以前は担当者 7 に npm run build と npm test を各 120 秒の期限で実行するよう文章で指示していた。
// Harness の担当者の記録では、89 セッションでコマンドのタイムアウトが 139 回あり、うち 71 回が npm run build だった。
// このリポジトリの全ビルドは準備済みでも 98 秒、レビュー用の未準備のツリーではさらにかかる。
// 高い effort のレビューでは、結果を得ずに 2 分を使い、タイムアウトの把握、環境要因かどうかの判断、対象を狭めたコマンドの考案にさらに数ターンを費やしていた。
// 1 パッケージ 2 ファイルの変更に残り 15 パッケージのビルドは通常不要である。
// 計画は全変更ファイルを、ルートの package.json はワークスペースを列挙している。
// その情報からここで対象を計算すれば、期限内に担当者が調べ直さずに済む。
// ただし変更パッケージの利用側も対象に含める。
// 共有パッケージの API 変更によるエラーは利用側のコンパイルで初めて現れるため、変更パッケージだけを高速にビルドして成功しても十分な確認にはならない。

import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { heapFlagMb } from './heap.js';
import { stripComments } from './js-source.js';

/** One workspace package, as its own `package.json` describes it. */
// ワークスペース内の 1 パッケージを、自身の package.json の記述に基づいて表す。
export interface WorkspacePackage {
  /** Repo-relative directory, e.g. `packages/cli`. */
  // リポジトリ相対ディレクトリ。
  // 例は packages/cli。
  dir: string;
  /** The npm package name, e.g. `@qwen-code/cli`. */
  // npm パッケージ名。
  // 例は @qwen-code/cli。
  name: string;
  /** Script names it defines (`build`, `test`, …). */
  // 定義されているスクリプトの名前（build、test など）。
  scripts: string[];
  /** The names of the other workspace packages it depends on. */
  // 依存先となる他のワークスペースパッケージの名前。
  deps: string[];
}

/**
 * Does `npm test --workspaces` reach this file?
 *
 * A test outside every workspace glob is collected by nothing. This is the whole
 * of the #6486 unreachability finding, and it needs no execution at all — just
 * the root `package.json`.
 *
 * Globs here are npm workspace globs, not full minimatch: a trailing `/*` means
 * "one path segment", a leading `!` excludes. Anything fancier is treated as a
 * literal prefix, which errs toward calling a file REACHABLE — the safe
 * direction, since a false "unreachable" finding would be posted to a PR.
 */
// npm test --workspaces がこのファイルを対象にできるか。
// 全ワークスペース glob の外にあるテストは収集されない。
// #6486 の未到達の指摘はルートの package.json だけで判断でき、実行は不要である。
// 扱うのは npm のワークスペース用 glob で、minimatch 全体を実装してはいない。
// 末尾の /* はパス 1 要素を意味し、先頭の ! は除外を示す。
// 複雑な形式はリテラルの接頭辞として扱い、到達可能と判定する側に寄せる。
// 誤って「実行されない」という指摘を PR に投稿しないためである。
export function isWorkspaceMember(
  filePath: string,
  workspaceGlobs: string[],
): boolean {
  return workspaceDirFor(filePath, workspaceGlobs) !== null;
}

/**
 * The workspace directory that owns `filePath`, or null when none does.
 *
 * npm evaluates the globs IN ORDER and the last match wins — a positive glob
 * listed after a negation re-includes what the negation excluded. Walking them in
 * order is what lets `packages/*` own `packages/cli` while an explicitly-listed
 * `packages/channels/base` still wins over it for its own subtree: both match,
 * and the later, more specific entry is the one that decides. A two-pass filter
 * (all negations, then all positives) would let a negation win wherever it sat.
 */
// filePath を所有するワークスペースディレクトリ。
// 該当なしなら null。
// npm は glob を記載順に評価して最後の一致を採るので、否定指定の後に肯定指定があれば再び対象にできる。
// この規則に従うと packages/* は packages/cli を所有し、その後に明記した packages/channels/base は自身のサブツリーで先の指定に優先する。
// 否定と肯定を別々にまとめて処理すると、否定指定が書かれた順序を無視してしまう。
export function workspaceDirFor(
  filePath: string,
  workspaceGlobs: string[],
): string | null {
  const norm = filePath.replace(/^\.\//, '');
  let owner: string | null = null;
  // The owners that came before the current one — where a negation falls back
  // TO. When a negation excludes a NESTED member (`packages/desktop/*` claimed
  // `packages/desktop/src`, then `!packages/desktop/src` excluded it), the
  // still-included outer member keeps owning the file: npm keeps
  // `packages/desktop` in the graph, and its test runner collects `src/**`.
  // Falling back to the previous owner is what lets that suite feel the
  // change instead of the file being declared felt by nothing.
  // 現在の所有者より前に一致した所有者を保持し、否定指定があればそこに戻る。
  // たとえば packages/desktop/* が packages/desktop/src を選び、!packages/desktop/src がその内側のメンバーを除外しても、外側の packages/desktop は残り、そのテストランナーが src/** を収集する。
  // 前の所有者に戻ることで、変更に関係するスイートを対象なしと誤認しない。
  const previous: Array<string | null> = [];

  for (const glob of workspaceGlobs) {
    const negated = glob.startsWith('!');
    const g = glob.replace(/^!/, '').replace(/^\.\//, '').replace(/\/$/, '');

    let dir: string | null = null;
    if (g.endsWith('/*')) {
      const base = g.slice(0, -2);
      if (norm.startsWith(`${base}/`)) {
        // `packages/*` owns `packages/cli/**` — one path segment past the base.
        // packages/* は、基準から 1 要素下にある packages/cli とその配下を所有する。
        const seg = norm.slice(base.length + 1).split('/')[0];
        if (seg) dir = `${base}/${seg}`;
      }
    } else if (norm === g || norm.startsWith(`${g}/`)) {
      dir = g;
    }

    if (dir === null) continue;
    if (!negated) {
      if (dir !== owner) {
        previous.push(owner);
        owner = dir;
      }
    } else if (dir === owner) {
      // A negation only excludes the file when it excludes the member that
      // currently owns it. `!packages/desktop/*` matches a deeper pseudo-dir
      // than `packages/*` does, and npm keeps the member itself in the graph
      // (a glob with a subpath cannot match a dir with no subpath), so the
      // member's suite can still feel a change there. When the negation DOES
      // exclude the owner, ownership falls back to the previous, outer member
      // — only a negation of THAT one leaves the file owned by nothing. (The
      // pop does not re-check the popped owner against negations already
      // walked past: a contrived ordering like `!packages/desktop` BEFORE
      // `!packages/desktop/src` can resurrect an excluded owner. Realistic
      // orderings — the outer negation written last — are exact.)
      // 否定指定がファイルを除外するのは、現在の所有メンバーを除く場合だけ。
      // !packages/desktop/* は packages/* より深い位置に一致し、サブパスのない packages/desktop 自体には一致しないため、そのメンバーのスイートは依然として影響を受けうる。
      // 所有メンバーが除外された場合は前の外側のメンバーに戻り、そこも除外されて初めて所有者なしとなる。
      // 戻った所有者については通過済みの否定指定を再検査しないため、外側の !packages/desktop を内側の !packages/desktop/src より先に書く特殊な順序では、除いた所有者が復活することがある。
      // 外側の否定を最後に書く通常の順序なら正しく扱える。
      owner = previous.pop() ?? null;
    }
  }
  return owner;
}

/**
 * True when a positive glob claims `filePath` but a negation excludes it from
 * every member.
 *
 * Such a file belongs to a workspace the npm graph does not contain — this
 * repo's `!packages/desktop` is a separate toolchain with its own
 * lockfile — so no included workspace's tests can feel a change to it, and it
 * must not earn the incomplete-scope caveat a genuinely outside file does. A
 * file whose nested member is negated while an OUTER member survives
 * (`!packages/desktop/src` under `packages/desktop`) is NOT excluded here:
 * `workspaceDirFor` falls back to the outer member, whose suite collects it.
 */
// 肯定の glob に一致する filePath が、否定指定により全メンバーから除外されていれば true。
// このリポジトリの !packages/desktop は独自のロックファイルを持つ別ツールチェーンであり、npm グラフ内のスイートはその変更の影響を受けない。
// したがって、本当にワークスペース外のファイルと同じ「範囲が不完全」という注意事項は付けない。
// 内側のメンバーだけが除かれ外側が残る場合はここでいう除外に当たらず、workspaceDirFor が外側のスイートに割り当てる。
export function isNegationExcluded(
  filePath: string,
  workspaceGlobs: string[],
): boolean {
  if (workspaceDirFor(filePath, workspaceGlobs) !== null) return false;
  const positives = workspaceGlobs.filter((g) => !g.startsWith('!'));
  return workspaceDirFor(filePath, positives) !== null;
}

/**
 * Does the workspace list use a glob shape `workspaceDirFor` does not model?
 *
 * The walker handles exactly two shapes: a literal path, and a single trailing
 * one-segment star (`packages/` then `*`). npm also permits a globstar
 * (`packages/` then `**`), a prefix star (`packages/foo-`then `*`), and a star in
 * the middle of a path — and for those the walker matches nothing, so a diff
 * inside them yields an EMPTY affected set and the report says "no package to
 * build", a confident false green for the one deterministic check a review has.
 * A caller that cannot model the layout should fall back (report `unsupported`)
 * rather than silently pass, so this flags the shapes it must not guess about.
 */
// workspaceDirFor が扱えない glob の形を検出する。
// 対応するのはリテラルのパスと、末尾 1 要素だけが星印のパス。
// npm が許す **、接頭辞に続く星印、パス途中の星印では、この探索が何も見つけず、配下の差分があっても「ビルド対象なし」と誤って成功を返す。
// レビューで確実に実行できる検査を失わないよう、表現できない配置は推測せず、呼び出し側に unsupported として別の処理に切り替えさせる。
export function hasUnmodeledWorkspaceGlob(globs: string[]): boolean {
  return globs.some((glob) => {
    const g = glob.replace(/^!/, '').replace(/^\.\//, '');
    if (!g.includes('*')) return false; // a literal path — fully modeled（リテラルのパスは完全に扱える。）
    // The one modeled star shape: a single trailing `/*` and no other star.
    // 扱える星印の形式は、末尾の /* が 1 個だけで、ほかに星印がないもの。
    return !/^[^*]+\/\*$/.test(g);
  });
}

/** The `workspaces` globs from a repo root's `package.json` (empty when none). */
// リポジトリルートの package.json にある workspaces の glob。
// 指定なしなら空。
export function readWorkspaceGlobs(root: string): string[] {
  try {
    const pkg = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8'),
    ) as { workspaces?: unknown };
    const ws = pkg.workspaces;
    // npm also accepts `{ "workspaces": { "packages": [...] } }`.
    // npm は workspaces の下に packages 配列を置く形式も許す。
    const globs = Array.isArray(ws)
      ? ws
      : Array.isArray((ws as { packages?: unknown })?.packages)
        ? (ws as { packages: unknown[] }).packages
        : [];
    return globs.filter((g): g is string => typeof g === 'string');
  } catch {
    return [];
  }
}

/** The root package as a graph node, with the raw script texts the fan-out detector reads. */
// グラフのノードとしてのルートパッケージと、各メンバーをまとめて実行するかの判定に使うスクリプトの原文。
export interface RootPackage extends WorkspacePackage {
  scriptsText: Record<string, string>;
}

/**
 * The root package itself, when it defines a build/test script.
 *
 * For a repo with no `workspaces` field — the most common npm shape — this is
 * the whole scope: treating the root as one package (dir `.`) keeps the
 * install, the scoped deadline, and the timeout-as-data semantics, instead of
 * dropping to a fallback that no longer installs. In a workspace monorepo the
 * root is still a package the TEST graph must see: its `test` script is a
 * suite like any other, and its declared dependencies are reverse edges the
 * closure cannot do without. Returns null when the root has no build/test
 * script to run — there is nothing to scope, and the brief's precedence list
 * takes over.
 */
// ビルドまたはテストのスクリプトを定義したルートパッケージ自身。
// 一般的な workspaces 指定のない npm リポジトリでは、それが対象のすべてになる。
// ルートをディレクトリ「.」の 1 パッケージとして扱うことで、インストールを行わない代替経路に移らず、依存のインストール、範囲内の期限、タイムアウトの記録を維持する。
// モノレポでもルートの test スクリプトは 1 つのスイートであり、ルートが宣言する依存関係は逆向きの探索で必要なため、テストグラフに含める。
// ビルドもテストも定義されていなければ null を返し、指示書の優先順に従う。
export function readRootPackage(root: string): RootPackage | null {
  let pkg: ManifestLike;
  try {
    pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  // The JSON literal `null` parses to a value with no scripts or name; the
  // reads below would otherwise throw past the try/catch.
  // JSON の null は解析できてもスクリプトや名前を持たない。
  // ここで扱わないと後のプロパティ読み取りで例外が try/catch の外に出る。
  if (pkg === null) return null;
  const scripts = Object.keys(pkg.scripts ?? {});
  if (!scripts.includes('build') && !scripts.includes('test')) return null;
  const scriptsText: Record<string, string> = {};
  for (const [k, v] of Object.entries(pkg.scripts ?? {})) {
    if (typeof v === 'string') scriptsText[k] = v;
  }
  return {
    dir: '.',
    name: typeof pkg.name === 'string' && pkg.name ? pkg.name : 'root',
    scripts,
    deps: declaredDeps(pkg),
    scriptsText,
  };
}

/**
 * Does a script fan out over every workspace?
 *
 * `npm test --workspaces …` (or the same for `build`) at the root is ONE
 * command that repeats the whole monorepo — the exact run that cannot finish
 * inside a single command deadline on a large repo. A fan-out root TEST is
 * skipped by the test scope with a caveat (rather than pretending the scoped
 * run includes it); a fan-out root BUILD is skipped by the build loop because
 * an aggregator produces no artifacts of its own — the scoped loop already
 * builds the members it drives. Detected from the script text: the
 * `--workspaces` flag (and npm's `-ws`/`--ws` shorthands) is the fan-out, and
 * so is pnpm's `-r`/`--recursive` as pnpm's own first argument (a later `-r`
 * belongs to the command pnpm runs, like mocha's); `-w`/`--workspace`
 * (singular) deliberately does NOT match, and neither does an explicit
 * opt-OUT like `--workspaces=false` — the flag must stand alone, not merely
 * prefix-match. It follows whitespace or the start, and is followed by
 * whitespace, a quote or the end: a command quoted inside a script ends at
 * the quote, while a quote BEFORE the flag is the flag as data
 * (`argv.includes('--workspaces')`), not a command that passes it. Other
 * aggregators (turbo, nx, lerna) are not modeled and run as written.
 */
// 各ワークスペースをまとめて実行するスクリプトかを調べる。
// ルートの npm test --workspaces などは 1 コマンドでモノレポ全体を繰り返し、大きなリポジトリでは個別コマンドの期限内に終わらない。
// ルートのテストが全体を呼ぶ場合は、範囲に含めたと誤解されないよう注意事項を付けて省く。
// ルートのビルドが単なる取りまとめなら独自の成果物はなく、各メンバーは指定範囲の処理ですでにビルドするので省く。
// スクリプト本文中の --workspaces、-ws、--ws や pnpm 自身の最初の引数である -r、--recursive を認識する。
// pnpm が起動したプログラムに渡る後続の -r、単数の -w や --workspace、明示的な --workspaces=false は対象外。
// フラグの直前は空白または行頭、直後は空白、引用符、末尾のいずれかとする。
// コマンド全体が引用されていれば末尾の引用符で終わるが、フラグの前に引用符があれば argv.includes('--workspaces') などのデータと見なす。
// turbo、nx、lerna など他の取りまとめ用ツールは解析せず、そのまま実行する。
export function scriptFansOut(text: unknown): boolean {
  return (
    typeof text === 'string' &&
    (/(^|\s)(--workspaces|--?ws)(?=[\s'"`]|$)/.test(text) ||
      /\bpnpm\s+(-r|--recursive)(?=[\s'"`]|$)/.test(text))
  );
}

/** What separates one command of a script from the next. */
// スクリプト内の 1 つのコマンドと次のコマンドの区切り。
const COMMAND_SEPARATOR_RE = /[;&|\n]+/;

/**
 * Whether a script runs more than one command — `a && b`, `a | tee log`,
 * `a & wait`, two lines. Over-counts a redirect like `2>&1`, which only
 * discloses more.
 */
// a && b、a | tee log、a & wait、複数行など、スクリプトが複数コマンドを実行するかを調べる。
// 2>&1 のようなリダイレクトを余分に数える場合もあるが、注意書きの対象が増えるだけである。
export function chainsCommands(text: string): boolean {
  return (
    text.split(COMMAND_SEPARATOR_RE).filter((c) => c.trim() !== '').length > 1
  );
}

/**
 * Node flags whose value can be the next word — a preload or a path, not the
 * script. One missing from here makes its value read as the script, which
 * then does not fan out: the build runs as written.
 */
// 次の単語に値を取る Node フラグ。
// その値は事前読み込みやパスで、実行するスクリプトではない。
// この一覧にないと値をスクリプトと誤認し、各メンバーへの呼び出しを検出できず、元のビルドをそのまま実行する。
const NODE_VALUE_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-C',
  '--conditions',
  '--env-file',
  '--env-file-if-exists',
  '--input-type',
  '--title',
  '--redirect-warnings',
  '--watch-path',
  '--diagnostic-dir',
  '--report-dir',
  '--cpu-prof-dir',
  '--heap-prof-dir',
  '--icu-data-dir',
  '--openssl-config',
]);
/** What runs a local script file: Node, or tsx, which takes Node's flags. */
// ローカルのスクリプトファイルを実行できるプログラム。
// Node または同じフラグを受け付ける tsx。
const SCRIPT_RUNNERS = new Set(['node', 'tsx']);
/** Node flags after which no script file follows: the code is inline. */
// その後にスクリプトファイルが続かず、インラインのコードを実行する Node フラグ。
const NODE_INLINE_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-']);

/**
 * The script file each `node …` (or `tsx …`) command in a script runs: the
 * first word after the runner that is not a flag, stepping over a
 * value-taking flag's value (`--import tsx/esm`, `--require ./hooks.js`), so
 * neither a preload nor a flag is taken for the script.
 */
// スクリプト中の各 node または tsx コマンドが起動するスクリプトファイル。
// 値を取るフラグとその値（--import tsx/esm、--require ./hooks.js など）を飛ばし、最初に現れるフラグ以外の単語を採る。
// 事前読み込みの対象やフラグをスクリプトと誤認しないためである。
function nodeScripts(text: string): string[] {
  const files: string[] = [];
  for (const command of text.split(COMMAND_SEPARATOR_RE)) {
    const words = command.trim().split(/\s+/);
    const runner = words.findIndex((w) => SCRIPT_RUNNERS.has(w));
    for (let i = runner + 1; i > 0 && i < words.length; i++) {
      const word = words[i]!;
      if (NODE_INLINE_FLAGS.has(word)) break;
      if (word.startsWith('-')) {
        if (NODE_VALUE_FLAGS.has(word)) i++;
        continue;
      }
      if (/^[\w@./-]+\.[cm]?[jt]s$/.test(word)) files.push(word);
      break;
    }
  }
  return files;
}

/**
 * The commands a script hands to a child process: the first argument of each
 * `exec`/`execSync`/`execFile`/`spawn`/… call, when it is a string or
 * template literal, read off source with its comments blanked. Only these can
 * run a fan-out — a string the script prints, compares or tests for cannot.
 * An argument built elsewhere (`execSync(cmd)`) or split into an argv
 * (`spawnSync('pnpm', ['-r', …])`) is not read, and the build runs as
 * written. A template's `${…}` stays in the text: this repo's own hand-off is
 * `` execSync(`corepack pnpm -r ${filter} run build`) ``.
 */
// スクリプトが子プロセスに渡すコマンド。
// コメントを空白にしたソースから、exec、execSync、execFile、spawn などの第 1 引数が文字列またはテンプレートリテラルの場合に読む。
// 全メンバーを実行できるのはここで起動するものだけで、出力や比較に使う文字列は該当しない。
// 別の場所で組み立てた引数や argv 配列に分けた引数は解析せず、元のビルドを実行する。
// テンプレートの補間部分は文字列中に残し、このリポジトリがフィルターを補間する pnpm -r の実行も認識できるようにする。
function childProcessCommands(src: string): string[] {
  const commands: string[] = [];
  for (const m of stripComments(src).matchAll(
    /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)/g,
  )) {
    commands.push(m[1]!.slice(1, -1));
  }
  return commands;
}

/**
 * A hand-off script larger than this is not read. Build scripts are a few
 * KB; the bound is what keeps a reviewed tree from handing this process a
 * multi-GB file (or a device) to read outside every command deadline.
 */
// この上限を超える委譲先のスクリプトは読まない。
// 通常のビルドスクリプトは数 KB であり、上限を設けることで、個別コマンドの期限にかからない場所で巨大なファイルやデバイスを読むことを防ぐ。
const MAX_HAND_OFF_SCRIPT_BYTES = 1024 * 1024;

/**
 * The local script the root's `build` hands off to with `node <file>`, when
 * that script fans out over the workspaces — or undefined.
 *
 * This is where a monorepo's root build lives once the fan-out moves into a
 * build script (`node scripts/build.js`, which runs `pnpm -r … run build`),
 * and the script text alone cannot show it. Run as a root build after the
 * scoped loop has already built every member, it is the whole-monorepo build
 * again — measured on this repo, it spent the rest of the whole-call budget
 * and no suite ran.
 *
 * A match says the script fans out, NOT that fanning out is all it does: it
 * can also generate files of its own. So this names the script rather than
 * answering yes or no, and the caller decides whether skipping it is safe.
 * Only a command the script runs counts (`childProcessCommands`), so one that
 * merely mentions `pnpm -r` — in a comment, a log line, a usage string — is
 * not matched. A file whose real path leaves the root (`..`, or a symlink out
 * of it) is not read, nor one that is not a regular file of a script's size.
 */
// ルートの build が node <file> で委譲するローカルスクリプトのうち、ワークスペース全体を実行するものを返す。
// 該当なしなら undefined。
// たとえば node scripts/build.js の中で pnpm -r … run build を使う場合、ルートのスクリプト本文だけでは全体を実行することが分からない。
// 対象メンバーをビルドした後にさらに実行すると全ビルドを繰り返す。
// このリポジトリでは残り時間を使い切り、テストを実行できなかった。
// スクリプトが全体を呼び出していても独自のファイル生成を兼ねる場合があるため、真偽値ではなく名前を返し、省略可否は呼び出し側が決める。
// childProcessCommands が実際に起動するものだけを数え、コメント、ログ、使用法に現れる pnpm -r は除外する。
// 実パスがルート外に出るもの、通常ファイルでないもの、スクリプトとして大きすぎるものは読まない。
export function rootBuildFanOutScript(
  root: string,
  text: unknown,
): string | undefined {
  if (typeof text !== 'string') return undefined;
  for (const file of nodeScripts(text)) {
    try {
      const path = realpathSync(join(root, file));
      const inRoot = relative(realpathSync(root), path);
      if (inRoot.startsWith('..') || isAbsolute(inRoot)) continue;
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > MAX_HAND_OFF_SCRIPT_BYTES) continue;
      if (childProcessCommands(readFileSync(path, 'utf8')).some(scriptFansOut))
        return file;
    } catch {
      // Unreadable is not evidence of a fan-out: the build runs as written.
      // 読めないことから全体呼び出しがあるとは判断できないため、記述どおりビルドする。
    }
  }
  return undefined;
}

/**
 * The V8 heap the root's `build` script declares for its compile
 * (`--max-old-space-size=<MB>` in a `NODE_OPTIONS` assignment), or undefined
 * when it declares none.
 *
 * A scoped build runs each member's own `build` and so bypasses the root
 * script — and with it the heap the project says its compile needs. This
 * repo's root build sets 6144 MB, and `packages/cli`'s `tsc --build` peaks
 * above Node's ~4 GB default, so the scoped build of that one package died of
 * heap exhaustion while the root build of the same tree passes.
 */
// ルートの build がコンパイラー用に NODE_OPTIONS の --max-old-space-size=<MB> で指定する V8 ヒープ容量。
// 指定なしなら undefined。
// 限定ビルドは各メンバーの build を直接実行するので、ルートスクリプトを通じた設定が届かない。
// このリポジトリはルートで 6144 MB を指定し、packages/cli の tsc --build は Node の既定の約 4 GB を超える。
// そのため同じツリーのルートビルドは成功しても、このパッケージだけの限定ビルドはヒープ枯渇で失敗していた。
export function declaredBuildHeapMb(root: string): number | undefined {
  const text = readRootPackage(root)?.scriptsText['build'];
  if (typeof text !== 'string') return undefined;
  // Only `NODE_OPTIONS` reaches the compilers the build starts. The same flag
  // elsewhere in the text — an argument to a child, a usage string, a node
  // flag that sizes only the build script's own process — declares nothing
  // for them. The largest declaration wins: one number is applied to every
  // scoped build, and the compile that needed the larger one is among them.
  // ビルドが起動するコンパイラーに届くのは NODE_OPTIONS にある指定だけである。
  // 同じフラグでも子への引数、使用法の文字列、ビルドスクリプト自身のヒープだけを指定する Node 引数なら、コンパイラーの指定にはならない。
  // 全限定ビルドに同じ値を適用し、大きなヒープを必要とする処理も含むため、最大の指定値を採る。
  let declared: number | undefined;
  for (const m of text.matchAll(
    /\bNODE_OPTIONS=(?:"([^"]*)"|'([^']*)'|(\S*))/g,
  )) {
    const mb = heapFlagMb(m[1] ?? m[2] ?? m[3] ?? '');
    if (mb !== undefined) declared = Math.max(declared ?? 0, mb);
  }
  return declared;
}

/** The manifest fields this module reads. */
// このモジュールが読むマニフェストのフィールド。
interface ManifestLike {
  name?: unknown;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
}

/**
 * Declared dependency names — every field npm links workspace members from.
 * `optionalDependencies` included: npm links a workspace member listed there
 * exactly like the other fields (the common shape is a platform-conditional
 * sibling package), so an optional-dependent is a dependent the closure must
 * see.
 */
// 宣言された依存先の名前。
// npm がワークスペースメンバーのリンクに使うすべてのフィールドを含む。
// optionalDependencies のメンバーも他のフィールドと同様にリンクされ、プラットフォーム依存の兄弟パッケージなどに使われるため、任意依存を含む利用側も探索対象にする。
function declaredDeps(pkg: ManifestLike): string[] {
  return [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ];
}

/**
 * Every directory the positive globs claim, expanded against the tree.
 *
 * The single expansion `readWorkspacePackages` walks: the dirs it returns a
 * package for and the dirs it reports as skipped both come from this list, so
 * a dir one of them saw and the other did not cannot exist.
 */
// 肯定の glob が選ぶすべてのディレクトリを、実際のツリーに対して展開する。
// readWorkspacePackages が調べる一覧を一度だけ作り、正常なパッケージとして返す場合も、読み飛ばしたと報告する場合も、同じ一覧を使う。
function workspaceDirCandidates(root: string, globs: string[]): string[] {
  const dirs = new Set<string>();
  for (const glob of globs) {
    if (glob.startsWith('!')) continue; // negations are applied by workspaceDirFor（否定指定は workspaceDirFor で適用する。）
    const g = glob.replace(/^\.\//, '').replace(/\/$/, '');
    if (g.endsWith('/*')) {
      const base = g.slice(0, -2);
      let entries: string[];
      try {
        // Follow symlinks: Dirent.isDirectory() is false for one, but npm
        // links a symlinked member as a workspace all the same — dropping it
        // here would be a package the dependency graph cannot see. The
        // package.json probe keeps a broken link from becoming a candidate.
        // シンボリックリンクをたどる。
        // Dirent.isDirectory() が false でも npm はリンク先のメンバーをワークスペースとして扱うため、ここで除くと依存グラフから見えなくなる。
        // package.json の確認により、リンク切れは候補に含めない。
        entries = readdirSync(join(root, base), { withFileTypes: true })
          .filter(
            (e) =>
              e.isDirectory() ||
              (e.isSymbolicLink() &&
                existsSync(join(root, base, e.name, 'package.json'))),
          )
          .map((e) => e.name);
      } catch {
        continue;
      }
      for (const e of entries) dirs.add(`${base}/${e}`);
    } else {
      dirs.add(g);
    }
  }
  return [...dirs].sort();
}

/** The workspace graph a tree expands to, and the dirs it could not read. */
// ツリーから得られたワークスペースグラフと、読み取れなかったディレクトリ。
export interface WorkspaceGraph {
  packages: WorkspacePackage[];
  /**
   * Dirs npm treats as workspaces but the graph cannot see: the manifest
   * exists yet does not parse, parses to no usable `name` (missing, empty,
   * not a string, or the JSON literal `null`), or sits under a glob ordering
   * the ownership walk cannot model (a literal member listed before a `*`
   * that claims its parent segment — npm includes it, the walker attributes
   * its files to the star's dir). The shapes fail differently, but all leave
   * a dependent the closure may miss. A manifest that parses to no usable
   * `name` is still linked by npm — under its directory name — so its reverse
   * edges are real edges the graph cannot see. A manifest that does not parse
   * fails `npm install` outright (EJSONPARSE) on a cold tree, but on a
   * pre-installed tree the install is skipped and the graph is still blind to
   * it. Either way the test scope treats a non-empty list as "the graph
   * cannot be trusted".
   */
  // npm はワークスペースとして扱うが、グラフに表せないディレクトリ。
  // マニフェストを解析できない、name が欠落・空・文字列以外または JSON が null、あるいは所有者を正しく扱えない glob の順序などが該当する。
  // 具体的なメンバーの後にその親を選ぶ星印がある場合、npm は両方を含めるが、ここでは後の星印にファイルが割り当てられる。
  // 原因にかかわらず、依存するメンバーを見落とす可能性がある。
  // name を使えなくても npm はディレクトリ名でリンクする。
  // マニフェストの構文が壊れていれば通常の新規インストールは EJSONPARSE で失敗するが、インストール済みでその工程を省く場合は気付けない。
  // そこでテスト範囲の決定では一覧が空でなければ「グラフを信頼できない」とする。
  skipped: string[];
}

/** Expand the globs against the tree: every workspace package that exists. */
// glob を実際のツリーに対して展開し、存在するすべてのワークスペースパッケージを集める。
export function readWorkspacePackages(root: string): WorkspaceGraph {
  const globs = readWorkspaceGlobs(root);

  const packages: WorkspacePackage[] = [];
  const skipped: string[] = [];
  for (const dir of workspaceDirCandidates(root, globs)) {
    const manifest = join(root, dir, 'package.json');
    if (!existsSync(manifest)) continue;
    if (workspaceDirFor(`${dir}/package.json`, globs) !== dir) {
      // A directory a negation excludes is not a workspace, and its own
      // `package.json` says nothing about that — `packages/desktop` is a
      // separate toolchain with its own lockfile, and building it from
      // here fails. The tell: the POSITIVE globs alone still make the dir its
      // own owner, so a negation is what took the ownership away.
      // 否定指定で除外したディレクトリは、自身に package.json があってもこのワークスペースに属さない。
      // たとえば独自のロックファイルとツールチェーンを持つ packages/desktop のビルドはここでは失敗する。
      // 肯定の glob だけであればディレクトリ自身が所有者になることから、所有権を外したのが否定指定だと分かる。
      const positives = globs.filter((g) => !g.startsWith('!'));
      if (workspaceDirFor(`${dir}/package.json`, positives) === dir) continue;
      // A later POSITIVE glob took the ownership instead — a literal member
      // listed before a `*` that also claims its parent segment
      // (`['packages/foo/nested', 'packages/*']`). npm includes the member
      // under either entry order, but this walker's last-match-wins model
      // attributes its files to the star's dir, so the graph cannot represent
      // it: disclose the dir as unreadable-by-the-graph rather than silently
      // drop a dependent the closure may need.
      // 後続の肯定の glob が所有権を得た場合。
      // たとえば packages/foo/nested の後に packages/* があると、npm はどちらの順序でも内側のメンバーを含めるが、この処理は最後に一致した星印のディレクトリを所有者にする。
      // グラフに表せない依存側を無言で捨てず、当該ディレクトリはグラフから読み取れないと報告する。
      skipped.push(dir);
      continue;
    }
    let pkg: ManifestLike;
    try {
      pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    } catch {
      skipped.push(dir);
      continue;
    }
    // The JSON literal `null` parses fine but has no usable `name`; the
    // property read would otherwise throw past the try/catch.
    // JSON の null は解析できても有効な name を持たない。
    // そのままプロパティを参照すると例外が try/catch の外に出る。
    if (pkg === null || typeof pkg.name !== 'string' || !pkg.name) {
      skipped.push(dir);
      continue;
    }
    packages.push({
      dir,
      name: pkg.name,
      scripts: Object.keys(pkg.scripts ?? {}),
      deps: declaredDeps(pkg),
    });
  }
  packages.sort((a, b) => a.dir.localeCompare(b.dir));
  skipped.sort();
  return { packages, skipped };
}

/** The workspace dirs a change set touches, in stable order. */
// 変更の影響を受けるワークスペースディレクトリを一定の順序で返す。
export function affectedWorkspaces(
  changedFiles: string[],
  workspaceGlobs: string[],
): string[] {
  const dirs = new Set<string>();
  for (const f of changedFiles) {
    const d = workspaceDirFor(f, workspaceGlobs);
    if (d) dirs.add(d);
  }
  return [...dirs].sort();
}

/** Forward edges for a package list: dir -> the workspace dirs it depends on. */
// パッケージ一覧の順方向の依存関係。
// 各ディレクトリから依存先のワークスペースディレクトリを引く。
function dependencyEdges(packages: WorkspacePackage[]): Map<string, string[]> {
  // A dependency on a name the root shares with a member is on the MEMBER:
  // npm links workspace members by name, never the root. This repo's root
  // and `packages/cli` are both `@qwen-code/qwen-code`.
  // ルートとメンバーで名前が同じ場合、その名前への依存はメンバーを指す。
  // npm はワークスペースメンバーを名前でリンクし、ルートをリンクしない。
  // このリポジトリではルートと packages/cli がどちらも @qwen-code/qwen-code である。
  const byName = new Map<string, WorkspacePackage>();
  for (const p of packages) {
    if (p.dir !== '.' || !byName.has(p.name)) byName.set(p.name, p);
  }
  const dependsOn = new Map<string, string[]>();
  for (const p of packages) {
    dependsOn.set(
      p.dir,
      p.deps
        .map((d) => byName.get(d)?.dir)
        .filter((d): d is string => !!d && d !== p.dir),
    );
  }
  return dependsOn;
}

/**
 * `dirs` and every workspace they depend on, transitively, sorted — what
 * their code can import by package name. The forward half only: unlike
 * `buildSetFor`, no consumer joins it.
 */
// dirs とそれらが直接・間接に依存する全ワークスペースをソートして返す。
// パッケージ名でインポートできる範囲に当たる。
// buildSetFor と異なり、利用側は含めず順方向だけをたどる。
export function dependencyClosure(
  dirs: string[],
  packages: WorkspacePackage[],
): string[] {
  const dependsOn = dependencyEdges(packages);
  const closure = new Set<string>();
  const add = (dir: string): void => {
    if (closure.has(dir)) return;
    closure.add(dir);
    for (const d of dependsOn.get(dir) ?? []) add(d);
  };
  dirs.forEach(add);
  return [...closure].sort();
}

/**
 * The affected workspaces plus everything that depends on them, transitively —
 * the set a change can actually break.
 *
 * This is both the reverse half of `buildSetFor` (a consumer's COMPILE is where
 * a breaking API change surfaces) and the test scope build-test runs (a
 * consumer's TESTS are where a breaking behaviour change surfaces — a change to
 * `core` can leave every dependent compiling and still fail their suites). One
 * definition, so the set that gets built and the set that gets tested cannot
 * drift apart.
 *
 * Closure over the AFFECTED set only — never over the set as it grows to
 * include dependencies. Seeding it with the dependency closure instead makes
 * every consumer of every dependency a dependent: a leaf change that merely
 * *uses* `core` would drag in everything else that uses `core`, which is the
 * whole monorepo, which is the full run this exists to avoid.
 */
// 変更対象のワークスペースと、それに直接・間接に依存する全ワークスペース。
// 変更で壊れうる範囲であり、buildSetFor の逆向きの探索と、build-test が実行するテスト範囲で同じ定義を使う。
// API の非互換は利用側のコンパイルに、挙動の非互換は利用側のテストに現れる。
// core を変更した場合、全利用側のコンパイルが通ってもテストは失敗しうる。
// 逆向きの探索を始めるのは変更対象からだけとし、途中で加わった依存先には広げない。
// 依存先全部から逆にたどると、たとえば単に core を使う末端の変更で、同じく core を使うモノレポ全体まで対象になってしまう。
export function reverseDependencyClosure(
  affected: string[],
  packages: WorkspacePackage[],
): string[] {
  const byDir = new Map(packages.map((p) => [p.dir, p]));
  const dependsOn = dependencyEdges(packages);
  const consumers = new Set<string>(affected.filter((a) => byDir.has(a)));
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of packages) {
      if (consumers.has(p.dir)) continue;
      if ((dependsOn.get(p.dir) ?? []).some((d) => consumers.has(d))) {
        consumers.add(p.dir);
        grew = true;
      }
    }
  }
  return [...consumers].sort();
}

/**
 * The build set: every affected workspace, everything it depends on, and
 * everything that depends on it — ordered dependencies-first.
 *
 * Dependents are in the set on purpose. A package's consumers compile against its
 * built types, so a breaking API change surfaces at *their* compile and nowhere
 * else. A build scoped to the changed package alone would come back green and
 * have compiled none of the code the change can actually break.
 *
 * `alsoBuild` is for packages the **compiler** asked for — the ones the declared
 * graph did not predict (see `build-test`'s widening loop). They are dependencies,
 * not changed code, and the distinction is the whole of this parameter: feeding
 * one back in as `affected` makes its consumers "dependents of a changed package"
 * and drags them in too. Measured on PR #6866: widening with `web-templates` that
 * way took the build set from 6 packages to 15 and built the CLI, which the PR
 * does not touch.
 */
// ビルド対象は、変更された各ワークスペース、その依存先、その利用側で、依存先を先に並べる。
// パッケージの利用側はビルド済みの型を参照してコンパイルするため、API の非互換は利用側をコンパイルするまで表面化しない。
// 変更パッケージだけをビルドすれば影響を受けるコードを一切確認せず成功扱いになる。
// alsoBuild は宣言されたグラフからは予測できずコンパイラーが要求した追加パッケージ（build-test の範囲拡張処理を参照）であり、変更コードではなく依存先である。
// これを affected に戻すとその利用側も変更の影響対象になってしまう。
// PR #6866 では web-templates をこのように追加した結果、対象が 6 パッケージから 15 に増え、変更していない CLI もビルドした。
export function buildSetFor(
  affected: string[],
  packages: WorkspacePackage[],
  alsoBuild: string[] = [],
): string[] {
  const byDir = new Map(packages.map((p) => [p.dir, p]));
  const dependsOn = dependencyEdges(packages);

  // 1. The affected packages and everything that depends on them, transitively
  //    (see `reverseDependencyClosure` for why the closure is taken over the
  //    affected set only).
  // 1. 変更されたパッケージと、それに直接・間接に依存するすべてのパッケージ。
  // 変更対象だけを起点にする理由は reverseDependencyClosure を参照。
  const consumers = reverseDependencyClosure(affected, packages);

  // 2. Those, plus everything they compile against — and plus anything the
  //    compiler explicitly asked for, with its own dependencies. `alsoBuild` joins
  //    HERE, after the reverse closure has been taken, so it brings its
  //    dependencies and not its consumers.
  // 2. その集合に、コンパイルに必要な依存先と、コンパイラーが明示的に要求したパッケージおよびその依存先を加える。
  // alsoBuild を逆向きの探索後に加えるので、依存先は含まれるが利用側は増えない。
  const wanted = new Set<string>();
  const addDeps = (dir: string): void => {
    if (wanted.has(dir)) return;
    wanted.add(dir);
    for (const d of dependsOn.get(dir) ?? []) addDeps(d);
  };
  for (const c of consumers) addDeps(c);
  for (const extra of alsoBuild) if (byDir.has(extra)) addDeps(extra);

  // Dependencies first. A cycle (npm permits one between workspaces) must not
  // hang or drop a package: the visited set makes the walk terminate, and a
  // package already on the stack is emitted by whichever branch finishes first.
  // 依存先を先にする。
  // npm が許すワークスペース間の循環があっても、訪問済み集合で探索を終え、対象を落とさない。
  // スタックにすでにあるパッケージは先に完了した分岐から出力する。
  const order: string[] = [];
  const seen = new Set<string>();
  const visit = (dir: string): void => {
    if (seen.has(dir)) return;
    seen.add(dir);
    for (const d of dependsOn.get(dir) ?? []) {
      if (wanted.has(d)) visit(d);
    }
    order.push(dir);
  };

  // `alsoBuild` is seeded FIRST, and it has to be. The compiler asked for those
  // packages precisely because no declared edge points at them — which is also why
  // the topological sort cannot place them: it has no edge to order them by, so it
  // falls back on the alphabet. On PR #6866 that put `web-templates` *after* the
  // package that needed it, the retry rebuilt the same failure, and the widening
  // that had correctly diagnosed the gap could not close it. A dependency nothing
  // declares is still a dependency; build it before the code that turned out to
  // need it.
  // alsoBuild を最初に探索対象に入れる。
  // コンパイラーが追加を求めたのは宣言上の依存関係がないからであり、トポロジカルソートは順番の根拠を得られずアルファベット順に戻る。
  // PR #6866 では web-templates がそれを必要とするパッケージの後に並び、範囲を広げても再実行で同じ失敗が続いた。
  // 宣言がなくても依存先なら、必要としていることが判明したコードより先にビルドする。
  for (const dir of alsoBuild.filter((d) => wanted.has(d)).sort()) visit(dir);
  for (const dir of [...wanted].sort()) visit(dir);
  return order;
}
