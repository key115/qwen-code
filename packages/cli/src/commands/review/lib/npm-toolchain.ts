/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/review` の Agent 7（ビルド・テスト担当）が使う、npm/pnpm 系
// （Node.js モノレポ）向けのツールチェーンアダプター `npmToolchainAdapter` を実装する。
// レビュー対象リポジトリで「依存インストール（npm ci / pnpm install）→ diff が影響するワークスペースの
// ビルド → 影響するワークスペースのテスト（可能なら `vitest related` で diff 関連テストに絞る）」を、
// 呼び出し全体の時間予算（budget）内で実行し、結果を BuildTestReport として返す。予算切れで残った
// スイートは `--resume` で続き（continuation）を実行できる。
// 主な利用元: packages/cli/src/commands/review/build-test.ts（アダプターの選択と実行）、
// test-plan.ts / test-delta.ts（TEST_COMMAND_RE 等の共有）、lib/prebuild.ts（npmInstallComplete）。
// 関連: lib/toolchain.ts（アダプターのインターフェース ReviewToolchainAdapter / ToolchainRunArgs）、
// lib/workspaces.ts（ワークスペースの依存グラフ）、lib/related-tests.ts（関連テストの選択）。
// レポートの note 文字列はレビューエージェント（LLM）が読む指示文なので英語のまま。

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BuildTestReport, CommandResult } from '../build-test.js';
import {
  BUILD_MIN_FREE_BYTES,
  INSTALL_MIN_FREE_BYTES,
  freeDiskBytes,
  gib,
} from './disk.js';
import {
  affectedWorkspaces,
  buildSetFor,
  chainsCommands,
  dependencyClosure,
  hasUnmodeledWorkspaceGlob,
  readRootPackage,
  readWorkspaceGlobs,
  readWorkspacePackages,
  reverseDependencyClosure,
  rootBuildFanOutScript,
  scriptFansOut,
  workspaceDirFor,
  type WorkspacePackage,
} from './workspaces.js';
import { resolveTestScope, type TestScope } from './workspace-scope.js';
import { DEFAULT_WHOLE_CALL_BUDGET_S } from './build-budget.js';
import { killedFromOutside, ranOutOfHeap } from './heap.js';
import { relatedTests, type RelatedSelection } from './related-tests.js';
import type { ReviewToolchainAdapter, ToolchainRunArgs } from './toolchain.js';

/**
 * Below this much remaining whole-call budget a command is NOT attempted: npm
 * cannot boot and produce signal in a few hundred milliseconds, so an
 * "attempt" would manufacture a fake timeout (exitCode null, ok flips false)
 * where an honest notRun says exactly what happened. 15s covers an npm/vitest
 * cold start with headroom for a small suite.
 *
 * 日本語
 * 呼び出し全体の残り予算がこれを下回ったら、コマンドの実行を試み「ない」: npm は数百ミリ秒では起動して
 * 意味のある結果を出せないので、「試行」すると偽のタイムアウト（exitCode が null、ok が false に反転）を
 * 作り出してしまう。正直な notRun（未実行）なら何が起きたかを正確に伝えられる。15 秒は npm/vitest の
 * コールドスタートに小さなスイート分の余裕を足した値。
 * 【補足】`15_000` の `_` は数値リテラルの区切り（Java の `15_000` と同じ）。
 */
const BUDGET_MIN_ATTEMPT_MS = 15_000;

/**
 * A workspace dir is interpolated into a shell command line inside double
 * quotes. The dirs come from the REVIEWED repo's tree and root manifest —
 * PR-authored input — and POSIX shells expand `$()` and backticks even inside
 * double quotes, so an unescaped name is a command-injection path. Escape the
 * characters that stay live inside double quotes. (Safe names, which is every
 * real one, pass through unchanged.) POSIX scope only: on Windows `shell:
 * true` is cmd.exe, where backslash escapes are not honored and `%VAR%`
 * expands inside double quotes — a `"` cannot appear in a Windows dir name,
 * so the breakout surface there is narrower, but the escape is not a
 * cmd.exe-proof seal.
 *
 * 日本語
 * ワークスペースのディレクトリ名は、シェルのコマンドラインにダブルクォートで囲んで埋め込まれる。
 * そのディレクトリ名はレビュー「対象」リポジトリのツリーとルートのマニフェスト——つまり PR 作者が
 * 書いた入力——から来ており、POSIX シェルはダブルクォート内でも `$()` やバッククォートを展開するので、
 * エスケープしない名前はコマンドインジェクションの経路になる。ダブルクォート内でも有効なままの文字を
 * エスケープする（安全な名前——実在するものはすべてそう——は変化しない）。対象は POSIX のみ: Windows の
 * `shell: true` は cmd.exe で、そこではバックスラッシュによるエスケープは効かず、`%VAR%` はダブル
 * クォート内でも展開される——Windows のディレクトリ名には `"` を含められないので突破できる面は狭いが、
 * このエスケープは cmd.exe に対して完全な封印ではない。
 * 【補足】`\`, `"`, `$`, バッククォートの前に `\` を付けて `"..."` で囲む。`$&` は置換文字列内で
 * 「一致した文字列全体」を表す。
 */
function shellArg(dir: string): string {
  return `"${dir.replace(/[\\"$`]/g, '\\$&')}"`;
}

/** The build command for a dir: the root package takes no `--workspace`. （ディレクトリのビルドコマンド。ルートパッケージには `--workspace` を付けない。） */
function buildCommand(dir: string): string {
  return dir === '.'
    ? 'npm run build'
    : `npm run build --workspace=${shellArg(dir)}`;
}
/** The test command for a dir: the root package takes no `--workspace`. （ディレクトリのテストコマンド。ルートパッケージには `--workspace` を付けない。） */
function testCommand(dir: string): string {
  return dir === '.' ? 'npm test' : `npm test --workspace=${shellArg(dir)}`;
}
/**
 * The command that runs only `dir`'s tests related to the diff. `npm exec`
 * runs it in the workspace, with the root's `vitest` — selection admits a
 * suite only where that is the one its `npm test` runs (`sameVitest`).
 * `--yes=false` overrides the run env's `npm_config_yes`, so a missing
 * `vitest` is an error rather than a silent install. The paths are
 * `PATH_TOKEN_RE`-clean, so quoting them is enough.
 *
 * 日本語
 * `dir` のテストのうち diff に関連するものだけを実行するコマンド。`npm exec` はワークスペース内で、
 * ルートの `vitest` を使って実行する——選択処理は、それがそのスイートの `npm test` が実行するのと同じ
 * vitest である場合にだけスイートを受け入れる（`sameVitest`）。`--yes=false` は実行環境の
 * `npm_config_yes` を上書きするので、`vitest` が無ければ黙ってインストールせずにエラーになる。
 * パスは `PATH_TOKEN_RE` で安全性が確認済みなので、クォートするだけで足りる。
 * 【補足】生成例: `npm exec --workspace="packages/core" --yes=false -- vitest related --run "src/a.ts"`。
 */
function relatedCommand(dir: string, selection: RelatedSelection): string {
  const workspace = dir === '.' ? '' : ` --workspace=${shellArg(dir)}`;
  const config = selection.config ? ` --config "${selection.config}"` : '';
  return (
    `npm exec${workspace} --yes=false -- vitest related --run${config} ` +
    selection.paths.map((p) => `"${p}"`).join(' ')
  );
}
/** `relatedCommand`'s grammar; the dir is its first group. （`relatedCommand` の文法。ディレクトリが第 1 キャプチャグループ。） */
// 【補足】`(?![-/])` は否定先読みで、パスや config が `-`（フラグに見える）や `/`（絶対パス）で
// 始まることを禁じる。保存済みコマンドをシェルで再実行する前の検証にも使われる（TEST_COMMAND_RE）。
const RELATED_COMMAND_RE =
  /^npm exec(?: --workspace="([\w@./-]+)")? --yes=false -- vitest related --run(?: --config "(?![-/])[\w@./-]+")?(?: "(?![-/])[\w@./-]+")+$/;

/** The dir a related run ran in (`.` for the root), or undefined for a whole suite. （関連テスト実行が走ったディレクトリ（ルートなら `.`）。スイート全体の実行なら undefined。） */
export function relatedTestDir(command: string): string | undefined {
  const m = RELATED_COMMAND_RE.exec(command);
  return m ? (m[1] ?? '.') : undefined;
}

/**
 * Whether a run found no test to run: vitest prints this and exits 0, unlike
 * a whole suite that collects nothing (exit 1), so the exit code cannot say
 * it. Every reader of that fact shares this predicate — one reworded message
 * is one edit.
 *
 * 日本語
 * 実行が対象テストを 1 つも見つけなかったか: vitest はこのメッセージを出して終了コード 0 で終わる
 * （何も収集しないスイート全体の実行は終了コード 1）ので、終了コードでは判別できない。この事実を読む
 * 箇所はすべてこの判定関数を共有する——メッセージの文言が変わっても修正は 1 箇所で済む。
 */
export function foundNoTests(output: string | undefined): boolean {
  return /No test files found/.test(output ?? '');
}

/**
 * The whole-suite command a related run stands in for (`npm test
 * --workspace="<dir>"`), or undefined for a command that is not one.
 *
 * 日本語
 * 関連テスト実行が代わりを務めている、スイート全体のコマンド（`npm test --workspace="<dir>"`）。
 * 関連テスト実行のコマンドでなければ undefined。
 */
export function suiteCommandOf(command: string): string | undefined {
  const dir = relatedTestDir(command);
  return dir === undefined ? undefined : testCommand(dir);
}

/**
 * Each suite's test command for one run: the related run where `relatedTests`
 * selects one, the whole suite otherwise. The fresh run and `--resume` build
 * it from the same tree and plan, so a continuation runs what the first call
 * would have.
 *
 * 日本語
 * 1 回の実行における各スイートのテストコマンド: `relatedTests` が選択できれば関連テスト実行、
 * そうでなければスイート全体。新規実行と `--resume` は同じツリーとプランからこれを組み立てるので、
 * 継続実行は最初の呼び出しが実行したはずのものを実行する。
 *
 * 【補足】戻り値は 3 つの関数を持つオブジェクト（クロージャで related の状態を共有する）:
 *   - commandFor(dir): そのディレクトリで実行するテストコマンド
 *   - wholeReason(dirs): 絞り込めたはずのスイートが diff 全体の理由で全体実行になった理由
 *   - bailReason(dirs): 個別の理由で絞り込みを諦めた理由（最初に見つかったもの）
 * `Pick<T, K>` は型 T からプロパティ K だけを取り出したユーティリティ型。
 */
function testCommands(
  root: string,
  args: Pick<ToolchainRunArgs, 'changedFiles' | 'renamedFrom'>,
  scope: { globs: string[]; singleRoot: boolean; graph: WorkspacePackage[] },
): {
  commandFor: (dir: string) => string;
  /** Why the suites in `dirs` that could have run related ran whole. （`dirs` のうち関連テストで実行できたはずのスイートが全体実行になった理由。） */
  wholeReason: (dirs: string[]) => string | undefined;
  /** Why nothing in `dirs` was narrowed, when something could have been. （絞り込めたはずなのに `dirs` のどれも絞り込まれなかった理由。） */
  bailReason: (dirs: string[]) => string | undefined;
} {
  const related = relatedTests({
    root,
    changed: args.changedFiles,
    renamedFrom: args.renamedFrom ?? [],
    ownerOf: (file) =>
      scope.singleRoot ? null : workspaceDirFor(file, scope.globs),
    reachOf: (dir) => dependencyClosure([dir], scope.graph),
  });
  return {
    commandFor: (dir) => {
      const selection = related.select(dir);
      if (!selection) return testCommand(dir);
      // Only a command the grammar reads back: a dir outside it would run
      // narrowed with nothing in `relatedTests` to say so.
      // 日本語
      // 文法（RELATED_COMMAND_RE）で読み戻せるコマンドだけを使う: 文法外のディレクトリだと、絞り込んで
      // 実行されたことを `relatedTests` 側で示すものが何も無くなってしまう。
      const command = relatedCommand(dir, selection);
      return RELATED_COMMAND_RE.test(command) ? command : testCommand(dir);
    },
    // The diff-level reason publishes only where a suite that could have
    // narrowed did so BECAUSE of it; a suite that could never narrow under
    // any diff is not evidence for it.
    // 日本語
    // diff 全体レベルの理由は、絞り込めたはずのスイートが「その理由のせいで」絞り込まなかった場合にだけ
    // 公表する。どんな diff でも絞り込めないスイートは、その理由の証拠にならない。
    wholeReason: (dirs) =>
      related.reason !== undefined &&
      dirs.some(
        (d) =>
          related.narrowable(d) && related.bailReason(d) === related.reason,
      )
        ? related.reason
        : undefined,
    bailReason: (dirs) => {
      for (const dir of dirs) {
        if (!related.narrowable(dir)) continue;
        const bail = related.bailReason(dir);
        // The diff-level reason has its own sentence.
        // 日本語
        // diff 全体レベルの理由には専用の文（wholeSuiteSentence）があるのでここでは除く。
        if (bail !== undefined && bail !== related.reason) return bail;
      }
      return undefined;
    },
  };
}

/** A test command as prose names it: a related run by its dir. （文章中でのテストコマンドの呼び名。関連テスト実行はディレクトリ名で呼ぶ。） */
const commandName = (command: string): string => {
  const dir = relatedTestDir(command);
  return dir === undefined ? command : `${dirName(dir)} (related tests)`;
};

/** An outstanding entry: a workspace dir, or a test command, as prose. （未完了エントリ（ワークスペースのディレクトリまたはテストコマンド）の文章中での呼び名。） */
const outstandingName = (item: string): string =>
  item === '.' ? dirName(item) : commandName(item);

/** A dir as prose names it: the root is not a workspace. （文章中でのディレクトリの呼び名。ルートはワークスペースではないので "the root package" と呼ぶ。） */
export const dirName = (dir: string): string =>
  dir === '.' ? 'the root package' : dir;

/**
 * Why every suite ran whole, for the note — when one could have run related.
 * Structural too (`wholeSuiteReason`), since a continuation rewrites the note.
 *
 * 日本語
 * すべてのスイートが全体実行になった理由を note（レポートの説明文）用に表す——関連テストで実行できた
 * スイートがあった場合のみ。継続実行は note を書き直すので、構造化フィールド（`wholeSuiteReason`）にも
 * 保存する。
 */
function wholeSuiteSentence(reason: string | undefined): string {
  return reason
    ? ` Every suite ran whole, not only the tests related to the diff, because ${reason}.`
    : '';
}

/** Why nothing was narrowed, for the note — actionable, unlike a bare timeout. （何も絞り込まれなかった理由を note 用に表す——単なるタイムアウトと違い対処可能な情報になる。） */
function narrowNoneSentence(bail: string | undefined): string {
  return bail
    ? ` No suite's tests were narrowed to the diff (vitest related): ${bail}.`
    : '';
}

/** The dirs whose suite ran only its related tests, sorted. （関連テストだけを実行したスイートのディレクトリ（重複除去・ソート済み）。） */
function relatedDirs(test: CommandResult[]): string[] {
  const dirs = test
    .map((t) => relatedTestDir(t.command))
    .filter((d): d is string => d !== undefined);
  return [...new Set(dirs)].sort();
}

/**
 * What the related runs leave out, for the note. A related run that found
 * nothing to run passes (vitest's `passWithNoTests`), and "Everything
 * passed" beside it must not read as a suite that ran.
 *
 * 日本語
 * 関連テスト実行が対象外にしたものを note 用に説明する。実行対象が何も無かった関連テスト実行は成功
 * 扱いになる（vitest の `passWithNoTests`）ので、その横の "Everything passed" がスイートが実行された
 * かのように読まれてはならない。
 */
