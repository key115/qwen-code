/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Which test suites a diff obliges a review to run — and when the answer must
// carry a caveat.
//
// `build-test` scopes its BUILD to the diff (see `workspaces.ts`), and for a
// while it tested only the workspaces the diff changed. That under-tests in
// exactly the way a compile cannot catch: a behaviour change in `core` leaves
// every dependent compiling and still fails their suites — the break surfaces
// in a consumer's tests or nowhere. So the test scope is the reverse-dependency
// closure of the diff: the changed workspaces plus everything that depends on
// them, computed from the same declared graph the build set uses.
//
// Every input that makes the scoped set possibly incomplete is DISCLOSED as a
// `caveat` on the scope — a fallback the report does not disclose is a claim
// ("these tests were run") the review cannot honestly make. Every caveat that
// applies is reported, strongest first: "nothing is silent" means composing
// the disclosures, not letting the first one hide the rest:
//
//   - A workspace whose `package.json` does not parse (or has no usable `name`)
//     is invisible to the dependency graph, so its reverse edges are missing
//     and the closure may be silently too small — the confident false green
//     this pipeline exists to prevent. The same holds for a member a glob
//     ORDERING hides from the graph (a literal entry listed before a `*` that
//     claims its parent segment): npm includes it, the walker cannot.
//   - A changed file OUTSIDE every workspace can affect any package: the test
//     scripts themselves live in the root `package.json`, and `scripts/` is
//     imported by whatever chooses to. No per-workspace subset covers that.
//     The one carve-out is the license family — a LICENSE edit cannot fail a
//     suite. Docs-classified files are NOT carved out: this repo's own root
//     AGENTS.md is read and asserted on by packages/cli's load-rules.test.ts,
//     which is exactly the load-bearing prose the carve-out would certify as
//     unable to fail anything. The root `docs/` tree IS carved out — no suite
//     here reads it, and a caveat that fires on most PRs teaches the reader to
//     ignore caveats. When the cost of erring is a sentence of
//     disclosure, not a full-suite run, err toward disclosing.
//   - A closure past HALF the testable workspaces is not a meaningful
//     narrowing, and the report should say so.
//   - A root suite that fans out over every workspace (`npm test
//     --workspaces`) cannot run as one scoped command — it would repeat the
//     whole suite inside a single deadline — so it does not run, and that is
//     disclosed the same way.
//
// None of these fall back to the repo's root test command. That command — one
// `npm test` over every workspace — is exactly what cannot finish inside a
// command deadline on a large monorepo: this repo's suite took 31 minutes in
// CI against a 300-second deadline, and measured over recent PRs a third of
// diffs would have hit the fallback. A fallback that reliably times out is not
// coverage — it is zero signal framed as a failure. The scoped set is the run
// that can finish; the caveat says what it might miss.
//
// 日本語
// 差分によってレビューが実行すべきテストスイートはどれか、そしてその答えに注意書き（caveat）を付けるべきなのはいつか。
//
// `build-test` はビルドを差分の範囲に絞る（`workspaces.ts` 参照）。以前はテストも差分が変更したワークスペースだけで
// 実行していたが、それはコンパイルでは検出できない形でテスト不足になる。`core` の振る舞いが変わっても依存側はすべて
// コンパイルを通り、それでいて依存側のテストは失敗する。破損は利用側のテストに現れるか、どこにも現れないかである。
// そこでテスト範囲は差分の逆依存の閉包（reverse-dependency closure）、つまり変更されたワークスペースとそれらに依存する
// すべてとし、ビルド集合と同じ宣言済みの依存グラフから計算する。
//
// 範囲が不完全になりうる入力はすべて、範囲の `caveat` として「明示」する。レポートが明示しないフォールバックは、
// レビューが正直には言えない主張（「これらのテストを実行した」）になる。該当する注意はすべて、重大なものから順に報告する。
// 「何も黙らせない」とは開示を組み合わせることであり、最初の 1 つで残りを隠すことではない:
//
//   - `package.json` を解析できない（または使える `name` がない）ワークスペースは依存グラフから見えず、その逆向きの辺が
//     欠けて閉包が黙って小さくなりうる。これはこのパイプラインが防ぐためにある「自信満々の誤った成功（false green）」で
//     ある。glob の「順序」によってグラフから隠れるメンバー（親セグメントを `*` が引き受ける前に書かれたリテラル項目）も
//     同様で、npm はそれを含めるが走査側は含められない。
//   - すべてのワークスペースの「外」にある変更ファイルは、どのパッケージにも影響しうる。テストスクリプト自体がルートの
//     `package.json` にあり、`scripts/` はどこからでも import されうる。ワークスペース単位の部分集合ではそれを
//     カバーできない。唯一の例外はライセンス系で、LICENSE の編集がテストを失敗させることはない。文書に分類される
//     ファイルは例外に「しない」。このリポジトリのルートの AGENTS.md は packages/cli の load-rules.test.ts が読んで検査
//     しており、例外扱いすると、まさにその重要な文章を「何も失敗させえない」と認定してしまう。ルートの `docs/` ツリーは
//     例外にする。ここでそれを読むテストはなく、大半の PR で出る注意書きは読み手に注意書きを無視する癖をつける。
//     誤ったときの代償が全テストの実行ではなく開示の 1 文で済むなら、開示する側に倒す。
//   - テスト可能なワークスペースの半数を超える閉包は意味のある絞り込みではなく、レポートはそう言うべきである。
//   - すべてのワークスペースに展開するルートのテスト（`npm test --workspaces`）は、範囲を絞った 1 つのコマンドとして
//     実行できない（1 つの期限内で全スイートを繰り返すことになる）。よって実行せず、同じ方法でそれを明示する。
//
// いずれの場合もリポジトリのルートのテストコマンドにはフォールバックしない。そのコマンド（全ワークスペースに対する 1 回の
// `npm test`）こそ、大きなモノレポではコマンドの期限内に終わらないものだ。このリポジトリのスイートは CI で 31 分かかった
// のに対し期限は 300 秒で、最近の PR で計測すると差分の 3 分の 1 がフォールバックに該当していた。確実にタイムアウトする
// フォールバックはカバレッジではなく、失敗という体裁をとった信号ゼロである。範囲を絞った集合は終わることができる実行で
// あり、注意書きはそれが見逃しうるものを述べる。

// 【補足】このファイルの役割: `qwen review build-test`（npm 系ツールチェーン）が「どのワークスペースのテストを
// 実行するか」と「その範囲の限界（caveat）」を決める純粋関数 resolveTestScope() を提供する。
// 主な呼び出し元は packages/cli/src/commands/review/lib/npm-toolchain.ts の runNpmToolchain() で、結果の
// TestScope 型は packages/cli/src/commands/review/build-test.ts のレポートにも使われる。
// 依存グラフ計算（affectedWorkspaces / reverseDependencyClosure など）は ./workspaces.ts 側にある。
// テストは同ディレクトリの workspace-scope.test.ts。

import {
  affectedWorkspaces,
  isNegationExcluded,
  reverseDependencyClosure,
  workspaceDirFor,
  type WorkspacePackage,
} from './workspaces.js';

/**
 * What the test phase covers, for the report. The scoped set is what runs —
 * there is no full-suite mode (see the module comment for why).
 */
// レポートに示すテスト段階の範囲。
// 実行するのは選択した集合で、全テストを一括実行するモードを設けない理由はモジュール冒頭に記載している。
export interface TestScope {
  /**
   * The dirs whose suites the run executes — exactly those with a test
   * script, in scope (alphabetical) order, NOT run order. The run itself
   * goes affected-first; the report's `test[]` array records that order.
   */
  // 対象のうちテストスクリプトがあり、実際にテストを走らせるディレクトリを名前順に並べる。
  // 実行自体は変更の影響を受けるものを優先し、その順序はレポートの test[] に記録する。
  workspaces: string[];
  /**
   * Suites the whole-call budget stopped before they ran, when that happened.
   * Structural, not just prose: `workspaces` names what ran, `notRun` names
   * what the budget trimmed — a report must never list a suite as run that
   * was not.
   */
  // 呼び出し全体の実行予算が尽き、開始できなかったテストがあれば記録する。
  // workspaces には実行分、notRun には予算で省いた分を構造化して残し、未実行分を実行済みと表示しない。
  notRun?: string[];
  /**
   * Present when the scoped set may be incomplete — rendered verbatim into the
   * report so the review can state what it does not cover. Absent means the
   * run covers everything the diff can break, as far as the graph can see.
   */
  // 選択した範囲が不完全になり得るときに含める説明。
  // レポートにそのまま表示し、何をカバーしていないか伝えられるようにする。
  // 省略時は、グラフから分かる範囲で、差分が壊し得る対象をすべて含む。
  caveat?: string;
  /**
   * The scope's OWN caveat, before any budget-stop or resume clause was
   * appended to `caveat` — the machine-readable half of the split that lets a
   * continuation retire the appended clauses without re-parsing rendered
   * prose. The prose parse was the defect: caveat segments interpolate
   * workspace dirs from the reviewed diff, dirs may contain the segment
   * separator, and the skipped/unmapped/excluded producers put their honest
   * tail in the same segment AFTER the interpolated list — so a dir NAMED
   * like a machine clause fabricated a segment boundary and retired the live
   * limitation with it. A continuation now carries this string through
   * untouched (empty when the scope had no caveat of its own) and rebuilds
   * `caveat` from it plus its own current clause; nothing content-matches.
   */
  // 予算での停止や再開に関する文を caveat に足す前の、範囲そのものについての注意書き。
  // 別項目に保持することで、続きの実行は表示済みの文章を解析し直さず、後から加えた説明だけを取り去れる。
  // 以前は変更中のディレクトリ名を埋め込んだ文章を区切っていた。
  // 名前自体が区切りを含むと、対象外・未対応・除外について一覧の後ろに続く本来の説明まで、機械的に追加した文とみなして取り除いてしまった。
  // 今は元の注意書き（なければ空）をそのまま引き継ぎ、現在の実行についての文と組み合わせて caveat を作り直す。
  // 内容の文字列一致に頼らない。
  liveCaveat?: string;
  // 【補足】このファイルの resolveTestScope() は workspaces と caveat だけを設定する。notRun と liveCaveat は
  // 実行予算の停止や再開（resume）を扱う後段（npm-toolchain.ts 側）で付与される。
}