function relatedTestsSentence(test: CommandResult[]): string {
  // A run killed at its deadline returned no verdict, one that failed
  // without naming a failing test file crashed before any, and one that found
  // nothing ran nothing: none is coverage. The timeout and the failure have
  // their own sentences; the empty run gets the second one below.
  // 日本語
  // 期限で強制終了された実行は判定を返しておらず、失敗したテストファイルを挙げずに失敗した実行は
  // テストに到達する前にクラッシュしており、何も見つけなかった実行は何も実行していない: どれもカバレッジ
  // ではない。タイムアウトと失敗には専用の文があり、空の実行は下の 2 つ目の文で扱う。
  // 【補足】none = 「No test files found」で成功した dir、ran = タイムアウトせず成功したか失敗ファイルを
  // 特定できた dir（none を除く）。
  const none = relatedDirs(
    test.filter(
      (t) => t.exitCode === 0 && /No test files found/.test(t.output),
    ),
  );
  const ran = relatedDirs(
    test.filter(
      (t) =>
        !t.timedOut && (t.exitCode === 0 || (t.failingFiles?.length ?? 0) > 0),
    ),
  ).filter((d) => !none.includes(d));
  const names = (dirs: string[]): string => dirs.map(dirName).join(', ');
  return (
    (ran.length > 0
      ? ` In ${names(ran)}, only the tests related to the diff ran ` +
        '(`vitest related`: the tests that import a changed file, name one, ' +
        'or import a module that names one) — not the whole suite. A test ' +
        'that reads a changed file without naming it, lists a directory, or ' +
        'builds the name at run time is not among them.'
      : '') +
    (none.length > 0
      ? ` In ${names(none)}, no test is related to the diff, so none ran.`
      : '')
  );
}
/**
 * The installer a repo's lockfile calls for, or null when it commits neither.
 * `pnpm-lock.yaml` alone means pnpm. Beside a `package-lock.json` (a repo
 * mid-migration commits both) the root manifest's `packageManager` decides,
 * and anything but `pnpm@…` keeps npm, so an npm repo installs exactly as
 * before. Only the install differs: scripts still run through `npm run`.
 *
 * 日本語
 * リポジトリのロックファイルが求めるインストーラー。どちらもコミットされていなければ null。
 * `pnpm-lock.yaml` だけなら pnpm。`package-lock.json` と並んでいる場合（移行途中のリポジトリは両方を
 * コミットしている）はルートマニフェストの `packageManager` で決め、`pnpm@…` 以外なら npm のままに
 * するので、npm のリポジトリは以前とまったく同じようにインストールされる。違うのはインストールだけで、
 * スクリプトは引き続き `npm run` で実行する。
 * 【補足】戻り値型 `'npm' | 'pnpm' | null` は文字列リテラル型のユニオン（Java の enum に近い使い方）。
 * package.json の読み込み・解析に失敗した場合も npm にフォールバックする。
 * 呼び出し元: build-test.ts, test-efficacy.ts、本ファイルの npmInstallComplete() など。
 */
export function lockfileInstaller(root: string): 'npm' | 'pnpm' | null {
  const npmLock = existsSync(join(root, 'package-lock.json'));
  if (!existsSync(join(root, 'pnpm-lock.yaml'))) return npmLock ? 'npm' : null;
  if (!npmLock) return 'pnpm';
  try {
    const manager: unknown = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8'),
    )?.packageManager;
    return typeof manager === 'string' && manager.startsWith('pnpm@')
      ? 'pnpm'
      : 'npm';
  } catch {
    return 'npm';
  }
}

/**
 * The installer's completeness marker — `npm ci` writes
 * `node_modules/.package-lock.json`, and pnpm `node_modules/.modules.yaml`,
 * only once the tree is fully materialised. This is the gate the install
 * phase below reads, exported so `prebuild.ts` answers the fetch report's
 * `installed` off the SAME predicate: the report and Agent 7 can never
 * disagree about whether the tree needs an install.
 *
 * 日本語
 * インストーラーの完了マーカー——`npm ci` は `node_modules/.package-lock.json` を、pnpm は
 * `node_modules/.modules.yaml` を、ツリーが完全に展開されたときにだけ書く。これは下のインストール
 * フェーズが読むゲートであり、`prebuild.ts` が fetch レポートの `installed` を「同じ」判定で答えられる
 * ようエクスポートしている: レポートと Agent 7 が、ツリーにインストールが必要かどうかで食い違うことは
 * 決してない。
 */
export function npmInstallComplete(root: string): boolean {
  const marker =
    lockfileInstaller(root) === 'pnpm' ? '.modules.yaml' : '.package-lock.json';
  return existsSync(join(root, 'node_modules', marker));
}
/**
 * The one grammar `testCommand` above emits. Exported for the `--resume`
 * shape gate: a continuation re-executes report-stored `test[].command`
 * strings verbatim under `shell: true`, and the run-identity check pins a
 * report to this run's TREE, not to this program's authorship — a report
 * edited in place keeps its identity. Anything outside the emitter's own
 * grammar is therefore refused before it can be re-run — and `test-delta`
 * imports this same predicate for the report commands it re-runs: one
 * grammar, beside the emitter, for every site that hands a stored command
 * to a shell, so a grammar change cannot silently diverge the two gates.
 * The character class covers every workspace dir this repo shape produces;
 * a dir exotic enough to fall outside it costs that report its resume (a
 * named refusal, pointing at a fresh run), never a verbatim re-execution.
 * The related run (`relatedCommand`) is the second form: its paths are
 * quoted tokens of the same character class, none of them a flag.
 *
 * 日本語
 * 上の `testCommand` が出力する唯一の文法。`--resume` の形状ゲート用にエクスポートしている: 継続実行は
 * レポートに保存された `test[].command` 文字列を `shell: true` でそのまま再実行し、実行の同一性チェックは
 * レポートをこの実行の「ツリー」に紐付けるだけで、このプログラムが書いたことまでは保証しない——
 * その場で編集されたレポートも同一性を保ってしまう。したがって出力側自身の文法から外れるものは再実行前に
 * 拒否する——そして `test-delta` も、再実行するレポートコマンドのためにこの同じ判定を import する:
 * 保存済みコマンドをシェルに渡すすべての箇所に対して、出力側の隣に 1 つの文法を置くことで、文法の変更が
 * 2 つのゲートを黙って食い違わせることはない。
 * 文字クラスは、このリポジトリ形状が生むすべてのワークスペースディレクトリをカバーする。そこから外れる
 * ほど特殊なディレクトリは、そのレポートの再開を失う（新規実行を促す名前付きの拒否）だけで、そのまま
 * 再実行されることは決してない。
 * 関連テスト実行（`relatedCommand`）が 2 つ目の形式: そのパスは同じ文字クラスのクォートされたトークンで、
 * どれもフラグではない。
 * 【補足】`/.../.source` で正規表現リテラルのパターン文字列を取り出し、`|` で 2 つを連結して新しい
 * RegExp を作っている（シェルインジェクション対策の許可リスト）。
 */
export const TEST_COMMAND_RE = new RegExp(
  `${/^npm test(?: --workspace="[\w@./-]+")?$/.source}|${RELATED_COMMAND_RE.source}`,
);

/**
 * Workspace packages the compiler said it could not resolve.
 *
 * Only names that belong to a workspace of *this* repo are returned. A missing
 * third-party module is a broken install or a genuine defect in the diff — not
 * something a wider build set can fix — and widening on it would loop.
 *
 * 日本語
 * コンパイラが解決できなかったと報告したワークスペースパッケージ。
 *
 * 「この」リポジトリのワークスペースに属する名前だけを返す。サードパーティモジュールの欠落は、壊れた
 * インストールか diff 自体の本物の欠陥であり、ビルド対象を広げて直せるものではない——それで広げると
 * 無限ループになる。
 * 【補足】ビルド失敗時に、未ビルドの依存ワークスペースを特定してビルド集合（buildSet）を広げ再試行する
 * ために使う（runNpmToolchain 内）。build-test.ts からも再エクスポートされている。
 */
export function unresolvedWorkspaceDeps(
  output: string,
  packages: WorkspacePackage[],
): string[] {
  const known = new Map(packages.map((p) => [p.name, p.dir]));
  const found = new Set<string>();
  // `error TS2307: Cannot find module '@scope/workspace' or its corresponding
  // type declarations.` — and the same shape from a bundler.
  // 日本語
  // TypeScript の `error TS2307: Cannot find module '@scope/workspace' ...` と、バンドラー
  // （esbuild 等の `Could not resolve "..."`）が出す同じ形のエラーを拾う。
  const re = /Cannot find module '([^']+)'|Could not resolve "([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(output)) !== null) {
    const name = m[1] ?? m[2];
    if (!name) continue;
    // `@scope/pkg/sub` resolves against the package `@scope/pkg`.
    // 日本語
    // `@scope/pkg/sub` はパッケージ `@scope/pkg` に対して解決される（スコープ付きは先頭 2 要素、
    // それ以外は先頭 1 要素がパッケージ名）。
    const base = name.startsWith('@')
      ? name.split('/').slice(0, 2).join('/')
      : name.split('/')[0];
    if (known.has(base)) found.add(base);
  }
  return [...found];
}

/** Did this command exit cleanly? A timeout's exitCode is null, not 0. （コマンドは正常終了したか？ タイムアウト時の exitCode は 0 ではなく null。） */
const succeeded = (r: CommandResult): boolean => r.exitCode === 0;

/**
 * The sentence a report must open with when the install exited non-zero and
 * left a usable tree anyway.
 *
 * Shared, because a CONTINUATION owes it too and the first cut of `--resume`
 * dropped it: the merged note replaced the previous one wholesale, so a report
 * carrying `install.exitCode: 1` arrived at the agent with nothing telling it
 * that failure is infrastructure — and the brief's standing rule is to
 * correlate failures with the diff. The structured field alone was already
 * judged insufficient here (that is why the fresh path prepends this on every
 * return); a continuation is not the place to start relying on it.
 *
 * 日本語
 * インストールが非 0 で終了したものの、使えるツリーは残した場合に、レポートの冒頭に置かなければ
 * ならない文。
 *
 * 共有しているのは、継続実行（CONTINUATION）もこの文を出す義務があり、`--resume` の最初の実装では
 * それが落ちていたからだ: マージ後の note が前の note を丸ごと置き換えたため、`install.exitCode: 1` を
 * 持つレポートが、その失敗はインフラ由来だと伝えるものを何も持たずにエージェントに届いた——そして
 * ブリーフの基本ルールは「失敗を diff と関連付けよ」だ。構造化フィールドだけでは不十分だとここでは既に
 * 判断されている（だから新規実行のパスはすべての return でこれを前置する）。継続実行でそれに頼り
 * 始めるべきではない。
 */
function installFailureFraming(install: CommandResult | null): string {
  if (!install || install.exitCode === 0) return '';
  return (
    `\`${install.command}\` exited ${install.exitCode} but left a usable ` +
    '`node_modules`, so the run went ahead. ' +
    'The install failure is an environment/infrastructure result — report it as ' +
    'informational, never as a Critical, and never against this PR. '
  );
}

/**
 * What a skipped root build left undone, for the note: `work` is the script
 * it hands off to, or the root build's own text when it chains more than one
 * command. Says what the skip was based on — the script was TAKEN for a
 * whole-monorepo build, read off its text — and what that leaves unknown,
 * rather than claiming what neither the text nor the manifests can show.
 *
 * 日本語
 * スキップしたルートビルドがやり残したことを note 用に説明する: `work` はそれが処理を委ねるスクリプト、
 * または複数のコマンドを連結している場合はルートビルド自身のテキスト。スキップの根拠——そのスクリプトを
 * テキストから「モノレポ全体のビルドと判断した」こと——と、それによって分からなくなることを述べ、
 * テキストからもマニフェストからも示せないことは主張しない。
 */
function rootBuildSkipNote(work: string): string {
  return (
    ` The root \`build\` did not run: it runs \`${work}\`, taken for a build of ` +
    'every workspace, and this run built only the ones in `buildSet`. Whatever ' +
    `else \`${work}\` does did not run either — a failure over a file it writes ` +
    'may come from that, not from the diff.'
  );
}

/**
 * How a failed command died, when it died of memory: of heap exhaustion, or
 * SIGKILLed from outside. One precedence — heap first — so the build arm, the
 * test arm and a continuation say the same thing about the same command.
 *
 * 日本語
 * 失敗したコマンドがメモリが原因で死んだ場合の死に方: ヒープ枯渇か、外部からの SIGKILL か。優先順位は
 * 1 つ——ヒープが先——にして、ビルド側・テスト側・継続実行が同じコマンドについて同じことを言うように
 * する。
 * 【補足】判定は lib/heap.ts の ranOutOfHeap() / killedFromOutside()。タイムアウトは対象外（undefined）。
 */
function memoryDeath(r: CommandResult): 'heap' | 'killed' | undefined {
  if (r.timedOut) return undefined;
  if (ranOutOfHeap(r)) return 'heap';
  return killedFromOutside(r) ? 'killed' : undefined;
}

// 【補足】メモリ死の種類ごとの説明文（note 用、英語のままエージェントへ渡る）。`as const` で各値を
// 変更不可のリテラル型として固定する（Java の static final 定数に近い）。
const MEMORY_DEATH = {
  heap: 'ran out of JavaScript heap.',
  killed:
    "was killed (SIGKILL) — most often the kernel's OOM killer or a memory cap.",
} as const;

/**
 * What to make of a memory death. `reached`: whether the diff can have
 * changed what the command compiles or runs — a package it changes, one that
 * depends on such a package, or the root when it changes a root-level file.
 * Only a command outside that reach is called infrastructure outright: a type
 * too big to compile surfaces in its consumers' compile, exactly as a
 * breaking one does.
 *
 * 日本語
 * メモリ死をどう解釈するか。`reached`: diff がそのコマンドのコンパイル対象・実行対象を変えうるか——
 * diff が変更するパッケージ、それに依存するパッケージ、あるいはルートレベルのファイルを変更する場合の
 * ルート。その到達範囲の「外」のコマンドだけを無条件にインフラ由来と呼ぶ: コンパイルできないほど
 * 大きな型は、破壊的な型変更と同じく、その利用側のコンパイルで表面化するからだ。
 */
function memoryDeathVerdict(reached: boolean): string {
  return reached
    ? "It is within the diff's reach: if what the diff adds can grow the compile or " +
        'the run — a deeply recursive or very large type, a big generated file, a ' +
        'suite that holds far more — that is a finding; otherwise it is an ' +
        'infrastructure result — report it as informational.'
    : 'That is an infrastructure result, not a defect in the diff — report it as ' +
        'informational.';
}

/**
 * The note's sentences for failed commands that did not time out, split by
 * `memoryDeath`. Shared by the fresh run's test phase and by a continuation,
 * whose note REPLACES the fresh one — a split only the fresh path made would
 * be undone by the first `--resume`. Every suite ran because the diff reaches
 * it (the test scope is the reverse-dependency closure of what it changes),
 * and a continuation cannot recompute the reach of a carried build failure,
 * so a memory death here gets the reached verdict: the one that cannot
 * certify a death the diff caused away.
 *
 * 日本語
 * タイムアウトしなかった失敗コマンドについての note の文を、`memoryDeath` で分類して作る。新規実行の
 * テストフェーズと継続実行の両方で共有する。継続実行の note は新規実行の note を「置き換える」ので、
 * 新規実行のパスだけが分類していると最初の `--resume` で元に戻ってしまう。どのスイートも diff が到達する
 * から実行されている（テスト範囲は変更対象の逆依存閉包）し、継続実行は持ち越したビルド失敗の到達範囲を
 * 再計算できないので、ここでのメモリ死には「到達済み」の判定を与える: diff が引き起こした死をインフラ
 * のせいだと言い逃れられない側の判定だ。
 * 【補足】戻り値は空文字を除いた文の配列（`.filter(Boolean)` で falsy な要素を除去）。
 */
function failureSentences(failures: CommandResult[]): string[] {
  const heap = failures.filter((r) => memoryDeath(r) === 'heap').length;
  const killed = failures.filter((r) => memoryDeath(r) === 'killed').length;
  const defects = failures.length - heap - killed;
  return [
    defects > 0
      ? `${defects} command(s) failed. Correlate each error with the diff: a failure ` +
        'in a file the PR changed is a Critical; one in a file it did not touch is ' +
        'pre-existing.'
      : '',
    heap > 0 ? `${heap} command(s) ${MEMORY_DEATH.heap}` : '',
    killed > 0
      ? `${killed} command(s) ${MEMORY_DEATH.killed.replace('was', 'were')}`
      : '',
    heap + killed > 0 ? memoryDeathVerdict(true) : '',
  ].filter(Boolean);
}

/**
 * Continue a previous call's run: the suites it could not reach, and the ones
 * it killed on a deadline its budget had shortened.
 *
 * Install and build are NOT re-run. That is the whole point of a continuation —
 * the tree the previous call installed and compiled is still there, and paying
 * for it again inside a second 600s ceiling would leave no room for the suites
 * this call exists to run. It also means a continuation cannot repair a tree
 * the previous call left half-built, which is why it refuses that case below
 * rather than running suites against artifacts that were never compiled.
 *
 * 日本語
 * 前回の呼び出しの実行を続ける: 到達できなかったスイートと、予算で短縮された期限で強制終了した
 * スイートを実行する。
 *
 * インストールとビルドは再実行「しない」。それこそが継続実行の目的だ——前回の呼び出しがインストールし
 * コンパイルしたツリーはまだ残っており、2 回目の 600 秒上限の中で再びそれを払うと、この呼び出しが
 * 本来実行すべきスイートの余地が無くなる。これは同時に、前回の呼び出しが中途半端にビルドしたツリーを
 * 継続実行では修復できないことも意味する。だからコンパイルされなかった成果物に対してスイートを実行する
 * のではなく、下でそのケースを拒否する。
 *
 * 【補足】処理の流れ:
 *   1. 前回が npm ツールチェーンでない / 未ビルドのパッケージがある → 再開不可の note を付けて返す
 *   2. 作業リストを作る: (a) 短縮期限で打ち切られたコマンドの再試行 → (b) 未実行の影響ワークスペース →
 *      (c) 未実行の依存側ワークスペース。何も無ければ状況に応じた「再開するものが無い」note を返す
 *   3. 予算が BUDGET_MIN_ATTEMPT_MS を下回るまで順に exec で実行（各コマンドの期限は残り予算で頭打ち）
 *   4. 再試行結果で前回の暫定結果を置き換えて test[] をマージし、testScope の caveat（注意書き）を再構築
 *   5. ok / timedOut / note などを再計算した BuildTestReport を返す
 * 呼び出し元: 本ファイルの runNpmToolchain()（args.previous があるとき）。
 */