/**
 * License-family files, which carry no extension the docs classifier could key
 * on (`LICENSE`, `COPYING`, `NOTICE`, and suffixed variants like `LICENSE-MIT`
 * or a generated `NOTICES.txt`). The optional text extension is deliberate:
 * `LICENSE.js` must NOT match — a name is only inert when nothing executes it.
 */
// 拡張子で文書を判別できないライセンス系ファイル。
// LICENSE、COPYING、NOTICE と、LICENSE-MIT や生成された NOTICES.txt のような派生名が該当する。
// 任意で許す拡張子はテキスト用に限り、実行され得る LICENSE.js は含めない。
// 【補足】正規表現の例: `LICENSE`, `sub/COPYING`, `LICENSE-MIT`, `NOTICES.txt` は一致、`LICENSE.js` は不一致。
// `[CS]` で LICENCE（英国綴り）と LICENSE の両方を拾う。
const LICENSE_LIKE_RE =
  /(^|\/)(LICEN[CS]ES?|COPYING|NOTICES?)(-[^/.]+)?(\.(md|txt|rst))?$/;

/**
 * Is this changed file inert — unable to fail any test suite?
 *
 * Consulted only for files OUTSIDE every workspace, to decide whether they
 * deserve the incomplete-scope caveat: a LICENSE edit cannot fail a suite, so
 * it neither widens the run nor earns a disclosure. Everything else outside
 * the workspaces is caveat-worthy — including docs-classified prose, which is
 * load-bearing in this very repo (root AGENTS.md is asserted on by
 * packages/cli's load-rules.test.ts).
 */
// 変更ファイルがどのテストの失敗にもつながらないかを判定する。
// すべてのワークスペースの外にあるファイルにだけ使い、範囲が不完全かもしれないとの説明が要るかを決める。
// LICENSE の編集ではテストが失敗しないので、範囲も説明も増やさない。
// その他の外部ファイルには、文書に分類される文章も含め、注意書きが必要になり得る。
// このリポジトリのルートの AGENTS.md は packages/cli の load-rules.test.ts が内容を検査している。
export function isInertLicense(path: string): boolean {
  return LICENSE_LIKE_RE.test(path);
}

/**
 * Outside files no workspace suite reads, however central they are to the
 * repo's OTHER machinery: CI definitions (`.github/` — the workflow tests
 * live outside the npm workspaces and are not run here either), the
 * changelog, and editor/VCS dotfiles. Measured over 120 recent commits,
 * naming these in the caveat would fire on ~2 of 5 diffs — a caveat that
 * fires on most PRs teaches the reader to skim past caveats.
 */
// リポジトリの他の仕組みには重要でもワークスペースのテストが読まない外部ファイル。
// CI 定義の .github/（ワークフローのテストも npm ワークスペースの外にあり、ここでは実行しない）、変更履歴、エディター・バージョン管理用のドットファイルが該当する。
// 直近120コミットの実測では、これらを注意書きに含めると差分の約5件に2件で表示される。
// 多くのPRで同じ注意が出ると、読み手が読み飛ばすようになる。
const INERT_OUTSIDE_RE =
  /^(\.github\/|CHANGELOG\.md$|\.gitignore$|\.gitattributes$|\.editorconfig$|\.idea\/|\.vscode\/)/;

/**
 * Decide the test scope for a workspace monorepo. Pure given its inputs; the
 * caveats are DISCLOSED in trust order — every one that applies, strongest
 * first, because "nothing is silent" means composing the disclosures, not
 * letting the first one hide the rest.
 */