function resumeNpmToolchain(
  args: ToolchainRunArgs,
  previous: BuildTestReport,
): BuildTestReport {
  const { root, exec } = args;
  const perCommandMs = args.timeout * 1000;
  const callBudgetMs =
    (args.budget ?? Math.max(args.timeout, DEFAULT_WHOLE_CALL_BUDGET_S)) * 1000;
  const runStarted = Date.now();
  const remainingMs = (): number => callBudgetMs - (Date.now() - runStarted);

  // 【補足】前回レポートをスプレッド構文（`...previous`）でコピーし、note だけ追記した新しいオブジェクトを
  // 作る（元のオブジェクトは変更しない）。早期リターン用。
  const withNote = (note: string): BuildTestReport => ({
    ...previous,
    note: previous.note ? `${previous.note} ${note}` : note,
  });

  if (previous.toolchain !== 'npm') {
    return withNote(
      'Nothing to resume: the run being continued did not scope an npm ' +
        'toolchain, so it never had suites to leave unrun.',
    );
  }
  if (previous.notBuilt?.length) {
    // A suite against artifacts that were never compiled manufactures failures
    // the diff did not cause — the exact cascade the build phase's own budget
    // stop exists to prevent. A continuation skips the build, so it cannot
    // clear this; say so instead of pretending.
    // 日本語
    // コンパイルされなかった成果物に対してスイートを実行すると、diff が原因ではない失敗をでっち上げる
    // ——ビルドフェーズ自身の予算停止が防ぐために存在する連鎖そのものだ。継続実行はビルドを飛ばすので
    // これを解消できない。取り繕わずにそう伝える。
    return withNote(
      `Cannot resume the suites: the run being continued left ` +
        `${previous.notBuilt.join(', ')} unbuilt, and a suite run against ` +
        `packages that were never compiled measures nothing about the diff. ` +
        `Re-run build-test without --resume.`,
    );
  }

  // Three kinds of unfinished work, in the order that spends the budget best:
  // the suites a shortened deadline killed first (they are the expensive ones,
  // and they now get a full deadline), then the AFFECTED suites the budget
  // never reached, then the dependents. The affected-first partition is the
  // fresh path's own invariant re-applied — "the changed workspace's own
  // suite is the highest-value one and must be unstarvable" — and the resume
  // path used to drop it: `notRun` is stored in scope (alphabetical) order,
  // so across a chain of continuations every alphabetical dependent could
  // take a full deadline while the changed workspace's suite was ordered
  // last into the budget's worst tail, every round, until the continuation
  // cap ended the chain with the one suite the diff changed never run.
  // 日本語
  // 未完了の作業は 3 種類あり、予算を最も有効に使う順に並べる: まず短縮された期限で強制終了された
  // スイート（高コストなスイートであり、今度は完全な期限を与えられる）、次に予算が届かなかった「影響を
  // 受けた」スイート、最後に依存側のスイート。影響スイート優先の分割は、新規実行パス自身の不変条件
  // ——「変更されたワークスペース自身のスイートが最も価値が高く、決して飢餓状態にしてはならない」——の
  // 再適用であり、再開パスはかつてそれを落としていた: `notRun` はスコープ順（アルファベット順）で保存
  // されるので、継続実行の連鎖を通じて、アルファベット順で前の依存スイートが毎回完全な期限を取り、変更
  // されたワークスペースのスイートは毎ラウンド予算の最悪の末尾に回され、ついには継続回数の上限で連鎖が
  // 終わり、diff が変更した唯一のスイートが一度も実行されないままになっていた。
  const retryCommands = previous.test
    .filter((t) => t.clamped)
    .map((t) => t.command);
  const affectedSet = new Set(previous.affected);
  const pendingDirs = [...(previous.testScope?.notRun ?? [])];
  const orderedPending = [
    ...pendingDirs.filter((d) => affectedSet.has(d)),
    ...pendingDirs.filter((d) => !affectedSet.has(d)),
  ];
  const commands = testCommands(root, args, scopeOf(root));
  const work: Array<{ command: string; dir: string | null }> = [
    ...retryCommands.map((command) => ({ command, dir: null })),
    ...orderedPending.map((dir) => ({
      command: commands.commandFor(dir),
      dir,
    })),
  ];
  if (work.length === 0) {
    // "Every suite ran" and "no suite ever ran" both reach here with nothing
    // to do, and they are opposite facts. A run that ended before its test
    // phase — a failed install, the disk-space gate, a budget spent during the
    // build, or a deliberate --build-only probe — carries neither a test scope
    // nor any test result, and a continuation cannot manufacture one: the
    // scope it would run is computed by the phase that never happened. Saying
    // it reached every suite would be this PR's own Chinese-placeholder defect
    // in English — prose asserting the opposite of the evidence beside it.
    //
    // But the SAME shape also belongs to a run that finished: a single-root
    // package with no test script completes with `test: []` and no scope,
    // and calling that "ended before its test phase" was self-contradictory
    // beside its own carried note ("defines no test script, so no tests
    // ran") — and its re-run advice re-derived the same zero-suite answer at
    // the price of a full fresh install+build. The split is structural:
    // `buildOnly` marks the deliberate probe, `ok: false` marks the runs
    // that died early (failed install, disk gate, budget in the build);
    // an `ok: true` non-probe with no scope and no results ran to
    // completion and simply had nothing to run. The third signal,
    // `endedBeforeTests`, covers the shape the other two cannot: a
    // single-root run whose budget fell below the attempt floor before the
    // first suite — build green (`ok: true`), no probe, no scope — where
    // only the fresh path's own stamp knows the phase ran nothing it was
    // supposed to run.
    //
    // 日本語
    // 「全スイートを実行済み」と「どのスイートも実行していない」は、どちらもやることが無い状態でここに
    // 来るが、正反対の事実だ。テストフェーズより前に終わった実行——インストール失敗、ディスク容量ゲート、
    // ビルド中の予算切れ、意図的な --build-only の調査——はテストスコープもテスト結果も持たず、継続実行は
    // それを作り出せない: 実行すべきスコープは、実行されなかったフェーズが計算するものだからだ。
    // 全スイートに到達したと言えば、この PR 自身の「中国語プレースホルダー」欠陥を英語で繰り返すことに
    // なる——横にある証拠と正反対のことを主張する文章だ。
    //
    // しかし「同じ」形は完了した実行にも当てはまる: test スクリプトを持たない単一ルートのパッケージは
    // `test: []` でスコープ無しのまま完了し、それを「テストフェーズ前に終了した」と呼ぶのは、持ち越した
    // 自身の note（「test スクリプトが定義されていないのでテストは実行されなかった」）と矛盾していた——
    // しかもその再実行の助言は、完全な新規インストール＋ビルドの代価を払って同じ「スイート 0 件」の答えを
    // 導き直すだけだった。区別は構造的に行う: `buildOnly` は意図的な調査、`ok: false` は早期に死んだ実行
    // （インストール失敗、ディスクゲート、ビルド中の予算切れ）を表す。スコープも結果も無い `ok: true` の
    // 非調査実行は、最後まで走って単に実行するものが無かったのだ。3 つ目のシグナル `endedBeforeTests` は、
    // 他の 2 つでは捉えられない形をカバーする: 最初のスイートの前に予算が試行下限を下回った単一ルートの
    // 実行——ビルドは成功（`ok: true`）、調査ではない、スコープ無し——で、フェーズが実行すべきものを何も
    // 実行しなかったことを知っているのは新規実行パス自身の印だけである。
    const neverTested = previous.test.length === 0 && !previous.testScope;
    const endedEarly =
      neverTested &&
      (previous.buildOnly === true ||
        previous.ok === false ||
        previous.endedBeforeTests === true);
    return withNote(
      endedEarly
        ? 'Nothing to resume: the run being continued ended before its test ' +
            'phase, so it left no scope to continue — no suite ran. Re-run ' +
            'build-test without --resume.'
        : neverTested
          ? 'Nothing to resume: the run being continued completed with no ' +
            'suite to run.'
          : 'Nothing to resume: the run being continued reached every suite ' +
            'in scope.',
    );
  }

  const ranDirs: string[] = [];
  const fresh: CommandResult[] = [];
  const stillPending: string[] = [];
  /** Retries the budget never reached — they carry no dir, so `notRun` cannot
   *  hold them, and the first cut dropped them from the accounting entirely.
   *  日本語: 予算が届かなかった再試行——ディレクトリを持たないので `notRun` に入れられず、
   *  最初の実装では集計から完全に抜け落ちていた。 */
  const unattemptedRetries: string[] = [];
  for (let i = 0; i < work.length; i++) {
    const { command, dir } = work[i];
    const remaining = remainingMs();
    if (remaining < BUDGET_MIN_ATTEMPT_MS) {
      // Same floor the first call uses: below it an attempt cannot boot npm,
      // and a fake timeout is worse than an honest "still to run".
      //
      // Both kinds of unfinished work are counted here. `notRun` is a list of
      // WORKSPACES, so a retry — which is a command, not a dir — cannot go in
      // it; dropping it on that technicality left a suite that is neither run
      // nor named, and a caveat that miscounted what was left.
      //
      // 日本語
      // 最初の呼び出しと同じ下限: これを下回ると試行しても npm を起動できず、偽のタイムアウトは正直な
      // 「まだ実行していない」より悪い。
      //
      // 未完了の作業は 2 種類ともここで数える。`notRun` は「ワークスペース」のリストなので、再試行——
      // ディレクトリではなくコマンド——は入れられない。その形式上の理由で捨てると、実行もされず名前も
      // 挙がらないスイートが残り、残作業を数え間違えた caveat になっていた。
      for (const left of work.slice(i)) {
        if (left.dir !== null) stillPending.push(left.dir);
        else unattemptedRetries.push(left.command);
      }
      break;
    }
    // 【補足】各コマンドの期限は「コマンド単位の上限」と「呼び出し全体の残り予算」の小さい方。
    // 残り予算で短縮された期限でタイムアウトした場合は clamped（暫定結果）として印を付け、次の --resume で
    // 完全な期限を与えて再試行する対象にする。exec は ToolchainRunArgs から渡される同期実行関数。
    const deadline = Math.min(perCommandMs, remaining);
    const r = exec(command, root, deadline);
    const clamped = r.timedOut && deadline < perCommandMs;
    fresh.push(clamped ? { ...r, clamped: true } : r);
    if (dir !== null) ranDirs.push(dir);
  }

  // A retried command REPLACES its provisional entry: two entries for one
  // command would double-count in every consumer that walks `test[]` — the
  // failing-file attribution above all — and the older of the two is a result
  // this call exists to supersede.
  // 日本語
  // 再試行したコマンドは暫定エントリを「置き換える」: 1 つのコマンドに 2 つのエントリがあると、`test[]` を
  // 走査するすべての利用側——とりわけ失敗ファイルの帰属判定——で二重計上になり、古いほうはこの呼び出しが
  // 置き換えるために存在する結果だからだ。
  const replaced = new Map(
    fresh
      .filter((r) => retryCommands.includes(r.command))
      .map((r) => [r.command, r]),
  );
  const mergedTest = [
    ...previous.test.map((t) => replaced.get(t.command) ?? t),
    ...fresh.filter((r) => !replaced.has(r.command)),
  ];

  const ranSet = new Set(ranDirs);
  const prevScope = previous.testScope;
  /** Suites this call left provisional: killed again on a shortened deadline,
   *  or never reached. They are what makes a further continuation worth it.
   *  日本語: この呼び出しが暫定のまま残したスイート——短縮期限で再び強制終了されたか、到達されなかった
   *  もの。さらなる継続実行に意味があるのはこれらがあるからだ。 */
  const stillClamped = mergedTest
    .filter((t) => t.clamped)
    .map((t) => t.command);
  let testScope: TestScope | undefined;
  if (prevScope) {
    // The caveat is REWRITTEN, not appended to, for the same staleness reason
    // the note is: the previous call's budget-stop clause names suites as
    // "still to run" that this call just ran, and the dimension brief tells
    // the agent "caveat present ⇒ scope may be incomplete — quote it". The
    // LIVE limitation survives verbatim, a fresh clause is written only while
    // work actually remains, and a chain that finishes with no live
    // limitation ends with the caveat ABSENT — the field's own contract for
    // "the run covers everything the diff can break".
    //
    // STRUCTURAL, not parsed: the fresh path records the scope's own caveat
    // in `liveCaveat`, and this path carries that string through untouched.
    // Both parsing attempts before it lost: an unanchored phrase match read a
    // PR-authored FILENAME as a machine clause, and the anchored fix still
    // fell to a workspace DIR whose name embeds the segment separator plus
    // the clause grammar — the skipped/unmapped producers interpolate dir
    // lists mid-segment with their honest tail after the list, so the
    // fabricated boundary retired the live limitation's tail with the fake
    // clause. Nothing content-matches an opaque carry-through.
    //
    // No parse remains at all. `liveCaveat` present means "the machine
    // appended clauses, and this is the caveat without them"; absent means
    // the fresh path appended nothing, so the whole caveat is live. Both
    // read structurally; neither can be talked out of a limitation by a
    // PR-authored name.
    //
    // 日本語
    // caveat（注意書き）は追記ではなく「書き直す」。note と同じく古くなるからだ: 前回の呼び出しの予算停止
    // の句は、この呼び出しがたった今実行したスイートを「まだ実行していない」と名指ししており、観点ブリーフは
    // エージェントに「caveat がある ⇒ スコープが不完全かもしれない——引用せよ」と伝える。生きている制約は
    // そのまま残し、新しい句は実際に作業が残っている間だけ書き、生きた制約なしで終わる連鎖は caveat が
    // 「無い」状態で終わる——それがこのフィールド自身の「実行は diff が壊しうるすべてをカバーした」という
    // 契約だ。
    //
    // 解析ではなく「構造的」に扱う: 新規実行パスはスコープ自身の caveat を `liveCaveat` に記録し、この
    // パスはその文字列を手を加えずに運ぶ。それ以前の 2 回の解析の試みはどちらも失敗した: アンカーの無い
    // フレーズ一致は PR 作者が付けた「ファイル名」を機械が付けた句として読み、アンカー付きの修正も、名前に
    // セグメント区切りと句の文法を埋め込んだワークスペース「ディレクトリ」に負けた——skipped/unmapped の
    // 生成側はディレクトリ一覧をセグメントの途中に埋め込み、その後ろに正当な末尾が続くので、偽の境界が
    // 生きた制約の末尾を偽の句ごと取り除いてしまった。不透明なまま運ぶ値は、内容一致で騙されようがない。
    //
    // もはや解析はまったく残っていない。`liveCaveat` が存在すれば「機械が句を追記しており、これはそれらを
    // 除いた caveat」を意味し、無ければ新規実行パスが何も追記していないので caveat 全体が生きている。
    // どちらも構造的に読め、どちらも PR 作者の付けた名前によって制約を言いくるめられることはない。
    const liveCaveat =
      prevScope.liveCaveat !== undefined
        ? prevScope.liveCaveat
        : (prevScope.caveat ?? '');
    const liveSegments = liveCaveat === '' ? [] : [liveCaveat];
    const outstanding = [...stillPending, ...unattemptedRetries];
    if (outstanding.length > 0) {
      // The machine clause this call appends. It is REPLACED whole on the
      // next resume — everything outside `liveCaveat` is machine text and is
      // rebuilt, never content-matched — so its internal punctuation carries
      // no structural meaning anymore; it stays one plain clause for the
      // reader, not for any parser.
      // 日本語
      // この呼び出しが追記する機械生成の句。次の再開時には丸ごと「置き換えられる」——`liveCaveat` の外は
      // すべて機械のテキストで再構築され、内容一致されることはない——ので、内部の句読点にはもはや構造上の
      // 意味は無い。パーサーのためではなく読み手のための 1 つの平易な句のままにしておく。
      liveSegments.push(
        `a --resume call ran ${ranDirs.length + replaced.size} more ` +
          `command(s), ${outstanding.length} still to run: ` +
          outstanding.map(outstandingName).join(', '),
      );
    }
    // NOT an else: a resume can leave BOTH unattempted work and suites
    // killed again on a shortened deadline, and an else-if kept the
    // provisional half out of the caveat exactly then — the brief quotes
    // the caveat as the live limitation, so a reader of it alone
    // under-counted the work left. An unattempted retry is already named
    // by the still-to-run segment above; naming its stale clamped entry
    // here too would claim it was "killed" on a deadline this call never
    // gave it, so the provisional segment lists only commands the
    // still-to-run segment does not.
    // 日本語
    // else ではない: 再開は、未試行の作業と短縮期限で再び強制終了されたスイートの「両方」を残しうる。
    // else-if だと、まさにそのときに暫定側の半分が caveat から抜けていた——ブリーフは caveat を生きた制約
    // として引用するので、それだけを読む人は残作業を少なく数えてしまう。未試行の再試行は上の「まだ実行
    // していない」セグメントで既に名指しされている。ここでその古い clamped エントリまで挙げると、この
    // 呼び出しが一度も与えていない期限で「強制終了された」と主張することになるので、暫定セグメントは
    // 「まだ実行していない」セグメントに無いコマンドだけを挙げる。
    const provisionalOnly = stillClamped.filter(
      (c) => !outstanding.includes(c),
    );
    if (provisionalOnly.length > 0) {
      liveSegments.push(
        `a --resume call left ${provisionalOnly.length} command(s) ` +
          `provisional (killed on a budget-shortened deadline): ` +
          `${provisionalOnly.map(commandName).join(', ')}`,
      );
    }
    const caveat = liveSegments.join('; ');
    testScope = {
      workspaces: [...prevScope.workspaces, ...ranDirs].filter(
        (d) => !stillPending.includes(d) || ranSet.has(d),
      ),
      ...(stillPending.length > 0 ? { notRun: stillPending } : {}),
      ...(caveat ? { caveat } : {}),
      // Carried forward so the NEXT continuation is structural too.
      // 日本語: 次の継続実行も構造的に扱えるよう引き継ぐ。
      liveCaveat,
    };
  }

  const timedOut = [
    ...previous.timedOut.filter((c) => !replaced.has(c)),
    ...fresh.filter((r) => r.timedOut).map((r) => r.command),
  ];
  // Recomputed like `relatedTests`: the same diff gives the same reason, and
  // only for a continuation that has suites in hand — a merged run with an
  // empty `test[]` has nothing it can say ran whole.
  // 日本語
  // `relatedTests` と同様に再計算する: 同じ diff なら同じ理由になる。ただしスイートを手にしている継続
  // 実行に限る——`test[]` が空のマージ結果には、全体実行したと言えるものが何も無い。
  const related = relatedDirs(mergedTest);
  const whole =
    mergedTest.length > 0
      ? commands.wholeReason([
          ...(prevScope?.workspaces ?? previous.affected),
          ...pendingDirs,
        ])
      : undefined;
  const notNarrowed =
    mergedTest.length > 0 && related.length === 0
      ? commands.bailReason([
          ...(prevScope?.workspaces ?? previous.affected),
          ...pendingDirs,
        ])
      : undefined;
  const merged: BuildTestReport = {
    ...previous,
    test: mergedTest,
    // Recomputed, not inherited: the previous `false` may have been nothing
    // but the clamped timeout this call just replaced with a pass.
    // 日本語: 引き継がず再計算する: 前回の `false` は、この呼び出しが成功で置き換えた clamped タイムアウト
    // だけが原因だったかもしれない。
    ok: previous.build.every(succeeded) && mergedTest.every(succeeded),
    // Recomputed for the same staleness reason: the stamp claims the test
    // phase ENTERED and ran nothing, which any suite in `mergedTest`
    // falsifies. A continuation that ran none keeps it — the claim still
    // holds then. JSON.stringify drops the undefined key.
    // 日本語
    // 同じく古くなる理由で再計算する: この印は「テストフェーズに入ったが何も実行しなかった」と主張し、
    // `mergedTest` に 1 つでもスイートがあれば偽になる。何も実行しなかった継続実行はそのまま保持する
    // ——その場合は主張がまだ成り立つ。値が undefined のキーは JSON.stringify で出力から落ちる。
    endedBeforeTests:
      mergedTest.length === 0 ? previous.endedBeforeTests : undefined,
    timedOut,
    // REPLACED, not appended. The note being continued says things that were
    // true when it was written and are not now — "the whole-call budget was
    // spent with 4 suite(s) still to run" reads as this run's verdict, and an
    // agent trusts the prose it is handed. The structured fields (`install`,
    // `build`, `notBuilt`, `testScope`) carry everything the old note
    // summarised; this one describes the run as it now stands.
    // The caveat splice mirrors the fresh path: the brief reads the note,
    // and a scope limitation absent from it is a limitation the agent never
    // quotes.
    // 日本語
    // 追記ではなく「置き換える」。継続元の note には、書かれた時点では真だったが今は真でないことが
    // 書かれている——「全体予算が 4 スイートを残して使い切られた」はこの実行の判定として読まれ、
    // エージェントは渡された文章を信じる。古い note が要約していたことはすべて構造化フィールド
    // （`install`, `build`, `notBuilt`, `testScope`）が運ぶので、この note は現時点の実行を説明する。
    // caveat の差し込みは新規実行パスに倣う: ブリーフは note を読むので、note に無いスコープ制約は
    // エージェントが決して引用しない制約になってしまう。
    note:
      resumedNote(
        previous,
        mergedTest,
        timedOut,
        [...stillPending, ...unattemptedRetries],
        stillClamped,
      ) +
      relatedTestsSentence(mergedTest) +
      wholeSuiteSentence(whole) +
      narrowNoneSentence(notNarrowed) +
      (testScope?.caveat ? ` Caveat: ${testScope.caveat}.` : ''),
    ...(testScope ? { testScope } : {}),
  };
  // Read off the merged commands, not carried: a continuation's suites are
  // related or whole by the same selection, and the field names both.
  // 日本語
  // 引き継がずマージ後のコマンドから読み取る: 継続実行のスイートも同じ選択で関連テストか全体実行かが
  // 決まり、このフィールドはその両方を表す。値が無ければ delete でキー自体を消す。
  if (related.length > 0) merged.relatedTests = related;
  else delete merged.relatedTests;
  if (whole) merged.wholeSuiteReason = whole;
  else delete merged.wholeSuiteReason;
  return merged;
}

/**
 * The scope graph as the fresh run reads it, for a continuation: it runs no
 * scope decision of its own, but its related runs need what each suite can
 * import from.
 *
 * 日本語
 * 新規実行が読むのと同じスコープグラフを、継続実行のために返す: 継続実行は自前のスコープ判定は
 * しないが、関連テスト実行には各スイートが何から import できるかが必要だ。
 * 【補足】ワークスペース glob が無くルート package.json がある場合は単一ルート（singleRoot）として
 * ルートのみをグラフにし、それ以外はルート（あれば）＋全ワークスペースパッケージをグラフにする。
 */
function scopeOf(root: string): {
  globs: string[];
  singleRoot: boolean;
  graph: WorkspacePackage[];
} {
  const globs = readWorkspaceGlobs(root);
  const rootPkg = readRootPackage(root);
  const singleRoot = globs.length === 0 && rootPkg !== null;
  const { packages } = readWorkspacePackages(root);
  const graph =
    singleRoot && rootPkg
      ? [rootPkg]
      : rootPkg
        ? [rootPkg, ...packages]
        : packages;
  return { globs, singleRoot, graph };
}

/** The merged report's one-line story, rewritten for the continued run. （マージ後レポートの 1 行の要約。継続実行用に書き直したもの。） */
function resumedNote(
  previous: BuildTestReport,
  test: CommandResult[],
  timedOut: string[],
  stillPending: string[],
  stillClamped: string[],
): string {
  // Build failures count too: the merged `ok` reads previous.build, and a
  // note that says "everything passed" beside a carried build failure is the
  // prose-contradicts-evidence shape this branch keeps paying for.
  // 日本語
  // ビルド失敗も数える: マージ後の `ok` は previous.build を読むので、持ち越したビルド失敗の横で
  // 「すべて成功」と言う note は、このブランチが何度も代価を払ってきた「文章が証拠と矛盾する」形になる。
  const failures = [
    ...previous.build.filter((r) => !succeeded(r) && !r.timedOut),
    ...test.filter((r) => !succeeded(r) && !r.timedOut),
  ];
  const parts = [
    // The install framing rides through the merge. A continuation that drops
    // it hands the agent `install.exitCode: 1` with no reading of it, against
    // a brief whose standing rule is to correlate failures with the diff.
    // 日本語
    // インストール失敗の前置きはマージを通じて引き継ぐ。それを落とす継続実行は、`install.exitCode: 1` を
    // 解釈抜きでエージェントに渡すことになり、ブリーフの基本ルールは「失敗を diff と関連付けよ」だ。
    installFailureFraming(previous.install) +
      `Continued from a previous build-test call (install and build reused: ` +
      `${previous.build.length} build command(s) already ran).` +
      // The reused build is the one that skipped it: say so again.
      // 日本語: 再利用したビルドこそがルートビルドを飛ばしたものなので、改めてそう述べる。
      (previous.skippedRootBuild
        ? rootBuildSkipNote(previous.skippedRootBuild)
        : ''),
  ];
  // Split the way the fresh note is: the heap and outside-kill readings ride
  // on the carried results, and this note replaces the one that said them.
  // 日本語
  // 新規実行の note と同じように分類する: ヒープ枯渇と外部 kill の解釈は持ち越した結果に基づき、
  // この note はそれを述べていた note を置き換えるからだ。
  parts.push(...failureSentences(failures));
  if (timedOut.length > 0) {
    parts.push(
      `${timedOut.length} command(s) ran out of time — infrastructure, not a ` +
        `defect in the diff.`,
    );
  }
  // "Every suite has now run" is a claim, and two things can falsify it: a
  // suite this call never reached, and one it reached and killed AGAIN on a
  // deadline its own budget shortened. The first cut counted only the first,
  // so a re-clamped retry — the ordinary outcome when a 401s suite is admitted
  // with 169s left — was reported as a completed run holding a provisional
  // result. An agent trusting that prose stops resuming, and a suite the diff
  // may have broken keeps a timeout as its final verdict.
  // 日本語
  // 「全スイートを実行した」は主張であり、2 つのことがそれを偽にしうる: この呼び出しが到達しなかった
  // スイートと、到達したが自身の予算で短縮された期限で「再び」強制終了したスイートだ。最初の実装は前者
  // しか数えなかったので、再び clamped になった再試行——401 秒かかるスイートが残り 169 秒で受け入れられた
  // ときの普通の結果——が、暫定結果を抱えたまま完了した実行として報告された。その文章を信じたエージェントは
  // 再開をやめ、diff が壊したかもしれないスイートはタイムアウトを最終判定として持ち続けてしまう。
  if (stillPending.length > 0) {
    parts.push(
      `The budget was spent with ${stillPending.length} command(s) still to ` +
        `run — not run: ${stillPending.map(commandName).join(', ')}. Resume ` +
        'again to reach them.',
    );
  }
  // An unattempted retry rides BOTH lists — its command is still-to-run, and
  // its stale clamped entry survives in the merged test[] — and two
  // additive-looking clauses both naming it made one command read as two or
  // three against the MAX_RESUME_CALLS budget. Worse, this clause claims the
  // command was "killed on a deadline the budget shortened", which is false
  // for a retry this call never started. So the provisional clause names
  // only commands the still-to-run clause does not; a command in both is
  // fully described by "not run".
  // 日本語
  // 未試行の再試行は「両方」のリストに載る——コマンドは「まだ実行していない」側に、古い clamped エントリは
  // マージ後の test[] に残る——ので、どちらも加算的に見える 2 つの句がそれを名指しすると、
  // MAX_RESUME_CALLS の予算に対して 1 つのコマンドが 2 つにも 3 つにも読めてしまった。さらに悪いことに、
  // この句はコマンドが「予算で短縮された期限で強制終了された」と主張し、この呼び出しが開始もしていない
  // 再試行についてはそれは偽だ。だから暫定の句は「まだ実行していない」句に無いコマンドだけを挙げる。
  // 両方にあるコマンドは "not run" で完全に説明される。
  const provisionalOnly = stillClamped.filter((c) => !stillPending.includes(c));
  if (provisionalOnly.length > 0) {
    parts.push(
      `${provisionalOnly.length} command(s) are still provisional — killed ` +
        `on a deadline the budget shortened, not on their own: ` +
        `${provisionalOnly.map(commandName).join(', ')}. Resume again to ` +
        'give them a full one.',
    );
  }
  if (stillPending.length === 0 && stillClamped.length === 0) {
    parts.push(
      failures.length === 0 && timedOut.length === 0
        ? 'Every suite in scope has now run, and everything passed.'
        : 'Every suite in scope has now run.',
    );
  }
  return parts.join(' ');
}