// ワークスペース型のモノレポでテスト範囲を決める。
// 入力が同じなら同じ結果を返す。
// 該当する注意をすべて信頼性への影響が大きい順に明示し、最初の注意で残りを隠さない。
//
// 【補足】処理の流れ:
//   1. affectedWorkspaces() で変更ファイルが属するワークスペースを求める。
//   2. 必要ならルートパッケージを先頭に加えた依存グラフ graph を作る。
//   3. 範囲が不完全になり得る理由（解析不能なワークスペース、未対応ディレクトリ、影響のある外部ファイル、
//      否定 glob で除外されたファイル）を caveats に積む。
//   4. reverseDependencyClosure() で逆依存の閉包（closure）を求め、test スクリプトを持つものだけ残す。
//   5. 全体へ展開するルートテストを除外し、半数超えの場合の注意を加える。
//   6. caveats を "; " で連結して TestScope を返す（注意がなければ caveat プロパティ自体を省く）。
// 引数はオブジェクト 1 個を受け取る形で、TypeScript では型をその場（インライン）で書いている。
export function resolveTestScope(input: {
  changed: string[];
  globs: string[];
  packages: WorkspacePackage[];
  /** From `readWorkspacePackages` — dirs the graph cannot see. */
  // readWorkspacePackages で判明した、グラフに現れないディレクトリ。
  skipped: string[];
  /**
   * The root package as a graph node, whenever the root manifest is a package
   * with a build or test script. Its declared dependencies are reverse edges
   * the closure cannot do without — a root that depends on a changed
   * workspace is a dependent like any other, and a dependent reached THROUGH
   * the root's name is dropped when the root is absent. Whether the root's
   * own scripts RUN is decided separately (a build-only root joins the graph
   * but no test list; a fan-out root test joins neither — see below).
   */
  // ルートのマニフェストにビルドまたはテストスクリプトがあれば、ルート自体も依存グラフのノードにする。
  // ルートが変更ワークスペースに依存すれば他の利用側と同様に扱う必要があり、ルートを省くとその名前を経由した逆依存も失われる。
  // ルート自身のスクリプトを実行するかは別途決める。
  // ビルドだけのルートはグラフに加えてテスト一覧から外す。
  // 全体へ展開するルートテストの扱いは下記を参照。
  rootPackage?: WorkspacePackage | null;
  /**
   * True when the root's `test` script fans out over every workspace
   * (`npm test --workspaces …`). Such a suite cannot run as one scoped
   * command — it would repeat the ENTIRE suite inside a single command
   * deadline, the fallback this module exists to refuse — so the root is
   * dropped from the executed set and the non-run is disclosed as a caveat.
   */
  // npm test --workspaces のようにルートの test が全ワークスペースへ展開するときは真。
  // 対象を絞った一つのコマンドとして走らせると、単一の期限内に全テストを繰り返すことになる。
  // このモジュールが避ける実行なので、実行対象からルートを外し、未実行であることを注意書きに示す。
  rootTestFansOut?: boolean;
}): TestScope {
  const { changed, globs, packages, skipped } = input;

  const affected = affectedWorkspaces(changed, globs);
  // The root goes FIRST: on a name collision a member must win — this very
  // repo's root and packages/cli share the name `@qwen-code/qwen-code`, and
  // last-write-wins would resolve a dependent of the CLI package to the root,
  // silently dropping the member's dependents from the closure.
  // ルートを先に入れ、名前が衝突した場合はメンバーを優先する。
  // このリポジトリでもルートと packages/cli が @qwen-code/qwen-code という名前を共有する。
  // 後勝ちのマップでルートが最後なら、CLI に依存するパッケージがルートに結び付けられ、CLI メンバー側の逆依存が黙って抜ける。
  const graph = input.rootPackage ? [input.rootPackage, ...packages] : packages;
  // 【補足】ディレクトリ → 定義済みスクリプト名一覧 のマップ。グラフにいるか（has）と test を持つか（get）の判定に使う。
  const scriptsOf = new Map(graph.map((p) => [p.dir, p.scripts]));

  // Every caveat that applies is disclosed, strongest first. The graph
  // caveat leads: a graph that cannot be computed makes the later,
  // graph-derived answers the least of the report's worries.
  // 該当する注意をすべて、重大なものから示す。
  // グラフ自体を計算できないなら、そこから導く後続の結果より先に知らせる必要がある。
  const caveats: string[] = [];
  if (skipped.length > 0) {
    caveats.push(
      `the workspace graph could not be fully computed: ${skipped.join(', ')} ` +
        `${skipped.length === 1 ? 'has' : 'have'} a package.json that does not ` +
        'parse, has no usable `name`, or is shadowed by a later workspace glob, ' +
        'so a reverse dependency may be missing from the scoped set',
    );
  }
  // A dir a positive glob claims but no manifest populates hosts no suite
  // the scoped set can run, and its reverse edges are invisible to the
  // closure — an empty scoped set there must not read as a complete answer.
  // (build-test's unmapped guard reaches the same conclusion; the scope
  // discloses it itself so the invariant does not rest on one call site.)
  // 正の glob に一致してもマニフェストがないディレクトリには実行可能なテストがなく、逆依存も見えない。
  // そのため該当するテストが空でも完全に調査できたとは報告できない。
  // build-test の未対応ディレクトリの検査も同じ結論だが、ここでも伝えて一つの呼び出し箇所だけに依存しない。
  const unmapped = affected.filter(
    (d) => d !== '.' && !scriptsOf.has(d) && !skipped.includes(d),
  );
  // Files a negation excludes (!packages/desktop — a separate toolchain with
  // its own lockfile) cannot affect any included workspace's tests, so they
  // earn no incomplete-scope caveat — but their own suites were not run
  // either, and "nothing is silent" covers that too: disclose it as the
  // softest line, not as an incompleteness. Nor does the root `docs/` tree
  // (no suite here reads it) or the CI/changelog/dotfile family. Root-LEVEL
  // prose (AGENTS.md) stays influential — this repo's load-rules.test.ts
  // asserts on it.
  // 否定 glob で除外するファイル（独自のロックファイル・ツールチェーンを持つ !packages/desktop など）は、含まれるワークスペースのテストには影響しない。
  // 範囲の不完全さとしては扱わず、除外先自身のテストを実行していないことを最後の軽い注意として示す。
  // ルートの docs/ を読むテストはここになく、CI・変更履歴・ドットファイルも不完全さの理由にならない。
  // 一方、ルート直下の AGENTS.md は load-rules.test.ts が検証するので影響を持つ。
  const outside = changed.filter((f) => workspaceDirFor(f, globs) === null);
  const excluded = outside.filter((f) => isNegationExcluded(f, globs));
  const influential = outside.filter(
    (f) =>
      !isInertLicense(f) &&
      !f.startsWith('docs/') &&
      !INERT_OUTSIDE_RE.test(f) &&
      !isNegationExcluded(f, globs),
  );
  if (unmapped.length > 0) {
    caveats.push(
      `the workspace globs claim ${unmapped.join(', ')}, but no readable ` +
        'package.json there makes a graph member — no suite covers a change ' +
        'inside, and a dependent of the diff may be missing from the scoped set',
    );
  }
  if (influential.length > 0) {
    caveats.push(
      `${influential.length} changed file(s) sit outside every workspace ` +
        `and are not inert (e.g. ${influential.slice(0, 3).join(', ')}); a ` +
        "root script or config can affect any package's tests, and the " +
        'scoped set cannot cover them',
    );
  }
  if (excluded.length > 0) {
    caveats.push(
      `${excluded.length} changed file(s) sit in negated workspaces (e.g. ` +
        `${excluded.slice(0, 3).join(', ')}) — excluded from the npm ` +
        'workspace graph (a separate toolchain and lockfile); their own ' +
        "toolchain's suites were not run",
    );
  }

  const closure = reverseDependencyClosure(affected, graph);
  // Exactly the suites the run executes: the closure, minus members that
  // define no test script — naming those would claim coverage nothing can run.
  // 実行するテストは逆依存をたどって得た集合からテストスクリプトのないものを除いたもの。
  // それらを含めると、実行できない対象をカバーしたと示してしまう。
  // 【補足】`?.` はオプショナルチェーン。グラフに無いディレクトリでは undefined となり filter で除外される。
  let workspaces = closure.filter((d) => scriptsOf.get(d)?.includes('test'));

  // A root suite that fans out over every workspace (`npm test --workspaces`)
  // is one command that repeats the ENTIRE suite — the run that cannot finish
  // inside a command deadline, which this module exists to refuse. The root
  // stays in the graph (its edges matter) but leaves the executed set, and
  // the non-run is disclosed rather than dressed up as coverage.
  // npm test --workspaces のように全ワークスペースへ展開するルートのテストは、一つの期限内に全体を再実行しようとして完了できない。
  // 依存関係を保つためルートはグラフに残すが、実行対象から外し、実行した範囲に数えず未実行と明示する。
  let fanOutCaveat: string | undefined;
  if (input.rootTestFansOut && workspaces.includes('.')) {
    workspaces = workspaces.filter((d) => d !== '.');
    fanOutCaveat =
      "the root's `test` script fans out over every workspace, so the root " +
      'suite did not run — it cannot finish inside one command deadline; the ' +
      'scoped member suites are the coverage';
  }

  // Testable-to-testable: a closure past half the suites that CAN run is not a
  // meaningful narrowing, and counting script-less members would overstate it.
  // The root suite counts on BOTH sides when it participates — with a running
  // root the executed set is larger than workspace-only arithmetic models. A
  // build-only root has no suite to count; a fan-out root cannot run.
  // 実行可能なテスト同士で比較する。
  // 逆依存の範囲が実行できるテストの半数を超えれば十分な絞り込みではなく、スクリプトのないメンバーまで分母に含めると効果を過大に見せる。
  // ルートのテストを走らせる場合は分子・分母ともに数える。
  // ビルドしかないルートには数えるテストがなく、全体へ展開するルートも実行できない。
  // 【補足】単独のブロック `{ ... }` は、ここだけで使う定数（rootRuns など）のスコープを閉じ込めるためのもの。
  {
    const rootRuns =
      input.rootPackage?.scripts.includes('test') && !input.rootTestFansOut
        ? 1
        : 0;
    const testable =
      packages.filter((p) => p.scripts.includes('test')).length + rootRuns;
    const scoped = workspaces.length;
    if (scoped * 2 > testable) {
      caveats.push(
        `the diff's reverse-dependency closure covers ${scoped} of ` +
          `${testable} testable ${
            rootRuns ? 'suites (including the root)' : 'workspaces'
          } — more than half, so the scoped set is not a meaningful narrowing`,
      );
    }
  }
  if (fanOutCaveat) caveats.push(fanOutCaveat);

  return caveats.length > 0
    ? { workspaces, caveat: caveats.join('; ') }
    : { workspaces };
}