// 【補足】npm/pnpm ツールチェーンの新規実行（fresh run）本体。npmToolchainAdapter.run から呼ばれる。
// 大まかな流れ:
//   1. args.previous があれば継続実行（resumeNpmToolchain）に委譲
//   2. ワークスペース構成を読み、扱えない構成なら 'unsupported' レポート（ブリーフの既定手順に委ねる）
//   3. 変更ファイル → 影響ワークスペース（affected）とテストスコープ（testScope）を決定
//   4. 必要なら依存インストール（ディスク容量・予算の事前チェック付き）
//   5. 影響ワークスペースとその依存をビルド（未解決のワークスペース依存が出たらビルド集合を広げて再試行）
//   6. テストを実行（影響ワークスペース優先、予算切れは notRun として記録）
//   7. 結果と note（エージェント向け説明文）を組み立てて返す
// すべて同期処理（exec は同期実行）で、時間管理は callBudgetMs（呼び出し全体の予算）で行う。
function runNpmToolchain(args: ToolchainRunArgs): BuildTestReport {
  if (args.previous) return resumeNpmToolchain(args, args.previous);
  const { root, changedFiles: changed, exec } = args;
  const perCommandMs = args.timeout * 1000;
  // The whole-call wall-clock budget for the call, in milliseconds — measured
  // from the TOP of the run, so install and build time count against it. The
  // default is what the shell tool's hard 600s ceiling leaves usable: the clock
  // outside starts before node does, and the report write must still fit. The
  // floor is one command deadline: a tiny --timeout must not turn the headroom
  // into a negative budget that starves every suite.
  //
  // It no longer derives from `--timeout` (it was `2 × timeout − 30`). That
  // arithmetic equalled the ceiling only while the timeout was 300s, so raising
  // the deadline to fit a real suite would have pushed the derived budget PAST
  // the ceiling — a call the outer kill was guaranteed to discard. The budget
  // belongs to the ceiling; the deadline belongs to the slowest command.
  //
  // 日本語
  // 呼び出し全体の実時間予算（ミリ秒）——実行の「先頭」から測るので、インストールとビルドの時間も
  // これを消費する。既定値は、シェルツールの 600 秒の強制上限のうち使える分: 外側の時計は node より先に
  // 動き出しており、レポートの書き出しも収まらなければならない。下限はコマンド 1 回分の期限: 小さな
  // --timeout が余裕分を負の予算に変え、全スイートを飢えさせてはならない。
  //
  // もはや `--timeout` からは導出しない（以前は `2 × timeout − 30`）。その計算はタイムアウトが 300 秒の
  // ときだけ上限と一致したので、実際のスイートに合わせて期限を引き上げると、導出された予算が上限を
  // 「超えて」しまう——外側の kill で確実に捨てられる呼び出しだ。予算は上限に属し、期限は最も遅い
  // コマンドに属する。
  const callBudgetMs =
    (args.budget ?? Math.max(args.timeout, DEFAULT_WHOLE_CALL_BUDGET_S)) * 1000;
  const runStarted = Date.now();
  /** Budget left for the whole call; every phase spends from it. （呼び出し全体の残り予算。すべてのフェーズがここから消費する。） */
  const remainingMs = (): number => callBudgetMs - (Date.now() - runStarted);
  /** The deadline a timed-out command was actually given, in whole seconds. （タイムアウトしたコマンドに実際に与えられた期限（秒、整数）。） */
  const deadlineSecs = (r: CommandResult): number =>
    Math.round((r.deadlineMs ?? perCommandMs) / 1000);

  // `unsupported`: build-test cannot safely scope this repo, so the agent's brief
  // falls back to its build/test precedence (installing dependencies first). `ok` is
  // true because nothing was found wrong — it is a handoff, not a failure.
  // 日本語
  // `unsupported`: build-test はこのリポジトリの範囲を安全に決められないので、エージェントのブリーフは
  // 自身のビルド・テスト手順の優先順位（まず依存をインストール）にフォールバックする。何も問題が
  // 見つかったわけではないので `ok` は true——失敗ではなく引き継ぎだ。
  const unsupportedReport = (note: string): BuildTestReport => ({
    toolchain: 'unsupported',
    affected: [],
    buildSet: [],
    widenedWith: [],
    install: null,
    build: [],
    test: [],
    ok: true,
    timedOut: [],
    note,
  });

  const globs = readWorkspaceGlobs(root);
  let { packages, skipped } = readWorkspacePackages(root);

  // The root package, read once: it decides single-root mode below, and in a
  // workspace monorepo its own test suite is still a dependent the closure
  // must see (a root that declares a dependency on a changed workspace).
  // 日本語
  // ルートパッケージは 1 度だけ読む: 下の単一ルートモードの判定に使い、ワークスペース型モノレポでも
  // ルート自身のテストスイートは閉包（closure）が見るべき依存側だ（変更されたワークスペースへの依存を
  // 宣言するルート）。
  const rootPkg = readRootPackage(root);

  // A workspace-less `package.json` with a build/test script is the most common npm
  // repo shape — treat the root as a single package so it keeps the install, the
  // deadline, and timeout-as-data, instead of dropping to a precedence list that no
  // longer installs. Its build/test commands take no `--workspace` (dir `.`).
  // 日本語
  // ワークスペースを持たず build/test スクリプトがある `package.json` は最もよくある npm リポジトリの形だ
  // ——ルートを単一パッケージとして扱い、もはやインストールを行わない優先順位リストに落とすのではなく、
  // インストール・期限・「タイムアウトをデータとして扱う」ことを保つ。そのビルド・テストコマンドには
  // `--workspace` を付けない（ディレクトリ `.`）。
  let singleRoot = false;
  const unmodeled = globs.length > 0 && hasUnmodeledWorkspaceGlob(globs);
  if (!unmodeled && globs.length === 0 && rootPkg) {
    packages = [rootPkg];
    singleRoot = true;
  }

  // `unsupported` when there is nothing to scope, OR when the layout uses a glob
  // shape the walker does not model (`packages/**`, `foo-*`, `*/lib`). The second
  // is load-bearing: without it, a diff inside an unmodeled workspace resolves to an
  // EMPTY affected set and the report says "no package to build" — a confident false
  // green for the review's one deterministic check. Falling back to the brief's
  // precedence list is the safe direction. The unmodeled check comes FIRST because
  // `packages/**` also makes `readWorkspacePackages` find nothing.
  // 日本語
  // 範囲を決める対象が無いとき、またはレイアウトがウォーカーの扱えない glob 形（`packages/**`、
  // `foo-*`、`*/lib`）を使っているときは `unsupported`。後者が肝心だ: それが無いと、扱えない
  // ワークスペース内の diff は「空の」影響集合に解決され、レポートは「ビルドするパッケージなし」と
  // 言う——レビュー唯一の決定的チェックが自信満々の偽グリーンを出すことになる。ブリーフの優先順位リストへの
  // フォールバックが安全側だ。`packages/**` は `readWorkspacePackages` にも何も見つけさせないので、
  // 扱えない形のチェックを「先に」行う。
  if (
    unmodeled ||
    (!singleRoot && (globs.length === 0 || packages.length === 0))
  ) {
    return unsupportedReport(
      unmodeled
        ? 'This repo uses a workspace glob shape this command does not model ' +
            '(e.g. `**`, an inner `*`, or a `foo-*` prefix), so it cannot safely decide ' +
            'which packages the diff touches. Fall back to the build/test precedence in ' +
            'your brief, and give each command a deadline it can actually meet.'
        : globs.length > 0
          ? 'This repo declares npm workspaces, but none resolve to a package with a ' +
            'readable manifest, so there is nothing to scope. Fall back to the ' +
            'build/test precedence in your brief — installing dependencies first — ' +
            'and give each command a deadline it can actually meet.'
          : 'No npm package here to scope (no workspaces, and the root has no build/test ' +
            'script). Fall back to the build/test precedence in your brief — installing ' +
            'dependencies first — and give each command a deadline it can actually meet.',
    );
  }

  // A single-root repo builds and tests its one package whenever the diff changes
  // anything; a workspace repo maps the changed files to the workspaces they live in.
  // 日本語
  // 単一ルートのリポジトリは diff が何かを変更すればその 1 パッケージをビルド・テストする。ワークスペース型
  // リポジトリは変更ファイルを、それが属するワークスペースに対応付ける。
  const affected = singleRoot
    ? changed.length > 0
      ? ['.']
      : []
    : affectedWorkspaces(changed, globs);

  // The test scope, decided up front so the report can disclose it even when
  // there is nothing to run. Undefined for a single-root repo — its one suite
  // is its full suite, and its report must not change shape — and for a
  // build-only call: the merge-base probe runs no tests, and a testScope it
  // never executed would claim a decision the run did not make.
  // The root joins the graph whenever it is a package with a build or test
  // script — not only when it has a TEST suite. Its declared dependencies are
  // edges either way: a member that names the root as a dependency is reached
  // THROUGH the root, and a build-only root dropped from the graph takes every
  // such transitive dependent with it, silently. Which of the root's own
  // scripts run is decided separately (build loop: its `build`; test scope:
  // its `test`, unless it fans out over every workspace — see below).
  //
  // 日本語
  // テストスコープは、実行するものが無いときでもレポートで開示できるよう先に決める。単一ルートの
  // リポジトリでは undefined——その 1 スイートがフルスイートであり、レポートの形を変えてはならない——、
  // ビルドのみの呼び出しでも undefined: マージベース調査はテストを実行せず、実行もしない testScope は
  // 実行がしていない判定を主張することになる。
  // ルートは、build または test スクリプトを持つパッケージであれば常にグラフに加わる——テストスイートが
  // ある場合に限らない。宣言された依存はどちらにせよ辺になる: ルートを依存として名指しするメンバーは
  // ルートを「経由して」到達され、ビルドのみのルートをグラフから外すと、そうした推移的な依存側をすべて
  // 黙って道連れにしてしまう。ルート自身のどのスクリプトを実行するかは別に決める（ビルドループ: `build`、
  // テストスコープ: `test`。ただし全ワークスペースにファンアウトする場合を除く——下記参照）。
  let testScope: TestScope | undefined =
    singleRoot || args.buildOnly
      ? undefined
      : resolveTestScope({
          changed,
          globs,
          packages,
          skipped,
          rootPackage: rootPkg,
          rootTestFansOut: rootPkg?.scripts.includes('test')
            ? scriptFansOut(rootPkg.scriptsText['test'])
            : false,
        });
  // The SAME graph feeds the build set, so the built set and the tested set
  // cannot drift apart — and it is the same graph for a build-only probe as
  // for the full run, or the merge-base probe measures a different tree than
  // the run it is the baseline for ("same set, same commands, same verdict").
  // On a name collision a member wins over the root (`dependencyEdges`).
  // 日本語
  // 「同じ」グラフがビルド集合にも使われるので、ビルドした集合とテストした集合がずれることはない——
  // そしてビルドのみの調査でもフル実行でも同じグラフだ。そうでないとマージベース調査が、ベースラインと
  // なるべき実行とは別のツリーを測ることになる（「同じ集合、同じコマンド、同じ判定」）。名前が衝突した
  // 場合はルートよりメンバーが優先される（`dependencyEdges`）。
  const scopeGraph = !singleRoot && rootPkg ? [rootPkg, ...packages] : packages;

  // With no affected workspace there is nothing to run at all. Three diffs land
  // here: an empty one; a build-only call (the merge-base probe), which measures
  // nothing about this PR's tests by design; and a diff the workspaces cannot
  // feel (the license family, or a member a negation excludes). Anything else
  // outside the workspaces is disclosed through testScope.caveat — there is no
  // full-suite fallback that could cover it (see the test phase below).
  // 日本語
  // 影響ワークスペースが無ければ、実行するものはまったく無い。ここに来る diff は 3 種類: 空の diff、
  // ビルドのみの呼び出し（マージベース調査。設計上この PR のテストについて何も測らない）、そして
  // ワークスペースが感知できない diff（ライセンス系のファイル、または否定パターンで除外されたメンバー）。
  // ワークスペース外のそれ以外のものは testScope.caveat で開示する——それをカバーできるフルスイートへの
  // フォールバックは無い（下のテストフェーズを参照）。
  if (affected.length === 0) {
    return {
      toolchain: 'npm',
      affected: [],
      buildSet: [],
      widenedWith: [],
      install: null,
      build: [],
      test: [],
      ...(testScope ? { testScope } : {}),
      // The probe stamp rides EVERY producer path: this return already
      // branches on args.buildOnly for its note, and a probe report without
      // the stamp lost its probe answer on --resume.
      // 日本語
      // 調査の印は「すべての」生成パスに付ける: この return は既に note のために args.buildOnly で分岐して
      // おり、印の無い調査レポートは --resume で調査の答えを失っていた。
      // 【補足】`...(cond ? { key: v } : {})` は条件付きでプロパティを追加する定番の書き方。
      ...(args.buildOnly ? { buildOnly: true } : {}),
      ok: true,
      timedOut: [],
      note: args.buildOnly
        ? `The diff changes ${changed.length} file(s), none of them inside a ` +
          'workspace. There is no package to build, and tests are out of scope ' +
          'for a build-only probe.'
        : testScope?.caveat
          ? `The diff changes ${changed.length} file(s), none of them inside a ` +
            'workspace. There is no package to build and no test to run, but ' +
            `the scope decision recorded a caveat: ${testScope.caveat}.`
          : `The diff changes ${changed.length} file(s), none of them inside a ` +
            "workspace (nothing the workspaces' tests can feel). There is no " +
            'package to build and no test to run — this is a complete answer, ' +
            'not a skipped step.',
    };
  }

  // The dir→package map is built from the SCOPE GRAPH, not the workspace list
  // alone: when the root joins the graph, a member that names it as a
  // dependency puts `.` in the build set, and the root's own `build` must run
  // like any other package's — skipping it would compile dependents against
  // artifacts of the root that were never produced.
  // 日本語
  // ディレクトリ→パッケージの対応表は、ワークスペース一覧だけでなく「スコープグラフ」から作る: ルートが
  // グラフに加わると、それを依存として名指しするメンバーがビルド集合に `.` を入れ、ルート自身の `build` も
  // 他のパッケージと同様に実行しなければならない——飛ばすと、生成されていないルートの成果物に対して
  // 依存側をコンパイルすることになる。
  const byDir = new Map(scopeGraph.map((p) => [p.dir, p]));

  // A changed dir the walker mapped to something that is NOT a package (a nested
  // package listed before a `*` that also claims its parent segment; a loose file
  // directly under a `packages/*` base) would be dropped from the build set without
  // a trace: zero commands, `ok: true`, "Everything passed" — the confident false
  // green this command exists to prevent. If any affected dir is not a known
  // package, the scoping cannot be trusted; hand the whole thing to the brief's
  // precedence rather than certify a build that never ran.
  // 日本語
  // ウォーカーがパッケージ「でない」ものに対応付けた変更ディレクトリ（親セグメントも主張する `*` より前に
  // 列挙された入れ子パッケージ、`packages/*` 直下に置かれた単独ファイル）は、痕跡を残さずビルド集合から
  // 落ちてしまう: コマンド 0 件、`ok: true`、「すべて成功」——このコマンドが防ぐために存在する自信満々の
  // 偽グリーンだ。影響ディレクトリに既知のパッケージでないものが 1 つでもあれば範囲決定は信頼できない。
  // 実行されなかったビルドを保証するのではなく、全体をブリーフの優先順位に委ねる。
  const unmapped = affected.filter((d) => d !== '.' && !byDir.has(d));
  if (unmapped.length > 0) {
    return unsupportedReport(
      `The diff touches ${unmapped.join(', ')}, which the workspace globs map to no ` +
        'package (a nested package ordered before a `*`, or a loose file under a ' +
        'workspace base). Scoping cannot be trusted here, so fall back to the ' +
        'build/test precedence in your brief — installing dependencies first — rather ' +
        'than trust a scoped build that would silently skip it.',
    );
  }

  // No `testScope` in the initializer: every return that fires before the
  // test loop runs zero suites, and a scope on it would read as "the suites
  // ran" in the agent's brief. It is attached only once the scope executes.
  // 日本語
  // 初期値に `testScope` を入れない: テストループの前に発生する return はどれもスイートを 0 件しか
  // 実行しておらず、スコープが付いているとエージェントのブリーフで「スイートが実行された」と読まれて
  // しまう。スコープは実行された時点で初めて付ける。
  const results: BuildTestReport = {
    toolchain: 'npm',
    affected,
    buildSet: [],
    widenedWith: [],
    install: null,
    build: [],
    test: [],
    ok: true,
    timedOut: [],
    note: '',
    // Stamped structurally, not narrated: `--resume` on a report with no
    // tests and no scope needs to tell a deliberate probe apart from a
    // completed zero-suite run, and the note is prose an agent must never
    // have to parse.
    // 日本語
    // 文章で語るのではなく構造的に印を付ける: テストもスコープも無いレポートに対する `--resume` は、
    // 意図的な調査とスイート 0 件で完了した実行とを区別する必要があり、note はエージェントに決して
    // 解析させてはならない文章だからだ。
    ...(args.buildOnly ? { buildOnly: true } : {}),
  };

  // The install. It lives here, not in the orchestrator, because nothing before
  // this command needs `node_modules`: the eleven diff-reading agents read the
  // diff and grep the source. Run from the orchestrator it blocks the fan-out;
  // run here it overlaps the other agents, which are still reading.
  //
  // A non-zero exit is NOT the end of the run, and finding that out cost a live
  // review. `npm ci` executes the project's `prepare` lifecycle script, and this
  // repo's runs `npm run build` and `npm run bundle` — the whole monorepo. On the
  // PR under review that build hit a **pre-existing** type error in a package the
  // diff does not touch, `npm ci` exited 1, and this command gave up having built
  // and tested nothing: the one deterministic signal a review has, withheld
  // because an unrelated package failed to compile during an install.
  //
  // The packages were installed. `node_modules` was on disk. So the test is not
  // the exit code, it is whether the tree we need is there — and the scoped build
  // below is the authoritative answer anyway. Report the install failure, and
  // carry on to ask the question the review actually came to ask.
  //
  // A **timeout** is the exception, and it is not the same case. A `prepare` hook
  // that fails leaves a *complete* `node_modules` and only the post-install build
  // broken; a timeout kills `npm ci` mid-download and leaves a **partial** tree.
  // Building against that produces "module not found" errors that look like defects
  // in the diff and are not — so a timed-out install aborts, exactly like an install
  // that left no tree at all.
  //
  // Whether to install is gated on the installer's **completeness marker**, not the
  // bare directory. `npm ci` writes `node_modules/.package-lock.json`, and pnpm
  // `node_modules/.modules.yaml`, only once the tree is fully materialised, so a
  // partial tree — left by a timeout here, or by the
  // agent's own shell-tool kill one level up — has the directory but not the marker.
  // Gating on the directory would let every later run *skip* the install and build
  // against that partial tree; gating on the marker reinstalls it.
  //
  // But the installer has to match the lockfile. `workspaces` is also yarn/bun
  // syntax, and those commit neither `package-lock.json` nor `pnpm-lock.yaml`, so
  // `npm ci` would fail-fast on the missing lockfile and mislabel a perfectly usable
  // `node_modules` as a failed install. So install only when there IS one of the two
  // (`lockfileInstaller` picks `npm ci` or `corepack pnpm install`) and the tree
  // is incomplete; a yarn/bun repo that already has a tree is trusted — the build
  // is the authoritative signal, by this command's own argument.
  //
  // 日本語
  // インストール。オーケストレーターではなくここにあるのは、このコマンドより前に `node_modules` を必要と
  // するものが無いからだ: diff を読む 11 のエージェントは diff を読み、ソースを grep する。オーケストレーター
  // から実行するとファンアウトを止めてしまうが、ここで実行すれば、まだ読んでいる他のエージェントと並行
  // して進む。
  //
  // 非 0 終了は実行の終わり「ではない」。それを知るのに実際のレビュー 1 回分の代償を払った。`npm ci` は
  // プロジェクトの `prepare` ライフサイクルスクリプトを実行し、このリポジトリのそれは `npm run build` と
  // `npm run bundle`——モノレポ全体——を走らせる。レビュー対象の PR で、そのビルドが diff の触れていない
  // パッケージの「既存の」型エラーに当たり、`npm ci` が 1 で終了し、このコマンドは何もビルド・テストせずに
  // 諦めた: レビューが持つ唯一の決定的なシグナルが、インストール中に無関係なパッケージのコンパイルが
  // 失敗したせいで失われたのだ。
  //
  // パッケージはインストールされていた。`node_modules` はディスク上にあった。だから判定基準は終了コード
  // ではなく、必要なツリーがあるかどうかであり——どのみち下の範囲限定ビルドが決定的な答えになる。
  // インストール失敗は報告し、レビューが本当に問いたかった問いへと進む。
  //
  // 「タイムアウト」は例外であり、同じケースではない。失敗する `prepare` フックは「完全な」
  // `node_modules` を残しインストール後のビルドだけが壊れるが、タイムアウトはダウンロード途中で `npm ci`
  // を殺し「不完全な」ツリーを残す。それに対してビルドすると、diff の欠陥に見えて実際はそうでない
  // "module not found" エラーが出る——だからタイムアウトしたインストールは、ツリーを何も残さなかった
  // インストールと同様に中断する。
  //
  // インストールするかどうかは、裸のディレクトリではなくインストーラーの「完了マーカー」で判定する。
  // `npm ci` は `node_modules/.package-lock.json` を、pnpm は `node_modules/.modules.yaml` を、ツリーが
  // 完全に展開されたときにだけ書くので、不完全なツリー——ここでのタイムアウトや、1 段上のエージェント
  // 自身のシェルツールによる kill が残したもの——はディレクトリはあってもマーカーが無い。ディレクトリで
  // 判定すると以後の実行がすべてインストールを「飛ばして」不完全なツリーでビルドしてしまうが、マーカーで
  // 判定すれば再インストールする。
  //
  // ただしインストーラーはロックファイルに合わせなければならない。`workspaces` は yarn/bun の構文でもあり、
  // それらは `package-lock.json` も `pnpm-lock.yaml` もコミットしないので、`npm ci` はロックファイル欠落で
  // 即座に失敗し、十分使える `node_modules` を失敗したインストールと誤ってラベル付けしてしまう。そこで
  // 2 つのどちらかがあり（`lockfileInstaller` が `npm ci` か `corepack pnpm install` を選ぶ）、かつツリーが
  // 不完全なときだけインストールする。既にツリーを持つ yarn/bun リポジトリは信頼する——このコマンド自身の
  // 論理に従えば、ビルドこそが決定的なシグナルだ。
  //
  // 【補足】args.installComplete は microVM 等の隔離実行環境向けの差し替え口（ゲスト側のマーカーを確認する）。
  // 未指定ならホスト上の npmInstallComplete(root) を使う。
  const installer = lockfileInstaller(root);
  const installComplete =
    args.installComplete ?? ((): boolean => npmInstallComplete(root));

  // A yarn or bun repo (`workspaces` is their syntax too) with no installed tree
  // cannot be installed here: neither installer reads its lockfile, and
  // building against absent dependencies fails with `Cannot find module` **inside the
  // PR's own changed files** — the false-Critical steer this command exists to
  // prevent. A review worktree is cold by construction, so this is the common case,
  // not an edge. Hand it to the brief, naming the tool to install with. (The warm
  // case — a tree already present — is trusted below and never reaches here.)
  // 日本語
  // インストール済みツリーの無い yarn/bun リポジトリ（`workspaces` は彼らの構文でもある）はここでは
  // インストールできない: どちらのインストーラーもそのロックファイルを読まず、依存が無い状態でビルドすると
  // 「PR 自身の変更ファイルの中で」`Cannot find module` が出て失敗する——このコマンドが防ぐために存在する
  // 偽 Critical への誘導だ。レビュー worktree は構造上コールド（未インストール）なので、これは端のケース
  // ではなくよくあるケースだ。インストールに使うツールを名指しして、ブリーフに委ねる。（ウォームなケース
  // ——ツリーが既にある——は下で信頼され、ここには来ない。）
  const hasExistingDeps = args.installComplete
    ? args.installComplete()
    : existsSync(join(root, 'node_modules'));
  if (args.install && !installer && !hasExistingDeps) {
    const altLock = [
      ['yarn.lock', 'yarn install --frozen-lockfile'],
      ['bun.lockb', 'bun install --frozen-lockfile'],
      ['bun.lock', 'bun install --frozen-lockfile'],
    ].find(([f]) => existsSync(join(root, f)));
    return unsupportedReport(
      altLock
        ? `This is a ${altLock[0]} repo with no installed \`node_modules\`, so \`npm ci\` ` +
            `cannot install it. Run \`${altLock[1]}\` first, then fall back to the ` +
            'build/test precedence in your brief, each command with a deadline it can meet.'
        : 'There is no lockfile and no `node_modules` here, so nothing can be installed ' +
            'deterministically. Install dependencies first, then fall back to the ' +
            'build/test precedence in your brief.',
    );
  }
  if (args.install && installer && !installComplete()) {
    // Disk preflight. The deadline already treats "cannot finish in time" as an
    // infrastructure result and skips ahead with a disclosure; "cannot fit on
    // the disk" is the same class of result, discovered before the command runs
    // instead of 33 seconds into it. An `npm ci` that dies on ENOSPC is
    // strictly worse than one that never starts: it leaves a partial tree AND a
    // full disk that fails every agent scheduled after this one.
    // 日本語
    // ディスクの事前チェック。期限は既に「時間内に終わらない」をインフラ由来の結果として扱い、開示した
    // うえで先へ進む。「ディスクに収まらない」も同じ種類の結果であり、コマンド実行の 33 秒後ではなく
    // 実行前に発見されるだけだ。ENOSPC（空き容量不足）で死ぬ `npm ci` は、始めもしない `npm ci` より
    // 明確に悪い: 不完全なツリー「と」満杯のディスクを残し、この後に予定されたすべてのエージェントを
    // 失敗させる。
    const installCmd =
      installer === 'pnpm'
        ? 'corepack pnpm install --frozen-lockfile --reporter=append-only'
        : 'npm ci --no-audit --no-fund';
    const free = freeDiskBytes(root);
    if (free !== null && free < INSTALL_MIN_FREE_BYTES) {
      results.ok = false;
      results.note =
        `Insufficient disk space (${gib(free)}G free, need ~${gib(INSTALL_MIN_FREE_BYTES)}G): ` +
        `skipped \`${installCmd}\`, so nothing could be built or tested. This ` +
        'is an environment issue, not a code finding — report it as ' +
        'informational.';
      return results;
    }
    if (remainingMs() < BUDGET_MIN_ATTEMPT_MS) {
      // The same floor as the build/test loops: a sub-second `npm ci` cannot
      // produce anything but a fake timeout, so skip and disclose instead.
      // 日本語
      // ビルド・テストのループと同じ下限: 1 秒未満の `npm ci` は偽のタイムアウトしか生まないので、
      // 飛ばして開示する。
      results.ok = false;
      results.note =
        `The whole-call budget was spent before the install could start ` +
        `(${args.budget != null ? `--budget ${args.budget}s` : 'default budget'}), ` +
        'so nothing could be built or tested. This is an infrastructure ' +
        'result, not a defect in the diff — report it as informational.';
      return results;
    }
    const install = exec(
      installCmd,
      root,
      Math.min(perCommandMs, remainingMs()),
      // The one command that needs the registry. Everything else this adapter
      // runs is offline under the sandbox policy — see `containerCommand`.
      // 日本語
      // レジストリを必要とする唯一のコマンド。このアダプターが実行する他のものはすべて、サンドボックスの
      // ポリシー上オフラインで動く——`containerCommand` を参照。
      'install',
    );
    results.install = install;
    if (install.timedOut) results.timedOut.push(install.command);
    // A timeout leaves a partial tree — remove it, so this is not mistaken next time
    // for a complete install to build against. `spawnSync`'s SIGTERM only kills the
    // direct shell; the orphaned `npm`/`node` grandchildren keep writing the tree, so
    // `rmSync` can race them and throw `ENOTEMPTY` — which must not replace the whole
    // report with a raw error. Best-effort with retries; the marker gate below still
    // decides the outcome.
    // 日本語
    // タイムアウトは不完全なツリーを残す——次回それを完全なインストールと誤認してビルドしないよう削除する。
    // `spawnSync` の SIGTERM は直接のシェルしか殺さず、孤児になった `npm`/`node` の孫プロセスはツリーを
    // 書き続けるので、`rmSync` はそれらと競合して `ENOTEMPTY` を投げうる——それでレポート全体が生のエラーに
    // 置き換わってはならない。リトライ付きのベストエフォートで行い、結果は下のマーカー判定が決める。
    if (install.timedOut) {
      try {
        rmSync(join(root, 'node_modules'), {
          recursive: true,
          force: true,
          maxRetries: 3,
        });
      } catch {
        // Best effort — a partial tree left behind is caught by the marker gate.
        // 日本語: ベストエフォート——残った不完全なツリーはマーカー判定で検出される。
      }
    }
    if (install.timedOut || !installComplete()) {
      results.ok = false;
      results.note = install.timedOut
        ? `\`${install.command}\` ran out of time (${deadlineSecs(install)}s) and left an ` +
          'incomplete `node_modules`, so nothing could be built or tested against it. ' +
          'This is an infrastructure result, not a defect in the diff — report it as ' +
          'informational.'
        : 'The install failed and left no usable `node_modules`, so nothing could be ' +
          'built or tested. This is an environment failure, not a defect in the diff — ' +
          'report it as informational.';
      return results;
    }
  }

  // The install exited non-zero but left a usable tree, so the run went
  // ahead: frame the failure on EVERY return from here on — the disk
  // preflight and build-failure returns below fire before the final one,
  // and without the framing the agent can file the install failure as an
  // additional Critical against the PR.
  // 日本語
  // インストールは非 0 で終了したが使えるツリーを残したので実行を続けた: ここから先の「すべての」return で
  // その失敗の前置きを付ける——下のディスク事前チェックやビルド失敗の return は最後の return より前に
  // 発生し、前置きが無いとエージェントはインストール失敗を PR に対する追加の Critical として起票しうる。
  const frameInstallFailure = (): void => {
    results.note = installFailureFraming(results.install) + results.note;
  };

  // The same preflight before the build phase, at a lower floor. A warm tree
  // skips the install (and its 3 GiB gate) entirely, but a compile that hits
  // ENOSPC mid-write fails with errors that read as defects in the diff — and
  // leaves the disk full for everything that runs after this command.
  // 日本語
  // ビルドフェーズの前にも、より低い下限で同じ事前チェックを行う。ウォームなツリーはインストール（とその
  // 3 GiB のゲート）を丸ごと飛ばすが、書き込み途中で ENOSPC に当たるコンパイルは diff の欠陥に見える
  // エラーで失敗し——このコマンドの後に実行されるすべてのもののためにディスクを満杯のまま残す。
  const freeForBuild = freeDiskBytes(root);
  if (freeForBuild !== null && freeForBuild < BUILD_MIN_FREE_BYTES) {
    results.ok = false;
    results.note =
      `Insufficient disk space (${gib(freeForBuild)}G free, need ~${gib(BUILD_MIN_FREE_BYTES)}G): ` +
      'skipped the build and tests rather than fill the disk mid-compile. This ' +
      'is an environment issue, not a code finding — report it as informational.';
    frameInstallFailure();
    return results;
  }

  const alsoBuild: string[] = [];
  let set = buildSetFor(affected, scopeGraph);
  const built = new Set<string>();
  const widened = new Set<string>();
  // A root build that fans out over the workspaces (`npm run build
  // --workspaces`) is an aggregator: it produces no artifacts of its own, the
  // scoped loop already builds the members it drives, and as one bare command
  // it is exactly the whole-monorepo build this module exists to stop
  // running. Only a NON-fan-out root build — one that compiles the root's own
  // sources — is worth its deadline.
  // 日本語
  // ワークスペース全体にファンアウトするルートビルド（`npm run build --workspaces`）は集約役だ: 自身の
  // 成果物は生まず、それが駆動するメンバーは範囲限定のループが既にビルドしており、1 つの素のコマンドと
  // してはまさにこのモジュールが実行をやめさせるために存在する「モノレポ全体のビルド」だ。期限を割く
  // 価値があるのは、ファンアウト「しない」ルートビルド——ルート自身のソースをコンパイルするもの——だけだ。
  const rootBuildText = rootPkg?.scriptsText['build'];
  const rootBuildFansOut = scriptFansOut(rootBuildText);
  // A root build that hands off to a local script which fans out (`node
  // scripts/build.js` running `pnpm -r … run build`) is the same whole-monorepo
  // build, but the script can do work of its own as well — generate a file
  // the root's suite reads — and its source cannot prove otherwise. It is
  // skipped only when nothing in the repository reads what the ROOT package
  // makes, as far as the manifests can say: no root suite of its own (a
  // fan-out root `test` runs no root suite) and no member that depends on the
  // root. Otherwise it runs as written, and costs what it costs. Either way
  // the note says what a skip left undone (`skippedRootWork`).
  //
  // Read from the tree, not from this run's scope, so a build-only probe of
  // the same tree decides the same way. The merge-base probe reads the BASE
  // tree, though, and decides differently when the PR changes the root
  // scripts, the script handed off to, or a member's dependency on the root.
  //
  // 日本語
  // ファンアウトするローカルスクリプトに処理を委ねるルートビルド（`pnpm -r … run build` を実行する
  // `node scripts/build.js`）も同じくモノレポ全体のビルドだが、そのスクリプトは自前の作業——ルートの
  // スイートが読むファイルの生成など——もしうるし、そのソースからはそうでないことを証明できない。
  // それを飛ばすのは、マニフェストから言える範囲で、ルートパッケージが作るものをリポジトリ内の誰も
  // 読まない場合だけだ: ルート自身のスイートが無く（ファンアウトするルート `test` はルートのスイートを
  // 実行しない）、ルートに依存するメンバーも無い。そうでなければ書かれたとおりに実行し、その分の
  // コストを払う。いずれにせよ、飛ばしたことでやり残したことを note が述べる（`skippedRootWork`）。
  //
  // この実行のスコープではなくツリーから読むので、同じツリーのビルドのみの調査も同じ判定になる。ただし
  // マージベース調査は「ベース」のツリーを読むので、PR がルートのスクリプト、委譲先のスクリプト、または
  // メンバーのルートへの依存を変更した場合は判定が異なる。
  //
  // 【補足】関連する変数:
  //   - handOff: ルート build が委譲するファンアウトスクリプト（あれば）
  //   - rootOutputRead: ルートの成果物を読む者がいるか（非ファンアウトのルート test、またはルートの依存側）
  //   - rootBuildRuns: ルートの build を実際に実行するか
  //   - rootBuildSkipped: （単一ルートでなく）ルート build を飛ばすか
  //   - skippedRootWork: 飛ばしたことで実行されなかった処理の説明（note 用）
  const handOff =
    rootPkg && !rootBuildFansOut
      ? rootBuildFanOutScript(root, rootBuildText)
      : undefined;
  const rootOutputRead =
    (!!rootPkg?.scripts.includes('test') &&
      !scriptFansOut(rootPkg.scriptsText['test'])) ||
    reverseDependencyClosure(['.'], scopeGraph).length > 1;
  const skippedHandOff = handOff && !rootOutputRead ? handOff : undefined;
  const rootBuildRuns =
    !!rootPkg?.scripts.includes('build') &&
    !rootBuildFansOut &&
    !skippedHandOff;
  // One predicate for both the loop skip and the reported set: a fan-out
  // root's build does not run — never in single-root mode, where the root is
  // the only package there is.
  // 日本語
  // ループでの省略と報告する集合の両方に 1 つの判定を使う: ファンアウトするルートの build は実行しない
  // ——ただし単一ルートモードでは決して省略しない。そこではルートが唯一のパッケージだからだ。
  const rootBuildSkipped = !singleRoot && !rootBuildRuns;
  // What a skipped root build does besides building the members: the script
  // it hands off to, or — when it chains more than one command (`pnpm -r run
  // build && node copy-assets.js`, `node scripts/build.js | tee log`) — its
  // whole text, so a sibling command is named too. Only a bare fan-out does
  // nothing else. Disclosed on every report that carries the root in its set
  // — see `rootBuildSkipNote`.
  // 日本語
  // 省略したルートビルドが、メンバーのビルド以外に行うこと: 委譲先のスクリプト、または複数のコマンドを
  // 連結している場合（`pnpm -r run build && node copy-assets.js`、`node scripts/build.js | tee log`）は
  // そのテキスト全体——兄弟コマンドも名指しされるように。素のファンアウトだけが他に何もしない。ルートを
  // 集合に含むすべてのレポートで開示する——`rootBuildSkipNote` を参照。
  const skippedRootWork = !rootBuildSkipped
    ? undefined
    : typeof rootBuildText === 'string' && chainsCommands(rootBuildText)
      ? rootBuildText
      : skippedHandOff;
  const discloseRootSkip = (): void => {
    if (!skippedRootWork || !set.includes('.')) return;
    results.skippedRootBuild = skippedRootWork;
    results.note += rootBuildSkipNote(skippedRootWork);
  };
  const notBuilt: string[] = [];
  // What the diff can have changed the compile of: the packages it changes,
  // everything that depends on them, and the root when it changes a file no
  // workspace owns. A memory death outside this is the machine's.
  // 日本語
  // diff がコンパイル内容を変えうる範囲: diff が変更するパッケージ、それらに依存するすべてのもの、そして
  // どのワークスペースにも属さないファイルを変更する場合はルート。この外でのメモリ死はマシンの問題だ。
  const diffReach = new Set(reverseDependencyClosure(affected, scopeGraph));
  if (!singleRoot && changed.some((f) => workspaceDirFor(f, globs) === null)) {
    diffReach.add('.');
  }

  // Build, and let the compiler correct the set. Three widenings is generous: each
  // one is a package the graph could not have known about, and a fourth would mean
  // the graph is not wrong but absent. Every command spends from the same
  // whole-call budget as the tests — an unbounded build phase would hand the
  // outer shell kill a report the budget exists to save.
  // 日本語
  // ビルドし、コンパイラに集合を訂正させる。拡張は 3 回で十分すぎる: 各回はグラフが知り得なかった
  // パッケージ 1 つであり、4 回目が必要ならグラフが間違っているのではなく存在しないということだ。
  // どのコマンドもテストと同じ全体予算から消費する——際限の無いビルドフェーズは、予算が守るために存在する
  // レポートを外側のシェルの kill に渡してしまう。
  // 【補足】外側ループ = 拡張の試行（最大 4 回: attempt 0〜3）、内側ループ = 集合内の各ディレクトリのビルド。
  for (let attempt = 0; attempt <= 3; attempt++) {
    let failure: CommandResult | null = null;
    let failedDir = '';

    for (const dir of set) {
      if (built.has(dir)) continue;
      const pkg = byDir.get(dir);
      if (!pkg?.scripts.includes('build')) {
        built.add(dir); // Nothing to build is not a failure to build. （ビルドするものが無いのはビルド失敗ではない。）
        continue;
      }
      if (dir === '.' && rootBuildSkipped) {
        // Fan-out aggregator root: the members it drives are built by this
        // very loop; the bare `npm run build` would re-build all of them
        // inside one deadline (see above).
        // 日本語
        // ファンアウトする集約役のルート: それが駆動するメンバーはまさにこのループでビルドされる。素の
        // `npm run build` だと 1 つの期限内でそれらすべてを再ビルドしてしまう（上記参照）。
        built.add(dir);
        continue;
      }
      if (remainingMs() < BUDGET_MIN_ATTEMPT_MS) {
        // The budget is spent: stop building and disclose. Suites of unbuilt
        // packages must not run either — a suite against artifacts never
        // compiled manufactures failures the diff did not cause (the exact
        // lesson of the scoped-build/full-test cascade).
        // 日本語
        // 予算切れ: ビルドを止めて開示する。未ビルドのパッケージのスイートも実行してはならない——
        // コンパイルされていない成果物に対するスイートは diff が原因でない失敗をでっち上げる（範囲限定
        // ビルド／フルテストの連鎖から得たまさにその教訓）。
        notBuilt.push(
          ...set.filter(
            (d) => !built.has(d) && byDir.get(d)?.scripts.includes('build'),
          ),
        );
        break;
      }
      const r = exec(
        buildCommand(dir),
        root,
        Math.min(perCommandMs, remainingMs()),
        'build',
      );
      results.build.push(r);
      if (r.timedOut) results.timedOut.push(r.command);
      if (r.exitCode !== 0) {
        failure = r;
        failedDir = dir;
        break;
      }
      built.add(dir);
    }

    if (!failure) break;

    // Did it fail because the set was too small — or mis-ordered? The declared graph
    // under-approximates whenever a package reaches into another's *sources* (a
    // tsconfig `paths` entry into `../cli/src/...` compiles that package's imports
    // without declaring a dependency), and the compiler names the package it could
    // not resolve. Filter on `!built.has(dir)`, not `!set.includes(dir)`: when BOTH
    // the needer and the undeclared-needed package are affected and the alphabet
    // ordered the needer first, the named package is already IN the set but not yet
    // built — re-seeding it into `alsoBuild` (which sorts first) fixes the order. The
    // attempt cap bounds the loop; a package that is truly missing is not in the map.
    //
    // A **timeout** must not enter this path. A build killed at the deadline leaves
    // partial output that can happen to contain a `Cannot find module` line, which
    // would look like a too-small build set and trigger a retry — another full
    // deadline, and another, up to the attempt cap. A timeout is infrastructure, not
    // a graph gap: report it and stop, the same way the install path does.
    // Nor must a heap death or an outside kill, for the same reason: their
    // partial output can name a module too, and a retry would only die again.
    //
    // 日本語
    // 失敗したのは集合が小さすぎたから——あるいは順序が誤っていたから——か？ 宣言された依存グラフは、
    // あるパッケージが別のパッケージの「ソース」に手を伸ばす場合（`../cli/src/...` への tsconfig の
    // `paths` エントリは、依存を宣言せずにそのパッケージの import をコンパイルする）は常に過小評価に
    // なり、コンパイラは解決できなかったパッケージを名指しする。`!set.includes(dir)` ではなく
    // `!built.has(dir)` でフィルタする: 必要とする側と未宣言の必要とされる側が「両方」影響を受けていて、
    // アルファベット順で必要とする側が先になった場合、名指しされたパッケージは既に集合に「ある」がまだ
    // ビルドされていない——それを `alsoBuild`（先頭にソートされる）に再投入すれば順序が直る。試行回数の
    // 上限がループを有界にする。本当に存在しないパッケージは対応表に無い。
    //
    // 「タイムアウト」はこの経路に入ってはならない。期限で殺されたビルドは不完全な出力を残し、そこに
    // たまたま `Cannot find module` の行が含まれうる。それは小さすぎるビルド集合に見えて再試行を誘発する
    // ——また完全な期限を 1 回、さらに 1 回と、試行上限まで。タイムアウトはグラフの欠落ではなくインフラの
    // 問題だ: インストールの経路と同様に、報告して止める。
    // ヒープ死や外部からの kill も同じ理由で入ってはならない: その不完全な出力もモジュール名を含みうるし、
    // 再試行しても再び死ぬだけだ。
    const death = memoryDeath(failure);
    const infraKill = failure.timedOut || death !== undefined;
    const missing = infraKill
      ? []
      : unresolvedWorkspaceDeps(failure.output, packages).filter((name) => {
          const dir = packages.find((p) => p.name === name)?.dir;
          return dir && !built.has(dir);
        });
    if (missing.length === 0 || infraKill || attempt === 3) {
      results.ok = false;
      results.note = failure.timedOut
        ? `\`${failure.command}\` ran out of time (${deadlineSecs(failure)}s). That is an ` +
          'infrastructure result, not a defect in the diff — report it as informational.'
        : death
          ? // A package outside the diff's reach compiles as it did before:
            // its memory death is the machine's. One inside it may have grown
            // by what the diff added.
            // 日本語: diff の到達範囲外のパッケージは以前と同じようにコンパイルされるので、そのメモリ死は
            // マシンの問題だ。範囲内のものは diff が追加したもので肥大化した可能性がある。
            `\`${failure.command}\` ${MEMORY_DEATH[death]} ` +
            memoryDeathVerdict(diffReach.has(failedDir))
          : `\`${failure.command}\` failed. Correlate the errors below with the diff: a ` +
            'compile error in a file the PR changed is a Critical; one in a file it did not ' +
            'touch is a pre-existing failure, and belongs in the terminal, not on the PR.';
      results.buildSet = (
        rootBuildSkipped ? set.filter((d) => d !== '.') : set
      ).filter((d) => !notBuilt.includes(d));
      results.widenedWith = [...widened];
      discloseRootSkip();
      frameInstallFailure();
      return results;
    }

    // Drop the failed attempt from the report. It is about to be retried with the
    // package it asked for, and it is **not evidence about this PR**: the build set
    // was too small, which is this command's mistake, not the author's. Left in
    // `build[]`, an agent told "a build failure in a changed file is a Critical"
    // reads `packages/vscode-ide-companion rc=2` and files exactly that — a public
    // blocker on a PR whose build passes. (A timed-out failure cannot reach here — it
    // is terminal above — so only `build[]`, never `timedOut`, can hold it.)
    // 日本語
    // 失敗した試行はレポートから外す。これから要求されたパッケージを加えて再試行されるものであり、
    // 「この PR についての証拠ではない」: ビルド集合が小さすぎたのはこのコマンドの誤りであって作者の誤りでは
    // ない。`build[]` に残すと、「変更ファイルのビルド失敗は Critical」と告げられたエージェントが
    // `packages/vscode-ide-companion rc=2` を読み、まさにそれを起票する——ビルドが通る PR への公開の
    // ブロッカーだ。（タイムアウトの失敗はここに来られない——上で終端になる——ので、それを保持しうるのは
    // `build[]` だけで、`timedOut` ではない。）
    results.build = results.build.filter((r) => r !== failure);

    for (const name of missing) widened.add(name);
    for (const name of missing) {
      const dir = packages.find((p) => p.name === name)?.dir;
      if (dir) alsoBuild.push(dir);
    }
    // As `alsoBuild`, never as `affected`. The compiler asked for this package
    // because something compiles *against* it; the PR did not change it, so its
    // consumers cannot have been broken by the PR and must not be built.
    // 日本語
    // `affected` としてではなく、必ず `alsoBuild` として追加する。コンパイラがこのパッケージを要求したのは
    // 何かがそれに「対して」コンパイルされるからだ。PR はそれを変更していないので、その利用側が PR に
    // 壊されたはずはなく、ビルドしてはならない。
    set = buildSetFor(affected, scopeGraph, alsoBuild);
  }

  // The build set reports what was (to be) BUILT: a fan-out root whose build
  // was skipped — an aggregator the loop already covered member by member —
  // and packages the budget stopped before building must not linger in it, or
  // the report names builds that never ran.
  // 日本語
  // ビルド集合は（予定も含め）「ビルドされた」ものを報告する: ビルドを省略したファンアウトのルート——
  // ループがメンバーごとに既にカバーした集約役——や、予算がビルド前に止めたパッケージを残してはならない。
  // 残すと、レポートが実行されなかったビルドを名指ししてしまう。
  results.buildSet = (
    rootBuildSkipped ? set.filter((d) => d !== '.') : set
  ).filter((d) => !notBuilt.includes(d));
  results.widenedWith = [...widened];
  if (notBuilt.length > 0) results.notBuilt = [...notBuilt].sort();

  // Test what the diff can break: the changed workspaces plus their
  // reverse-dependency closure — exactly the suites that define a test script.
  // Testing the changed ones alone under-tests in the one way a compile cannot
  // catch: a behaviour change in `core` leaves every dependent compiling and
  // still fails their suites. The closure is a subset of the build set (which
  // adds compile-time dependencies on top), so every tested package was built
  // above, with everything it compiles against.
  //
  // When the scope decision recorded a caveat — a graph it could not fully
  // compute, a changed file outside every workspace, a closure past half the
  // testable suites — the scoped set still runs and the caveat discloses what
  // it may miss. There is NO fallback to the repo's root `npm test`: on a
  // large monorepo that command cannot finish inside a command deadline (this
  // repo's suite took 31 minutes in CI against a 300-second deadline, and a
  // third of recent diffs would have hit the fallback), so the fallback would
  // only ever report a timeout — zero signal framed as a failure. The scoped
  // set is the run that covers the diff — each command keeps its own deadline.
  //
  // Those per-command deadlines SUM, though, and a large closure can sum past
  // the whole-call ceiling the brief welds on (600s by default) — the outer
  // shell kill then discards the report entirely. So the loop below runs
  // against a whole-call budget that EVERY phase (install, builds, tests)
  // spends from: each command gets the smaller of its own deadline and what
  // remains. A suite killed at the budget boundary is a timeout — already
  // framed as infrastructure — and a partial attempt is signal where a
  // never-attempted suite is none. Below the floor an attempt cannot even
  // boot npm, so the suite goes to notRun instead of manufacturing a fake
  // timeout. A partial report is signal; a discarded one is the "71
  // timeouts, nothing verified" failure this command exists to end.
  //
  // 日本語
  // diff が壊しうるものをテストする: 変更されたワークスペースとその逆依存閉包——ちょうど test スクリプトを
  // 定義するスイート。変更されたものだけをテストすると、コンパイルでは捕まえられない形で過小テストになる:
  // `core` の振る舞いの変更は、依存側をすべてコンパイル可能なまま、それらのスイートを失敗させる。閉包は
  // ビルド集合（コンパイル時の依存を上乗せしたもの）の部分集合なので、テストされるパッケージはすべて、
  // それがコンパイル対象とするものとともに上でビルド済みだ。
  //
  // スコープ判定が caveat を記録した場合——完全には計算できなかったグラフ、どのワークスペースにも属さない
  // 変更ファイル、テスト可能なスイートの半分を超える閉包——でも、範囲限定の集合は実行され、caveat が
  // 見落としうるものを開示する。リポジトリのルート `npm test` へのフォールバックは「無い」: 大きなモノレポ
  // ではそのコマンドはコマンドの期限内に終われない（このリポジトリのスイートは 300 秒の期限に対して CI で
  // 31 分かかり、最近の diff の 3 分の 1 がフォールバックに当たっていた）ので、フォールバックはタイムアウト
  // ——失敗として装われたシグナル 0——しか報告しない。範囲限定の集合こそが diff をカバーする実行であり、
  // 各コマンドは自分の期限を保つ。
  //
  // ただしそのコマンドごとの期限は「合計」され、大きな閉包ではブリーフが固定する全体上限（既定 600 秒）を
  // 超えうる——そうなると外側のシェルの kill がレポートを丸ごと捨てる。そこで下のループは、「すべての」
  // フェーズ（インストール、ビルド、テスト）が消費する全体予算に対して実行する: 各コマンドは自分の期限と
  // 残り予算の小さいほうを得る。予算の境界で殺されたスイートはタイムアウト——既にインフラ由来として扱われる
  // ——であり、部分的な試行はシグナルになるが一度も試行されないスイートは何も生まない。下限を下回ると試行
  // しても npm すら起動できないので、偽のタイムアウトを作る代わりにそのスイートは notRun に回す。部分的な
  // レポートはシグナルであり、捨てられたレポートは、このコマンドが終わらせるために存在する「タイムアウト
  // 71 件、検証ゼロ」という失敗だ。
  const rootHasTest = !!rootPkg?.scripts.includes('test');
  const testDirs = args.buildOnly
    ? []
    : !testScope
      ? affected // single root: its one package, exactly as before scoping （単一ルート: その 1 パッケージ。スコープ導入前とまったく同じ）
      : testScope.workspaces;
  const runnable = (dir: string): boolean =>
    dir === '.' ? rootHasTest : !!byDir.get(dir)?.scripts.includes('test');
  // Affected first: the changed workspace's own suite is the highest-value
  // one and must be unstarvable — the dependents are the widening, and the
  // widening is what a budget should trim. (The closure is alphabetical, so
  // without this a `zebra` change would run `alpha`'s suite and starve its
  // own.)
  // 日本語
  // 影響ワークスペースを先に: 変更されたワークスペース自身のスイートが最も価値が高く、決して飢餓状態に
  // してはならない——依存側は拡張分であり、予算が削るべきなのはその拡張分だ。（閉包はアルファベット順
  // なので、これが無いと `zebra` の変更で `alpha` のスイートが実行され、自分自身のスイートが飢えてしまう。）
  const affectedSet = new Set(affected);
  const runnableDirs = [
    ...testDirs.filter((d) => affectedSet.has(d) && runnable(d)),
    ...testDirs.filter((d) => !affectedSet.has(d) && runnable(d)),
  ];
  // Suites of packages the budget left UNBUILT cannot run — against artifacts
  // never compiled, their failures would be manufactured, not measured.
  // 日本語
  // 予算が「未ビルド」のまま残したパッケージ（とその依存側）のスイートは実行できない——コンパイルされて
  // いない成果物に対する失敗は、測定ではなくでっち上げになる。
  const untestable =
    notBuilt.length > 0
      ? new Set(reverseDependencyClosure(notBuilt, scopeGraph))
      : new Set<string>();
  const notRun: string[] = [];
  const commands = testCommands(root, args, {
    globs,
    singleRoot,
    graph: scopeGraph,
  });
  for (let i = 0; i < runnableDirs.length; i++) {
    const dir = runnableDirs[i];
    if (untestable.has(dir)) {
      notRun.push(dir);
      continue;
    }
    // Selected before the clock is read: the name scan it may run is spent
    // from the budget, and the deadline must be what is left after it.
    // 日本語
    // 時計を読む前に選択する: 選択時に行いうる名前の走査も予算から消費されるので、期限はその後に残った
    // 分でなければならない。
    const command = commands.commandFor(dir);
    const remaining = remainingMs();
    if (remaining < BUDGET_MIN_ATTEMPT_MS) {
      // Below the floor an "attempt" cannot even boot npm — it would
      // manufacture a fake timeout where an honest notRun says what happened.
      // Unfiltered: an untestable dir the budget also stopped must still
      // leave `testScope.workspaces` (which names what RAN), and no dir at
      // index >= i can already have been pushed.
      // 日本語
      // 下限を下回ると「試行」しても npm すら起動できない——正直な notRun なら何が起きたかを伝えられる
      // ところで、偽のタイムアウトを作り出してしまう。フィルタしない: 予算でも止められたテスト不能な
      // ディレクトリも `testScope.workspaces`（実行されたものを表す）から外れなければならず、インデックス
      // i 以降のディレクトリが既に追加されていることはありえない。
      notRun.push(...runnableDirs.slice(i));
      break;
    }
    // A suite still gets whatever remains — a partial attempt is signal where
    // a never-attempted suite is none, and the tail of the budget has nowhere
    // better to go. What changes is what a kill at that boundary MEANS: a
    // suite that died on a deadline the budget shortened was not too slow,
    // it was started too late, and `--resume` re-runs it with a full one.
    // Measured on PR #9113: `npm test --workspace="packages/cli"` (real cost
    // 401s) was admitted with 286s of its 300s deadline and killed, and
    // nothing downstream could tell that from a suite that genuinely hangs.
    // 日本語
    // スイートには残っている分をすべて与える——部分的な試行はシグナルになるが一度も試行されないスイートは
    // 何も生まず、予算の末尾には他に使い道も無い。変わるのは、その境界での kill が「何を意味するか」だ:
    // 予算で短縮された期限で死んだスイートは遅すぎたのではなく開始が遅すぎたのであり、`--resume` が完全な
    // 期限で再実行する（clamped の印）。PR #9113 での計測: `npm test --workspace="packages/cli"`（実コスト
    // 401 秒）が 300 秒の期限のうち 286 秒で受け入れられて殺され、後段の誰もそれを本当にハングする
    // スイートと区別できなかった。
    const deadline = Math.min(perCommandMs, remaining);
    const r = exec(command, root, deadline);
    const clamped = r.timedOut && deadline < perCommandMs;
    results.test.push(clamped ? { ...r, clamped: true } : r);
    if (r.timedOut) results.timedOut.push(r.command);
    if (r.exitCode !== 0) results.ok = false;
  }
  const related = relatedDirs(results.test);
  if (related.length > 0) results.relatedTests = related;
  // Only a suite that RAN can say why it ran whole: a call whose budget
  // stopped before the first suite scheduled them and ran none.
  // 日本語
  // 全体実行した理由を言えるのは「実行された」スイートだけ: 最初のスイートの前に予算が止まった呼び出しは
  // スイートを予定しただけで何も実行していない。
  const whole =
    results.test.length > 0 ? commands.wholeReason(runnableDirs) : undefined;
  if (whole) results.wholeSuiteReason = whole;
  // Nothing narrowed although a suite could have: name the gate that stopped
  // it, or a deadline overrun reads as infrastructure with no actionable knob.
  // 日本語
  // 絞り込めたスイートがあったのに何も絞り込まれなかった: それを止めたゲートを名指しする。そうしないと
  // 期限超過が、調整の手掛かりの無いインフラ問題として読まれてしまう。
  const notNarrowed =
    results.test.length > 0 && related.length === 0
      ? commands.bailReason(runnableDirs)
      : undefined;

  // The test phase ran NOTHING and left work behind: stamp it. A single-root
  // run in this state writes no testScope and keeps ok: true (the build
  // passed), so the stamp is the only structural evidence separating "ended
  // before its test phase" from "completed with no suite to run" — the
  // resume split reads it, and without it a --resume certified the one
  // existing suite as finished (multi-root runs carry the same fact in
  // testScope.notRun; the stamp is simply the phase-level truth either way).
  // 日本語
  // テストフェーズが何も実行せず作業を残した: 印を付ける。この状態の単一ルート実行は testScope を書かず
  // ok: true（ビルドは成功）を保つので、「テストフェーズ前に終了した」と「実行するスイートが無いまま完了
  // した」を区別する構造的な証拠はこの印だけだ——再開時の分岐がそれを読み、これが無いと --resume が唯一の
  // スイートを完了扱いにしていた（複数ルートの実行は同じ事実を testScope.notRun に持つ。いずれにせよ
  // この印はフェーズ単位の事実をそのまま表すだけだ）。
  if (results.test.length === 0 && notRun.length > 0) {
    results.endedBeforeTests = true;
  }
  // A budget stop is STRUCTURAL, not just prose: `testScope.workspaces` is
  // documented (and quoted by the agent's brief) as exactly the suites that
  // ran, so the trimmed suites leave it, and `notRun` names them. Sorted, so
  // both fields are stable and comparable.
  // 日本語
  // 予算による停止は文章だけでなく「構造的」に表す: `testScope.workspaces` はちょうど実行されたスイートで
  // あると文書化され（エージェントのブリーフにも引用され）ているので、削られたスイートはそこから外れ、
  // `notRun` がそれらを名指しする。両フィールドを安定させ比較可能にするためソートする。
  notRun.sort();
  const partialNote =
    [
      notBuilt.length > 0
        ? `the build phase reached the whole-call budget — not built: ` +
          notBuilt.join(', ')
        : '',
      notRun.length > 0
        ? `the whole-call budget (${Math.round(callBudgetMs / 1000)}s) was ` +
          `spent with ${notRun.length} suite(s) still to run — not run: ` +
          notRun.join(', ')
        : '',
    ]
      .filter(Boolean)
      .join('; ') || undefined;
  if (testScope && partialNote) {
    const ran = testScope.workspaces.filter((d) => !notRun.includes(d));
    testScope = {
      workspaces: ran,
      ...(notRun.length > 0 ? { notRun } : {}),
      caveat: testScope.caveat
        ? `${testScope.caveat}; ${partialNote}`
        : partialNote,
      // The machine-readable half: the scope's own caveat, without the
      // budget clause just appended — what a continuation carries through
      // untouched instead of re-parsing the joined prose (see TestScope).
      // 日本語
      // 機械可読の半分: 今追記した予算の句を除いた、スコープ自身の caveat——継続実行は連結された文章を
      // 再解析する代わりに、これをそのまま運ぶ（TestScope を参照）。
      liveCaveat: testScope.caveat ?? '',
    };
  }
  // No partialNote: nothing machine-appended, so `liveCaveat` is deliberately
  // NOT recorded — its absence tells a continuation the whole caveat is live,
  // and a clean report stays exactly the shape it always was.
  // 日本語
  // partialNote が無い: 機械が何も追記していないので、`liveCaveat` は意図的に記録「しない」——それが
  // 無いことで継続実行に caveat 全体が生きていることを伝え、問題の無いレポートはこれまでとまったく同じ
  // 形を保つ。

  // The scope was executed — only now may the report carry it. Every return
  // between the initializer and here ran zero test commands and must not
  // claim a scoping decision; the one exception, the nothing-to-run answer
  // above, carries the scope precisely because the empty scope IS the answer.
  // 日本語
  // スコープは実行された——今になって初めてレポートにそれを載せてよい。初期化からここまでの間の return は
  // どれもテストコマンドを 0 件しか実行しておらず、スコープ判定を主張してはならない。唯一の例外である上の
  // 「実行するものが無い」答えは、空のスコープこそが答えだからこそスコープを載せている。
  if (testScope) results.testScope = testScope;

  // Structural, not a content match: a PR-authored path can contain any text.
  // 日本語
  // 内容一致ではなく構造的に（フラグで）管理する: PR 作者が付けたパスには任意のテキストを含められる。
  let caveatAppended = false;
  // 【補足】ここまでの早期 return で note が設定されていなければ、結果に応じた note を組み立てる:
  // 全成功（ok）/ タイムアウトのみの失敗 / 実際の失敗あり、の 3 通り。
  if (!results.note) {
    const failed = [...results.build, ...results.test].filter(
      (r) => r.exitCode !== 0,
    );
    // A timeout is a failure (its exitCode is null), but it is NOT a defect in the
    // diff, and the note must not tell the agent to correlate it with one — the
    // brief says timeouts are infrastructure, and an agent trusts the data over its
    // instructions. So a test that runs out of time gets the same infrastructure
    // framing the build-timeout path already gives, not the "a failure is a Critical"
    // message meant for a real compile/assertion failure.
    // 日本語
    // タイムアウトは失敗（exitCode が null）だが diff の欠陥「ではなく」、note はエージェントにそれを diff と
    // 関連付けるよう言ってはならない——ブリーフはタイムアウトをインフラ由来と言っており、エージェントは
    // 指示よりデータを信じる。そこで時間切れになったテストには、ビルドのタイムアウト経路が既に与えている
    // のと同じインフラ由来の扱いを与え、本物のコンパイル・アサーション失敗向けの「失敗は Critical」という
    // メッセージは与えない。
    const realFailures = failed.filter((r) => !r.timedOut);
    if (results.ok) {
      // The tests sentence names the scope, because it is the agent's report
      // that has to be able to say what was and was not run: a scoped run
      // names its suites, and a caveat says what the scope may miss.
      // 日本語
      // テストの文はスコープを名指しする。何が実行され何が実行されなかったかを言えなければならないのは
      // エージェントのレポートだからだ: 範囲限定の実行はそのスイートを名指しし、caveat はスコープが
      // 見落としうるものを述べる。
      let testsClause: string;
      if (args.buildOnly) {
        testsClause = '. Tests were not run (build-only).';
      } else if (!testScope) {
        testsClause =
          results.test.length === 0
            ? notRun.length > 0
              ? // The loop pushed the suite to notRun: the script exists.
                // 日本語: ループがスイートを notRun に入れた: つまりスクリプトは存在する。
                ', but the whole-call budget was spent before any suite could run.'
              : ', but the package defines no test script, so no tests ran.'
            : ' and ran the tests of the changed ones. Everything passed.';
      } else if (testScope.workspaces.length === 0) {
        testsClause = testScope.notRun?.length
          ? ', but the whole-call budget was spent before any suite could run.'
          : ', but no workspace in scope defines a test script, so no tests ran.';
      } else {
        // The scoped list is filtered to dependents WITH a test script; a
        // build-only dependent is built but never tested, so the note must
        // not claim every declared dependent was covered.
        // 日本語
        // 範囲限定のリストは test スクリプトを「持つ」依存側に絞られている。ビルドのみの依存側はビルド
        // されるがテストはされないので、note は宣言されたすべての依存側をカバーしたと主張してはならない。
        testsClause =
          ` and ran the tests scoped to ${testScope.workspaces.join(', ')} — ` +
          'the changed workspaces and every workspace declared to depend on ' +
          'them that defines a test script. Everything passed.';
      }
      testsClause +=
        relatedTestsSentence(results.test) +
        wholeSuiteSentence(results.wholeSuiteReason) +
        narrowNoneSentence(notNarrowed);
      if (testScope?.caveat) {
        testsClause += ` Caveat: ${testScope.caveat}.`;
        caveatAppended = true;
      }
      // The root is not a workspace: count it separately, or a 22-member repo
      // reports "of 23" — a number in a report whose thesis is honest numbers.
      // (A single-root repo's one package IS '.', and counts as the one.)
      // 日本語
      // ルートはワークスペースではない: 別に数えないと、22 メンバーのリポジトリが「23 のうち」と報告して
      // しまう——正直な数字を主旨とするレポートでの数字だ。（単一ルートのリポジトリの 1 パッケージは
      // まさに '.' であり、それを 1 として数える。）
      const builtWorkspaces = results.buildSet.filter(
        (d) => singleRoot || d !== '.',
      ).length;
      const rootSuffix =
        !singleRoot && results.buildSet.includes('.') && !rootBuildSkipped
          ? ' (plus the root package)'
          : '';
      results.note =
        `Built ${builtWorkspaces} of ${packages.length} workspaces${rootSuffix} (the ${affected.length} the ` +
        `diff changes, plus what they compile against${
          widened.size
            ? `, plus ${[...widened].join(', ')} the compiler asked for`
            : ''
        })${testsClause}`;
    } else if (realFailures.length === 0) {
      results.note =
        `${failed.length} command(s) ran out of time (${deadlineSecs(failed[0])}s). A timeout is an ` +
        'infrastructure result, not a defect in the diff — report it as informational.';
    } else {
      // A memory death is not a timeout and not, by itself, a defect either:
      // it gets its own sentence, as the build phase gives it one.
      // 日本語
      // メモリ死はタイムアウトではなく、それ自体では欠陥でもない: ビルドフェーズと同様に専用の文を与える。
      results.note = [
        ...failureSentences(realFailures),
        failed.length > realFailures.length
          ? '(Commands that timed out are infrastructure, not findings.)'
          : '',
      ]
        .filter(Boolean)
        .join(' ');
    }
    // The ok branch says it inside its tests clause, ahead of the caveat.
    // 日本語: ok の分岐は caveat の前、テストの句の中でこれを述べている（ので失敗時だけここで付ける）。
    if (!results.ok) {
      results.note +=
        relatedTestsSentence(results.test) +
        wholeSuiteSentence(results.wholeSuiteReason) +
        narrowNoneSentence(notNarrowed);
    }
  }

  // A failure note must carry the caveat too — the note is what the brief
  // renders first, and "a test failed AND the budget dropped suites" must not
  // read as a plain failure. (The ok branch already appended it above.) The
  // decision is the boolean, not a search of prose: the whole-suite reason
  // interpolates a PR-authored path, which may itself contain "Caveat:".
  // 日本語
  // 失敗時の note にも caveat を載せなければならない——note はブリーフが最初に表示するものであり、
  // 「テストが失敗し、かつ予算がスイートを落とした」が単なる失敗として読まれてはならない。（ok の分岐は
  // 上で既に追記している。）判定は文章の検索ではなく真偽値で行う: 全体実行の理由には PR 作者が付けた
  // パスが埋め込まれ、それ自体が "Caveat:" を含みうるからだ。
  if (results.testScope?.caveat && !caveatAppended) {
    results.note += ` Caveat: ${results.testScope.caveat}.`;
  }

  // Single-root repos carry no testScope, so a budget stop is disclosed on
  // the note itself. (With a scope, the caveat above already says it.)
  // 日本語
  // 単一ルートのリポジトリは testScope を持たないので、予算による停止は note 自体で開示する。（スコープが
  // あれば上の caveat が既にそれを述べている。）
  if (partialNote && !results.testScope) {
    results.note = results.note
      ? `${results.note} ${partialNote}.`
      : partialNote;
  }

  discloseRootSkip();

  // The build and test results below are real, and the install failure is
  // not a finding about this PR. (A `prepare` script that builds the whole
  // project, as this repo's does, fails on any pre-existing error anywhere
  // in it.)
  // 日本語
  // 以下のビルドとテストの結果は本物であり、インストール失敗はこの PR についての指摘ではない。
  // （このリポジトリのようにプロジェクト全体をビルドする `prepare` スクリプトは、どこかに既存のエラーが
  // 1 つでもあれば失敗する。）
  frameInstallFailure();
  return results;
}

// 【補足】build-test.ts がリポジトリに適用するツールチェーンを選ぶ際に使うアダプター本体。
// `applies(root)` でこのアダプターが適用可能かを判定し、`run(args)` で実行する（ReviewToolchainAdapter
// インターフェースは lib/toolchain.ts）。Java で言えばインターフェースを実装した無名クラスのインスタンス。
export const npmToolchainAdapter: ReviewToolchainAdapter = {
  // A root package.json alone is not an npm build project — docs sites, husky,
  // and lint configs put one in Java repos. Apply only when runNpmToolchain can
  // actually scope something: MODELED workspaces that resolve to at least one
  // package, or a root build/test script. Mirroring the run-side gate here
  // matters at mixed roots: an unmodeled-glob declaration (`packages/**`,
  // `foo-*`) or a zero-package glob used to apply npm anyway, block a second
  // adapter's selection, and drop the repo to the very `unsupported` handoff
  // this guard exists to prevent — even though npm.run would immediately
  // concede unsupported and the other adapter alone would have succeeded.
  // When ZERO adapters
  // apply at an npm-shaped root, runBuildTest delegates here anyway so the
  // report carries runNpmToolchain's precise handoff note (the unmodeled-glob
  // gate below is that diagnostic path, not dead code).
  //
  // 日本語
  // ルートの package.json があるだけでは npm のビルドプロジェクトではない——ドキュメントサイト、husky、
  // lint 設定は Java リポジトリにも package.json を置く。runNpmToolchain が実際に何かの範囲を決められる
  // ときだけ適用する: 少なくとも 1 つのパッケージに解決される「扱える形の」ワークスペース、またはルートの
  // build/test スクリプト。実行側のゲートをここに反映することは混在ルートで重要だ: 扱えない glob の宣言
  // （`packages/**`、`foo-*`）やパッケージ 0 件の glob でもかつては npm を適用し、2 つ目のアダプターの選択を
  // 妨げ、このガードが防ぐために存在する `unsupported` 引き継ぎそのものにリポジトリを落としていた——
  // npm.run は即座に unsupported を認め、もう一方のアダプター単独なら成功していたにもかかわらず。
  // npm 型のルートで適用されるアダプターが「0 個」の場合、runBuildTest はそれでもここに委譲するので、
  // レポートには runNpmToolchain の的確な引き継ぎ note が載る（下の扱えない glob のゲートはその診断経路で
  // あって、デッドコードではない）。
  // 【補足】「扱えない glob のゲート」が指すのは、runNpmToolchain() 内の `unmodeled`
  // （hasUnmodeledWorkspaceGlob）分岐と読める【推測】（現在のファイルでは runNpmToolchain はこの定義より上にある）。
  // applies() がここで false を返すので通常の選択では到達しないように見えるが、build-test.ts の
  // runBuildTestUnguarded() が package.json のあるルートでは npmToolchainAdapter.run() に委譲するため、
  // その分岐が診断用の unsupported note を出す経路として実際に使われる。
  // readRootPackage() は build/test スクリプトが無ければ null を返す（lib/workspaces.ts）。
  applies: (root) => {
    const globs = readWorkspaceGlobs(root);
    if (globs.length > 0) {
      return (
        !hasUnmodeledWorkspaceGlob(globs) &&
        readWorkspacePackages(root).packages.length > 0
      );
    }
    return readRootPackage(root) !== null;
  },
  run: runNpmToolchain,
};
