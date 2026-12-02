/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review test-efficacy`: does the diff's new test actually gate the
// diff's new behaviour?
//
// Agent 5 and the test-coverage matrix ask whether a test EXISTS and whether
// its assertions look like they check something. Neither question can catch the
// two ways a test ships without protecting anything:
//
//   1. UNREACHABLE — the project's test command never runs the file. On PR
//      #6486 the new test lived in `integration-tests/`, which is not an npm
//      workspace, so `npm test --workspaces` never collected it; and its CI job
//      (`Integration Tests (CLI, No Sandbox)`) was skipped. The test executed
//      nowhere, in CI or in review, and nothing noticed.
//   2. INERT — it runs, it passes, and it would still pass with the source
//      change reverted. #6486's did: it drove a kitty CSI-u sequence into a PTY
//      that never negotiated the kitty protocol, so the keypress was discarded
//      before it could reach the handler under test. The test could only ever
//      have caught a startup crash.
//
// Both are decidable without judgment, which is why they live here in TypeScript
// rather than in a review agent's prompt. Findings carry `Source: [test]` and
// are pre-confirmed like Agent 7's — they are the outcome of running commands,
// not of reading code.
//
// The revert probe is the load-bearing half, and its trap is the third outcome:
// reverting the source can make the test fail to COMPILE (it imports a symbol
// the new code introduced). That failure is not evidence the test gates
// anything, and calling it "gated" would be exactly the false assurance this
// command exists to remove. So `gated` requires a real assertion failure, and
// everything else that is not a clean pass is `inconclusive`.
//
// The revert probe is also ALL-OR-NOTHING, and a live dogfood found the gap
// that leaves. A PR's file carried six well-tested behaviours and one untested
// safety statement; reverting the whole file went red on the six — "gated" —
// while deleting just the one statement (a `reminders.clear()` in a
// not-continued branch) left the entire 471-test suite green. The PR's headline
// invariant had zero coverage and both probes were structurally blind to it. So
// a third probe runs statement-level deletion MUTANTS over the diff's added
// lines, restricted to a high-precision set of safety verbs. A mutant the suite
// never notices — a SURVIVOR — is a finding: the invariant that statement
// enforces has no test that would fail without it. The third-outcome discipline
// applies here too: a mutant that breaks the compile is `inconclusive`, never
// `killed`.
//
// 日本語
// `qwen review test-efficacy`: 差分で追加されたテストは、差分で追加された振る舞いを本当にゲート
// （その振る舞いが壊れたら失敗する状態）しているか？
//
// Agent 5 とテストカバレッジ表は「テストが存在するか」「アサーションが何かを検証していそうか」を問う。
// どちらの問いも、テストが何も守らずに出荷される次の2つのパターンを捕まえられない:
//
//   1. 到達不能（UNREACHABLE）— プロジェクトのテストコマンドがそのファイルを一度も実行しない。
//      PR #6486 では新しいテストが npm ワークスペースではない `integration-tests/` にあり、
//      `npm test --workspaces` は収集しなかった。CI ジョブ（Integration Tests (CLI, No Sandbox)）も
//      スキップされた。テストは CI でもレビューでもどこでも実行されず、誰も気づかなかった。
//   2. 無力（INERT）— 実行され、合格し、ソース変更を取り消しても合格してしまう。#6486 のテストがそうで、
//      kitty プロトコルをネゴシエートしていない PTY に kitty の CSI-u シーケンスを送ったため、
//      キー入力はテスト対象のハンドラーに届く前に破棄された。このテストが検出できたのは起動時クラッシュだけだった。
//
// どちらも判断を要さずに決定できるので、レビューエージェントのプロンプトではなくこの TypeScript に置く。
// 指摘は `Source: [test]` を持ち、Agent 7 の指摘と同様に確認済み扱いになる。コードを読んだ結果ではなく、
// コマンドを実行した結果だからだ。
//
// 取り消し（revert）プローブが中核で、その落とし穴は第3の結果にある。ソースを取り消すとテストが
// コンパイルできなくなることがある（新コードが導入したシンボルを import している場合）。その失敗はテストが
// 何かをゲートしている証拠ではなく、それを gated と呼べば、このコマンドが取り除こうとしている偽りの安心
// そのものになる。だから gated には実際のアサーション失敗を要求し、きれいな合格でないそれ以外はすべて
// inconclusive とする。
//
// 取り消しプローブは全か無か（ALL-OR-NOTHING）でもあり、実際のドッグフーディングでその隙間が見つかった。
// ある PR のファイルには十分テストされた6つの振る舞いと、テストのない安全文が1つあった。ファイル全体を
// 取り消すと6つの振る舞いで赤になり gated となったが、その1文（継続しない分岐の `reminders.clear()`）だけを
// 削除しても471件のテストスイート全体が緑のままだった。PR の主要な不変条件はカバレッジ0で、両プローブとも
// 構造的にそれを見られなかった。そこで第3のプローブとして、差分の追加行に対し、精度の高い安全動詞の集合に
// 限定した文単位の削除ミュータント（mutant）を実行する。スイートが気づかないミュータント（生存者、SURVIVOR）は
// 指摘になる: その文が守る不変条件には、それが無ければ失敗するテストがない。第3の結果の規律はここにも適用され、
// コンパイルを壊すミュータントは inconclusive であり、killed にはならない。

// 【補足】このファイルの役割: `qwen review test-efficacy` サブコマンドの実装（review スキルの Agent 7 が実行）。
// 差分のテストが「実行されるか（unreachable 判定）」「ソースを戻すと落ちるか（revert プローブ）」
// 「安全文を1行ずつ消すと落ちるか（mutant プローブ）」「hunk を1つずつ戻すと落ちるか（hunk プローブ）」を、
// レビュー用 worktree とは別の使い捨て兄弟 worktree（probeWorktreePath）上で vitest を走らせて判定する。
// 必要ならコンテナ/VM サンドボックス（lib/sandboxed-exec.ts）の中で実行する。
// 登録元: packages/cli/src/commands/review.ts（`.command(testEfficacyCommand)`）。
// 関連: lib/worktree.ts（worktree 作成・破棄）、lib/workspaces.ts（ワークスペース判定）、
// packages/core/src/skills/bundled/review/SKILL.md（Agent 7 の説明）。

import type { CommandModule } from 'yargs';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  lstatSync,
  existsSync,
  realpathSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, isAbsolute, resolve, sep } from 'node:path';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { inertPath, probeWorktreePath } from './lib/paths.js';
// `discardWorktree` moved to `lib/worktree.ts` when `base-tree` needed the same
// stale-sweep-then-remove step (its rationale lives there, with the helper), and
// `exposeDependencies` followed it when `scratch-tree` needed the same
// dependency farm for the verifier's own probe tree.
// `discardWorktree` は、base-tree が同じ「古いものを掃除してから削除する」手順を必要としたときに
// lib/worktree.ts へ移った（理由はヘルパーと一緒にそちらに記載）。`exposeDependencies` も、scratch-tree が
// 検証者用プローブツリーに同じ依存関係ファーム（node_modules の公開）を必要としたため後を追って移った。
import { shellQuotePath } from './lib/shell-quote.js';
import {
  boxedRunLeftContainer,
  closeGuestSessionSync,
  containerCommand,
  containerName,
  containerPathFor,
  describeExecutionBoundary,
  executeViaGuestBridgeSync,
  guestCommandEnv,
  mountRootFor,
  reapContainer,
  reapVmWorker,
  refuseUnsandboxedPhase,
  reviewSandboxImage,
  runtimeIsRootless,
  runtimeClientEnv,
  sandboxVerdict,
  trustInputFromPlan,
  type ContainerRuntime,
  type ReviewTeardownStatus,
  type ReviewTrustInput,
} from './lib/sandboxed-exec.js';
import { lockfileInstaller } from './lib/npm-toolchain.js';
import {
  checkoutFilterCommands,
  describeFilterScreen,
  discardWorktree,
  exposeDependencies,
  redirectedAncestor,
  sanitizedGitEnv,
  untrustedGitfile,
  worktreeCreateFailureDetail,
  type SweepResult,
} from './lib/worktree.js';
import { isWorkspaceMember } from './lib/workspaces.js';

// 【補足】revert プローブの判定。gated=ソースを戻すとテストがアサーションで失敗（テストが変更を守っている）、
// inert=戻しても合格（テストが変更を守っていない）、inconclusive=どちらとも言えない（理由は ProbeReason）。
export type ProbeVerdict = 'gated' | 'inert' | 'inconclusive';

/**
 * WHY a probe was `inconclusive`, as the run knew it at the time.
 *
 * Seven different things arrive at the same verdict and they are not
 * interchangeable:
 *
 * - `control-failed` — the suite ran and read green, but the positive control
 *   proved the runner could not have gone red, so the reading is not evidence.
 * - `not-run` — no suite ran for it: the tree could not be prepared, or the
 *   runner could not be started at all. Nothing was measured.
 * - `runner-died` — a suite WAS started and did not survive: killed at the
 *   deadline, or by a signal. It may have executed most of its tests, so
 *   "nothing ran" is a claim about it that nothing checked.
 * - `no-output` — the runner ran and produced nothing parseable, so whether it
 *   collected anything is unknown.
 * - `not-in-results` — the run produced results and this file was not among
 *   them. A compile or import error looks like this, and so does a path that
 *   failed to match.
 * - `no-tests` — the file WAS in the results and collected zero assertions.
 * - `all-skipped` — it collected tests and executed none of them.
 *
 * Anything downstream that explains an `inconclusive` has to pick between
 * these, and the prose `detail` is written for a human, not for that decision.
 *
 * 日本語
 * プローブが inconclusive になった「理由」を、実行時点で分かっていた範囲で表す。
 *
 * 7つの異なる事象が同じ判定に行き着くが、互いに置き換えはできない:
 *
 * - `control-failed` — スイートは実行され緑だったが、陽性対照（positive control）により
 *   ランナーが赤になり得なかったと判明したため、その結果は証拠にならない。
 * - `not-run` — スイートが実行されなかった。ツリーを準備できなかったか、ランナーを起動できなかった。何も測定していない。
 * - `runner-died` — スイートは起動したが生き残らなかった（期限で kill、またはシグナル）。テストの大半を
 *   実行していた可能性があるので、「何も実行されなかった」は確認されていない主張になる。
 * - `no-output` — ランナーは動いたが解析可能な出力がなく、何かを収集したかどうか不明。
 * - `not-in-results` — 結果は出たがこのファイルが含まれていない。コンパイル/import エラーも、
 *   パスの不一致もこう見える。
 * - `no-tests` — ファイルは結果に含まれたが、アサーションが0件だった。
 * - `all-skipped` — テストは収集されたが1件も実行されなかった（すべて skip）。
 *
 * inconclusive を説明する後段の処理はこれらのどれかを選ぶ必要があり、散文の `detail` は人間向けであって、
 * その判断のためのものではない。
 */
export type ProbeReason =
  | 'control-failed'
  | 'not-run'
  | 'runner-died'
  | 'no-output'
  | 'not-in-results'
  | 'no-tests'
  | 'all-skipped';

/**
 * A union, not an optional field: every `inconclusive` MUST say which way, and
 * the compiler is what enforces it. Left optional, a branch that forgot to tag
 * itself fell through to a vague catch-all wording with nothing failing —
 * measured, deleting one tag left all 116 tests green while every hold of that
 * kind silently degraded. The one part of this file that has to be right is the
 * part a runtime fallback was quietly covering for.
 *
 * 日本語
 * 省略可能フィールドではなくユニオン型にしている。すべての inconclusive はどの理由かを必ず示さねばならず、
 * それをコンパイラーに強制させるためだ。省略可能にしていた頃は、タグ付けを忘れた分岐が曖昧な汎用文言に
 * 落ちても何も失敗しなかった。実測では、タグを1つ消しても116件のテストはすべて緑のまま、その種類の保留が
 * すべて黙って劣化した。このファイルで唯一絶対に正しくなければならない部分を、実行時のフォールバックが
 * 黙って覆い隠していたことになる。
 * 【補足】判別可能ユニオン（discriminated union）: verdict の値で型が絞り込まれ、
 * verdict === 'inconclusive' を確認した後でのみ reason にアクセスできる。Java の sealed interface + record に近い。
 */
export type ProbeResult =
  | { file: string; verdict: 'gated' | 'inert'; detail: string }
  | {
      file: string;
      verdict: 'inconclusive';
      detail: string;
      reason: ProbeReason;
    };

/**
 * `Omit` applied across each arm instead of to the union as a whole. A plain
 * `Omit`/`Pick` collapses `ProbeResult` into one object type and makes `reason`
 * optional again — which is how an `inert` entry could reach the explanation
 * helper and come back described as "did not come back green", the opposite of
 * what `inert` means. Distributing keeps the discrimination, so the helper
 * cannot read `reason` without first narrowing on `verdict`.
 *
 * 日本語
 * `Omit` をユニオン全体ではなく各要素（arm）に適用する。素の `Omit`/`Pick` は `ProbeResult` を1つの
 * オブジェクト型に潰し、`reason` を再び省略可能にしてしまう。そのせいで inert のエントリが説明ヘルパーに届き、
 * 「緑で戻らなかった」という inert と正反対の説明が付くことがあった。分配させれば判別が保たれ、
 * ヘルパーは verdict で絞り込まない限り reason を読めない。
 * 【補足】条件型 `T extends unknown ? ... : never` は T がユニオンのとき各要素に分配される（distributive
 * conditional type）。Java のジェネリクスには無い TypeScript 固有の型演算。
 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** What the two explanation helpers read: `ProbeResult` without its prose. （2つの説明ヘルパーが読むもの: 散文 detail を除いた ProbeResult） */
export type ProbeOutcome = DistributiveOmit<ProbeResult, 'detail'>;

export interface FileEntry {
  path: string;
  kind: string;
}

// `isWorkspaceMember` now lives in `lib/workspaces.ts`, where `build-test` needs
// the same npm-workspace-glob walk to decide which packages a diff touches.
// Imported (this module still calls it) and re-exported (its tests and callers
// still import it from here).
// `isWorkspaceMember` は lib/workspaces.ts に移った。build-test も差分がどのパッケージに触れるかを決めるのに
// 同じ npm ワークスペース glob の走査を必要としたため。ここでは import（このモジュールがまだ呼ぶ）と
// 再エクスポート（テストや呼び出し元がまだここから import する）の両方を行う。
export { isWorkspaceMember };

// 【補足】planTestEfficacy() の戻り値。差分を「報告だけするもの」と「実行するもの」に振り分けた結果。
export interface EfficacyPlan {
  /** Test files the diff adds or changes that the test command never collects. （差分が追加/変更したテストのうち、テストコマンドが収集しないもの） */
  unreachable: string[];
  /** Test files worth probing — they are reachable, so they can be run. （プローブする価値のあるテスト。到達可能なので実行できる） */
  probes: string[];
  /** Production files to revert to base for the probe. （プローブのために base に戻す本番コードのファイル） */
  revert: string[];
}

/**
 * Test-support data a test file imports: fixtures, mocks, snapshots. Reverting
 * one is both meaningless (it holds no behaviour) and destructive — this PR
 * ships `__fixtures__/pr-6486-comment-4942713150.md`, and deleting it makes
 * `pr-context.test.ts` fail to load, an inconclusive probe caused by the probe
 * itself.
 *
 * The discriminator is the **directory**, not the extension. An earlier cut
 * whitelisted executable extensions, which also dropped runtime-loaded sources
 * that a test genuinely gates: an executable skill prompt
 * (`packages/core/src/skills/**\/SKILL.md`), a settings-schema JSON a test
 * validates against. Those are production source and must stay revertable;
 * only test-support data under a fixtures/mocks/snapshots path is excluded.
 *
 * 日本語
 * テストファイルが import するテスト支援データ（フィクスチャ、モック、スナップショット）。これを戻すのは
 * 無意味（振る舞いを持たない）かつ破壊的だ。この PR は `__fixtures__/pr-6486-comment-4942713150.md` を含み、
 * それを削除すると `pr-context.test.ts` がロードできなくなる。プローブ自身が原因の inconclusive になる。
 *
 * 判別するのは拡張子ではなく「ディレクトリ」。以前の版は実行可能な拡張子を許可リストにしていたが、
 * テストが実際にゲートしている実行時ロードのソースまで落としてしまった（実行可能なスキルプロンプト
 * `packages/core/src/skills/**\/SKILL.md` や、テストが検証に使う設定スキーマ JSON）。それらは本番ソースであり
 * 戻せる必要がある。除外するのは fixtures/mocks/snapshots パス配下のテスト支援データだけ。
 */
const FIXTURE_DIR_RE =
  /(^|\/)(__fixtures__|__mocks__|__snapshots__|fixtures)\//;

/**
 * Split the diff into what to report and what to run.
 *
 * A diff with no source changes has nothing to gate, so it gets no probe: a
 * test-only PR (a new test for old code) must not be told its tests are inert.
 *
 * 日本語
 * 差分を「報告するもの」と「実行するもの」に分ける。
 *
 * ソース変更のない差分にはゲートすべきものがないので、プローブしない。テストだけの PR
 * （既存コードへの新しいテスト）に「テストが inert だ」と言ってはならない。
 * 【補足】files は plan-diff の分類（kind: 'test' | 'source' | ...）、workspaceGlobs はルート package.json の
 * workspaces。ワークスペース外のテストは unreachable として報告のみ、内側のテストは revert があれば probes になる。
 */
export function planTestEfficacy(
  files: FileEntry[],
  workspaceGlobs: string[],
): EfficacyPlan {
  const tests = files.filter((f) => f.kind === 'test').map((f) => f.path);
  // `kind === 'source'` is the diff-plan bucket for "not test/doc/generated",
  // which sweeps in test-support data a test imports. Reverting a fixture is
  // meaningless and destructive (a test that loads it then fails), so exclude
  // the fixture/mock directories — but keep everything else, including
  // runtime-loaded prompts and config a test genuinely gates.
  // `kind === 'source'` は diff-plan の「テスト/ドキュメント/生成物以外」の区分で、テストが import する
  // テスト支援データも含んでしまう。フィクスチャを戻すのは無意味かつ破壊的（それを読むテストが失敗する）なので
  // フィクスチャ/モックのディレクトリは除外する。ただし、テストが実際にゲートする実行時ロードのプロンプトや
  // 設定などそれ以外はすべて残す。
  const revert = files
    .filter((f) => f.kind === 'source' && !FIXTURE_DIR_RE.test(f.path))
    .map((f) => f.path);
  const unreachable = tests.filter(
    (t) => !isWorkspaceMember(t, workspaceGlobs),
  );
  const reachable = tests.filter((t) => isWorkspaceMember(t, workspaceGlobs));
  return {
    unreachable,
    probes: revert.length > 0 ? reachable : [],
    revert,
  };
}

/**
 * Which of `probes` are committed as mode 120000. Such a test is collected by
 * vitest THROUGH the link: its imports resolve from the target's realpath,
 * outside the tree this command mutates, so every verdict it could produce is
 * about code no mutant touched. The write guards never see it, because the
 * harness never WRITES a probe file — it only runs them. The COMMITTED mode is
 * the check rather than an lstat of the checkout: the index a fresh
 * `worktree add` leaves is the head commit's, and the checkout is what a
 * relinking probe would have tampered with. A git failure keeps every probe —
 * the guards still cover the shapes they always did; only the committed mode
 * is new ground.
 *
 * 日本語
 * `probes` のうち、モード 120000（シンボリックリンク）としてコミットされているもの。そのようなテストは
 * vitest がリンク「経由で」収集し、import はリンク先の実パス（このコマンドが変更するツリーの外）から解決される。
 * つまり、それが出す判定はどのミュータントも触れていないコードについてのものになる。書き込みガードはこれを
 * 見ない。ハーネスはプローブファイルを「書く」ことはなく実行するだけだからだ。チェックアウトを lstat するのではなく
 * コミット済みモードを確認する: 新しい `worktree add` が残すインデックスは HEAD コミットのものであり、
 * チェックアウトの方はリンクを張り直すプローブが改ざんし得るものだからだ。git が失敗したら全プローブを保持する
 * （ガードは従来どおりの形を引き続きカバーし、コミット済みモードの確認だけが新しい領域）。
 * 【補足】runTestEfficacy() がベースライン実行の前に呼び、戻り値の Set に入ったプローブを
 * inconclusive（reason: 'not-run'）として実行対象から外す。
 */
export function committedSymlinkProbes(
  tree: string,
  probes: string[],
): Set<string> {
  if (probes.length === 0) return new Set();
  // `:(literal)` on every pathspec: a probe filename may itself begin with
  // pathspec MAGIC (`:(literal)x.test.ts` is a legal name a PR can commit), and
  // git would then parse the name as a directive and match a different blob —
  // so the symlink this function exists to catch would not be found under the
  // name the caller holds. The prefix says "the rest is a literal path".
  // すべての pathspec に `:(literal)` を付ける。プローブのファイル名自体が pathspec のマジック
  // （`:(literal)x.test.ts` は PR がコミットできる正当な名前）で始まる可能性があり、そうなると git は名前を
  // 指示として解釈して別の blob に一致させる。この関数が捕まえたいシンボリックリンクが、呼び出し元の持つ名前では
  // 見つからなくなる。この接頭辞は「残りはリテラルのパス」という意味。
  const r = spawnSync(
    'git',
    [
      '-c',
      'core.fsmonitor=',
      'ls-files',
      '-s',
      '-z',
      '--',
      ...probes.map((probe) => `:(literal)${probe}`),
    ],
    {
      cwd: tree,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: sanitizedGitEnv(),
    },
  );
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string') {
    // A pathspec git refuses is not an answer of "no symlinks": the caller
    // would run every probe it just failed to vet. An empty set is only
    // honest when git answered.
    // git が拒否した pathspec は「シンボリックリンクなし」という答えではない。空集合を返せば呼び出し側は
    // 検査に失敗したばかりのプローブをすべて実行してしまう。空集合が正直なのは git が答えたときだけ。
    return new Set(probes);
  }
  const linked = new Set<string>();
  for (const rec of r.stdout.split('\0')) {
    if (!rec.startsWith('120000 ')) continue;
    const tab = rec.indexOf('\t');
    if (tab >= 0) linked.add(rec.slice(tab + 1));
  }
  return linked;
}

// 【補足】ミュータントの判定。killed=変異させるとテストが失敗（その文はテストで守られている）、
// survived=変異してもテストが合格（守られていない＝指摘）、inconclusive=コンパイル失敗等で判断不能。
export type MutantVerdict = 'killed' | 'survived' | 'inconclusive';

/**
 * A candidate the probe will run. The two shapes are a union so an operator
 * without its replacement line is UNREPRESENTABLE: `runOneMutant` takes the
 * ACTION from `mutated` and the verdict WORDING from `operator`, so a
 * half-populated candidate would delete a line while reporting "with its
 * `?? fallback` dropped".
 *
 * 日本語
 * プローブが実行する候補。2つの形をユニオンにして、置換行を持たない operator を「表現不可能」にしている。
 * `runOneMutant` は「何をするか」を `mutated` から、判定の「文言」を `operator` から取るので、半端に
 * 埋まった候補だと、行を削除しておきながら「`?? fallback` を落とした」と報告してしまう。
 */
export type MutantCandidate = DeletionMutant | ReplacementMutant;

export interface ReplacementMutant extends MutantBase {
  operator: 'coalesce' | 'guard-true' | 'term-drop';
  /** The full replacement LINE (untrimmed). Required by construction. （置換後の行全体（trim しない）。構造上必須） */
  mutated: string;
}

/** What both mutant shapes carry. （両方のミュータント形が持つ共通項目） */
export interface MutantBase {
  file: string;
  /** 1-based line number in the post-change file. （変更後ファイルでの1始まりの行番号） */
  line: number;
  /** The statement's text, trimmed — quoted back verbatim in the report. （trim した文のテキスト。レポートでそのまま引用する） */
  statement: string;
}

/**
 * The legacy shape: the line is DELETED. `operator` is absent (or `'delete'`)
 * and there is no replacement line — see the union above for why that is
 * enforced by the type rather than by a convention.
 *
 * 日本語
 * 従来の形: 行を「削除」する。`operator` は無し（または `'delete'`）で、置換行もない。それを慣習ではなく
 * 型で強制する理由は上のユニオンを参照。
 */
export interface DeletionMutant extends MutantBase {
  operator?: 'delete';
  mutated?: undefined;
}

/** An intersection, not `extends`: the candidate is a union now. （`extends` ではなく交差型 `&`。候補がユニオンになったため、interface の extends では書けない） */
export type MutantResult = MutantCandidate & {
  verdict: MutantVerdict;
  detail: string;
};

/**
 * At most this many deletion mutants per run. Every mutant is a full vitest run
 * over the affected test files, so the cap — not the candidate count — is what
 * keeps this command inside its budget on a diff that clears eight Maps.
 *
 * 日本語
 * 1回の実行で削除ミュータントは最大この数まで。各ミュータントは影響するテストファイルに対する vitest の
 * フル実行になるので、8つの Map をクリアする差分でもコマンドを予算内に収めるのは候補数ではなくこの上限だ。
 */
export const MAX_MUTANTS = 8;

export type HunkVerdict = MutantVerdict;

// 【補足】hunk プローブの候補。差分の hunk（`@@` で始まる変更の塊）を1つずつ逆適用して、
// どのテストも気づかない変更を見つけるために使う。
export interface HunkCandidate {
  file: string;
  /** 0-based index of this hunk within the file's diff against base. （base との差分におけるこのファイル内での 0 始まりの hunk 番号） */
  index: number;
  /** The `@@ … @@` line, quoted back in the report. （レポートで引用する `@@ … @@` 行） */
  header: string;
  /** New-side first line the hunk occupies — where the finding points. （hunk が占める新側の最初の行。指摘の指す位置） */
  startLine: number;
  /** A complete patch: the file header plus this ONE hunk. （完全なパッチ: ファイルヘッダーとこの hunk 1つ） */
  patch: string;
}

export interface HunkResult extends Omit<HunkCandidate, 'patch'> {
  verdict: HunkVerdict;
  detail: string;
}

/**
 * At most this many per-hunk probes per run.
 *
 * Lower than {@link MAX_MUTANTS} on purpose: a hunk probe costs the same full
 * suite run, but it is the THIRD claim on a budget the mutants and the revert
 * probe already share, and it runs last. The cap is what keeps a 40-hunk diff
 * from starving the revert probe rather than a statement about how many hunks
 * are worth probing.
 *
 * 日本語
 * 1回の実行で hunk ごとのプローブは最大この数まで。
 *
 * {@link MAX_MUTANTS} より意図的に低い。hunk プローブは同じくスイートのフル実行を要するが、ミュータントと
 * revert プローブが既に分け合う予算への「3番目」の要求であり、最後に実行される。この上限は40 hunk の差分が
 * revert プローブを飢えさせないためのもので、何個の hunk がプローブに値するかの主張ではない。
 */
export const MAX_HUNK_PROBES = 6;

/**
 * At most this many REPLACEMENT mutants per run, inside the shared cap — see
 * the selection comment for the 24x pool measurement that forced this.
 *
 * 日本語
 * 1回の実行で「置換」ミュータントは共有上限の内側で最大この数まで。これを強いた24倍の候補プール測定については
 * 選択処理のコメントを参照。
 */
export const REPLACEMENT_SUB_CAP = 3;

/** Deadline for one vitest run (baseline, mutant, or revert probe alike). （vitest 1回の実行期限。ベースライン、ミュータント、revert プローブ共通） */
const PROBE_RUN_TIMEOUT_MS = 300_000;

/**
 * Whole-command budget. Agent 7 invokes review commands with the 600s
 * (600000ms) tool timeout; staying strictly below it means the budget cutoff in
 * the mutant loop — which reports HOW MANY mutants it skipped — fires before
 * the harness kills the process and reports nothing at all.
 *
 * 日本語
 * コマンド全体の予算。Agent 7 は review コマンドを 600 秒（600000ms）のツールタイムアウトで呼ぶ。それより
 * 確実に短くしておけば、ミュータントのループ内の予算打ち切り（何個スキップしたかを報告する）が、ハーネスが
 * プロセスを kill して何も報告されなくなる前に発動する。
 */
const TOTAL_BUDGET_MS = 540_000;

/**
 * Slack added to the measured baseline duration when pricing a mutant run: a
 * killed mutant's run is about as long as a green one, but vitest startup and
 * the restore write jitter, and an estimate that runs hot skips a mutant it
 * could have fit — cheaper than blowing the deadline on one it could not.
 *
 * 日本語
 * ミュータント1回の所要時間を見積もる際、測定したベースライン時間に加える余裕。kill されるミュータントの実行も
 * 緑の実行とほぼ同じ長さだが、vitest の起動と復元時の書き込みには揺らぎがある。見積もりが大きめだと入るはずの
 * ミュータントを1つ飛ばすが、入らないものを走らせて期限を超えるよりは安い。
 */
const RUN_ESTIMATE_MARGIN_MS = 15_000;

/**
 * The statements worth mutating: calls that discard, detach or reset state, and
 * reassignment to an empty collection. Deliberately high-precision — every
 * selected line costs a full suite run, so this matches the safety-verb shapes
 * whose deletion is (a) silent at compile time and (b) exactly the kind of
 * cleanup a test suite forgets to gate. Matched against the TRIMMED line.
 *
 * 日本語
 * 変異させる価値のある文: 状態を破棄・切り離し・リセットする呼び出しと、空コレクションへの再代入。
 * 意図的に高精度にしている。選んだ行ごとにスイートのフル実行がかかるので、削除しても (a) コンパイル時に
 * 何も起きず、(b) まさにテストスイートがゲートし忘れがちな後始末、という安全動詞の形だけに一致させる。
 * trim した行に対して照合する。
 * 【補足】一致例: `map.clear()`、`ac.abort()`、`timer.unref()`、`x = [];`、`cache = new Map<string, T>();`
 */
const SAFETY_VERB_RE =
  /\.(?:clear|delete|reset|abort|removeListener|unref)\(|=\s*\[\]\s*;$|=\s*new\s+(?:Map|Set|WeakMap|WeakSet)(?:<[^=;]*>)?\(\)\s*;$/;

/**
 * Files a deletion mutant can run in: TS/JS production source (not `.d.ts` —
 * declarations never execute). The revert set also carries runtime-loaded prose
 * and config (an executable SKILL.md, a schema JSON); deleting a line of prose
 * never breaks anything the runner sees, so every such mutant would "survive"
 * and file a false finding.
 *
 * 日本語
 * 削除ミュータントを適用できるファイル: TS/JS の本番ソース（`.d.ts` は除く。宣言は実行されない）。
 * revert 対象には実行時ロードされる散文や設定（実行可能な SKILL.md、スキーマ JSON）も含まれるが、散文の
 * 1行を消してもランナーから見て何も壊れないので、そうしたミュータントはすべて「生存」して誤った指摘になる。
 */
const MUTANT_SOURCE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/;

/**
 * Line starts that are not deletable expression statements: declarations,
 * control-flow headers, and clause keywords. Class-member modifiers are in the
 * list because a class field (`private timers = new Map();`) looks exactly like
 * an assignment statement from one line away.
 *
 * 日本語
 * 削除可能な式文ではない行頭: 宣言、制御構文の見出し、節キーワード。クラスメンバーの修飾子も含めるのは、
 * クラスフィールド（`private timers = new Map();`）が1行だけ見ると代入文とまったく同じに見えるため。
 */
const NON_STATEMENT_START_RE =
  /^(?:const|let|var|function|class|interface|type|enum|import|export|return|throw|yield|if|for|while|switch|do|else|try|catch|finally|case|default|break|continue|async|public|private|protected|readonly|static)\b/;

/**
 * Skip a template literal that opens at `line[start]`. Returns the index of
 * its closing backtick, or -1 when it does not close on this line. Tracks
 * `${…}` interpolation brace depth so a backtick seen inside an interpolation
 * opens a NESTED template and is never mistaken for the outer close — without
 * this, everything after the nested backtick (its string content included)
 * reads as code. Approximate by construction (a `}` in a nested template's
 * text, or in a string inside the interpolation, still miscounts), but the
 * approximation only mis-scans shapes the delimiter check then rejects.
 *
 * 日本語
 * `line[start]` で始まるテンプレートリテラルを読み飛ばす。閉じるバッククォートの位置を返し、この行で閉じなければ
 * -1 を返す。`${…}` 埋め込みの波括弧の深さを追跡するので、埋め込みの中のバッククォートは「入れ子の」テンプレートの
 * 開始として扱われ、外側の終了と取り違えない。これが無いと、入れ子のバッククォート以降（その文字列内容も含め）が
 * コードとして読まれてしまう。構造上は近似（入れ子テンプレートのテキストや埋め込み内の文字列にある `}` は
 * 数え間違える）だが、近似で誤走査するのは区切り文字チェックが後で却下する形だけ。
 */
function skipTemplateOnLine(line: string, start: number): number {
  let depth = 0;
  for (let i = start + 1; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\') {
      i++;
    } else if (depth === 0) {
      if (ch === '`') return i;
      if (ch === '$' && line[i + 1] === '{') {
        depth = 1;
        i++;
      }
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
    }
  }
  return -1;
}

/**
 * Scan one line's code, skipping string literals and comments. Returns `null`
 * when the line cannot be judged in isolation — an unterminated string or block
 * comment (it continues on another line), or a closer without an opener (the
 * line is the tail of a multi-line expression). A regex literal containing a
 * quote or bracket can confuse this scanner, but only toward rejection or a
 * mutant that fails to compile (`inconclusive`) — never toward a false finding.
 *
 * 日本語
 * 1行のコードを、文字列リテラルとコメントを飛ばしながら走査する。その行単独で判断できない場合は `null` を返す
 * （閉じていない文字列やブロックコメントは別の行に続く。開きのない閉じ括弧はその行が複数行式の末尾であることを示す）。
 * 引用符や括弧を含む正規表現リテラルはこのスキャナーを混乱させ得るが、その誤りは却下か、コンパイルできない
 * ミュータント（inconclusive）の方向にしか働かず、誤った指摘にはならない。
 * 【補足】戻り値は丸括弧・角括弧・波括弧それぞれの「開き − 閉じ」の差。すべて 0 ならその行で括弧が釣り合っている。
 */
function scanLineDelimiters(
  line: string,
): { paren: number; bracket: number; brace: number } | null {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '`') {
      const close = skipTemplateOnLine(line, i);
      if (close < 0) return null;
      i = close;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i++;
      while (i < line.length && line[i] !== ch) {
        if (line[i] === '\\') i++;
        i++;
      }
      if (i >= line.length) return null;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '/' && line[i + 1] === '*') {
      const close = line.indexOf('*/', i + 2);
      if (close < 0) return null;
      i = close + 1;
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren--;
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket--;
    else if (ch === '{') brace++;
    else if (ch === '}') brace--;
    if (paren < 0 || bracket < 0 || brace < 0) return null;
  }
  return { paren, bracket, brace };
}

// 【補足】scanFileLines() の結果。配列の添字 i はファイルの (i+1) 行目に対応する。
interface FileScan {
  /** Per line: does it START inside a template literal or block comment? （行ごと: その行はテンプレートリテラルかブロックコメントの内側で「始まる」か） */
  inLiteral: boolean[];
  /** Per line: its code portion — comments stripped, literal contents blanked
   *  (delimiters kept), trimmed.
   *  （行ごと: コード部分。コメントを除去し、リテラルの中身を空にし（区切り文字は残す）、trim したもの） */
  codeLines: string[];
  /** The scanner's state at EOF. A non-`code` end means a regex literal or
   *  similar shape derailed the scan — every later line's `inLiteral` is
   *  suspect, so the caller discards the file's candidates.
   *  （EOF 時点のスキャナー状態。`code` 以外で終わったら正規表現リテラル等が走査を脱線させたということで、
   *  以降の行の `inLiteral` はすべて疑わしいため、呼び出し側はそのファイルの候補を捨てる） */
  endState: 'code' | 'template' | 'comment';
}

/**
 * One pass over the whole file, feeding every text check mutant selection runs.
 *
 * `inLiteral`: without it, a safety-verb line inside a multi-line template (an
 * agent-brief string, a here-doc in a test) or a commented-out block would be
 * "deleted" without changing any behaviour — a guaranteed false survivor.
 * Interpolations (`${…}`) are treated as still-template, tracked with a STACK
 * of frames — one per open template literal: `${` opens an interpolation on
 * the innermost template, a backtick inside an interpolation opens a NESTED
 * template, a `}` only closes the interpolation at the top of the stack, and a
 * backtick in template text only closes the CURRENT template, never an outer
 * one. A depth counter cannot represent this: a `}` in a nested template's
 * TEXT drained it to zero, so the nested template's closing backtick read as
 * the OUTER close and the outer literal's remaining text was admitted as code
 * — still-template can only skip a candidate, never admit one.
 * Quotes inside an interpolation are deliberately not skipped: a regex literal
 * (`/'/g`) is not a string, and skipping to its matching quote runs past the
 * interpolation's own `}`, derailing the scan and dropping every later candidate
 * in the file. A `}` in a plain string can still close an interpolation early —
 * handling that needs regex-literal awareness — but not skipping is what the
 * corpus shows is safe today.
 *
 * `codeLines`: the selection checks are end-anchored — `endsWith(';')`, the
 * `$` alternatives in {@link SAFETY_VERB_RE}, the predecessor `/[;{}]$/` — so
 * they must see the real statement end: a trailing comment
 * (`reminders.clear(); // why`) otherwise hides it, and a verb inside a string
 * (`log("sessions.clear()")`) fakes it. Whole-file state is what lets a line
 * that is comment or template CONTENT come out empty — per-line stripping
 * cannot know that, and its stray `{`/`}` mislead the class-body walk. A line
 * holding an unterminated single/double-quoted string cannot be judged at all
 * and is kept verbatim, which only ever preserves the conservative rejection
 * the checks already apply. The scan stops such a string BEFORE its newline:
 * consuming the `\n` (a `\`-continued line swallows it) would drop one per-line
 * entry and shift every later line's verdict onto its neighbour — the template
 * escape skip below guards its newline for the same reason.
 *
 * 日本語
 * ファイル全体を1回走査し、ミュータント選択が行うすべてのテキストチェックに材料を供給する。
 *
 * `inLiteral`: これが無いと、複数行テンプレート（エージェント向け指示文字列、テスト内のヒアドキュメント）や
 * コメントアウトされたブロック内の安全動詞行を、振る舞いを何も変えずに「削除」してしまい、確実に偽の生存者になる。
 * 埋め込み（`${…}`）はテンプレートの内側とみなし、開いているテンプレートリテラルごとに1つのフレームを持つ
 * スタックで追跡する: `${` は最も内側のテンプレートで埋め込みを開き、埋め込み内のバッククォートは入れ子の
 * テンプレートを開き、`}` はスタック最上位の埋め込みだけを閉じ、テンプレートテキスト内のバッククォートは
 * 「現在の」テンプレートだけを閉じ、外側は決して閉じない。深さカウンター1つではこれを表現できない:
 * 入れ子テンプレートのテキスト内の `}` がカウンターを0まで減らし、入れ子の閉じバッククォートが外側の終了と読まれ、
 * 外側リテラルの残りのテキストがコードとして扱われた（テンプレート内扱いは候補を飛ばすだけで、追加はしない）。
 * 埋め込み内の引用符は意図的に読み飛ばさない: 正規表現リテラル（`/'/g`）は文字列ではなく、対応する引用符まで
 * 飛ばすと埋め込み自身の `}` を越えて走査が脱線し、ファイル内の以降の候補がすべて落ちる。普通の文字列内の `}` は
 * まだ埋め込みを早く閉じ得る（対処には正規表現リテラルの認識が必要）が、読み飛ばさない方が今日のコーパスでは安全。
 *
 * `codeLines`: 選択チェックは行末に固定されている（`endsWith(';')`、{@link SAFETY_VERB_RE} の `$` 付きの選択肢、
 * 直前行の `/[;{}]$/`）ので、本当の文末を見る必要がある。行末コメント（`reminders.clear(); // why`）はそれを隠し、
 * 文字列内の動詞（`log("sessions.clear()")`）は偽装する。ファイル全体の状態を持つことで、コメントやテンプレートの
 * 「内容」である行を空として出せる。行単位の除去ではそれが分からず、紛れた `{`/`}` がクラス本体の走査を誤らせる。
 * 閉じていない一重/二重引用符の文字列を含む行はまったく判断できないのでそのまま保持し、チェックが既に行っている
 * 保守的な却下を保つだけにする。走査はそのような文字列を改行の「手前」で止める: `\n` を消費すると（`\` で継続する
 * 行はそれを飲み込む）行ごとのエントリが1つ減り、以降のすべての行の判定が隣の行にずれる。下のテンプレートの
 * エスケープ読み飛ばしが改行を守っているのも同じ理由。
 */
function scanFileLines(content: string): FileScan {
  const inLiteral: boolean[] = [];
  const codeLines: string[] = [];
  let state: 'code' | 'comment' = 'code';
  // One entry per open template literal, innermost last: -1 while the scan is
  // in that template's TEXT, otherwise the brace depth of its open `${…}`
  // interpolation.
  // 開いているテンプレートリテラルごとに1要素（最も内側が末尾）。そのテンプレートの「テキスト」を走査中は -1、
  // それ以外は開いている `${…}` 埋め込みの波括弧の深さ。
  const templates: number[] = [];
  let buf = '';
  let lineStart = 0;
  let rawLine = false;
  const inTemplateOrComment = () => state !== 'code' || templates.length > 0;
  inLiteral.push(inTemplateOrComment());
  const endLine = (i: number) => {
    codeLines.push(rawLine ? content.slice(lineStart, i).trim() : buf.trim());
    buf = '';
    rawLine = false;
    lineStart = i + 1;
  };
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (ch === '\n') {
      endLine(i);
      inLiteral.push(inTemplateOrComment());
      continue;
    }
    if (templates.length > 0) {
      const top = templates.length - 1;
      if (ch === '\\' && content[i + 1] !== '\n') {
        i++;
      } else if (templates[top] < 0) {
        // In the innermost template's text.
        // 最も内側のテンプレートのテキスト内にいる。
        if (ch === '`') {
          templates.pop();
          if (templates.length === 0) buf += '`';
        } else if (ch === '$' && content[i + 1] === '{') {
          templates[top] = 0;
          i++;
        }
      } else if (ch === '`') {
        templates.push(-1);
      } else if (ch === '{') {
        templates[top]++;
      } else if (ch === '}') {
        if (templates[top] === 0) templates[top] = -1;
        else templates[top]--;
      }
      continue;
    }
    if (state === 'comment') {
      if (ch === '*' && content[i + 1] === '/') {
        state = 'code';
        i++;
      }
      continue;
    }
    if (ch === '`') {
      buf += '`';
      templates.push(-1);
    } else if (ch === '/' && content[i + 1] === '*') {
      state = 'comment';
      i++;
    } else if (ch === '/' && content[i + 1] === '/') {
      while (i + 1 < content.length && content[i + 1] !== '\n') i++;
    } else if (ch === '"' || ch === "'") {
      let k = i + 1;
      while (k < content.length && content[k] !== ch && content[k] !== '\n') {
        if (content[k] === '\\' && content[k + 1] !== '\n') k++;
        k++;
      }
      if (k < content.length && content[k] === ch) {
        buf += ch + ch;
        i = k;
      } else {
        rawLine = true;
        i = k < content.length && content[k] === '\n' ? k - 1 : k;
      }
    } else {
      buf += ch;
    }
  }
  endLine(content.length);
  return {
    inLiteral,
    codeLines,
    endState: templates.length > 0 ? 'template' : state,
  };
}

/**
 * Does `lines[idx]` sit directly inside a `class` body? A modifier-less class
 * field (`cache = new Map();`) reads exactly like a bare assignment statement
 * from one line away, yet deleting it removes a DECLARATION, not a cleanup — a
 * compile error (`inconclusive`) or, for an unused field, a false `survived`
 * that labels a field an added safety statement. Walk backward to the brace
 * that opens the immediately enclosing block and report whether it belongs to a
 * `class`. A statement in a method body is enclosed by the method's brace, not
 * the class's, so it is unaffected. Over-rejecting here is the cheap error.
 * Walks the {@link scanFileLines} code lines, never the raw text: a `{` in
 * template or comment CONTENT (an agent brief embedding a JSON example) would
 * otherwise read as an opening brace, stop the walk early, and admit the field.
 *
 * 日本語
 * `lines[idx]` は `class` 本体の直下にあるか？ 修飾子のないクラスフィールド（`cache = new Map();`）は
 * 1行だけ見ると素の代入文とまったく同じだが、それを削除すると後始末ではなく「宣言」が消える。結果はコンパイル
 * エラー（inconclusive）か、未使用フィールドなら、フィールドを追加された安全文と呼ぶ偽の survived になる。
 * 後ろ向きにたどって直接囲むブロックを開く波括弧を見つけ、それが `class` のものかを返す。メソッド本体の文は
 * クラスではなくメソッドの波括弧に囲まれるので影響しない。ここでの過剰な却下は安い誤り。
 * 走査するのは生テキストではなく {@link scanFileLines} のコード行。そうしないとテンプレートやコメントの「内容」に
 * ある `{`（JSON 例を埋め込んだエージェント指示など）が開き括弧と読まれ、走査が早く止まってフィールドを通してしまう。
 */
function insideClassBody(codeLines: string[], idx: number): boolean {
  let depth = 0;
  for (let j = idx - 1; j >= 0; j--) {
    const code = codeLines[j];
    for (let i = code.length - 1; i >= 0; i--) {
      const ch = code[i];
      if (ch === '}') depth++;
      else if (ch === '{') {
        if (depth === 0) {
          if (/\bclass\b/.test(code.slice(0, i))) return true;
          for (let k = j - 1; k >= 0; k--) {
            const prev = codeLines[k];
            if (prev.includes(';')) break;
            const d = scanLineDelimiters(prev);
            if (!d || d.brace !== 0) break;
            if (/\bclass\b/.test(prev)) return true;
          }
          return false;
        }
        depth--;
      }
    }
  }
  return false;
}

/**
 * Is `lines[idx]` deletable as one whole statement? Conservative on purpose: a
 * false negative costs one unprobed candidate, a false positive costs a full
 * suite run on a mutant that cannot compile — or worse, one whose deletion is
 * syntactically fine but rebinds the NEXT statement (the sole statement of a
 * brace-less `if`). So the line must end in `;`, start like an expression
 * statement, balance its own delimiters, and follow a line that clearly ENDED
 * something: `;`, `{`, or `}`. Anything else — a trailing `(`, `,`, `=>`,
 * `&&`, or the bare `)` that may be an `if (…)` header — is skipped.
 *
 * 日本語
 * `lines[idx]` は1つの文として丸ごと削除できるか？ 意図的に保守的にしている。偽陰性のコストはプローブされない
 * 候補1つだが、偽陽性のコストはコンパイルできないミュータントでのスイート1回分、さらに悪いと、構文上は削除できても
 * 「次の」文の結び付きを変えてしまう（波括弧なし `if` の唯一の文）。だから行は `;` で終わり、式文のように始まり、
 * 自分の区切り文字が釣り合い、何かを明確に「終えた」行（`;`、`{`、`}`）の後に続く必要がある。それ以外
 * （行末の `(`、`,`、`=>`、`&&`、あるいは `if (…)` の見出しかもしれない単独の `)`）は飛ばす。
 */
function isRemovableStatement(
  lines: string[],
  codeLines: string[],
  idx: number,
): boolean {
  const t = (lines[idx] ?? '').trim();
  // End-anchored checks run on the code portion only, so a trailing comment
  // (`reminders.clear(); // why`) does not hide the statement's real end.
  // 行末に固定したチェックはコード部分にだけ実行するので、行末コメントが文の本当の終わりを隠さない。
  if (!(codeLines[idx] ?? '').endsWith(';')) return false;
  if ((codeLines[idx] ?? '').slice(0, -1).includes(';')) return false;
  if (!/^(?:await\s+)?[A-Za-z_$]/.test(t)) return false;
  if (NON_STATEMENT_START_RE.test(t)) return false;
  if (insideClassBody(codeLines, idx)) return false;
  const depth = scanLineDelimiters(t);
  if (!depth || depth.paren !== 0 || depth.bracket !== 0 || depth.brace !== 0) {
    return false;
  }
  // The nearest line that holds any CODE at all — a blank line, a comment
  // (whether it looks like one or is the content of a block), or template text
  // decides nothing about where the previous statement ended.
  // コードを少しでも含む直近の行を探す。空行、コメント（見た目がコメントでもブロックの中身でも）、
  // テンプレートのテキストは、直前の文がどこで終わったかについて何も決めない。
  let j = idx - 1;
  while (j >= 0 && codeLines[j] === '') j--;
  if (j < 0) return true;
  return /[;{}]$/.test(codeLines[j]);
}

// 【補足】selectMutants() の入力。差分で変更されたソースファイル1つ分の情報。
export interface MutantSourceFile {
  file: string;
  /** Post-change content at the PR head — what the probe tree checks out. （PR head での変更後の内容。プローブツリーがチェックアウトするもの） */
  content: string;
  /** 1-based new-side line numbers the diff ADDED in this file. （このファイルで差分が「追加」した新側の 1 始まり行番号） */
  addedLines: number[];
  /** The diff also adds/changes this file's collocated test. Preference only:
   *  under the cap these candidates go first — a mutant is most informative
   *  exactly where the PR claims its new tests cover the new code.
   *  （差分がこのファイルの隣接テストも追加/変更している。優先順位にだけ使う: 上限の下でこれらの候補を先にする。
   *  PR が「新しいテストが新しいコードをカバーする」と主張している場所こそミュータントが最も多くを語るため） */
  hasNewTests: boolean;
}

/**
 * Deterministic mutant selection: among the diff's added lines, the complete
 * single-line safety-verb statements, capped at {@link MAX_MUTANTS} — files
 * with new tests first, then diff order, then line order. Candidates the cap
 * cannot fit are counted in `skippedForCap`, not silently lost — a report that
 * omits them lets a capped `survived: 0` read as "every safety statement is
 * covered", the same false assurance `skippedForBudget` exists to prevent. A
 * file whose scan ends outside code state (a regex literal holding a quote or
 * backtick derails it) has ALL its candidates dropped and is returned in
 * `derailed` — the caller must disclose that zero for the same reason.
 *
 * 日本語
 * 決定的なミュータント選択: 差分の追加行のうち、完結した1行の安全動詞文を {@link MAX_MUTANTS} を上限に選ぶ。
 * 順序は新しいテストを持つファイルが先、次に差分順、次に行順。上限に入らない候補は黙って失わず `skippedForCap` に
 * 数える。それを省いたレポートでは、上限で打ち切られた `survived: 0` が「すべての安全文がカバーされている」と
 * 読めてしまい、`skippedForBudget` が防ごうとしている偽りの安心と同じになる。走査がコード状態以外で終わった
 * ファイル（引用符やバッククォートを含む正規表現リテラルで脱線する）は候補をすべて落として `derailed` で返す。
 * 同じ理由で呼び出し側はその 0 件を開示しなければならない。
 * 【注意: 実装との差異】この JSDoc は selectMutants() の契約説明だが、配置上は replacementMutantsOf() の直前にある。
 * 直後の JSDoc は「`selectMutants` の契約説明は `selectMutants` の直上にある」と書くが、実際に selectMutants()
 * の直上にあるのは翻訳時に追加した【補足】だけで、英語の契約説明はここにしかない。
 */
/**
 * (Below: the replacement operators. `selectMutants`' own contract doc sits
 * directly above `selectMutants` — this block documents its helper.)
 *
 * Replacement mutants for one added line. High-precision by construction: each
 * pattern is anchored to a shape whose survival maps to one crisp sentence,
 * because a survivor becomes a public Suggestion and a fuzzy operator would
 * flood the report with "so what" mutations.
 *
 * The edit is computed on `codeLine` — the scanner's literal-blanked,
 * comment-stripped, TRIMMED view — and reattached to the raw line's leading
 * whitespace. That is only sound when the two views agree, so a line whose
 * trimmed raw text differs from its code view (it carries a string literal or
 * a comment) yields NO candidate: an index computed on one view and applied to
 * the other spliced `iftrue 0)` into a guard the first time this ran, and a
 * mangled mutant is worse than a skipped one — its compile error reads as
 * `inconclusive` and quietly eats a cap slot. Conservative silence, as with
 * every other selector here.
 *
 * At most ONE candidate per line, first match wins (coalesce → term-drop →
 * guard-true, most-specific first): two mutants of the same line would run the
 * suite twice to say nearly the same thing.
 *
 * 日本語
 * （以下は置換演算子。`selectMutants` 自身の契約の説明は `selectMutants` の直上にある。このブロックは
 * そのヘルパーの説明。）
 *
 * 追加された1行に対する置換ミュータント。構造上高精度: 各パターンは、生存した場合に明確な1文に対応する形に
 * 固定されている。生存者は公開される Suggestion になるので、曖昧な演算子だと「だから何？」という変異で
 * レポートが溢れる。
 *
 * 編集は `codeLine`（スキャナーがリテラルを空にし、コメントを除去し、trim した表示）上で計算し、生の行の先頭
 * 空白に付け直す。これは2つの表示が一致するときだけ正しいので、trim した生テキストがコード表示と異なる行
 * （文字列リテラルやコメントを含む）からは候補を出さない。片方の表示で計算した位置をもう片方に適用したところ、
 * 最初の実行でガードに `iftrue 0)` を継ぎ込んでしまった。壊れたミュータントは飛ばしたものより悪い。
 * コンパイルエラーが inconclusive と読まれ、上限の枠を黙って1つ食うからだ。ここの他のすべての選択器と同様、
 * 保守的に沈黙する。
 *
 * 1行につき候補は最大1つで、最初に一致したものを採用する（coalesce → term-drop → guard-true、具体的な順）。
 * 同じ行の2つのミュータントは、ほぼ同じことを言うためにスイートを2回走らせることになる。
 * 【補足】変異の例: coalesce は `x ?? fallback` の `?? fallback` を落とす、term-drop は `a + LIMIT` の
 * `+ LIMIT` を落とす、guard-true は比較を含む `if (a !== b)` の条件を `true` にする。
 */
export function replacementMutantsOf(
  raw: string,
  codeLine: string,
): {
  operator: 'coalesce' | 'guard-true' | 'term-drop';
  mutated: string;
} | null {
  if (raw.trim() !== codeLine) return null;
  const lead = /^\s*/.exec(raw)![0];
  const done = (
    operator: 'coalesce' | 'guard-true' | 'term-drop',
    edited: string,
  ) => ({ operator, mutated: lead + edited });

  // `a ?? b` with a SIMPLE fallback — an identifier/member/call chain, no
  // operators — so the drop cannot truncate a larger expression.
  // 「単純な」フォールバック（識別子/メンバー/呼び出しの連鎖で演算子なし）を持つ `a ?? b`。
  // 落としても、より大きな式を途中で切ってしまうことがないように限定する。
  const coalesce =
    /\s\?\?\s+[\w$.]+(?:\((?:[^()]|\([^()]*\))*\))?(?=\s*[;,)\]}]|\s*$)/.exec(
      codeLine,
    );
  if (coalesce) {
    return done(
      'coalesce',
      codeLine.slice(0, coalesce.index) +
        codeLine.slice(coalesce.index + coalesce[0].length),
    );
  }
  // `+ UPPER_CONST` — a constant-looking reserve/limit term in arithmetic.
  // `+ UPPER_CONST`: 算術式中の、定数らしい予備分/上限の項。
  const term = /\s\+\s+[A-Z][A-Z0-9_]{2,}\b/.exec(codeLine);
  if (term) {
    return done(
      'term-drop',
      codeLine.slice(0, term.index) +
        codeLine.slice(term.index + term[0].length),
    );
  }
  // A single-line `if (…)` whose condition CONTAINS a comparison — guards, not
  // every branch: `if (ready)` survivors are noise, `if (a !== b)` survivors
  // mean nothing pins when the guard must not fire. The condition must close on
  // this line (balanced parens), or `true` would splice mid-expression.
  // `}` optional before `else`: a brace-less `else if (a !== b)` is the same
  // guard shape and was silently skipped.
  // 条件に比較を「含む」1行の `if (…)`。すべての分岐ではなくガードだけを対象にする: `if (ready)` の生存者は
  // ノイズだが、`if (a !== b)` の生存者は「ガードが発動してはならない場面」を何も固定していないことを意味する。
  // 条件はこの行で閉じる（括弧が釣り合う）必要がある。そうでないと `true` が式の途中に継ぎ込まれる。
  // `else` の前の `}` は任意: 波括弧なしの `else if (a !== b)` も同じガードの形で、以前は黙って飛ばされていた。
  const ifm = /^((?:}?\s*else\s+)?if\s*\()(.*)$/.exec(codeLine);
  if (ifm) {
    let depth = 1;
    let condEnd = -1;
    for (let i = 0; i < ifm[2].length; i++) {
      if (ifm[2][i] === '(') depth++;
      else if (ifm[2][i] === ')' && --depth === 0) {
        condEnd = i;
        break;
      }
    }
    // The comparison must be in the CONDITION, not anywhere after `if (`:
    // testing the whole remainder admitted `if (ready) emit(a !== b);` — the
    // comparison-less shape whose survivors are pure noise, which this gate
    // exists to exclude.
    // 比較は `if (` の後のどこかではなく「条件」の中に必要。残り全体を調べると `if (ready) emit(a !== b);`
    // （比較のない形で、その生存者は純粋なノイズ）を通してしまい、このゲートが除外しようとしているものになる。
    if (
      condEnd > 0 &&
      // Two exclusions, both measured. `(?<![=!<>])…(?![=>])` keeps an arrow
      // function's `=>` from reading as a comparison. And the trailing `\s` is
      // REQUIRED, not an accidental asymmetry with `[!=]==`: without it a
      // generic call — `if (isRecord<string>(v))` — matches at `<string`, and
      // a type-guard predicate is exactly the `if (ready)` shape whose
      // survivors this gate calls noise. Telling `a<b` from `fn<T>(x)` needs a
      // parser; the gate is silence-biased by design, and Prettier makes the
      // unformatted comparison near-nonexistent here.
      // 除外は2つで、どちらも実測に基づく。`(?<![=!<>])…(?![=>])` はアロー関数の `=>` を比較と読まないため。
      // 末尾の `\s` は `[!=]==` との偶然の非対称ではなく「必須」: これが無いとジェネリック呼び出し
      // `if (isRecord<string>(v))` が `<string` で一致してしまい、型ガード述語はまさにこのゲートがノイズと呼ぶ
      // `if (ready)` の形だ。`a<b` と `fn<T>(x)` を区別するにはパーサーが要る。ゲートは設計上沈黙寄りで、
      // Prettier のおかげで空白なしの比較はここではほぼ存在しない。
      /[!=]==|(?<![=!<>])[<>]=?(?![=>])\s/.test(ifm[2].slice(0, condEnd))
    ) {
      return done('guard-true', ifm[1] + 'true' + ifm[2].slice(condEnd));
    }
  }
  return null;
}

// 【補足】ミュータント候補を選ぶ。手順:
// 1. ファイルごとに scanFileLines() で走査し、脱線したファイルは derailed に入れて候補を出さない。
// 2. 追加行ごとに、安全動詞の削除可能な文なら削除ミュータント、そうでなければ replacementMutantsOf() で
//    置換ミュータントを作る（1行につき1候補）。隣接テストのあるファイルは preferred 側に入れる。
// 3. 削除 → 置換（REPLACEMENT_SUB_CAP 件まで）の順に並べ、cap で切る。切った数は skippedForCap に数える。
// 呼び出し元は runTestEfficacy()。
export function selectMutants(
  files: MutantSourceFile[],
  cap: number = MAX_MUTANTS,
): { selected: MutantCandidate[]; skippedForCap: number; derailed: string[] } {
  const preferred: MutantCandidate[] = [];
  const rest: MutantCandidate[] = [];
  const replPreferred: MutantCandidate[] = [];
  const replRest: MutantCandidate[] = [];
  const derailed: string[] = [];
  for (const f of files) {
    const lines = f.content.split('\n');
    const { inLiteral, codeLines, endState } = scanFileLines(f.content);
    if (endState !== 'code') {
      derailed.push(f.file);
      continue;
    }
    for (const n of [...f.addedLines].sort((a, b) => a - b)) {
      const raw = lines[n - 1];
      if (raw === undefined) continue;
      const t = raw.trim();
      if (inLiteral[n - 1]) continue;
      const code = codeLines[n - 1] ?? '';
      if (
        SAFETY_VERB_RE.test(code) &&
        isRemovableStatement(lines, codeLines, n - 1)
      ) {
        // No `operator` field: deletion is the legacy shape, and stamping it
        // would churn every existing report reader for zero information.
        // `operator` フィールドは付けない: 削除は従来の形であり、付けると既存のレポート読み手すべてに
        // 情報ゼロの変更を強いることになる。
        (f.hasNewTests ? preferred : rest).push({
          file: f.file,
          line: n,
          statement: t,
        });
        continue; // one candidate per line — deletion is the sharper experiment （1行につき候補1つ。削除の方が鋭い実験になる）
      }
      const repl = replacementMutantsOf(raw, code);
      if (repl) {
        (f.hasNewTests ? replPreferred : replRest).push({
          file: f.file,
          line: n,
          statement: t,
          operator: repl.operator,
          mutated: repl.mutated,
        });
      }
    }
  }
  // Deletions first, then replacements — and replacements carry their OWN
  // sub-cap. Measured over 40 real commits, the replacement operators produce
  // ~24x the deletion pool (215 vs 9 candidates; guard-true drives it), and
  // every mutant run drains the same time window hunk probes draw from last:
  // uncapped, most diffs with any replacement candidates would leave hunk
  // probing zero runs and the hunk-survived finding class would silently stop
  // firing. Three slots keeps the highest-value replacements without buying
  // coarser answers at the hunk probes' expense; what the sub-cap drops is
  // counted in skippedForCap, never silently lost.
  // 削除を先に、次に置換。置換には「独自の」サブ上限がある。実際の40コミットで測ると、置換演算子は削除候補の
  // 約24倍の候補を生む（215 対 9。主因は guard-true）。そしてどのミュータント実行も、最後に hunk プローブが使う
  // のと同じ時間枠を消費する。上限なしだと、置換候補がある差分の大半で hunk プローブの実行が0回になり、
  // hunk-survived の指摘が黙って出なくなる。3枠なら最も価値の高い置換を残しつつ、hunk プローブを犠牲にして
  // 粗い答えを買うことはない。サブ上限で落としたものは skippedForCap に数え、黙って失わない。
  const replacements = [...replPreferred, ...replRest];
  const eligible = [
    ...preferred,
    ...rest,
    ...replacements.slice(0, REPLACEMENT_SUB_CAP),
  ];
  const subCapSkipped = Math.max(0, replacements.length - REPLACEMENT_SUB_CAP);
  return {
    selected: eligible.slice(0, cap),
    skippedForCap: Math.max(0, eligible.length - cap) + subCapSkipped,
    derailed,
  };
}

/**
 * The new-side line numbers a `--unified=0` diff ADDED, per post-change path.
 * Zero context is what the caller asks git for, but context lines are counted
 * anyway so a diff captured with the default `-U3` still numbers correctly.
 *
 * 日本語
 * `--unified=0` の差分が「追加」した新側の行番号を、変更後のパスごとに返す。呼び出し側が git に求めるのは
 * コンテキスト0行だが、既定の `-U3` で取った差分でも正しく番号付けできるよう、コンテキスト行も数える。
 * 【補足】hunk ヘッダー `@@ -a,b +c,d @@` の c から新側の行番号を数え始め、`+` 行で記録して進め、
 * 文脈行（先頭空白）でも進め、`-` 行と `\ No newline` 行では進めない。
 */
export function parseAddedLines(diffText: string): Map<string, number[]> {
  const added = new Map<string, number[]>();
  let file: string | null = null;
  let inHunk = false;
  let newLine = 0;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git ')) {
      // A new file's header block follows; leave the previous file's hunk so
      // its `+++ ` header is recognised rather than read as an added line.
      // 新しいファイルのヘッダーブロックが続く。前のファイルの hunk を抜けて、`+++ ` ヘッダーを追加行ではなく
      // ヘッダーとして認識させる。
      inHunk = false;
      continue;
    }
    // `!inHunk`: inside a hunk an added source line that begins with `++ `
    // (spaced pre-increment) renders as `+++ x` and is not a file header.
    // `!inHunk` の条件: hunk 内で `++ ` で始まる追加ソース行（空白付きの前置インクリメント）は `+++ x` と
    // 表示されるが、ファイルヘッダーではない。
    if (!inHunk && line.startsWith('+++ ')) {
      const p = line.slice(4).split('\t')[0];
      file = p === '/dev/null' ? null : p.replace(/^b\//, '');
      continue;
    }
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (m) {
      newLine = Number(m[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk || !file) continue;
    if (line.startsWith('+')) {
      const list = added.get(file);
      if (list) list.push(newLine);
      else added.set(file, [newLine]);
      newLine++;
    } else if (!line.startsWith('-') && !line.startsWith('\\')) {
      newLine++;
    }
  }
  return added;
}

/**
 * The probe file that is the collocated test of `file` (the repo convention
 * `file.test.ts` / `file.spec.ts` beside it), if one is in `testPaths`.
 *
 * 日本語
 * `file` の隣接テスト（リポジトリの慣習である、隣に置かれた `file.test.ts` / `file.spec.ts`）であるプローブ
 * ファイルが `testPaths` にあれば、それを返す。
 */
export function collocatedProbe(
  file: string,
  testPaths: readonly string[],
): string | undefined {
  const stem = file.replace(/\.[^./]+$/, '');
  return testPaths.find((t) => {
    const tstem = t.replace(/\.[^./]+$/, '');
    return tstem === `${stem}.test` || tstem === `${stem}.spec`;
  });
}

/**
 * Should this candidate be held `inconclusive` because the test collocated with
 * the file it touches was not green in the unmutated baseline — and if so, with
 * what explanation?
 *
 * ONE decision for both loops. The rule and its wording had already been
 * duplicated across the mutant and hunk guards, and the duplication had already
 * drifted twice: the hunk loop had the rule first and the mutant loop shipped
 * eight survivors through the gap before it was copied over, and the shared
 * explanation was then corrected in one place and hand-copied to the other.
 * A rule stated twice is a rule that will be true in one place.
 *
 * 日本語
 * この候補（ミュータント/hunk）が触れるファイルの隣接テストが、変異前のベースラインで緑でなかったために
 * inconclusive で保留すべきか。そうならその説明文を返す（保留不要なら undefined）。
 *
 * 両ループで「1つの」判断にする。この規則と文言はミュータントと hunk のガードに既に重複しており、その重複は
 * 既に2回ずれていた: hunk ループが先に規則を持ち、ミュータントループはコピーされるまでにその隙間から8件の
 * 生存者を出した。共有の説明文も一方で修正され、もう一方には手でコピーされた。2回書かれた規則は、
 * 一方でしか正しくない規則になる。
 */
export function heldForRedCollocatedTest(
  kind: 'mutant' | 'hunk',
  file: string,
  probes: readonly string[],
  greenProbes: readonly string[],
  baselinePerFile: readonly ProbeOutcome[],
): string | undefined {
  const own = collocatedProbe(file, probes);
  if (!own || greenProbes.includes(own)) return undefined;
  return collocatedNotGreenDetail(kind, own, baselinePerFile);
}

/**
 * Did this spawn result start a suite and lose it, or never start one?
 *
 * Read off the result's STRUCTURE, not its message. The first version of this
 * matched `/^runner (killed|spawn failed)/` against the thrown text and was
 * inoperative: `spawnSync` reports a timeout as `error` (`ETIMEDOUT`, with
 * `signal` also set) and `runProbeSuite` throws `r.error` before it ever
 * composes a "runner killed by" sentence, so the real messages are
 * `spawnSync … ETIMEDOUT` and `spawnSync … ENOENT` and neither matched. The
 * tag it exists to produce was therefore never produced, and the test that
 * covered it asserted strings the code does not emit.
 *
 * A deadline kill may have executed most of the suite; a runner that could not
 * be started ran nothing. That is the distinction a reader acts on.
 *
 * 日本語
 * この spawn 結果は、スイートを開始して失ったのか、そもそも開始しなかったのか？
 *
 * メッセージではなく結果の「構造」から読む。最初の版は投げられたテキストに `/^runner (killed|spawn failed)/` を
 * 照合しており、機能していなかった: `spawnSync` はタイムアウトを `error`（`ETIMEDOUT`、`signal` も設定）で
 * 報告し、`runProbeSuite` は「runner killed by」という文を組み立てる前に `r.error` を投げるので、実際の
 * メッセージは `spawnSync … ETIMEDOUT` と `spawnSync … ENOENT` で、どちらも一致しなかった。そのため本来出す
 * べきタグは一度も出ず、それをカバーするテストはコードが出さない文字列をアサートしていた。
 *
 * 期限による kill はスイートの大半を実行済みかもしれないが、起動できなかったランナーは何も実行していない。
 * 読み手が行動を決めるのはこの区別による。
 */
export function runnerFailureReason(r: {
  error?: (Error & { code?: string }) | undefined;
  signal?: NodeJS.Signals | null;
}): ProbeReason {
  return r.signal || r.error?.code === 'ETIMEDOUT' ? 'runner-died' : 'not-run';
}

/** A probe run that threw, carrying WHY rather than leaving it to be parsed
 *  back out of the message.
 *  （例外を投げたプローブ実行。理由をメッセージから解析し直させるのではなく、reason として保持する）
 *  【補足】`readonly reason` はコンストラクター引数プロパティ（parameter property）で、宣言と代入を兼ねる
 *  TypeScript の省略記法。Java でフィールド宣言＋this.reason = reason と書くのと同じ。 */
export class ProbeRunFailure extends Error {
  constructor(
    message: string,
    readonly reason: ProbeReason,
  ) {
    super(message);
    this.name = 'ProbeRunFailure';
  }
}

/** The reasons `classifyProbeRun` can produce — the only ones a baseline entry
 *  can carry, and so the only ones this explanation is written for.
 *  （`classifyProbeRun` が出し得る理由。ベースラインのエントリが持てるのはこれらだけで、
 *  この説明文が想定しているのもこれらだけ） */
const BASELINE_REASON = new Set<ProbeReason>([
  'no-output',
  'not-in-results',
  'no-tests',
  'all-skipped',
]);

// 【補足】`Record<ProbeReason, string>` はキーが ProbeReason の全メンバーであることを型で要求する
// （Java の EnumMap に近いが、キーの欠落はコンパイルエラーになる）。理由ごとのレポート用説明句。
const REASON_PHRASE: Record<ProbeReason, string> = {
  // The suite ran and read green, but the control proved the runner could not
  // have reported otherwise.
  // スイートは実行され緑だったが、対照によりランナーがそれ以外を報告し得なかったと判明した。
  'control-failed':
    'it read green there, but the positive control failed, so nothing could have turned that run red',
  // Nothing ran: no worktree, the checkout failed, or the runner could not be
  // started at all — a spawn that fails with ENOENT never gets to a test.
  // 何も実行されなかった: worktree がない、チェックアウトに失敗した、またはランナーを起動できなかった。
  // ENOENT で失敗する spawn はテストまで到達しない。
  'not-run': 'no probe suite ran for it at all there',
  // Started and did not survive. How much of it ran before that is unknown.
  // 開始したが生き残らなかった。それまでにどれだけ実行されたかは不明。
  'runner-died':
    'the probe suite was started there and did not survive (killed at the deadline, or by a signal)',
  // Nothing is known about collection here — the runner never produced output
  // to read. Saying "collected no tests" would be the same invented cause this
  // function exists to stop, one layer down: a reader sent after a compile
  // error that is not there, while the runner itself is what fell over.
  // ここでは収集について何も分からない。ランナーが読める出力を一度も出さなかった。「テストを収集しなかった」と
  // 言うのは、この関数が止めようとしているのと同じ作られた原因を1段下で言うことになる。倒れたのはランナー自身
  // なのに、読み手を存在しないコンパイルエラー探しに向かわせてしまう。
  'no-output':
    'the runner produced no parseable output there, so nothing at all is known about it',
  // The run answered, and this file was not in the answer. A compile or import
  // error looks like this — and so does a path that failed to match, which the
  // boundary and case rules in `classifyProbeRun` exist because of. Naming one
  // would be picking between two live possibilities.
  // 実行は答えを返したが、このファイルはその中になかった。コンパイル/import エラーもこう見えるし、パスの
  // 不一致もこう見える（`classifyProbeRun` の境界規則と大文字小文字規則はそのためにある）。どちらか一方を
  // 名指しすれば、生きている2つの可能性の一方を勝手に選ぶことになる。
  'not-in-results':
    'the run produced results there but none for it — which a compile or import error looks like, and so does a path that did not match',
  'no-tests':
    'it collected no tests there — the shape a compile or import error in the probe tree takes',
  'all-skipped': 'it collected tests there but executed none of them',
};

/** No entry at all — the baseline never reported this probe. Absent is its own
 *  state, and is not evidence that its tests failed.
 *  （エントリ自体がない＝ベースラインがこのプローブを報告しなかった。不在はそれ自体が1つの状態であり、
 *  テストが失敗した証拠ではない） */
const NOT_REPORTED = 'the baseline did not report it';

/**
 * The whole sentence a mutant or hunk is held `inconclusive` with when its own
 * collocated test was not green in the unmutated baseline — the ONLY wording
 * either guard has, so what this returns is what the report says.
 *
 * It reads the reason off the baseline rather than asserting one. The ways a
 * probe fails to be green are different failures with different fixes, and the
 * guards used to name one of them flatly: measured on PR #8368,
 * `AuthDialog.test.tsx` compiled, collected 26 tests and failed exactly one,
 * and all three mutants in its source were held with "likely a compile or
 * import error in the probe tree" — sending a reader after an import problem
 * that was never there.
 *
 * A probe with no baseline entry at all is reported as not measured, which is a
 * different claim from measured-and-empty and the one the run actually
 * supports. It cannot arise in this pipeline — `classifyProbeRun` maps over
 * exactly the probe list `own` is drawn from — so it is a default, not a case.
 *
 * 日本語
 * ミュータントや hunk が、自身の隣接テストが変異前ベースラインで緑でなかったために inconclusive で保留される
 * ときの文全体。どちらのガードもこの文言しか持たないので、ここが返すものがそのままレポートの記述になる。
 *
 * 理由を断定せず、ベースラインから読み取る。プローブが緑にならない形はそれぞれ別の失敗で別の直し方がある。
 * 以前のガードはその1つを一律に名指ししていた: PR #8368 で測ると、`AuthDialog.test.tsx` はコンパイルでき、
 * 26件のテストを収集し、ちょうど1件だけ失敗したのに、そのソースの3つのミュータントすべてが「おそらくプローブ
 * ツリーのコンパイル/import エラー」で保留され、読み手を存在しない import 問題探しに向かわせた。
 *
 * ベースラインのエントリがまったくないプローブは「測定されなかった」と報告する。これは「測定して空だった」とは
 * 別の主張で、実行が実際に裏付けるのはこちら。このパイプラインでは起こり得ない（`classifyProbeRun` は `own` の
 * 取得元と同じプローブ一覧を写像する）ので、これは場合分けではなく既定値。
 */
export function collocatedNotGreenDetail(
  kind: 'mutant' | 'hunk',
  probe: string,
  baselinePerFile: readonly ProbeOutcome[],
): string {
  const entry = baselinePerFile.find((p) => p.file === probe);
  const reason =
    entry === undefined
      ? NOT_REPORTED
      : entry.verdict === 'inconclusive'
        ? // Three reasons are set on the run-level `results` array and never by
          // `classifyProbeRun`, so a baseline entry cannot carry them. Reaching
          // one means the caller passed something other than the baseline —
          // say that, rather than emit "did not run green … it read green".
          // 3つの理由は実行レベルの `results` 配列にだけ設定され、`classifyProbeRun` は決して設定しないので、
          // ベースラインのエントリはそれらを持てない。そこに到達したなら呼び出し側がベースライン以外を渡した
          // ということなので、「緑で実行されなかった…緑だった」と出すのではなく、そう明言する。
          BASELINE_REASON.has(entry.reason)
          ? REASON_PHRASE[entry.reason]
          : `the baseline did not classify it (${REASON_PHRASE[entry.reason]}), so this explanation does not apply to it`
        : entry.verdict === 'gated'
          ? 'it was RED there'
          : // `inert` IS green, so the sentence this function builds does not
            // apply to it. Say that, rather than produce a fluent claim that
            // contradicts the measurement — the caller is what is wrong here.
            // `inert` は緑なので、この関数が組み立てる文は当てはまらない。測定と矛盾する流暢な主張を
            // 作るのではなく、そう明言する。ここで誤っているのは呼び出し側。
            'the baseline reported it GREEN, so this explanation does not apply to it';
  const what = kind === 'mutant' ? 'the statement' : 'the hunk';
  return `this ${kind}'s collocated test ${probe} did not run green in the unmutated baseline — ${reason}, so the remaining probes passing cannot show ${what} is uncovered`;
}

/**
 * Does the diff add or change a test collocated with this production file?
 * The repo convention is `file.test.ts` beside `file.ts`. Used only to ORDER
 * candidates under the cap, so a miss costs priority, not selection.
 *
 * 日本語
 * 差分は、この本番ファイルの隣接テストを追加または変更しているか？ リポジトリの慣習は `file.ts` の隣の
 * `file.test.ts`。上限の下で候補を「並べる」ためだけに使うので、見逃しのコストは優先度であって選択ではない。
 */
export function hasCollocatedNewTest(
  file: string,
  testPaths: string[],
): boolean {
  return collocatedProbe(file, testPaths) !== undefined;
}

/**
 * Rule on one mutant from the per-file revert-probe verdicts of its run.
 *
 * `gated` on any file means an assertion failed with the statement deleted —
 * the mutant was caught, which is the good outcome and NOT a finding. But
 * `survived` requires every affected test file to have genuinely run and
 * passed: a file that collected nothing might be the very one that would have
 * caught the deletion, so any `inconclusive` without a kill makes the mutant
 * `inconclusive` — the same never-read-an-error-as-a-verdict asymmetry the
 * revert probe holds.
 *
 * 日本語
 * 1つのミュータントを、その実行でのファイルごとの revert プローブ判定から裁定する。
 *
 * どれかのファイルが `gated` なら、文を削除した状態でアサーションが失敗した＝ミュータントは捕まった。これは
 * 良い結果で指摘ではない。一方 `survived` には、影響するすべてのテストファイルが本当に実行され合格したことが
 * 必要: 何も収集しなかったファイルこそが削除を捕まえたはずのファイルかもしれないので、kill がない状態で
 * `inconclusive` が1つでもあればミュータントは `inconclusive`。revert プローブと同じ「エラーを判定として
 * 読まない」非対称性。
 */
export function classifyMutantRun(
  perFile: Array<{ verdict: ProbeVerdict }>,
): MutantVerdict {
  if (perFile.some((r) => r.verdict === 'gated')) return 'killed';
  if (perFile.length === 0 || perFile.some((r) => r.verdict === 'inconclusive'))
    return 'inconclusive';
  return 'survived';
}

/**
 * Can the remaining budget fit one more mutant? The revert probe's slot is
 * reserved by the deadline passed to {@link runProbeSuite}, so this guard
 * only prices the mutant's own suite run.
 *
 * 日本語
 * 残り予算でもう1つミュータントを実行できるか？ revert プローブの枠は {@link runProbeSuite} に渡す期限で
 * 確保されているので、このガードはミュータント自身のスイート実行分だけを見積もる。
 */
export function fitsAnotherMutantRun(
  remainingMs: number,
  estimatedRunMs: number,
): boolean {
  return remainingMs >= estimatedRunMs;
}

interface VitestAssertion {
  status?: string;
}
// 【補足】以下3つは vitest の `--reporter=json` 出力のうち、このファイルが読む部分だけを型にしたもの。
interface VitestFileResult {
  /** Absolute path of the test file this result belongs to. （この結果が属するテストファイルの絶対パス） */
  name?: string;
  assertionResults?: VitestAssertion[];
}
interface VitestJson {
  numPassedTests?: number;
  numFailedTests?: number;
  testResults?: VitestFileResult[];
}

/**
 * Rule on the revert probe, **per test file**.
 *
 * Per-file, not per-run, and that distinction is load-bearing. One `vitest run`
 * covers every probe at once, but a run-level verdict lets one honest test cover
 * for a useless one: the gating test fails, the run reports failures, and the
 * inert test sitting beside it is scored `gated` too. Every inert test with a
 * working sibling would be invisible — which is the exact defect this command
 * exists to find. (Found by running it, not by unit-testing it. The unit tests
 * for the run-level classifier all passed.) `testResults[].name` carries the
 * file, so the mapping is available; use it.
 *
 * The three-way asymmetry is deliberate:
 *
 * - `inert` — this file's tests PASSED with the source change reverted. They do
 *   not gate the change. This is a finding.
 * - `gated` — at least one ASSERTION in this file failed. It caught the revert;
 *   it is doing its job. Requires a real assertion failure, never a bare
 *   non-zero exit: reverting source routinely breaks a test's own compile (it
 *   imports a symbol the diff introduced), and a compile error proves nothing
 *   about whether the test would catch a behavioural regression.
 * - `inconclusive` — everything else: the file collected nothing, an
 *   import/type error, unparseable output. Do NOT let this read as `gated`; a
 *   review that mistakes "it errored" for "it caught the bug" is back where it
 *   started.
 *
 * 日本語
 * revert プローブを「テストファイルごとに」裁定する。
 *
 * 実行ごとではなくファイルごと。この区別は重要だ。1回の `vitest run` で全プローブをまとめて実行するが、実行単位の
 * 判定では、誠実なテストが無用なテストをかばってしまう: ゲートするテストが失敗し、実行は失敗を報告し、隣にある
 * inert なテストまで `gated` と採点される。機能する兄弟を持つ inert テストはすべて見えなくなり、それはこのコマンドが
 * 見つけるべき欠陥そのものだ（ユニットテストではなく実際に走らせて見つかった。実行単位の分類器のユニットテストは
 * すべて合格していた）。`testResults[].name` がファイルを持っているので、対応付けは可能であり、それを使う。
 *
 * 3方向の非対称性は意図的:
 *
 * - `inert` — ソース変更を戻してもこのファイルのテストが「合格」した。変更をゲートしていない。これは指摘になる。
 * - `gated` — このファイルのアサーションが少なくとも1つ失敗した。戻しを捕まえており、役目を果たしている。
 *   単なる非ゼロ終了ではなく実際のアサーション失敗を要求する: ソースを戻すとテスト自身のコンパイルが壊れる
 *   （差分が導入したシンボルを import している）のはよくあることで、コンパイルエラーはテストが振る舞いの退行を
 *   捕まえるかどうかについて何も証明しない。
 * - `inconclusive` — それ以外すべて: ファイルが何も収集しなかった、import/型エラー、解析できない出力。これを
 *   `gated` と読ませてはならない。「エラーになった」を「バグを捕まえた」と取り違えるレビューは振り出しに戻る。
 * 【補足】引数: exitCode=vitest の終了コード、stdout=`--reporter=json` の出力（JSON の前にゴミがあってもよいよう
 * 最初の `{` 以降を解析）、probes=リポジトリ相対のテストパス、stderr=JSON が無いときの説明用。
 */
export function classifyProbeRun(
  exitCode: number,
  stdout: string,
  probes: string[],
  stderr = '',
): ProbeResult[] {
  let parsed: VitestJson | undefined;
  const start = stdout.indexOf('{');
  if (start >= 0) {
    try {
      parsed = JSON.parse(stdout.slice(start)) as VitestJson;
    } catch {
      parsed = undefined;
    }
  }
  if (!parsed) {
    // The runner's own error is the only thing that explains this, and dropping
    // it leaves an `inconclusive` nobody can act on.
    // これを説明できるのはランナー自身のエラーだけで、それを捨てると誰も対処できない inconclusive が残る。
    const why = stderr.trim().split('\n').slice(-3).join(' ').slice(0, 300);
    return probes.map((file) => ({
      file,
      verdict: 'inconclusive' as const,
      reason: 'no-output' as const,
      detail: `runner produced no parseable JSON (exit ${exitCode})${why ? `: ${why}` : ''}`,
    }));
  }

  const byFile = parsed.testResults ?? [];
  return probes.map((file) => {
    // `testResults[].name` is absolute; the probe path is repo-relative. Match
    // on a path-separator boundary, so `src/a.test.ts` cannot be satisfied by
    // `/w/vendor/other-src/a.test.ts` — a bare `endsWith` would take the wrong
    // file's verdict and never say so. Normalise `\` to `/` only on Windows:
    // there backslash IS a separator, but on POSIX it is a legal filename
    // character, so normalising it unconditionally would let
    // `/w/vendor/other\src/a.test.ts` satisfy `src/a.test.ts` — the very false
    // match the boundary exists to prevent. Fold case on Windows as well: its
    // paths are case-insensitive, so a drive letter or 8.3 name reported in a
    // different case would otherwise miss and read `inconclusive` — the same
    // wrong-verdict silence, in the other direction. Never fold on POSIX, where
    // case is significant.
    // `testResults[].name` は絶対パス、プローブのパスはリポジトリ相対。パス区切りの境界で一致させるので、
    // `src/a.test.ts` が `/w/vendor/other-src/a.test.ts` で満たされることはない（素の `endsWith` だと別ファイルの
    // 判定を黙って採用してしまう）。`\` を `/` に正規化するのは Windows だけ: そこではバックスラッシュが区切り文字
    // だが、POSIX ではファイル名に使える普通の文字なので、無条件に正規化すると `/w/vendor/other\src/a.test.ts` が
    // `src/a.test.ts` を満たしてしまう（境界が防ぐはずの誤一致そのもの）。Windows では大文字小文字も畳む: パスが
    // 大文字小文字を区別しないので、ドライブ文字や 8.3 形式の名前が別の大小で報告されると一致せず inconclusive に
    // なる（逆方向の同じ誤判定の沈黙）。大文字小文字に意味がある POSIX では決して畳まない。
    const probe =
      process.platform === 'win32'
        ? file.replace(/\\/g, '/').toLowerCase()
        : file;
    const result = byFile.find((r) => {
      const raw = r.name ?? '';
      const name =
        process.platform === 'win32'
          ? raw.replace(/\\/g, '/').toLowerCase()
          : raw;
      return name.endsWith(`/${probe}`) || name === probe;
    });
    const assertions = result?.assertionResults ?? [];
    const failed = assertions.filter((a) => a.status === 'failed').length;
    const passed = assertions.filter((a) => a.status === 'passed').length;

    if (!result) {
      // The run produced results and this file is not among them. A compile or
      // import error looks like this — and so does a path that did not match
      // (the boundary and case rules above are why that is not hypothetical),
      // and those are different problems. Say only what was observed.
      // 実行は結果を出したが、このファイルはその中にない。コンパイル/import エラーもこう見えるし、一致しなかった
      // パスもこう見える（上の境界と大文字小文字の規則があるので仮定の話ではない）。それらは別の問題なので、
      // 観測したことだけを言う。
      return {
        file,
        verdict: 'inconclusive' as const,
        reason: 'not-in-results' as const,
        detail: `the run produced results but none for this file (run exit ${exitCode}) — a compile or import error looks like this, and so does a path that did not match; not evidence either way`,
      };
    }
    if (assertions.length === 0) {
      return {
        file,
        verdict: 'inconclusive' as const,
        reason: 'no-tests' as const,
        detail: `collected no tests with the source reverted (run exit ${exitCode}) — likely a compile or import error, which is not evidence either way`,
      };
    }
    if (failed > 0) {
      return {
        file,
        verdict: 'gated' as const,
        detail: `${failed} assertion(s) failed with the source reverted — this test catches the change`,
      };
    }
    if (passed === 0) {
      // Collected, but nothing failed AND nothing passed — every test skipped
      // (`it.skip`, an unmet `describe.runIf`). A file that ran no assertions
      // proves nothing; calling that `inert` would report "still passed" about
      // tests that never executed.
      // 収集はされたが、失敗も合格も0件＝すべてスキップ（`it.skip`、条件を満たさない `describe.runIf`）。
      // アサーションを1つも実行しなかったファイルは何も証明しない。それを inert と呼べば、一度も実行されなかった
      // テストについて「まだ合格した」と報告することになる。
      return {
        file,
        verdict: 'inconclusive' as const,
        reason: 'all-skipped' as const,
        detail: `${assertions.length} test(s) collected but none executed with the source reverted (all skipped) — not evidence either way`,
      };
    }
    return {
      file,
      verdict: 'inert' as const,
      detail: `all ${passed} test(s) still PASSED with the source change reverted — this test does not gate the change`,
    };
  });
}

// 【補足】CLI 引数。report=fetch-pr / plan-diff のレポート（JSON）、worktree=レビュー用 worktree、
// base=比較元の rev、out=結果 JSON の出力先。
interface TestEfficacyArgs {
  report: string;
  worktree: string;
  base: string;
  out: string;
  /** Injectable clock, for tests only — the budget math cannot be driven to
   *  its cutoff in real time. Defaults to `Date.now`.
   *  （テスト専用の差し替え可能な時計。予算計算を実時間で打ち切りまで進めることはできないため。既定は `Date.now`） */
  now?: () => number;
}

// The two config-driven command surfaces a checkout fires from the very tree it
// is cleaning: `core.hooksPath` (a `post-checkout` hook planted in the shared
// common dir) and `core.fsmonitor` (a command git runs on checkout/status).
// Disabling hooks does not cover filters — those are screened at each site
// below — and neutralising one checkout does not cover the next, so all three
// of this file's file-materialising checkouts pass this pair: the `worktree
// add` that creates the probe tree, the restore's `checkout --force`, and the
// revert's pathspec checkout. The restore's `clean -ffdx` rides along in the
// same loop. `git apply --reverse` is not a checkout and runs neither surface;
// it is screened for filters all the same.
//
// 日本語
// チェックアウトが、まさに掃除しているツリー自身から発火させる、設定駆動のコマンド面は2つ:
// `core.hooksPath`（共有 common ディレクトリに仕込まれた `post-checkout` フック）と `core.fsmonitor`
// （git が checkout/status 時に実行するコマンド）。フックを無効にしてもフィルターはカバーされない（フィルターは
// 下の各箇所で検査する）。また1つのチェックアウトを無害化しても次はカバーされないので、このファイルでファイルを
// 実体化する3つのチェックアウトすべてがこの組を渡す: プローブツリーを作る `worktree add`、復元の
// `checkout --force`、revert の pathspec チェックアウト。復元の `clean -ffdx` も同じループで一緒に渡す。
// `git apply --reverse` はチェックアウトではなくどちらの面も実行しないが、フィルターの検査は同様に行う。
// 【補足】PR が悪意あるリポジトリ設定（フックや fsmonitor）を仕込んでも、レビュー側で任意コマンドが実行
// されないようにするセキュリティ対策。`as const` で読み取り専用のタプル型になる。
const CHECKOUT_INERT = [
  '-c',
  'core.hooksPath=/dev/null/no-hooks',
  '-c',
  'core.fsmonitor=',
] as const;

/**
 * The refusal every screened site reports, differing only in the rewrite it
 * names. One helper because four sites render the same screen answer, and a
 * message a reader acts on should not depend on which of them produced it.
 *
 * 日本語
 * 検査を行うすべての箇所が報告する拒否メッセージ。違いは名指しする書き換え内容だけ。4箇所が同じ検査結果を
 * 表示するので1つのヘルパーにする。読み手が対応を決めるメッセージが、どの箇所で出たかに左右されてはならない。
 */
function filterScreenRefusal(hits: string[], rewrite: string): string {
  return (
    "the repository's local config defines content filter(s), or includes " +
    'config this screen could not read to the bottom: ' +
    `${describeFilterScreen(hits.map(inertPath))} — ${rewrite}`
  );
}

// Sanitized env on every git spawn below: an exported GIT_DIR redirects
// repository discovery for ALL of them at once — the head sha read, the probe
// resets, the revert's checkout — so the mutations would land in whichever
// repository the environment names while every check against the tree passes
// silently. The trees this file touches are chosen by the paths it is given.
// 以下のすべての git 起動で環境変数を無害化する: エクスポートされた GIT_DIR は、HEAD の sha 読み取り、
// プローブのリセット、revert のチェックアウトなど、すべてのリポジトリ探索を一度に別へ向けてしまう。すると変更は
// 環境変数が指すリポジトリに書かれ、ツリーへのチェックはすべて黙って通ってしまう。このファイルが触るツリーは
// 渡されたパスだけで決まるべきだ。
function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: sanitizedGitEnv(),
  });
  // `git` not on PATH leaves `status` null and `stderr` undefined, which the
  // status check below would report as `failed: ` — an error message with no
  // error in it. The runner spawn already guards this; so does this one now.
  // `git` が PATH に無いと `status` は null、`stderr` は undefined になり、下のステータス確認は `failed: `
  // （中身のないエラーメッセージ）と報告してしまう。ランナーの spawn は既にこれを防いでおり、ここも防ぐ。
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr ?? ''}`);
  }
}

/** Run git and return trimmed stdout; throws on spawn failure or non-zero. （git を実行し trim した stdout を返す。起動失敗か非ゼロ終了なら例外） */
function gitOut(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: sanitizedGitEnv(),
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr ?? ''}`);
  }
  return (r.stdout ?? '').trim();
}

/**
 * Resolve the vitest CLI entry the probe runs with.
 *
 * Spawning `process.execPath` against vitest's own entry — not `npx` — sidesteps
 * `npx.cmd` and shell quoting on Windows entirely. The entry is read from
 * vitest's `bin` field rather than a hard-coded `vitest.mjs`: `package.json`
 * pins a caret range, so a minor bump can move the bin target. A miss must also
 * explain itself — name the search root and what was sought — because the throw
 * lands in the probe's catch and an unexplained `inconclusive` is the one failure
 * shape a review must not have. `createRequire` anchored at the worktree does the
 * same up-tree walk Node uses for the probe's own imports, so it also survives
 * non-hoisted layouts.
 *
 * 日本語
 * プローブで使う vitest CLI のエントリを解決する。
 *
 * `npx` ではなく `process.execPath`（node 本体）で vitest 自身のエントリを起動すれば、Windows の `npx.cmd` や
 * シェルのクォートを完全に回避できる。エントリは `vitest.mjs` 決め打ちではなく vitest の `bin` フィールドから読む:
 * `package.json` はキャレット範囲で固定しているので、マイナー更新で bin の場所が変わり得る。見つからない場合は
 * 自己説明的であるべきで、探索の起点と探したものを名指しする。この例外はプローブの catch に落ち、説明のない
 * inconclusive はレビューにあってはならない唯一の失敗形だからだ。worktree を起点にした `createRequire` は、
 * Node がプローブ自身の import に使うのと同じ上方向の探索を行うので、巻き上げ（hoist）されていない配置でも動く。
 * 【補足】resolveModule はテスト用に差し替え可能な既定値付き引数。
 */
export function findVitestBin(
  worktree: string,
  resolveModule: (specifier: string) => string = createRequire(
    join(worktree, 'noop.js'),
  ).resolve,
): string {
  let pkgPath: string;
  try {
    pkgPath = resolveModule('vitest/package.json');
  } catch (error) {
    // Only a genuine MODULE_NOT_FOUND is "vitest not found". A present vitest
    // whose `exports` no longer exposes `./package.json` throws
    // ERR_PACKAGE_PATH_NOT_EXPORTED — a different problem with a different fix;
    // folding it into "not found" sends the reader hunting a missing install.
    // 本物の MODULE_NOT_FOUND だけが「vitest が見つからない」。vitest はあるが `exports` が `./package.json` を
    // 公開しなくなった場合は ERR_PACKAGE_PATH_NOT_EXPORTED になり、別の問題で別の直し方がある。それを
    // 「見つからない」に含めると、読み手は存在しないインストール漏れを探すことになる。
    if ((error as { code?: string }).code === 'MODULE_NOT_FOUND') {
      throw new Error(`vitest not found searching up from ${worktree}`);
    }
    throw error;
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    bin?: { vitest?: string };
  };
  const bin = pkg.bin?.vitest;
  if (!bin) {
    throw new Error(`vitest package at ${pkgPath} declares no "vitest" bin`);
  }
  return join(dirname(pkgPath), bin);
}

/**
 * Run git and return stdout VERBATIM, with a large buffer. Mutant selection
 * reads blob contents and a whole diff through this: `gitOut`'s trim would
 * strip a file's leading blank lines and silently shift every line number, and
 * the 1 MiB default buffer would ENOBUFS on a large PR's diff.
 *
 * 日本語
 * git を実行し、stdout を「そのまま」大きなバッファで返す。ミュータント選択は blob の内容と差分全体をこれで読む:
 * `gitOut` の trim だとファイル先頭の空行が消えて全行番号が黙ってずれ、既定の 1 MiB バッファでは大きな PR の
 * 差分で ENOBUFS になる。
 */
function gitCapture(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: sanitizedGitEnv(),
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr ?? ''}`);
  }
  return r.stdout ?? '';
}

/**
 * Does this path exist at the given rev? A non-zero exit is a legitimate "no"
 * (git prints nothing), but a spawn *failure* (`r.error`, e.g. git missing) is
 * not evidence of absence — surface it rather than reading it as "not present".
 *
 * 日本語
 * このパスは指定 rev に存在するか？ 非ゼロ終了は正当な「いいえ」（git は何も出力しない）だが、起動の「失敗」
 * （`r.error`、git が無い等）は不在の証拠ではない。「存在しない」と読まずに例外として表に出す。
 */
function existsAtRev(cwd: string, rev: string, path: string): boolean {
  const r = spawnSync('git', ['cat-file', '-e', `${rev}:${path}`], {
    cwd,
    env: sanitizedGitEnv(),
  });
  if (r.error) throw r.error;
  return r.status === 0;
}
/**
 * Remove `join(worktree, relPath)` without following a PR-controlled symlink.
 *
 * `rmSync` follows symlinks in the path PREFIX, and the revert set is
 * PR-controlled: a diff that turns `dir` into a symlink to an outside directory
 * and has the probe delete `dir/victim` would make `rmSync` follow `dir` and
 * delete the outside file — a real P0 a reviewer reproduced. The lexical
 * `escapes the worktree` guard cannot catch it, because `dir/victim` is lexically
 * inside the tree; the escape happens at runtime through the link.
 *
 * So walk every component from the worktree root down and refuse if any
 * ANCESTOR is a symlink — the target must be reachable through real directories
 * only. The final component being a symlink is fine: `rmSync` unlinks the link
 * itself, not what it points at, which is exactly what reverting an added
 * symlink should do. A missing component means there is nothing to remove
 * (`force` rm is already a no-op there), so return quietly.
 *
 * 日本語
 * PR が制御するシンボリックリンクをたどらずに `join(worktree, relPath)` を削除する。
 *
 * `rmSync` はパスの「接頭部分」にあるシンボリックリンクをたどり、revert 対象は PR が制御できる。`dir` を外部
 * ディレクトリへのシンボリックリンクに変え、プローブに `dir/victim` を削除させる差分は、`rmSync` に `dir` を
 * たどらせて外部のファイルを消させる。レビュアーが再現した実際の P0 だ。字句上の「worktree から出るか」の
 * ガードでは捕まえられない。`dir/victim` は字句上はツリー内であり、脱出はリンクを通じて実行時に起きるからだ。
 *
 * そこで worktree のルートから全要素を順にたどり、いずれかの「祖先」がシンボリックリンクなら拒否する。対象には
 * 実ディレクトリだけを通って到達できなければならない。最後の要素がシンボリックリンクなのは問題ない: `rmSync` は
 * リンク先ではなくリンク自体を消し、それは追加されたシンボリックリンクを戻す動作として正しい。途中の要素が
 * 存在しなければ消すものはない（`force` の rm はそこで何もしない）ので、黙って戻る。
 */
export function safeRmWithin(worktree: string, relPath: string): void {
  // Platform-correct separators, the same split `probeTargetEscapes` makes and
  // for the same reason: on POSIX a backslash is an ordinary character in a
  // filename, so splitting on it unconditionally turns ONE committed name —
  // `\\..\\review-pr-42\\package.json`, a legal POSIX filename — into three
  // components, two of which `join` then walks UP out of the tree. The write
  // side took this fix; the delete side is where it costs more.
  // プラットフォームに正しい区切り文字で分割する（`probeTargetEscapes` と同じ分割で、同じ理由）: POSIX では
  // バックスラッシュはファイル名の普通の文字なので、無条件に分割すると1つのコミット済みの名前
  // （`\\..\\review-pr-42\\package.json` は POSIX で正当なファイル名）が3要素になり、そのうち2つを `join` が
  // たどってツリーの上へ出てしまう。書き込み側は既にこの修正を受けた。削除側の方が代償が大きい。
  const separators = process.platform === 'win32' ? /[/\\]+/ : /\/+/;
  const parts = relPath.split(separators).filter((s) => s && s !== '.');
  // And nothing climbs, however it got spelled. `join` normalises `..` away
  // silently, which is what made the split above a delete-anywhere primitive
  // rather than a wrong-path bug.
  // そして、どう綴られていても上へは登らせない。`join` は `..` を黙って正規化して消すので、上の分割は
  // 「パス誤り」のバグではなく「どこでも削除できる」機能になっていた。
  if (parts.includes('..')) {
    throw new Error(
      `refusing to delete through a parent reference: ${relPath}`,
    );
  }
  // The ROOT is an ancestor too, and the one this guarantee was missing: a
  // symlink at the tree root resolves the whole prefix in the kernel, so every
  // component below it lstats as an ordinary entry and the delete lands
  // wherever the root points — the shared review worktree, in the shape that
  // reached this function after a mid-run relink.
  // ルートも祖先であり、この保証に欠けていたのはそこだった: ツリーのルートにあるシンボリックリンクは接頭部分
  // 全体をカーネル内で解決するので、その下の全要素は lstat で普通のエントリに見え、削除はルートが指す先
  // （実行途中でリンクを張り替えられた場合は共有のレビュー worktree）で起きてしまう。
  try {
    if (lstatSync(worktree).isSymbolicLink()) {
      throw new Error(
        `refusing to delete through a symlink: ${relPath} ` +
          `(the tree root ${worktree} is a symlink)`,
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('refusing')) throw err;
    return; // No root to delete within. （削除先となるルートが存在しない）
  }
  let cur = worktree;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return;
    }
    if (st.isSymbolicLink() && i < parts.length - 1) {
      throw new Error(
        `refusing to delete through a symlink: ${relPath} ` +
          `(ancestor ${parts.slice(0, i + 1).join('/')} is a symlink)`,
      );
    }
  }
  rmSync(cur, { force: true });
}

const existsAtBase = (cwd: string, base: string, path: string) =>
  existsAtRev(cwd, base, path);

/**
 * The warning for a probe worktree that survived its discard.
 *
 * Pure, and for the same reason as `worktreeCreateFailureDetail`: the branch it lives on
 * fires only when the path outlives both `worktree remove` and `rmSync`, which
 * no portable test can force. The reason is what makes it useful — whoever has
 * to delete the tree by hand needs to know WHY it would not go, and a bare
 * "could not remove <path>" tells them nothing. Prefer the exception (`rmSync`
 * hit EPERM/EBUSY); fall back to what git said when it refused to unregister.
 *
 * 日本語
 * 破棄後も残ってしまったプローブ worktree についての警告文。
 *
 * `worktreeCreateFailureDetail` と同じ理由で純粋関数にしている: これが使われる分岐は、パスが `worktree remove`
 * と `rmSync` の両方を生き延びたときにしか発火せず、移植性のあるテストではそれを強制できない。役に立つのは理由の
 * 部分だ。手でツリーを消す人は「なぜ」消えなかったのかを知る必要があり、素の「<path> を削除できなかった」では
 * 何も伝わらない。例外（`rmSync` が EPERM/EBUSY に当たった）を優先し、無ければ git が登録解除を拒否したときの
 * 出力にフォールバックする。
 */
export function probeCleanupFailureDetail(
  probeTree: string,
  removeError: unknown,
  sweepStderr: string,
): string {
  const why = removeError
    ? removeError instanceof Error
      ? removeError.message
      : String(removeError)
    : sweepStderr.trim();
  return `could not remove probe worktree ${probeTree}${why ? `: ${why}` : ''}`;
}

/**
 * Put the probe tree's TRACKED files back to the commit, before a run.
 *
 * The tree is reused across the baseline, the control, every mutant and every
 * hunk probe, and what runs in it between those phases is the PR's own test
 * suite. {@link runProbeSuite} re-links `node_modules` for exactly this
 * reason; tracked files are the other half of the same state, and the half
 * that decides verdicts more directly. A suite that rewrites a probe file
 * after vitest has collected it — so the run it was collected for still scores
 * green — hands every later run a file of its choosing, and the verdict that
 * buys is `killed`: "a test catches this", asserted for statements no test
 * covers. The mirror direction plants a compile error and buys a blanket
 * `inconclusive`.
 *
 * Untracked files go too, because the tracked half alone is a half-measure a
 * suite can walk around: a `vitest.config.ts` that no zero-config project
 * commits is untracked, is picked up from the runner's cwd, and decides every
 * later run's collection. `-fd` and not `-fdx`, so the borrowed `node_modules`
 * farm and the ignored build output the probes need survive; what an ignored
 * path can still hide is the same blindness the residue probe discloses.
 *
 * Returns null when the tree is as the commit left it, or a reason when it
 * could not be put back — and an ABSENT `.git` is the second kind, not the
 * first. It is the one state the tree can never be restored from, `.git` is
 * an untracked pointer file sitting inside the tree the PR's own suite runs
 * in, and treating "nothing to restore from" as "nothing to restore" hands a
 * guest the whole guarantee for one `rm`. Running the restore anyway is not
 * the alternative: with no `.git`, discovery walks UP and checks the enclosing
 * repository out into the tree, which is the hazard the residue probe's
 * identity gate exists for. Refusing is the only answer that is neither.
 *
 * 日本語
 * 実行の前に、プローブツリーの「追跡対象」ファイルをコミットの状態に戻す。
 *
 * このツリーはベースライン、対照、すべてのミュータント、すべての hunk プローブで再利用され、それらのフェーズの
 * 間に実行されるのは PR 自身のテストスイートだ。{@link runProbeSuite} が `node_modules` を張り直すのはまさにこの
 * 理由で、追跡ファイルは同じ状態のもう半分であり、判定により直接影響する半分だ。vitest が収集した後にプローブ
 * ファイルを書き換える（そのため収集時の実行はまだ緑と採点される）スイートは、以降のすべての実行に自分が選んだ
 * ファイルを渡せる。それで得られる判定は `killed`、つまりどのテストもカバーしていない文について「テストが捕まえる」
 * と主張することになる。逆方向ではコンパイルエラーを仕込んで一律の `inconclusive` を得られる。
 *
 * 未追跡ファイルも消す。追跡側だけでは、スイートが回避できる中途半端な対策だからだ: ゼロ設定のプロジェクトが
 * コミットしない `vitest.config.ts` は未追跡で、ランナーの cwd から拾われ、以降の全実行の収集を決めてしまう。
 * `-fdx` ではなく `-fd` を使うので、借用した `node_modules` ファームとプローブが必要とする無視対象のビルド出力は
 * 残る。無視されたパスがまだ隠し得るものは、残留物プローブが開示しているのと同じ盲点だ。
 * 【注意: 実装との差異】上の「`-fdx` ではなく `-fd`」に反し、実装（restoreProbeTreeTracked 内）は
 * `clean -ffdx -e node_modules` を使い、node_modules 以外の無視対象（ビルド済み dist 等）も消す。理由は実装側の
 * コメントにある（ignore 規則も検査対象コミットのものなので、それに一致する名前で仕込んだファイルが生き残っていた）。
 *
 * ツリーがコミットの状態ならば null、戻せなかったなら理由を返す。`.git` が「無い」のは後者であって前者ではない。
 * それはツリーを決して復元できない唯一の状態であり、`.git` は PR 自身のスイートが動くツリー内にある未追跡の
 * ポインターファイルなので、「復元元が無い」を「復元すべきものが無い」と扱えば、`rm` 1回でゲストに保証全体を
 * 明け渡すことになる。それでも復元を実行するのは代替案にならない: `.git` が無いと探索が上へ向かい、外側の
 * リポジトリをツリー内にチェックアウトしてしまう。残留物プローブの同一性ゲートが存在するのはその危険のためだ。
 * どちらでもない唯一の答えが拒否である。
 * 【注意: 実装との差異】この JSDoc は restoreProbeTreeTracked() の説明だが、配置上は直後の probeContainer() の
 * JSDoc の上にあり、restoreProbeTreeTracked() 本体は probeContainer() の後にある。
 */
/**
 * The container argv for one probe-suite run, or null to spawn it directly.
 *
 * Same three null cases as `build-test`'s: policy off, no runtime under
 * `auto`, or a tree that is not under a review temp dir (a `/review` of a
 * local checkout, where there is no `.qwen/tmp` layout to mount).
 *
 * 日本語
 * プローブスイート1回分のコンテナ用 argv。直接 spawn するなら null。
 *
 * null になる3つの場合は `build-test` と同じ: ポリシーが off、`auto` で使えるランタイムがない、またはツリーが
 * レビューの一時ディレクトリ配下にない（ローカルチェックアウトの `/review` で、マウントする `.qwen/tmp` 構成がない）。
 * 【補足】sandboxVerdict()（lib/sandboxed-exec.ts）がサンドボックス方式を決め、container のときだけ
 * docker/podman 等のコマンドラインを組み立てる。
 */
function probeContainer(
  command: string,
  probeTree: string,
  trustContext?: ReviewTrustInput,
): {
  file: string;
  args: string[];
  name: string;
  runtime: ContainerRuntime;
} | null {
  const verdict = sandboxVerdict(undefined, undefined, undefined, trustContext);
  if (verdict.kind !== 'container') return null;
  const tmpDir = mountRootFor(probeTree);
  if (tmpDir === null) return null;
  // Canonical, matching the mount — see the twin in `build-test.ts`.
  // マウントと一致させるため正規化したパスを使う。`build-test.ts` の対になる箇所を参照。
  const workdir = containerPathFor(probeTree);
  if (workdir === null) return null;
  const name = containerName();
  return {
    ...containerCommand(command, {
      cwd: workdir,
      tmpDir,
      kind: 'test',
      name,
      runtime: verdict.runtime,
      rootless: runtimeIsRootless(verdict.runtime),
      image: reviewSandboxImage(),
    }),
    name,
    runtime: verdict.runtime,
  };
}

function restoreProbeTreeTracked(probeTree: string): string | null {
  if (!existsSync(join(probeTree, '.git'))) {
    return `${probeTree} carries no .git, so there is no commit to put it back to`;
  }
  const top = spawnSync(
    'git',
    [
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-common-dir',
      '--git-dir',
    ],
    { cwd: probeTree, encoding: 'utf8', env: sanitizedGitEnv() },
  );
  if (top.error || top.status !== 0 || typeof top.stdout !== 'string') {
    return top.error
      ? top.error.message
      : (top.stderr ?? '').toString().trim() ||
          `git rev-parse exited ${top.status}`;
  }
  const [toplevel, commonDir, gitDir] = top.stdout.trim().split('\n');
  try {
    // The LEAF first. Every comparison below realpaths both sides, so a probe
    // tree that is itself a symlink into the shared review worktree agrees
    // with itself all the way down — and the restore's `checkout --force` and
    // `clean -ffdx` would then run in the tree every other agent is reading.
    // 末端（LEAF）を最初に確認する。以下の比較はすべて両辺を realpath するので、それ自体が共有レビュー worktree
    // へのシンボリックリンクであるプローブツリーは、どこまでも自分自身と一致してしまう。そうなると復元の
    // `checkout --force` と `clean -ffdx` が、他のすべてのエージェントが読んでいるツリーで実行される。
    if (lstatSync(probeTree).isSymbolicLink()) {
      return `${probeTree} is a symlink, so the restore would land wherever it points`;
    }
    if (realpathSync(toplevel) !== realpathSync(probeTree)) {
      return `the tree at ${probeTree} is not the root of its own checkout`;
    }
    // `--show-toplevel` prints the directory the `.git` FILE sits in, whatever
    // that file points at — so a rewritten gitfile naming another repository
    // passes the check above while the checkout below writes THAT repository's
    // content into this tree and certifies it. `scratch-tree` gates its own
    // reset on the admin entry pointing back, and this function is the same
    // reset one directory over; it now asks the same question — of the shape
    // that HAS an answer. A probe tree the pipeline built is a linked worktree
    // and carries its `.git` as a gitfile; a plain checkout has a `.git`
    // DIRECTORY and no admin entry to round-trip, and demanding one there
    // would refuse every ordinary repository.
    // Both mount-relative questions in one place — the shape of the `.git` and
    // the location of what it names — so the probe tree and the review
    // worktree that creates it are held to the same rule. Before the
    // `isFile()` branch below, because every gate inside that branch is
    // skipped by the very shape this refuses.
    // `--show-toplevel` は、`.git` ファイルが何を指していようと、そのファイルがあるディレクトリを出力する。
    // だから別のリポジトリを指すよう書き換えられた gitfile は上のチェックを通り、下のチェックアウトがそのリポジトリの
    // 内容をこのツリーに書き込んで「正しい」と認定してしまう。`scratch-tree` は自身のリセットを、管理エントリが
    // 指し返していることを条件にしており、この関数は1ディレクトリ隣の同じリセットなので、同じ問いを（答えがある
    // 形に対して）するようになった。パイプラインが作ったプローブツリーはリンクされた worktree で、`.git` を gitfile
    // として持つ。通常のチェックアウトは `.git` が「ディレクトリ」で往復確認すべき管理エントリがなく、それを
    // 要求すると普通のリポジトリをすべて拒否してしまう。
    // マウント相対の2つの問い（`.git` の形と、それが指すものの場所）を1箇所にまとめ、プローブツリーとそれを作る
    // レビュー worktree を同じ規則で縛る。下の `isFile()` 分岐より前に置くのは、その分岐内のゲートはすべて、
    // まさにここで拒否する形のときに飛ばされてしまうから。
    const untrusted = untrustedGitfile(probeTree);
    if (untrusted !== null) return untrusted;
    if (lstatSync(join(probeTree, '.git')).isFile()) {
      const backpointer = readFileSync(join(gitDir, 'gitdir'), 'utf8').trim();
      if (
        realpathSync(dirname(resolve(gitDir, backpointer))) !==
        realpathSync(probeTree)
      ) {
        return `${probeTree}'s admin entry does not point back at it`;
      }
      // And every ancestor between the tree and the repository it belongs to:
      // a link above the tree redirects the checkout and the clean together,
      // while every check here resolves through it and agrees with itself.
      // Only for a LINKED worktree — a standalone checkout IS the repository
      // root, so there is nothing between it and the stop point to walk, and
      // an unbounded walk above it meets the system links (`/var` on macOS)
      // this bound exists to stay below.
      // そして、ツリーとそれが属するリポジトリの間のすべての祖先も確認する: ツリーより上のリンクはチェックアウトと
      // clean をまとめて別の場所へ向け、ここでのチェックはすべてそれを通して解決するので自分自身と一致してしまう。
      // リンクされた worktree の場合だけ行う。単独のチェックアウトはそれ自体がリポジトリのルートなので、停止点
      // との間にたどるものがなく、その上へ無制限にたどると、この範囲制限が避けようとしているシステムのリンク
      // （macOS の `/var`）に出会ってしまう。
      const redirected = redirectedAncestor(
        dirname(resolve(probeTree)),
        dirname(realpathSync(commonDir)),
      );
      if (redirected !== null) {
        return `${redirected} is a symlink, so the restore would land wherever it points`;
      }
    }
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  // A pathspec checkout DOES run `post-checkout` — measured on both shapes
  // below, `checkout --force HEAD -- .` and a pathspec checkout of one file —
  // and the config that decides whether it does lives in a tree this code is
  // defending against, so it is emptied here the way every other checkout in
  // this pipeline empties it. `--` and a pathspec: this restores FILES and
  // never moves HEAD.
  // Filters, before either spawn. A checkout EXECUTES `filter.<name>.smudge`
  // whenever it rewrites a file, and the restore below rewrites every tracked
  // file this tree has — so the same surface `scratch-tree` refuses to reset
  // through was, one directory over, run through twice per probe run. The
  // screen reads repo-LOCAL config only: `git lfs install` writes
  // `filter.lfs.clean` into the user's GLOBAL config, and refusing on that
  // would put every contributor with git-lfs into permanent refusal — the same
  // failure as a tripwire that fires on every healthy run.
  // A non-empty answer is a refusal whichever half it came from: a filter the
  // screen found, or a candidate it could not read to the bottom. Both mean
  // the checkout below would execute something this screen did not clear.
  // pathspec チェックアウトでも `post-checkout` は実行される（下の2つの形、`checkout --force HEAD -- .` と
  // 1ファイルの pathspec チェックアウトの両方で実測）。そして実行するかどうかを決める設定は、このコードが
  // 防御対象としているツリーの中にあるので、このパイプラインの他のすべてのチェックアウトと同様にここで空にする。
  // `--` と pathspec を使うので、これはファイルを復元するだけで HEAD は動かさない。
  // フィルターはどちらの spawn よりも前に検査する。チェックアウトはファイルを書き換えるたびに
  // `filter.<name>.smudge` を「実行」し、下の復元はこのツリーの全追跡ファイルを書き換える。つまり
  // `scratch-tree` がリセットを拒否するのと同じ面を、1ディレクトリ隣では1回のプローブ実行につき2回通っていた。
  // 検査はリポジトリ「ローカル」の設定だけを読む: `git lfs install` はユーザーの「グローバル」設定に
  // `filter.lfs.clean` を書くので、それで拒否すると git-lfs を使う全貢献者が恒久的に拒否される（正常な実行の
  // たびに発火する仕掛け線と同じ失敗）。
  // 空でない答えは、どちら側から来ても拒否になる: 検査が見つけたフィルターか、最後まで読めなかった候補か。
  // どちらも、下のチェックアウトがこの検査で問題なしとされていない何かを実行し得ることを意味する。
  const filters = checkoutFilterCommands(probeTree);
  if (filters.length > 0) {
    return filterScreenRefusal(
      filters,
      "this tree's restore would EXECUTE them",
    );
  }
  for (const args of [
    [...CHECKOUT_INERT, 'checkout', '--force', 'HEAD', '--', '.'],
    // `-ffdx`, because `-fd` honors the ignore rules — and those belong to the
    // commit under test, so a plant named to match one of them (a committed
    // `.gitignore` line and a file to match it) survived every restore. The
    // one exception is the dependency farm: it is ignored, it is borrowed
    // rather than built, and it is the only ignored thing in this tree the
    // probes cannot run without. Everything else ignored — a built `dist`, a
    // planted config — goes.
    // `-ffdx` にするのは、`-fd` が ignore 規則を尊重し、その規則は検査対象のコミットに属するから。規則の1つに
    // 一致する名前で仕込んだもの（コミットされた `.gitignore` の行と、それに一致するファイル）は、どの復元でも
    // 生き残っていた。唯一の例外は依存関係ファーム: 無視対象であり、ビルドではなく借用であり、このツリーで
    // プローブがそれなしでは動けない唯一の無視対象。それ以外の無視対象（ビルド済み `dist`、仕込まれた設定）は消す。
    [...CHECKOUT_INERT, 'clean', '-ffdx', '-e', 'node_modules'],
  ]) {
    const r = spawnSync('git', args, {
      cwd: probeTree,
      encoding: 'utf8',
      env: sanitizedGitEnv(),
    });
    if (r.error) return r.error.message;
    if (r.status !== 0) {
      return (
        (r.stderr ?? '').toString().trim() ||
        // The subcommand, not `args[2]`: that index is a `-c` from the inert
        // pair, so the message read "git -c exited 1" and named nothing.
        // `args[2]` ではなくサブコマンドを使う: その位置は無害化の組の `-c` なので、以前のメッセージは
        // 「git -c exited 1」となり何も名指ししていなかった。
        `git ${args[CHECKOUT_INERT.length]} exited ${r.status}`
      );
    }
  }
  // `checkout --force` SILENTLY skips a file carrying the skip-worktree bit,
  // and `clean` never touches a tracked file — so a bit the suite set with
  // `update-index` leaves its tampered content standing through a restore that
  // returns "as the commit left it", with `git status` reading empty.
  // `scratch-tree` documents this shape for the identical reset and refuses on
  // it; this function did not read the bits at all.
  // `checkout --force` は skip-worktree ビットが立ったファイルを「黙って」飛ばし、`clean` は追跡ファイルに
  // 触れない。だからスイートが `update-index` で立てたビットは、改ざんされた内容を「コミットの状態のまま」と返す
  // 復元を通して残し、`git status` も空になる。`scratch-tree` は同じリセットについてこの形を記述し拒否しているが、
  // この関数はビットをまったく読んでいなかった。
  // 【補足】`git ls-files -v` は skip-worktree を 'S'、assume-unchanged を小文字のタグで示すので、
  // 下の `/^[a-zS]/` でどちらかのビットを持つエントリを検出する。
  const bits = spawnSync(
    'git',
    ['-c', 'core.fsmonitor=', 'ls-files', '-v', '-z'],
    {
      cwd: probeTree,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: sanitizedGitEnv(),
    },
  );
  if (bits.error || bits.status !== 0 || typeof bits.stdout !== 'string') {
    return bits.error
      ? bits.error.message
      : (bits.stderr ?? '').toString().trim() ||
          `git ls-files exited ${bits.status}`;
  }
  if (bits.stdout.split('\0').some((rec) => /^[a-zS]/.test(rec))) {
    return 'the index carries skip-worktree or assume-unchanged bits, so the restore cannot have reached every tracked file';
  }
  return null;
}

/**
 * One vitest run over the probe files, classified per file. Shared by the
 * baseline run, every mutant run, and the revert probe — the same suite, the
 * same runner, the same classifier. Throws when the run never produced output
 * to classify (spawn failure, or killed by the deadline).
 *
 * `deadlineAt` clamps the per-run timeout so the baseline + mutants + revert
 * cannot together exceed {@link TOTAL_BUDGET_MS}: the baseline and mutant
 * runs share a window that reserves the revert probe's full slot, and the
 * revert probe gets the remainder of the whole budget.
 *
 * 日本語
 * プローブファイルに対する vitest 1回分の実行を、ファイルごとに分類する。ベースライン実行、すべてのミュータント
 * 実行、revert プローブで共有する（同じスイート、同じランナー、同じ分類器）。分類すべき出力を実行が出さなかった
 * 場合（起動失敗、または期限で kill）は例外を投げる。
 *
 * `deadlineAt` は実行ごとのタイムアウトを切り詰め、ベースライン＋ミュータント＋revert が合計で
 * {@link TOTAL_BUDGET_MS} を超えないようにする: ベースラインとミュータントの実行は revert プローブの枠を丸ごと
 * 確保した時間枠を共有し、revert プローブは全体予算の残りを使う。
 * 【注意: 実装との差異】この JSDoc は runProbeSuite() の説明だが、配置上は MicrovmProbeSession インターフェースの
 * 直上にある（runProbeSuite() 本体はその直後）。
 */
// 【補足】microVM サンドボックスで実行する場合の、ゲストセッション（guest bridge）の状態。
// 1フェーズ内の複数回のスイート実行で同じセッションを使い回し、依存関係のインストールは1回だけ試みる。
interface MicrovmProbeSession {
  sessionId: string;
  socketPath: string;
  /** The guest session exists/needs an explicit close, even after an install failure. （ゲストセッションが存在し、インストール失敗後でも明示的なクローズが必要） */
  sessionAllocated: boolean;
  /** One install attempt per phase, never repeated after a failed install. （インストール試行はフェーズごとに1回。失敗後に繰り返さない） */
  installAttempted: boolean;
  installError?: string;
}

// 【補足】実行経路は3つ: (1) microVM サンドボックス → executeViaGuestBridgeSync() でゲスト内で npx vitest、
// (2) コンテナサンドボックス → probeContainer() が組んだ docker/podman 等の argv を spawnSync、
// (3) サンドボックスなし → node で vitest の bin を直接 spawnSync。
// いずれも `--reporter=json` の出力を classifyProbeRun() に渡し、ファイルごとの判定と所要時間 ms を返す。
// spawnSync は同期（ブロッキング）呼び出しなので、この関数も Promise を返さない。
function runProbeSuite(
  probeTree: string,
  probes: string[],
  deadlineAt?: number,
  now: () => number = Date.now,
  dependencyRoot: string = probeTree,
  trustContext?: ReviewTrustInput,
  onTeardown?: (status: ReviewTeardownStatus) => void,
  vmSession?: MicrovmProbeSession,
): {
  perFile: ProbeResult[];
  ms: number;
  exposed: { linked: number; failed: number };
} {
  const started = now();
  const timeout =
    deadlineAt !== undefined
      ? Math.max(1, Math.min(PROBE_RUN_TIMEOUT_MS, deadlineAt - started))
      : PROBE_RUN_TIMEOUT_MS;
  // `rebuild` because this tree is reused across the baseline, the control,
  // every mutant and the revert probe, and the code running in it is the PR's
  // own test code: a suite that plants or replaces a module in `node_modules`
  // would otherwise decide every later run's verdict. Re-linking costs about a
  // second per run against the budget's minutes.
  // The farm's link TARGETS must be spelled the way the mount is. The mount and
  // `--workdir` are canonical (`mountRootFor` realpaths), while
  // `exposeDependencies` builds targets from the argument it is given — so
  // under a symlinked ancestor (macOS `/tmp` → `/private/tmp` is the everyday
  // one) every link dangles INSIDE the container, and the phase reports "every
  // file was red or collected nothing": a wiring failure published as a
  // statement about the PR's own suite. Canonicalise what crosses the
  // boundary, and only there — the direct path keeps the caller's spelling.
  // `rebuild` にするのは、このツリーがベースライン、対照、すべてのミュータント、revert プローブで再利用され、
  // そこで動くのは PR 自身のテストコードだから: `node_modules` にモジュールを仕込んだり置き換えたりするスイートは、
  // そうしないと以降のすべての実行の判定を決めてしまう。張り直しのコストは1回あたり約1秒で、予算は分単位。
  // ファームのリンク「先」はマウントと同じ綴りでなければならない。マウントと `--workdir` は正規化済み
  // （`mountRootFor` が realpath する）だが、`exposeDependencies` は渡された引数からリンク先を作る。そのため
  // シンボリックリンクの祖先の下（macOS の `/tmp` → `/private/tmp` が日常的な例）では、コンテナ内ですべてのリンクが
  // 宙に浮き、フェーズは「全ファイルが赤か何も収集しなかった」と報告する。配線の失敗が PR 自身のスイートについての
  // 記述として公開されてしまう。境界を越えるものだけを正規化し、直接実行の経路は呼び出し側の綴りのままにする。
  let farmRoot = dependencyRoot;
  if (
    sandboxVerdict(undefined, undefined, undefined, trustContext).kind ===
    'container'
  ) {
    try {
      farmRoot = realpathSync(dependencyRoot);
    } catch {
      // Unresolvable: the farm below reports what it could not link.
      // 解決できない: 下のファームがリンクできなかったものを報告する。
    }
  }
  const probeVerdict = sandboxVerdict(
    undefined,
    undefined,
    undefined,
    trustContext,
  );
  if (probeVerdict.kind === 'microvm') {
    // 【補足】ブリッジ呼び出しの異常（タイムアウト、プロトコルエラー、シグナル）を ProbeRunFailure に変換する。
    // タイムアウトやプロトコルエラー時は VM ワーカーを回収（reap）し、その結果を onTeardown で呼び出し側に通知する。
    const handleBridgeFault = (
      res: {
        timedOut: boolean;
        protocolError?: string;
        signal: NodeJS.Signals | null;
      },
      phaseLabel: string,
    ): void => {
      if (res.timedOut || res.protocolError) {
        if (probeVerdict.workerPidFile) {
          const reap = reapVmWorker({
            pidFile: probeVerdict.workerPidFile,
            expectedExeTokens: [probeVerdict.backend],
          });
          onTeardown?.(reap.status);
        } else {
          onTeardown?.('partial');
        }
      }
      if (res.timedOut) {
        throw new ProbeRunFailure(
          `microVM ${phaseLabel} timed out after ${Math.round(timeout / 1000)}s`,
          'runner-died',
        );
      }
      if (res.protocolError) {
        throw new ProbeRunFailure(
          `microVM bridge (${probeVerdict.backend}) ${phaseLabel} error: ${res.protocolError}`,
          'not-run',
        );
      }
      if (res.signal) {
        throw new ProbeRunFailure(
          `microVM ${phaseLabel} killed by ${res.signal}`,
          'runner-died',
        );
      }
    };

    // Content-only sync into the microVM — never expose host node_modules
    // symlinks across a host mount boundary. Allocate dependencies once per
    // session, and never mistake a failed install for a usable one on a later probe.
    // microVM へは内容だけを同期する。ホストの node_modules のシンボリックリンクをホストのマウント境界越しに
    // 公開しない。依存関係はセッションごとに1回だけ用意し、失敗したインストールを後のプローブで使えるものと
    // 取り違えない。
    if (vmSession?.installError) {
      throw new ProbeRunFailure(vmSession.installError, 'not-run');
    }
    if (vmSession && !vmSession.installAttempted) {
      const installer = lockfileInstaller(probeTree);
      if (installer) {
        vmSession.installAttempted = true;
        const installCmd =
          installer === 'pnpm'
            ? 'corepack pnpm install --frozen-lockfile --reporter=append-only'
            : 'npm ci --no-audit --no-fund';
        const installRes = executeViaGuestBridgeSync(probeVerdict.socketPath, {
          command: installCmd,
          kind: 'install',
          timeoutMs: timeout,
          env: guestCommandEnv('install'),
          workspaceDir: probeTree,
          workspaceSessionId: vmSession.sessionId,
          workspaceMode: 'replace',
        });
        vmSession.sessionAllocated = true;
        if (installRes.timedOut || installRes.protocolError) {
          vmSession.installError = `microVM dependency install failed: ${installRes.protocolError ?? 'timed out'}`;
        } else if (installRes.exitCode !== 0) {
          vmSession.installError = `microVM dependency install exited ${String(installRes.exitCode)}`;
        }
        handleBridgeFault(installRes, 'dependency install');
        // A zero exit is not proof of a usable tree: `build-test` and
        // `test-delta` both probe the installer's completeness marker inside
        // the guest, and an efficacy probe must not spend N runs discovering
        // the same empty install as `no-output`.
        // 終了コード0は使えるツリーの証拠ではない: `build-test` と `test-delta` はどちらもゲスト内でインストーラーの
        // 完了マーカーを確認しており、efficacy プローブが同じ空のインストールを N 回の実行で `no-output` として
        // 発見し直すのは無駄だ。
        if (installRes.exitCode === 0) {
          const marker =
            installer === 'pnpm' ? '.modules.yaml' : '.package-lock.json';
          const markerCheck = executeViaGuestBridgeSync(
            probeVerdict.socketPath,
            {
              command: `test -f node_modules/${marker}`,
              kind: 'test',
              timeoutMs: Math.min(5_000, timeout),
              env: guestCommandEnv('test'),
              workspaceSessionId: vmSession.sessionId,
              workspaceMode: 'reuse',
            },
          );
          if (!markerCheck.ok || markerCheck.exitCode !== 0) {
            vmSession.installError =
              'microVM dependency install exited 0 without the lockfile completeness marker';
          }
        }
        if (vmSession.installError) {
          throw new ProbeRunFailure(vmSession.installError, 'not-run');
        }
      }
    }

    const guestSuite = `npx --no-install vitest run --reporter=json ${probes.map(shellQuotePath).join(' ')}`;
    const bridgeResult = executeViaGuestBridgeSync(probeVerdict.socketPath, {
      command: guestSuite,
      kind: 'test',
      timeoutMs: timeout,
      env: guestCommandEnv('test'),
      workspaceDir: probeTree,
      ...(vmSession
        ? {
            workspaceSessionId: vmSession.sessionId,
            // `sync` removes stale non-node_modules files (e.g. PR-added files
            // deleted during the revert probe) while keeping guest node_modules.
            // `sync` はゲストの node_modules を残しつつ、node_modules 以外の古いファイル（revert プローブ中に
            // 削除された PR 追加ファイルなど）を取り除く。
            workspaceMode: vmSession.sessionAllocated ? 'sync' : 'replace',
          }
        : {}),
    });
    handleBridgeFault(bridgeResult, 'probe');
    if (vmSession) vmSession.sessionAllocated = true;
    return {
      perFile: classifyProbeRun(
        bridgeResult.exitCode ?? 1,
        bridgeResult.stdout,
        probes,
        bridgeResult.stderr,
      ),
      ms: now() - started,
      exposed: { linked: 0, failed: 0 },
    };
  }
  const exposed = exposeDependencies(probeTree, farmRoot, {
    rebuild: true,
  });
  // The reviewed repository's own suite, run once per baseline / control /
  // mutant / hunk probe / revert — the second of the two places a review
  // executes the code it is reviewing (#9556). Sandboxed it is a container
  // per run, offline, with an env allowlist instead of this process's own;
  // unsandboxed it is the direct spawn this has always been, and the caller
  // has already disclosed that.
  // `node` off the IMAGE's PATH, not `process.execPath`: the host's interpreter
  // path (`/usr/bin/node` here, `/opt/hostedtoolcache/…` on a GitHub runner) is
  // neither mounted nor present in the image, so baking it in exits 127 and
  // maps every probe — baseline, control, each mutant, each hunk, the revert —
  // to inconclusive, blaming the runner's output for a wiring error. The vitest
  // bin path DOES resolve, because it lives under the mounted temp dir.
  // レビュー対象リポジトリ自身のスイートで、ベースライン/対照/ミュータント/hunk プローブ/revert ごとに1回実行する。
  // レビューがレビュー対象のコードを実行する2箇所のうちの2つ目（#9556）。サンドボックス時は実行ごとに1コンテナで、
  // オフライン、環境変数はこのプロセス自身のものではなく許可リスト。サンドボックスなしなら従来どおりの直接 spawn で、
  // 呼び出し側がそのことを既に開示している。
  // `node` は `process.execPath` ではなくイメージの PATH から取る: ホストのインタープリターのパス（ここでは
  // `/usr/bin/node`、GitHub ランナーでは `/opt/hostedtoolcache/…`）はマウントもされずイメージにも無いので、埋め込むと
  // 127 で終了し、ベースライン・対照・各ミュータント・各 hunk・revert のすべてのプローブが inconclusive になって、
  // 配線エラーをランナー出力のせいにしてしまう。vitest の bin パスはマウントされた一時ディレクトリ配下にあるので解決できる。
  const suite = `node ${shellQuotePath(
    findVitestBin(dependencyRoot),
  )} run --reporter=json ${probes.map(shellQuotePath).join(' ')}`;
  const boxed = probeContainer(suite, probeTree, trustContext);
  const r = boxed
    ? spawnSync(boxed.file, boxed.args, {
        cwd: probeTree,
        encoding: 'utf8',
        timeout,
        // SIGKILL, not the default SIGTERM, and only on the boxed branch.
        // `spawnSync` sends its `killSignal` at the deadline and then WAITS for
        // the child to exit — so an attached runtime client that forwards the
        // signal and keeps waiting on a workload whose own trap ignores it
        // never returns, and the `killContainer` below is never reached. That
        // is what made the round-4 machinery unreachable rather than wrong.
        // SIGKILL cannot be ignored, so the client dies, the call returns, and
        // the container is then reaped BY NAME at the daemon — which is where
        // the deadline had to be enforced all along.
        // 既定の SIGTERM ではなく SIGKILL を、コンテナ経由の分岐でだけ使う。`spawnSync` は期限で `killSignal` を
        // 送った後、子の終了を「待つ」。そのため、シグナルを転送して待ち続けるランタイムクライアントが、自身の trap で
        // シグナルを無視するワークロードを待っていると決して戻らず、下の `killContainer` に到達しない。第4ラウンドの
        // 仕組みが「誤っていた」のではなく「到達不能だった」のはこれが原因。SIGKILL は無視できないのでクライアントは
        // 死に、呼び出しが戻り、その後コンテナをデーモン側で「名前で」回収する。期限はもともとそこで強制すべきだった。
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024 * 1024,
        // The RUNTIME CLIENT's environment, minus the daemon-selecting
        // variables a repository could have shipped in its own `.env` — the
        // container's own environment is the allowlist in `containerEnv`.
        // ランタイム「クライアント」の環境変数から、リポジトリが自身の `.env` で持ち込めるデーモン選択用の変数を
        // 除いたもの。コンテナ自身の環境は `containerEnv` の許可リスト。
        env: runtimeClientEnv(),
      })
    : spawnSync(
        process.execPath,
        [findVitestBin(dependencyRoot), 'run', '--reporter=json', ...probes],
        {
          cwd: probeTree,
          encoding: 'utf8',
          timeout,
          // Vitest's JSON reporter on a large suite easily exceeds spawnSync's
          // 1 MiB default stdout buffer, which returns ENOBUFS and turns every
          // probe `inconclusive`. Match the 64 MiB ceiling the gh wrapper uses.
          // 大きなスイートでの vitest の JSON レポーター出力は spawnSync の既定 1 MiB の stdout バッファを容易に超え、
          // ENOBUFS が返って全プローブが inconclusive になる。gh ラッパーと同じ 64 MiB 上限に合わせる。
          maxBuffer: 64 * 1024 * 1024,
        },
      );
  // `r.error` is set — and `r.status` is null — when the process never ran
  // (vitest entry missing or unresolvable) or was killed (the timeout above
  // fires SIGTERM). Ignoring it reports those as "the runner produced no
  // parseable JSON", which
  // blames the runner's output for a run that produced none.
  // `r.error` first, as before: when both are set — ENOBUFS on a run that was
  // also killed — the error names the actual failure and the signal only says
  // it did not finish. Reversing them buried `ENOBUFS` under "killed by
  // SIGTERM", which is a less useful sentence about the same event. The reason
  // tag is derived from the whole result either way, so it does not depend on
  // which message wins.
  // `r.error` が設定され（`r.status` は null）るのは、プロセスが一度も動かなかった（vitest のエントリが無いか
  // 解決できない）か、kill された（上のタイムアウトが SIGTERM を送る）とき。無視すると「ランナーが解析可能な JSON を
  // 出さなかった」と報告され、何も出力しなかった実行の出力のせいにしてしまう。
  // 従来どおり `r.error` を先に見る: 両方が設定される場合（kill もされた実行での ENOBUFS）、エラーは実際の失敗を
  // 名指しし、シグナルは終わらなかったことしか言わない。逆にすると `ENOBUFS` が「SIGTERM で kill された」の下に
  // 埋もれ、同じ事象についての役に立たない文になる。理由タグはどちらにせよ結果全体から導くので、どちらの
  // メッセージが採用されるかには依存しない。
  if (boxed && boxedRunLeftContainer(r.status)) {
    // The deadline killed the CLIENT; the container outlives it — `--rm` fires
    // only on a self-exit. Reach the daemon and verify teardown before reporting.
    // 期限が kill したのは「クライアント」で、コンテナはそれより長生きする（`--rm` は自身で終了したときだけ発火）。
    // 報告の前にデーモンに到達して後片付けを確認する。
    const reap = reapContainer(boxed.runtime, boxed.name);
    onTeardown?.(reap.status);
  }
  if (r.error)
    throw new ProbeRunFailure(r.error.message, runnerFailureReason(r));
  if (r.signal) {
    throw new ProbeRunFailure(
      `runner killed by ${r.signal}${r.signal === 'SIGTERM' ? ` (probe timed out after ${Math.round(timeout / 1000)}s)` : ''}`,
      runnerFailureReason(r),
    );
  }
  return {
    perFile: classifyProbeRun(
      r.status ?? 1,
      `${r.stdout ?? ''}`,
      probes,
      `${r.stderr ?? ''}`,
    ),
    ms: now() - started,
    exposed,
  };
}

/**
 * Delete one statement in the probe tree, run the affected tests, put the file
 * back. The restore is a plain content write, not a git call: the original
 * bytes are already in hand, and a write cannot be confused by whatever
 * checkout state a failed run leaves. A restore failure throws — the caller
 * must not keep mutating a tree it cannot prove clean. (Writing through
 * `join(probeTree, file)` is symlink-safe here the way `safeRmWithin` has to
 * enforce for deletes: the candidate resolved as a blob at the head commit, and
 * one git tree cannot hold both `dir` as a symlink and `dir/file` as a blob, so
 * in a fresh checkout every ancestor is a real directory. The LEAF is a different
 * story — a PR can commit it as a symlink (mode 120000) — and every write site
 * below refuses one rather than write through it.)
 *
 * Exported for its tests: the never-delete-a-mismatched-line guard cannot be
 * reached through the command (selection and the probe tree derive from the
 * same commit), so the test pins it directly rather than not at all.
 *
 * 日本語
 * プローブツリーで文を1つ削除し、影響するテストを実行し、ファイルを元に戻す。復元は git 呼び出しではなく単純な
 * 内容の書き込み: 元のバイト列は既に手元にあり、書き込みは失敗した実行が残したチェックアウト状態に惑わされない。
 * 復元に失敗したら例外を投げる。きれいだと証明できないツリーを呼び出し側が変異させ続けてはならない。
 * （ここで `join(probeTree, file)` 経由で書き込むのは、`safeRmWithin` が削除について強制しなければならない意味で
 * シンボリックリンクに対して安全: 候補は HEAD コミットの blob として解決されており、1つの git ツリーが `dir` を
 * シンボリックリンクとして、`dir/file` を blob として同時に持つことはできないので、新しいチェックアウトでは祖先は
 * すべて実ディレクトリ。末端（LEAF）は別の話で、PR はそれをシンボリックリンク（モード 120000）としてコミットできる。
 * 下のすべての書き込み箇所は、それを通して書かずに拒否する。）
 *
 * テストのためにエクスポートしている: 「一致しない行は決して削除しない」ガードはコマンド経由では到達できない
 * （選択とプローブツリーは同じコミットから導かれる）ので、テストはそれを直接固定する。
 * 【注意: 実装との差異】この JSDoc は runOneMutant() の説明だが、配置上は splitDiffIntoHunks() の JSDoc の直上に
 * あり、runOneMutant() 本体はファイルの後方にある。
 */
/**
 * Split one file's diff into one self-contained patch per hunk.
 *
 * The statement mutants answer "is this one safety statement protected?" for a
 * deliberately narrow class of statement; the revert probe answers "is ANY of
 * this protected?" all at once. Between them sits the question neither can
 * reach: **which particular change in this diff has no test behind it.** A hunk
 * is the natural unit for that — it is the granularity the author wrote and the
 * granularity a reviewer reads — and reverting one at a time is the only way to
 * attribute a green suite to a specific change rather than to the diff at large.
 *
 * A column-0 `@@` is unambiguously a hunk header: every body line of a unified
 * diff starts with ' ', '+', '-' or '\', so a removed line whose own text begins
 * `@@` arrives as `-@@` and cannot be mistaken for one.
 *
 * Rename patches are not guarded here: `hunkProbeInputs` diffs one pathspec at
 * a time, so a rename renders as a pure add (`--- /dev/null`) and
 * `selectHunkProbes` skips it. A rename reaching `runOneHunkProbe` directly
 * would reverse-apply the rename and leave both paths present.
 *
 * 日本語
 * 1ファイルの差分を、hunk ごとに自己完結したパッチへ分割する。
 *
 * 文ミュータントは意図的に狭い種類の文について「この1つの安全文は守られているか？」に答え、revert プローブは
 * 「このうちどれかが守られているか？」に一度に答える。その間に、どちらも届かない問いがある: **この差分のどの
 * 特定の変更にテストの裏付けがないか。** hunk はその自然な単位で（作者が書いた粒度であり、レビュアーが読む粒度）、
 * 1つずつ戻すことが、緑のスイートを差分全体ではなく特定の変更に帰属させる唯一の方法だ。
 *
 * 0列目の `@@` は曖昧さなく hunk ヘッダー: unified diff の本文行はすべて ' '、'+'、'-'、'\' で始まるので、
 * テキスト自体が `@@` で始まる削除行は `-@@` として届き、ヘッダーと取り違えられない。
 *
 * リネームのパッチはここでは防いでいない: `hunkProbeInputs` は1回に1つの pathspec で差分を取るので、リネームは
 * 純粋な追加（`--- /dev/null`）として表示され、`selectHunkProbes` がそれを飛ばす。リネームが直接
 * `runOneHunkProbe` に届けば、リネームを逆適用して両方のパスが残ってしまう。
 */
export function splitDiffIntoHunks(
  diffText: string,
): Array<{ header: string; patch: string; startLine: number }> {
  const lines = diffText.split('\n');
  const first = lines.findIndex((l) => l.startsWith('@@'));
  if (first < 0) return [];
  // Re-captured at every `diff --git` boundary: a hunk's patch must carry ITS
  // file's header, or a multi-file diff hands git a patch naming the wrong
  // file. (Latent while hunkProbeInputs diffs one path at a time — but this is
  // exported and reads as general-purpose, so it behaves as one.)
  // Start from the LAST `diff --git` before the first `@@`: a binary entry
  // before it has no hunks, and including its header in the initial slice
  // would hand the first real hunk a patch naming two files.
  // `diff --git` の境界ごとに取り直す: hunk のパッチは「その」ファイルのヘッダーを持たねばならず、そうでないと
  // 複数ファイルの差分で誤ったファイルを名指しするパッチを git に渡す（hunkProbeInputs が1パスずつ差分を取る間は
  // 潜在的だが、これはエクスポートされ汎用に見えるので、汎用として振る舞う）。
  // 最初の `@@` より前の「最後の」`diff --git` から始める: その前のバイナリエントリには hunk がなく、そのヘッダーを
  // 最初の切り出しに含めると、最初の実際の hunk に2つのファイルを名指しするパッチを渡してしまう。
  let headerStart = 0;
  for (let k = first - 1; k >= 0; k--) {
    if (lines[k].startsWith('diff --git ')) {
      headerStart = k;
      break;
    }
  }
  let fileHeader = lines.slice(headerStart, first);
  const out: Array<{ header: string; patch: string; startLine: number }> = [];
  let i = first;
  while (i < lines.length) {
    if (lines[i].startsWith('diff --git ')) {
      const start = i;
      while (
        i < lines.length &&
        !lines[i].startsWith('@@') &&
        !(i > start && lines[i].startsWith('diff --git '))
      )
        i++;
      fileHeader = lines.slice(start, i);
      continue;
    }
    if (!lines[i].startsWith('@@')) {
      i++;
      continue;
    }
    const header = lines[i];
    let j = i + 1;
    while (
      j < lines.length &&
      !lines[j].startsWith('@@') &&
      !lines[j].startsWith('diff --git ')
    ) {
      j++;
    }
    // Anchor at the first ADDED line, not the hunk header's start: the header
    // opens up to three context lines above the change, and a finding anchored
    // on untouched context misleads the reader (and the inline-comment anchor).
    // hunk ヘッダーの開始位置ではなく、最初の「追加」行に固定する: ヘッダーは変更の上に最大3行の文脈行を含んで
    // 始まり、触れていない文脈行に固定した指摘は読み手（とインラインコメントの位置）を誤らせる。
    let startLine = Number(
      /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(header)?.[1] ?? '0',
    );
    let offset = 0;
    for (let k = i + 1; k < j; k++) {
      if (lines[k].startsWith('+')) {
        startLine += offset;
        break;
      }
      // `\ No newline at end of file` marks no file line — exclude it like a
      // removal, or startLine drifts off by one per marker (parseAddedLines
      // already excludes it the same way).
      // `\ No newline at end of file` はファイルの行を表さないので、削除行と同様に除外する。そうしないとマーカー
      // 1つごとに startLine が1ずれる（parseAddedLines も同じ方法で除外している）。
      if (!lines[k].startsWith('-') && !lines[k].startsWith('\\')) offset++;
    }
    out.push({
      header: header.trim(),
      startLine,
      // `git apply` requires the trailing newline; a patch that ends mid-line is
      // rejected with `corrupt patch`.
      // `git apply` は末尾の改行を必要とする。行の途中で終わるパッチは `corrupt patch` で拒否される。
      patch: `${[...fileHeader, ...lines.slice(i, j)].join('\n').replace(/\n+$/, '')}\n`,
    });
    i = j;
  }
  return out;
}

/**
 * The hunks worth probing, in the order they should be spent.
 *
 * Two selection rules, both about not paying twice for the same answer:
 *
 *  - **A hunk that already contains a mutant is skipped.** The mutant ran a
 *    finer-grained version of the same experiment on that hunk's own lines; a
 *    second run over the whole hunk buys a coarser answer at the same price,
 *    and the budget is better spent on ground nothing has covered.
 *  - **Files whose collocated tests the diff also touches go first**, as with
 *    mutants: a survivor is most informative exactly where the PR claims its
 *    new tests cover the new code.
 *
 * Candidates the cap cannot fit are counted, never dropped in silence — a
 * capped `survived: 0` that read as "every change is covered" is the same false
 * assurance the mutant cap already guards against.
 *
 * 日本語
 * プローブする価値のある hunk を、使うべき順に返す。
 *
 * 選択規則は2つで、どちらも同じ答えに2回払わないためのもの:
 *
 *  - **既にミュータントを含む hunk は飛ばす。** ミュータントはその hunk 自身の行で同じ実験のより細かい版を実行した。
 *    hunk 全体での2回目の実行は、同じ代価でより粗い答えを買うだけで、予算は何もカバーしていない場所に使う方がよい。
 *  - **差分が隣接テストにも触れているファイルを先にする**（ミュータントと同様）: PR が「新しいテストが新しいコードを
 *    カバーする」と主張している場所こそ、生存者が最も多くを語る。
 *
 * 上限に入らない候補は数え、黙って落とさない。上限で切られた `survived: 0` が「すべての変更がカバーされている」と
 * 読めるのは、ミュータントの上限が既に防いでいるのと同じ偽りの安心だ。
 */
export function selectHunkProbes(
  files: Array<{
    file: string;
    diff: string;
    hasNewTests: boolean;
    mutantLines: number[];
  }>,
  cap: number = MAX_HUNK_PROBES,
): { selected: HunkCandidate[]; skippedForCap: number } {
  const preferred: HunkCandidate[] = [];
  const rest: HunkCandidate[] = [];
  for (const f of files) {
    // A deleted file's hunks are all removals; `runOneHunkProbe` reads the
    // file first and returns `inconclusive` every time. Spending cap slots on
    // guaranteed inconclusives wastes the budget on a delete-heavy diff.
    // An added file's reverse-apply deletes the whole file — the same waste
    // when a probe imports it, and a file-level statement wearing a hunk-level
    // message when nothing does.
    // 削除されたファイルの hunk はすべて削除行で、`runOneHunkProbe` は最初にファイルを読むので毎回 inconclusive を
    // 返す。確実に inconclusive になるものに上限の枠を使うと、削除の多い差分で予算を無駄にする。
    // 追加されたファイルの逆適用はファイル全体を削除する。プローブがそれを import していれば同じ無駄であり、
    // していなければ hunk 単位のメッセージを装ったファイル単位の主張になる。
    if (f.diff.includes('\n+++ /dev/null')) continue;
    if (f.diff.includes('\n--- /dev/null')) continue;
    const hunks = splitDiffIntoHunks(f.diff);
    hunks.forEach((h, index) => {
      // Range from the header's new-side start, not `startLine`: that anchor
      // sits at the first ADDED line, past leading context, so adding the hunk's
      // full new-side length to it overshoots the hunk's end by the context-line
      // count and silently skips a mutant in a closely following hunk.
      // 範囲は `startLine` ではなくヘッダーの新側の開始から取る: `startLine` は先頭の文脈行を越えた最初の「追加」行に
      // あるので、そこに hunk の新側の全長を足すと文脈行の数だけ hunk の終わりを越え、直後の hunk にあるミュータントを
      // 黙って飛ばしてしまう。
      const hunkStart = Number(
        /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(h.header)?.[1] ?? '0',
      );
      const end = hunkStart + newSideLength(h.header);
      if (f.mutantLines.some((n) => n >= hunkStart && n < end)) return;
      (f.hasNewTests ? preferred : rest).push({
        file: f.file,
        index,
        header: h.header,
        startLine: h.startLine,
        patch: h.patch,
      });
    });
  }
  const eligible = [...preferred, ...rest];
  return {
    selected: eligible.slice(0, cap),
    skippedForCap: Math.max(0, eligible.length - cap),
  };
}

/** New-side line count from an `@@ -a,b +c,d @@` header (`d` defaults to 1). （`@@ -a,b +c,d @@` ヘッダーから新側の行数 d を得る。d が省略されたら 1） */
function newSideLength(header: string): number {
  const m = /^@@ -\d+(?:,\d+)? \+\d+(?:,(\d+))? @@/.exec(header);
  return m ? Number(m[1] ?? '1') : 1;
}

/**
 * Whether a probe target resolves OUT of the tree through a symlink — at the
 * LEAF or at any ANCESTOR. A PR can commit a test or source file as mode
 * 120000 naming anywhere a relative path reaches — including the shared
 * review worktree, whose sibling path is predictable — and the probe writes
 * below would follow the link and land there. Checking the leaf alone is not
 * enough: `lstat` resolves every intermediate component, so once a directory
 * in a REUSED probe tree has been relinked by code that ran in it, a leaf
 * check reports the outside file as ordinary and every later write follows
 * the link — the same escape class `safeRmWithin` walks ancestors for on the
 * delete side. Any symlink on the path is refused as inconclusive (or a
 * control that never ran) rather than written through; a component missing on
 * disk escapes nothing — the read or write fails on its own.
 *
 * 日本語
 * プローブ対象が、末端（LEAF）またはいずれかの祖先（ANCESTOR）のシンボリックリンクを通じてツリーの「外」に
 * 解決されるか。PR はテストやソースのファイルを、相対パスで届く任意の場所（兄弟パスが予測可能な共有レビュー
 * worktree を含む）を指すモード 120000 としてコミットでき、下のプローブ書き込みはリンクをたどってそこに着地する。
 * 末端だけの確認では足りない: `lstat` は途中のすべての要素を解決するので、再利用されるプローブツリー内の
 * ディレクトリが、そこで動いたコードによってリンクに張り替えられると、末端の確認は外部ファイルを普通のファイルと
 * 報告し、以降の書き込みはすべてリンクをたどる。削除側で `safeRmWithin` が祖先をたどるのと同じ脱出の類型だ。
 * パス上のシンボリックリンクは、書き込みを通さず inconclusive（または実行されなかった対照）として拒否する。
 * ディスク上に無い要素は何も脱出させない（読み書きがそれ自体で失敗する）。
 * 【補足】戻り値 true＝危険（書き込み禁止）。ツリーのルート自体が無い/リンクの場合も true。
 */
function probeTargetEscapes(probeTree: string, file: string): boolean {
  // The separator set is platform-dependent: on POSIX a backslash is an
  // ordinary NAME character, so splitting on it turns `x\\y.test.ts` into two
  // phantom components, the first `lstat` dies ENOENT, and the catch below
  // reports "no escape" for a leaf nobody ever looked at.
  // 区切り文字の集合はプラットフォーム依存: POSIX ではバックスラッシュは名前の普通の文字なので、それで分割すると
  // `x\\y.test.ts` が2つの幻の要素になり、最初の `lstat` が ENOENT で失敗して、下の catch が誰も見ていない末端に
  // ついて「脱出なし」と報告してしまう。
  const separators = process.platform === 'win32' ? /[/\\]+/ : /\/+/;
  const parts = file.split(separators).filter((part) => part && part !== '.');
  // The ROOT first: replacing the probe tree itself with a symlink defeats
  // every per-component check at once, because the kernel resolves the prefix
  // and each component below it lstats as an ordinary entry.
  // ルートを最初に確認する: プローブツリー自体をシンボリックリンクに置き換えると、カーネルが接頭部分を解決し、
  // その下の各要素は lstat で普通のエントリに見えるので、要素ごとのチェックが一度にすべて無効になる。
  let cur = probeTree;
  try {
    if (lstatSync(cur).isSymbolicLink()) return true;
  } catch {
    return true; // No tree to write into is not a tree to trust. （書き込み先のツリーが無いなら信頼できるツリーではない）
  }
  for (const part of parts) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

/**
 * Neutralise ONE hunk in the probe tree, run the affected tests, restore.
 *
 * Reverse-applying the hunk's own patch is what makes this attributable: `git
 * checkout base -- <file>` would revert the whole file and the verdict would
 * belong to no particular change, which is precisely the all-or-nothing limit
 * of the revert probe. `git` does the line-offset arithmetic, so a hunk later in
 * the file is neutralised at the right place without this code tracking offsets.
 *
 * The asymmetry the mutants established holds here too, and for the same
 * reason: a patch that will not apply, or a tree that will not compile without
 * the hunk, is `inconclusive` — NEVER `killed`. A compile error says nothing
 * about whether a test would have caught a behavioural regression, and scoring
 * it as "a test caught it" is exactly the false assurance this command exists
 * to remove.
 *
 * 日本語
 * プローブツリーで hunk を「1つ」無効化し、影響するテストを実行し、元に戻す。
 *
 * hunk 自身のパッチを逆適用することで帰属が可能になる: `git checkout base -- <file>` ではファイル全体が戻り、
 * 判定は特定の変更に属さなくなる。それはまさに revert プローブの全か無かの限界だ。行オフセットの計算は `git` が
 * 行うので、ファイルの後方にある hunk も、このコードがオフセットを追跡せずに正しい場所で無効化される。
 *
 * ミュータントが確立した非対称性はここでも同じ理由で成り立つ: 適用できないパッチや、その hunk なしではコンパイル
 * できないツリーは `inconclusive` であり、決して `killed` ではない。コンパイルエラーはテストが振る舞いの退行を
 * 捕まえたかどうかについて何も語らず、それを「テストが捕まえた」と採点するのは、このコマンドが取り除くべき
 * 偽りの安心そのものだ。
 * 【補足】処理手順: (1) 対象がリンク経由でないか確認 → (2) restoreProbeTreeTracked() でツリーをコミット状態に戻す
 * → (3) 元の内容を読む → (4) フィルター検査 → (5) `git apply --reverse` で hunk を逆適用 → (6) runProbeSuite()
 * → (7) finally で元の内容を書き戻す（途中でリンクに張り替えられていたら書き戻さず例外を投げてフェーズを止める）。
 */
export function runOneHunkProbe(
  probeTree: string,
  hunk: HunkCandidate,
  probes: string[],
  deadlineAt?: number,
  now: () => number = Date.now,
  dependencyRoot: string = probeTree,
  trustContext?: ReviewTrustInput,
  onTeardown?: (status: ReviewTeardownStatus) => void,
  vmSession?: MicrovmProbeSession,
): HunkResult {
  const { patch: _patch, ...meta } = hunk;
  const abs = join(probeTree, hunk.file);
  if (probeTargetEscapes(probeTree, hunk.file)) {
    return {
      ...meta,
      verdict: 'inconclusive',
      detail:
        'the probe target resolves through a symlink — the reverse patch and the restore would follow it out of the probe tree, so nothing was neutralised',
    };
  }
  const stale = restoreProbeTreeTracked(probeTree);
  if (stale !== null) {
    return {
      ...meta,
      verdict: 'inconclusive',
      detail: `the probe tree could not be put back to the commit before this run, so an earlier run's writes may still be standing: ${stale}`,
    };
  }
  let original: string;
  try {
    original = readFileSync(abs, 'utf8');
  } catch (e) {
    return {
      ...meta,
      verdict: 'inconclusive',
      detail: `the probe tree does not hold ${hunk.file}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  // Re-check at the write itself: the guard above and the apply below are a
  // check-then-use pair, and the threat this guard exists for has a shell
  // inside these trees and picks its moment.
  // 書き込みの直前に再確認する: 上のガードと下の apply は「確認してから使う」組（TOCTOU になり得る）であり、
  // このガードが想定する脅威はこれらのツリー内でシェルを持ち、タイミングを選べる。
  if (probeTargetEscapes(probeTree, hunk.file)) {
    return {
      ...meta,
      verdict: 'inconclusive',
      detail:
        'the probe target was relinked through a symlink before the reverse patch applied — nothing was neutralised',
    };
  }
  // Screened, and not by the restore's screen: `git apply --reverse` rewrites
  // the working tree and executes BOTH sides of a content filter — the clean
  // and the smudge, where a pathspec checkout fires only the smudge. The
  // restore screened this tree three git spawns and several filesystem reads
  // ago, which is a window a detached planter can land in — the capability the
  // revert phase's own comment credits — and a plant that lands there is live
  // here, once per hunk candidate, on the reviewer's host. Repo-local scope,
  // for the git-lfs reason the restore's screen states.
  // 検査するが、復元の検査では済ませない: `git apply --reverse` は作業ツリーを書き換え、コンテンツフィルターの
  // 「両側」（clean と smudge）を実行する。pathspec チェックアウトが発火するのは smudge だけだ。復元はこのツリーを
  // 3回の git 起動といくつかのファイル読み取りの前に検査しており、それは切り離されたプロセスが仕込みを差し込める
  // 時間窓（revert フェーズ自身のコメントが認める能力）で、そこに差し込まれた仕込みはここで、hunk 候補ごとに1回、
  // レビュアーのホスト上で実行され得る。範囲はリポジトリローカル（git-lfs の理由は復元の検査に記載）。
  const applyFilters = checkoutFilterCommands(probeTree);
  if (applyFilters.length > 0) {
    return {
      ...meta,
      verdict: 'inconclusive',
      detail: filterScreenRefusal(
        applyFilters,
        'this reverse-apply would EXECUTE them',
      ),
    };
  }
  const applied = spawnSync('git', ['apply', '--reverse', '-'], {
    cwd: probeTree,
    input: hunk.patch,
    encoding: 'utf8',
    env: sanitizedGitEnv(),
  });
  if (applied.error || applied.status !== 0) {
    // Nothing was changed (git applies a patch atomically), so there is nothing
    // to restore — and nothing was learned.
    // 何も変更されていない（git はパッチを原子的に適用する）ので戻すものはなく、分かったことも何もない。
    return {
      ...meta,
      verdict: 'inconclusive',
      detail: `the hunk could not be reverse-applied, so nothing was neutralised: ${(applied.stderr ?? applied.error?.message ?? '').toString().trim()}`,
    };
  }
  // Re-validation of the restore write must be able to STOP the phase — a
  // throw from inside the finally itself is not safe — so the attempt reports
  // what its finally saw, and the refusal lands after it.
  // 復元書き込みの再検証はフェーズを「止め」られなければならないが、finally の中から throw するのは安全ではない。
  // そこで attempt は finally で見たことを報告し、拒否はその後で行う。
  let relinkedMidRun = false;
  const attempt = (): HunkResult => {
    try {
      const { perFile } = runProbeSuite(
        probeTree,
        probes,
        deadlineAt,
        now,
        dependencyRoot,
        trustContext,
        onTeardown,
        vmSession,
      );
      const verdict = classifyMutantRun(perFile);
      const detail =
        verdict === 'killed'
          ? 'the suite went red with this hunk reverted — a test covers this change'
          : verdict === 'survived'
            ? 'every affected test still PASSED with this hunk reverted — no test in this diff fails when the change is undone'
            : 'the tree with this hunk reverted produced no clean verdict (likely a compile or import error) — not evidence either way';
      return { ...meta, verdict, detail };
    } finally {
      // Re-validate immediately before the restore WRITE: the suite the
      // reverse patch just ran on is the PR's own test code, and it can
      // relink the target while the run is in flight. A restore through the
      // link is the same escape as a mutation through it — refuse it, and
      // let the throw below stop the phase: a tree this code can no longer
      // restore is a tree no later probe may trust.
      // 復元の「書き込み」の直前に再検証する: 逆パッチを当てたツリーで今動いたスイートは PR 自身のテストコードであり、
      // 実行中に対象をリンクに張り替えられる。リンク経由の復元は、リンク経由の変異と同じ脱出だ。それを拒否し、
      // 下の throw でフェーズを止める。このコードがもう復元できないツリーは、後のどのプローブも信頼してはならない。
      if (probeTargetEscapes(probeTree, hunk.file)) {
        relinkedMidRun = true;
      } else {
        // Restore by content, not by re-applying the patch forward: a forward
        // apply can fail on its own and would leave the tree neutralised for
        // every later probe, turning one bad restore into a run of false
        // survivors. Writing the saved bytes back also recreates a file the
        // reverse patch deleted — and the parent directory first:
        // reverse-applying a `new file` hunk removes the directories it
        // emptied, and a restore that throws ENOENT here loses the verdict
        // AND marks every remaining hunk inconclusive.
        // パッチを順方向に再適用するのではなく内容で戻す: 順方向の適用はそれ自体で失敗し得て、以降のすべての
        // プローブでツリーを無効化されたままにし、1回の復元失敗を偽の生存者の連続に変えてしまう。保存したバイト列を
        // 書き戻せば、逆パッチが削除したファイルも作り直せる。親ディレクトリを先に作るのは、`new file` の hunk を
        // 逆適用すると空になったディレクトリが削除され、ここで ENOENT を投げる復元は判定を失ううえ残りの hunk を
        // すべて inconclusive にしてしまうから。
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, original, 'utf8');
      }
    }
  };
  const result = attempt();
  if (relinkedMidRun) {
    throw new Error(
      `refusing to restore ${hunk.file} through a symlink — the probe tree was relinked mid-run`,
    );
  }
  return result;
}

/**
 * The positive control: append one always-failing test to a GREEN probe file,
 * run that file, restore. Red = the harness demonstrably executes assertions
 * (true), green = it does not (false). Restore is by content in finally, the
 * same discipline as every other probe edit in this file.
 *
 * `null` is the THIRD outcome, and it is not the same as `false`: the control
 * never ran, so nothing was demonstrated either way. Returning `false` there
 * would state as fact that an injected test stayed green when none was ever
 * injected — the fabricated verdict this file's budget path already refuses
 * ("never a fabricated true or false"), and it would additionally discard the
 * whole mutant/hunk window over an I/O error.
 *
 * KNOWN BOUND: it validates ONE file, not the collection. The injection goes
 * into `greenProbes[0]`, so a collector that silently drops a DIFFERENT probe
 * file still passes the control while that file's survivors stand. The
 * per-file baseline gate bounds the residual window — a file that collected
 * nothing is never scored green to begin with — so what is left is a collector
 * that runs one file and skips another. Named because a `true` here is read as
 * covering the whole run.
 *
 * 日本語
 * 陽性対照（positive control）: 「緑」のプローブファイルに必ず失敗するテストを1つ追記し、そのファイルを実行し、
 * 元に戻す。赤＝ハーネスが確かにアサーションを実行している（true）、緑＝実行していない（false）。復元は finally で
 * 内容によって行い、このファイルの他のすべてのプローブ編集と同じ規律に従う。
 *
 * `null` は「第3の」結果で、`false` とは違う: 対照が実行されなかったので、どちらとも示されていない。そこで `false` を
 * 返すと、何も注入されていないのに「注入したテストが緑のままだった」と事実として述べることになる。このファイルの
 * 予算経路が既に拒否している捏造された判定（「決して捏造された true や false にしない」）であり、さらに I/O エラー
 * 1つでミュータント/hunk の時間窓全体を捨てることにもなる。
 *
 * 既知の限界: 検証するのはコレクション全体ではなく「1つの」ファイル。注入先は `greenProbes[0]` なので、「別の」
 * プローブファイルを黙って落とすコレクターでも対照には合格し、そのファイルの生存者はそのまま残る。ファイルごとの
 * ベースラインゲートが残りの隙間を限定する（何も収集しなかったファイルはそもそも緑と採点されない）ので、残るのは
 * 1つのファイルを実行し別のファイルを飛ばすコレクターだけ。ここでの `true` は実行全体をカバーすると読まれがちなので
 * 明記しておく。
 */
export function runControlMutant(
  probeTree: string,
  probeFile: string,
  deadlineAt?: number,
  now: () => number = Date.now,
  dependencyRoot: string = probeTree,
  trustContext?: ReviewTrustInput,
  onTeardown?: (status: ReviewTeardownStatus) => void,
  vmSession?: MicrovmProbeSession,
): boolean | null {
  const abs = join(probeTree, probeFile);
  // A probe file reached through a symlink — at the leaf or an ancestor —
  // would take the injection OUT of the probe tree: into the shared review
  // worktree for a link aimed at the predictable sibling path. The control
  // never ran, which is `null`, not a verdict.
  // 末端か祖先のシンボリックリンクを通じて届くプローブファイルは、注入をプローブツリーの「外」へ持ち出す
  // （予測可能な兄弟パスを指すリンクなら共有レビュー worktree へ）。対照は実行されず、それは判定ではなく `null`。
  if (probeTargetEscapes(probeTree, probeFile)) return null;
  // A control run on a tree an earlier run wrote into demonstrates that
  // tree's behaviour, not the suite's — and this is the run every survivor
  // verdict is conditioned on.
  // 以前の実行が書き込んだツリーでの対照実行は、スイートではなくそのツリーの振る舞いを示すにすぎない。しかもこれは
  // すべての生存者判定の前提となる実行だ。
  if (restoreProbeTreeTracked(probeTree) !== null) return null;
  let original: string;
  try {
    original = readFileSync(abs, 'utf8');
  } catch {
    return null; // cannot even read the probe file — nothing was demonstrated （プローブファイルすら読めない。何も示されていない）
  }
  let relinkedMidRun = false;
  const attempt = (): boolean | null => {
    try {
      // Same pre-write re-check as the mutant and hunk paths: the entry guard
      // is several calls back, and the injection is what would follow a link
      // out of the tree.
      // ミュータントや hunk の経路と同じ書き込み前の再確認: 入口のガードは何回も前の呼び出しで、リンクをたどって
      // ツリーの外へ出てしまうのはこの注入だ。
      // 【補足】注入するのは `expect(1).toBe(2)` で必ず失敗するテスト。名前の衝突を避けるため別名で import する。
      if (probeTargetEscapes(probeTree, probeFile)) return null;
      writeFileSync(
        abs,
        `${original}\n;import { it as __qcIt, expect as __qcExpect } from 'vitest';\n__qcIt('QWEN-REVIEW-POSITIVE-CONTROL', () => {\n  __qcExpect(1).toBe(2);\n});\n`,
        'utf8',
      );
      const { perFile } = runProbeSuite(
        probeTree,
        [probeFile],
        deadlineAt,
        now,
        dependencyRoot,
        trustContext,
        onTeardown,
        vmSession,
      );
      // `gated` is the runner's "went red" verdict; anything else — still
      // green, collected nothing, crashed — means the control did NOT
      // demonstrate a working kill path.
      // `gated` はランナーの「赤になった」判定。それ以外（まだ緑、何も収集しなかった、クラッシュ）はいずれも、
      // 対照が機能する kill 経路を示さなかったことを意味する。
      return perFile.some((r) => r.verdict === 'gated');
    } finally {
      // Same re-validation as every other restore write: the run just
      // executed the PR's own test code, which can relink the target
      // mid-run. Refuse the write; the throw below stops the phase.
      // 他のすべての復元書き込みと同じ再検証: 今の実行は PR 自身のテストコードを実行しており、それは実行中に対象を
      // リンクへ張り替えられる。書き込みを拒否し、下の throw でフェーズを止める。
      if (probeTargetEscapes(probeTree, probeFile)) {
        relinkedMidRun = true;
      } else {
        writeFileSync(abs, original, 'utf8');
      }
    }
  };
  const demonstrated = attempt();
  if (relinkedMidRun) {
    throw new Error(
      `refusing to restore ${probeFile} through a symlink — the probe tree was relinked mid-run`,
    );
  }
  return demonstrated;
}

// 【補足】ミュータント1つを実行する（説明の JSDoc は splitDiffIntoHunks() の上に離れて置かれている）。
// 手順は runOneHunkProbe() と同じ形: リンク確認 → ツリー復元 → 選択した文と実ファイルの行の一致確認 →
// 行を置換（mutated あり）または削除（splice）→ 書き込み直前の再確認 → runProbeSuite() → finally で元の内容を書き戻す。
export function runOneMutant(
  probeTree: string,
  mutant: MutantCandidate,
  probes: string[],
  deadlineAt?: number,
  now: () => number = Date.now,
  dependencyRoot: string = probeTree,
  trustContext?: ReviewTrustInput,
  onTeardown?: (status: ReviewTeardownStatus) => void,
  vmSession?: MicrovmProbeSession,
): MutantResult {
  const abs = join(probeTree, mutant.file);
  if (probeTargetEscapes(probeTree, mutant.file)) {
    return {
      ...mutant,
      verdict: 'inconclusive',
      detail:
        'the probe target resolves through a symlink — the mutation and the restore would follow it out of the probe tree, so nothing was mutated',
    };
  }
  const stale = restoreProbeTreeTracked(probeTree);
  if (stale !== null) {
    return {
      ...mutant,
      verdict: 'inconclusive',
      detail: `the probe tree could not be put back to the commit before this run, so an earlier run's writes may still be standing: ${stale}`,
    };
  }
  const original = readFileSync(abs, 'utf8');
  const lines = original.split('\n');
  if ((lines[mutant.line - 1] ?? '').trim() !== mutant.statement) {
    // The tree does not hold the selected statement at that line. Never delete
    // a line that is not the one selected — a wrong-line mutant's verdict would
    // be attributed to a statement it never touched.
    // ツリーのその行に選択した文がない。選択した行以外は決して削除しない。誤った行のミュータントの判定は、
    // 一度も触れていない文に帰属されてしまう。
    return {
      ...mutant,
      verdict: 'inconclusive',
      detail:
        'the probe tree does not match the selected statement at this line — nothing was mutated',
    };
  }
  // A replacement operator edits the line; the legacy shape deletes it.
  // 置換演算子は行を編集し、従来の形は行を削除する。
  const what =
    mutant.operator === 'coalesce'
      ? 'with its `?? fallback` dropped'
      : mutant.operator === 'guard-true'
        ? 'with its guard condition replaced by `true`'
        : mutant.operator === 'term-drop'
          ? 'with its `+ CONSTANT` term dropped'
          : 'deleted';
  if (mutant.mutated !== undefined) {
    lines[mutant.line - 1] = mutant.mutated;
  } else {
    lines.splice(mutant.line - 1, 1);
  }
  let relinkedMidRun = false;
  const attempt = (): MutantResult => {
    try {
      // Re-check at the write itself. The guard at the top of this function
      // and this line are a check-then-use pair with a `readFileSync` and a
      // restore between them, and the threat it exists for has a shell inside
      // these trees and picks its moment — the hunk probe carries the same
      // re-check immediately before its own mutation op, with the same
      // reasoning, and these two writes were the ones without it.
      // 書き込みの直前に再確認する。この関数冒頭のガードとこの行は、間に `readFileSync` と復元を挟む「確認してから
      // 使う」組であり、想定する脅威はこれらのツリー内でシェルを持ちタイミングを選べる。hunk プローブは同じ理由で
      // 自身の変異操作の直前に同じ再確認を持っており、これが無かったのはこの2つの書き込みだった。
      if (probeTargetEscapes(probeTree, mutant.file)) {
        return {
          ...mutant,
          verdict: 'inconclusive',
          detail:
            'the probe target was relinked through a symlink before the mutation was written — nothing was mutated',
        };
      }
      writeFileSync(abs, lines.join('\n'), 'utf8');
      const { perFile } = runProbeSuite(
        probeTree,
        probes,
        deadlineAt,
        now,
        dependencyRoot,
        trustContext,
        onTeardown,
        vmSession,
      );
      const verdict = classifyMutantRun(perFile);
      const detail =
        verdict === 'killed'
          ? `the suite went red with this statement ${what} — a test catches it`
          : verdict === 'survived'
            ? `every affected test still PASSED with this statement ${what} — no test fails ${
                mutant.mutated === undefined
                  ? 'when it is removed'
                  : 'when it changes'
              }`
            : 'the mutated tree produced no clean verdict (likely a compile or import error) — not evidence either way';
      return { ...mutant, verdict, detail };
    } finally {
      // Same re-validation as every other restore write: the suite just ran
      // the PR's own test code, which can relink the target mid-run. Refuse
      // the write; the throw below stops the phase.
      // 他のすべての復元書き込みと同じ再検証: スイートは PR 自身のテストコードを実行したばかりで、それは実行中に
      // 対象をリンクへ張り替えられる。書き込みを拒否し、下の throw でフェーズを止める。
      if (probeTargetEscapes(probeTree, mutant.file)) {
        relinkedMidRun = true;
      } else {
        writeFileSync(abs, original, 'utf8');
      }
    }
  };
  const result = attempt();
  if (relinkedMidRun) {
    throw new Error(
      `refusing to restore ${mutant.file} through a symlink — the probe tree was relinked mid-run`,
    );
  }
  return result;
}

/**
 * The per-file inputs `selectHunkProbes` needs, read from the COMMITTED head.
 *
 * Same discipline as mutant selection: the diff comes from `base..HEAD` and so
 * describes exactly the tree the probe worktree checks out, never whatever
 * uncommitted state the shared worktree happens to hold. Default context (three
 * lines) rather than `--unified=0`, because these patches are handed to
 * `git apply`, which needs context to place a hunk.
 *
 * Per-file failures are swallowed to an empty diff: a blob that will not read
 * says nothing about any test, and it must not take down the probing of the
 * other files.
 *
 * 日本語
 * `selectHunkProbes` が必要とするファイルごとの入力を、「コミット済み」の HEAD から読む。
 *
 * ミュータント選択と同じ規律: 差分は `base..HEAD` から取るので、プローブ worktree がチェックアウトするツリーを
 * 正確に記述し、共有 worktree にたまたまある未コミットの状態は決して反映しない。`--unified=0` ではなく既定の
 * 文脈（3行）にするのは、これらのパッチが `git apply` に渡され、hunk を配置するのに文脈が必要だから。
 *
 * ファイルごとの失敗は空の差分として飲み込む: 読めない blob はどのテストについても何も語らず、他のファイルの
 * プローブを道連れにしてはならない。
 */
function hunkProbeInputs(
  worktree: string,
  base: string,
  headSha: string,
  sources: string[],
  probes: string[],
  mutants: MutantCandidate[],
): Array<{
  file: string;
  diff: string;
  hasNewTests: boolean;
  mutantLines: number[];
}> {
  return sources.map((file) => {
    let diff = '';
    try {
      diff = gitCapture(
        worktree,
        '-c',
        'core.quotePath=false',
        'diff',
        '--no-color',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--no-ext-diff',
        '--no-textconv',
        base,
        headSha,
        '--',
        file,
      );
    } catch {
      diff = '';
    }
    return {
      file,
      diff,
      hasNewTests: hasCollocatedNewTest(file, probes),
      mutantLines: mutants.filter((m) => m.file === file).map((m) => m.line),
    };
  });
}

// 【補足】test-efficacy の本体（testEfficacyCommand の handler から呼ばれる）。大まかな流れ:
// 1. fetch-pr / plan-diff のレポートとルート package.json の workspaces を読み、planTestEfficacy() で unreachable/probes/revert を決める。
// 2. revert パスがツリー外を指さないか検証する（レポート JSON は信頼できない入力）。
// 3. サンドボックス必須なのに使えない場合は、プローブツリーを作る前に拒否する。
// 4. 使い捨てのプローブ worktree を作り、シンボリックリンクのプローブを除外し、ベースライン実行 → 陽性対照 →
//    ミュータント → hunk プローブ → revert プローブの順に、予算（TOTAL_BUDGET_MS）の範囲で実行する。
// 5. プローブ worktree を破棄し、結果を JSON で out に書き出す。
// async だが中の重い処理は spawnSync による同期実行。
async function runTestEfficacy(args: TestEfficacyArgs): Promise<void> {
  const now = args.now ?? Date.now;
  const startedAt = now();
  const { report, worktree, base, out } = args;
  const plan = JSON.parse(readFileSync(report, 'utf8')) as {
    files?: FileEntry[];
  };
  const rootPkg = JSON.parse(
    readFileSync(`${worktree}/package.json`, 'utf8'),
  ) as { workspaces?: string[] };
  const globs = rootPkg.workspaces ?? [];

  const efficacyPlan = planTestEfficacy(plan.files ?? [], globs);
  const { unreachable, revert } = efficacyPlan;
  // `let` because probes committed as symlinks are dropped from it below,
  // before any vitest run collects them.
  // `let` にするのは、シンボリックリンクとしてコミットされたプローブを、vitest の実行が収集する前に下でここから
  // 取り除くため。
  let { probes } = efficacyPlan;
  // The probe set as PLANNED, kept whole: the symlink drop below narrows
  // `probes` to what will actually run, while the collocated-test hold has to
  // keep asking whether a mutant's own test EXISTS at all.
  // 「計画どおりの」プローブ集合を丸ごと保持する: 下のシンボリックリンク除外は `probes` を実際に実行するものに
  // 絞るが、隣接テストによる保留は、ミュータント自身のテストがそもそも「存在する」かを問い続ける必要がある。
  let allProbes = probes;

  // The report JSON is untrusted input, and `revert` paths become both git
  // pathspecs and `join(worktree, …)` filesystem targets we check out and
  // delete. Reject anything that is not a plain repository-relative path — an
  // absolute path, or one that normalises outside the worktree (`../`, or a
  // `a/../../b` that looks clean per-segment) — before it can point the
  // checkout/delete at a file outside the tree.
  // レポート JSON は信頼できない入力で、`revert` のパスは git の pathspec にも、チェックアウトや削除を行う
  // `join(worktree, …)` のファイルシステム上の対象にもなる。単純なリポジトリ相対パス以外（絶対パス、または正規化すると
  // worktree の外になるもの: `../` や、要素ごとには無害に見える `a/../../b`）は、チェックアウト/削除をツリー外の
  // ファイルに向ける前に拒否する。
  for (const p of revert) {
    const norm = join(worktree, p);
    const root = join(worktree, '.');
    if (isAbsolute(p) || (norm !== root && !norm.startsWith(root + sep))) {
      throw new Error(
        `refusing to run: revert path escapes the worktree: ${JSON.stringify(p)}`,
      );
    }
  }

  // `ProbeResult`, not a structural echo of it: this array is what `probed`
  // serialises, so an entry pushed here without a reason is an untagged
  // `inconclusive` in the artifact — the exact hole the union was introduced to
  // close, reopened one level up. Typed this way, neither catch below nor the
  // control-failed re-class compiles until it says which way it failed.
  // 構造的に同じ形ではなく `ProbeResult` 型にする: この配列は `probed` として直列化されるので、理由なしで push された
  // エントリは成果物中のタグなし inconclusive になる。ユニオンが塞ぐために導入された穴そのものが、1段上で再び開く。
  // この型付けなら、下のどちらの catch も control-failed への再分類も、失敗の種類を言わない限りコンパイルできない。
  const results: ProbeResult[] = [];
  let cleanupFailure: string | undefined;
  const mutantResults: MutantResult[] = [];
  let mutantsSkippedForBudget = 0;
  let mutantsSkippedForCap = 0;
  const hunkResults: HunkResult[] = [];
  let hunksSkippedForBudget = 0;
  let hunksSkippedForCap = 0;
  let hunksSkippedForBaseline = 0;
  /** Null until the positive control ran; false = dead runner, survivors lie. （陽性対照が実行されるまで null。false はランナーが死んでいる＝生存者の判定は信用できない） */
  let harnessValidated: boolean | null = null;
  // Its OWN counter, not the budget's or the baseline's: a control that came
  // back red stops the run with candidates still unprobed, and folding them
  // into `skippedForBudget` would say the window ran out when it did not. The
  // note explains why; these numbers are what a reader can count.
  // 予算やベースラインのものではない「専用の」カウンター: 対照が失敗すると候補を未プローブのまま実行を止めるが、
  // それを `skippedForBudget` に混ぜると、時間切れでないのに時間切れだと言うことになる。理由は注記が説明し、
  // これらの数は読み手が数えられるもの。
  // 【注意: 実装との差異】コメントは「対照が red で戻ると止める」と書いているが、陽性対照は注入した失敗テストで
  // red になるのが正常（harnessValidated=true）。実装でこれらのカウンターを設定して候補を飛ばすのは
  // harnessValidated === false（対照が red にならず kill 経路を示せなかった）の場合。
  let mutantsSkippedForControl = 0;
  let hunksSkippedForControl = 0;
  let mutantsSkippedForBaseline = 0;
  let mutantsNote: string | undefined;
  // Notes can stack (a derailed file AND a red baseline); never clobber one
  // disclosure with another.
  // 注記は積み重なり得る（脱線したファイルと赤いベースラインの両方など）。ある開示を別の開示で上書きしない。
  const noteMutants = (note: string) => {
    mutantsNote = mutantsNote ? `${mutantsNote}; ${note}` : note;
  };
  // A partial dependency farm lets vitest spawn but fails every probe's
  // imports, reading red for a reason that is not the tests. Disclose it rather
  // than let the report blame the suite for links that never arrived.
  // 不完全な依存関係ファームでは vitest は起動するが全プローブの import が失敗し、テスト以外の理由で赤になる。
  // 届かなかったリンクのせいでスイートを責めるレポートにせず、それを開示する。
  const noteDependencyFarm = (exposed: {
    linked: number;
    failed: number;
  }): void => {
    if (exposed.failed > 0) {
      noteMutants(
        `dependency farm incomplete: exposed ${exposed.linked}/${
          exposed.linked + exposed.failed
        } dependencies into the probe tree (${
          exposed.failed
        } failed to link) — probe results may not be evidence`,
      );
    }
  };

  // BEFORE the probe tree is even created. Every run this phase makes executes
  // the reviewed repository's suite, so under `review.sandbox: required` with no
  // container runtime the honest outcome is no efficacy evidence — not evidence
  // bought by running that suite unsandboxed. Refusing here rather than at the
  // spawn keeps the report's vocabulary intact: the phase produced nothing, and
  // says why, instead of a run of probes each blaming the runner.
  // The probe tree this phase WOULD build, named before it exists — the gate
  // has to answer before anything is created, and `probeWorktreePath` is a
  // pure path function.
  // プローブツリーを作る「前に」行う。このフェーズの各実行はレビュー対象リポジトリのスイートを実行するので、
  // `review.sandbox: required` でコンテナランタイムが無い場合の正直な結果は「efficacy の証拠なし」であり、
  // サンドボックスなしでスイートを走らせて得た証拠ではない。spawn 時ではなくここで拒否すれば、レポートの語彙が
  // 保たれる: フェーズは何も生まなかったとその理由を言い、プローブがそれぞれランナーを責める結果の列にはならない。
  // このフェーズが作る「予定の」プローブツリーを存在する前に名指しする。ゲートは何かを作る前に答えねばならず、
  // `probeWorktreePath` は純粋なパス関数だ。
  // 【補足】recordTeardown は後片付け状態を failed > partial > clean > not-applicable の優先度で集約する。
  const trustContext = trustInputFromPlan(report);
  let closeReason: string | undefined;
  const teardownState: { status: ReviewTeardownStatus } = {
    status: 'not-applicable',
  };
  const recordTeardown = (status: ReviewTeardownStatus): void => {
    if (status === 'failed') {
      teardownState.status = 'failed';
    } else if (status === 'partial' && teardownState.status !== 'failed') {
      teardownState.status = 'partial';
    } else if (
      status === 'clean' &&
      teardownState.status === 'not-applicable'
    ) {
      teardownState.status = 'clean';
    }
  };
  const initialVerdict = sandboxVerdict(
    undefined,
    undefined,
    undefined,
    trustContext,
  );
  const vmSession: MicrovmProbeSession | undefined =
    initialVerdict.kind === 'microvm'
      ? {
          sessionId: `eff-${randomBytes(6).toString('hex')}`,
          socketPath: initialVerdict.socketPath,
          sessionAllocated: false,
          installAttempted: false,
        }
      : undefined;
  const sandboxRefusal = refuseUnsandboxedPhase(
    probeWorktreePath(worktree),
    initialVerdict,
    undefined,
    undefined,
    trustContext,
  );
  if (sandboxRefusal) {
    noteMutants(
      `mutation probes did not run: ${sandboxRefusal}. Every probe executes ` +
        `the reviewed repository's own test suite, which is what the policy ` +
        `forbids unsandboxed — read the absence as unmeasured, not as covered.`,
    );
  } else if (probes.length > 0 && revert.length > 0) {
    // The probe reverts the PR's source to base and runs the tests against it —
    // in its OWN disposable worktree, checked out at the PR head and discarded
    // wholesale when the probe finishes. The shared worktree the other review
    // agents read is never mutated (so a concurrent reader can never observe a
    // half-reverted tree), and there is no in-place restore to get wrong (so the
    // restore delete that once followed a PR-controlled symlink out of the tree
    // is gone with it). See #6832.
    //
    // Isolation is also why there is no dirty-worktree guard anymore: the probe
    // tree is a fresh checkout of the committed head, so nothing the caller has
    // uncommitted in the shared tree is ever touched or discarded.
    //
    // `node_modules` resolves without a per-tree install because the probe tree
    // is nested under the repo (`.qwen/tmp/…-probe`), so Node walks up to the
    // repo-root `node_modules` — exactly how the shared review worktree already
    // runs vitest.
    //
    // 日本語
    // プローブは PR のソースを base に戻し、それに対してテストを実行する。それは「専用の」使い捨て worktree で行い、
    // PR の HEAD でチェックアウトし、プローブ終了時に丸ごと破棄する。他のレビューエージェントが読む共有 worktree は
    // 決して変更しない（並行して読む者が戻しかけのツリーを見ることはない）し、その場での復元もないので失敗しようがない
    // （かつて PR が制御するシンボリックリンクをたどってツリー外を消した復元時の削除も、一緒に無くなった）。#6832 参照。
    //
    // 分離しているので、未コミット変更のある worktree のガードももう無い: プローブツリーはコミット済み HEAD の新しい
    // チェックアウトなので、呼び出し側が共有ツリーに持つ未コミットのものは一切触れられず捨てられもしない。
    //
    // `node_modules` がツリーごとのインストールなしに解決できるのは、プローブツリーがリポジトリの下
    // （`.qwen/tmp/…-probe`）にネストしているので、Node がリポジトリルートの `node_modules` まで上へたどるから。
    // 共有レビュー worktree が既に vitest を実行しているのとまったく同じ仕組み。
    const headSha = gitOut(worktree, 'rev-parse', 'HEAD');

    // Mutant selection, from the COMMITTED head: the diff's added lines come
    // from `base..HEAD` and the contents from the head blobs, so the selection
    // describes exactly the tree the probe worktree below checks out — never
    // whatever uncommitted state the shared worktree happens to hold.
    // ミュータント選択は「コミット済み」の HEAD から行う: 差分の追加行は `base..HEAD` から、内容は HEAD の blob から
    // 取るので、選択は下のプローブ worktree がチェックアウトするツリーを正確に記述し、共有 worktree にたまたまある
    // 未コミット状態は決して反映しない。
    let candidates: MutantCandidate[] = [];
    try {
      const mutantFiles = revert.filter(
        (p) => MUTANT_SOURCE_RE.test(p) && !DECLARATION_FILE_RE.test(p),
      );
      if (mutantFiles.length > 0) {
        const added = parseAddedLines(
          gitCapture(
            worktree,
            '-c',
            'core.quotePath=false',
            'diff',
            '--unified=0',
            '--no-color',
            '--src-prefix=a/',
            '--dst-prefix=b/',
            '--no-ext-diff',
            '--no-textconv',
            base,
            headSha,
            '--',
            ...mutantFiles,
          ),
        );
        const selection = selectMutants(
          mutantFiles
            .filter((p) => (added.get(p) ?? []).length > 0)
            .map((p) => ({
              file: p,
              content: gitCapture(worktree, 'show', `${headSha}:${p}`),
              addedLines: added.get(p) ?? [],
              hasNewTests: hasCollocatedNewTest(p, probes),
            })),
        );
        candidates = selection.selected;
        mutantsSkippedForCap = selection.skippedForCap;
        if (selection.derailed.length > 0) {
          noteMutants(
            `mutant selection dropped ${selection.derailed.length} file(s) whose literal scan derailed (${selection.derailed.join(', ')}) — a regex literal holding a quote or backtick can do this; their candidates were not probed`,
          );
        }
      }
    } catch (e) {
      // Selection is bookkeeping, not evidence: a diff that will not parse or a
      // blob that will not read says nothing about any test. Disclose and move
      // on — the probes and the unreachable findings do not depend on it.
      // 選択は帳簿付けであって証拠ではない: 解析できない差分や読めない blob はどのテストについても何も語らない。
      // 開示して先へ進む。プローブと unreachable の指摘はこれに依存しない。
      noteMutants(
        `mutant selection failed: ${e instanceof Error ? e.message : String(e)} — no mutants were run`,
      );
      candidates = [];
    }

    // Hunk candidates are chosen HERE, beside the mutants, and not inside the
    // mutant branch below. Gating them on `candidates.length > 0` would run
    // per-hunk probes only on diffs that already have a safety-verb mutant —
    // exactly inverting their purpose, which is to cover the changes the
    // safety-verb filter cannot see. A diff of pure condition and return-value
    // edits has no mutants at all and is precisely the diff this reaches.
    // hunk 候補は下のミュータント分岐の中ではなく、ここでミュータントと並べて選ぶ。`candidates.length > 0` を条件に
    // すると、hunk ごとのプローブは既に安全動詞ミュータントのある差分でしか走らない。それは安全動詞フィルターが
    // 見られない変更をカバーするという目的をちょうど逆転させる。条件や戻り値の編集だけの差分にはミュータントが
    // まったく無く、まさにそういう差分にこれが届く。
    let hunkCandidates: HunkCandidate[] = [];
    try {
      const selection = selectHunkProbes(
        hunkProbeInputs(worktree, base, headSha, revert, probes, candidates),
      );
      hunkCandidates = selection.selected;
      hunksSkippedForCap = selection.skippedForCap;
    } catch {
      // Selection is bookkeeping, like the mutants': a diff that will not read
      // says nothing about any test. Probe nothing rather than guess.
      // ミュータントと同様、選択は帳簿付け: 読めない差分はどのテストについても何も語らない。推測せず何もプローブしない。
      hunkCandidates = [];
    }

    const probeTree = probeWorktreePath(worktree);
    let created = false;
    let sweep: SweepResult | undefined;
    try {
      // Screened at RUN ENTRY, before the first spawn that materialises files.
      // `worktree add` checks out `headSha` into the new tree, so it executes a
      // planted `filter.<name>.smudge` exactly as the restore does (measured:
      // the canary fires with and without the inert `-c` pair, which blanks
      // hooks and fsmonitor but cannot blank a filter whose key carries a name
      // of the planter's choosing). It runs before any PR code has, which is
      // not why it is safe: the plant it would execute was left by an EARLIER
      // review, in the common dir that `discard` and `cleanup` never wipe. That
      // is the persistence #9558 describes, and the per-site screens below
      // cannot reach back to it. Same repo-local scope, for the same git-lfs
      // reason. The throw lands in this phase's existing catch, which records
      // every probe as not-run — what it is, since nothing was isolated.
      //
      // ABOVE the stale-tree sweep, not below it. The sweep's stderr is
      // non-empty on the healthy path — `git worktree remove` aimed at a tree
      // that is not there answers "is not a working tree" — and the failure
      // detail below appends it, so a refusal sited under the sweep published
      // an unrelated cause beside the real one. This screens `worktree`, not
      // the probe tree, so nothing about it depends on the sweep having run,
      // and refusing before touching anything is the better order anyway.
      //
      // 日本語
      // ファイルを実体化する最初の spawn より前、「実行の入口」で検査する。`worktree add` は `headSha` を新しい
      // ツリーにチェックアウトするので、仕込まれた `filter.<name>.smudge` を復元とまったく同様に実行する（実測: 無害化の
      // `-c` の組の有無に関わらずカナリアが発火する。その組はフックと fsmonitor は消せても、仕込んだ側が選んだ名前を
      // キーに持つフィルターは消せない）。これは PR のコードが動く前に実行されるが、それが安全な理由にはならない:
      // 実行される仕込みは「以前の」レビューが、`discard` も `cleanup` も消さない common ディレクトリに残したものだ。
      // それが #9558 の述べる持続性で、下の箇所ごとの検査ではそこまで遡れない。範囲は同じくリポジトリローカル
      // （同じ git-lfs の理由）。throw はこのフェーズの既存の catch に落ち、すべてのプローブを not-run として記録する
      // （何も分離されなかったので実態どおり）。
      //
      // 古いツリーの掃除より「上」に置き、下には置かない。掃除の stderr は正常経路でも空ではない（存在しないツリーに
      // 向けた `git worktree remove` は「is not a working tree」と答える）。下の失敗詳細はそれを追記するので、掃除の
      // 下に置いた拒否は本当の原因の横に無関係な原因を公開していた。これは probe tree ではなく `worktree` を検査する
      // ので掃除の実行には依存せず、何かに触れる前に拒否する方がいずれにせよ良い順序だ。
      const creationFilters = checkoutFilterCommands(worktree);
      if (creationFilters.length > 0) {
        throw new Error(
          filterScreenRefusal(
            creationFilters,
            'creating the probe tree would EXECUTE them',
          ),
        );
      }
      // Clear a stale probe tree left by a crashed run — it would fail `add`.
      // Its stderr is kept to explain a subsequent `add` failure.
      // クラッシュした実行が残した古いプローブツリーを片付ける（残っていると `add` が失敗する）。
      // その stderr は、後続の `add` が失敗したときの説明用に保持する。
      sweep = discardWorktree(worktree, probeTree);
      // The first host-side git write of this phase that CHECKS FILES OUT,
      // and it resolves the repository through the REVIEW worktree's own
      // gitfile — a second rewritable pointer inside the same read-write
      // mount, written by the build/test phase that already ran the PR's code.
      // Checking out is what runs `filter.<x>.smudge`, so this is where a
      // planted pointer becomes host execution, before any gate inside the
      // restore below could fire.
      //
      // Not "the first git write": `discardWorktree` above already runs
      // `worktree remove --force` and `worktree unlock` with this same cwd.
      // Those materialise nothing, so no filter and no hook runs — but the
      // distinction is the whole reason this gate can sit here rather than
      // above them, and a maintainer adding a checkout above it on the
      // strength of a looser sentence would reopen the route.
      //
      // 日本語
      // このフェーズでファイルを「チェックアウトする」最初のホスト側 git 書き込みであり、リポジトリをレビュー worktree
      // 自身の gitfile を通じて解決する。それは同じ読み書き可能なマウント内にある2つ目の書き換え可能なポインターで、
      // 既に PR のコードを実行した build/test フェーズが書き込める。チェックアウトは `filter.<x>.smudge` を実行するので、
      // 仕込まれたポインターがホストでの実行になるのはここであり、下の復元内のどのゲートより先に起こる。
      //
      // 「最初の git 書き込み」ではない: 上の `discardWorktree` は同じ cwd で既に `worktree remove --force` と
      // `worktree unlock` を実行している。それらは何も実体化しないのでフィルターもフックも動かない。だがこの区別こそが、
      // このゲートをそれらより上ではなくここに置ける理由のすべてであり、緩い文言を根拠にメンテナーがこの上に
      // チェックアウトを追加すれば経路が再び開いてしまう。
      const untrusted = untrustedGitfile(worktree);
      if (untrusted !== null) {
        throw new Error(`refusing to create a probe tree: ${untrusted}`);
      }
      git(
        worktree,
        ...CHECKOUT_INERT,
        'worktree',
        'add',
        '--detach',
        probeTree,
        headSha,
      );
      created = true;
    } catch (e) {
      // Could not isolate — probe nothing rather than fall back to mutating the
      // shared tree. Probes are inconclusive; the unreachable findings, which
      // need no probe, still ship.
      // 分離できなかった。共有ツリーを変異させる方式にフォールバックせず、何もプローブしない。プローブは inconclusive。
      // プローブ不要の unreachable の指摘はそのまま出す。
      const detail = worktreeCreateFailureDetail(
        'probe',
        e,
        String(sweep?.stderr ?? ''),
      );
      for (const file of probes) {
        results.push({
          file,
          verdict: 'inconclusive' as const,
          reason: 'not-run' as const,
          detail,
        });
      }
      for (const c of candidates) {
        mutantResults.push({ ...c, verdict: 'inconclusive' as const, detail });
      }
      for (const { patch: _p, ...h } of hunkCandidates) {
        hunkResults.push({ ...h, verdict: 'inconclusive' as const, detail });
      }
    }

    if (created && probes.length > 0) {
      // BEFORE the baseline run: a probe committed as mode 120000 is executed
      // through the link, scoring mutants against code this tree never
      // mutated — the fabricated-verdict class this command exists to
      // prevent, reached without tripping any write guard.
      // ベースライン実行の「前」に行う: モード 120000 でコミットされたプローブはリンク経由で実行され、このツリーが
      // 一度も変異させていないコードに対してミュータントを採点してしまう。このコマンドが防ぐべき捏造された判定の類型が、
      // どの書き込みガードにも引っかからずに起こる。
      const linked = committedSymlinkProbes(probeTree, probes);
      if (linked.size > 0) {
        // The hold below asks "does this mutant's own collocated test exist,
        // and did it run green?" against the probe LIST. Reassigning `probes`
        // to the survivors answers "there is no such test" for a dropped one —
        // so the mutant it covers is scored `survived` on the strength of the
        // other probes passing, which is exactly what the hold exists to
        // refuse. The full list is kept for that lookup.
        // 下の保留は「このミュータント自身の隣接テストは存在し、緑で実行されたか？」をプローブ「一覧」に対して問う。
        // `probes` を残ったものに置き換えると、落としたものについて「そのようなテストは無い」と答えることになり、
        // それがカバーするミュータントは他のプローブの合格を根拠に `survived` と採点される。それこそ保留が拒否すべき
        // ものだ。その照会のために完全な一覧を保持する。
        allProbes = [...probes];
        const kept: string[] = [];
        for (const file of probes) {
          if (linked.has(file)) {
            results.push({
              file,
              verdict: 'inconclusive' as const,
              reason: 'not-run' as const,
              detail:
                'committed as a symlink (mode 120000) — vitest would collect it through the link and score mutants against code this tree never mutated, so it was dropped from the probe set',
            });
          } else {
            kept.push(file);
          }
        }
        probes = kept;
        if (probes.length === 0) {
          noteMutants(
            'mutants not run: every probe file is committed as a symlink (mode 120000), so no suite can be scored in this tree',
          );
        }
      }
    }

    if (
      created &&
      probes.length > 0 &&
      (candidates.length > 0 || hunkCandidates.length > 0)
    ) {
      // The mutation phase runs BEFORE the revert: it needs the probe tree at
      // the unmodified PR head, and the revert below rewrites that tree to
      // base. The two cannot contaminate each other — every mutated file is in
      // the revert set, so the revert's checkout/delete resets it regardless of
      // what a failed restore left behind.
      // 変異フェーズは revert の「前」に実行する: 変異フェーズは変更前の PR HEAD のプローブツリーを必要とし、下の
      // revert はそのツリーを base に書き換える。両者が互いを汚染することはない。変異させるファイルはすべて revert 対象に
      // 含まれるので、復元の失敗が何を残しても revert のチェックアウト/削除がリセットする。
      try {
        // The baseline run does two jobs. A mutant is only evidence against a
        // suite that is green WITHOUT it — against a base run that already
        // fails, every mutant would be "killed" by failures it did not cause.
        // And its measured duration is the unit the budget check prices a
        // suite run at.
        // The baseline and mutant runs share a window that ends one
        // PROBE_RUN_TIMEOUT_MS before the whole budget, reserving the
        // revert probe's full slot so the pair can never exceed the
        // 600s tool ceiling (540s budget: at most 240s here + 300s revert).
        // ベースライン実行には2つの役目がある。ミュータントは、それが無ければ緑であるスイートに対してのみ証拠になる。
        // 既に失敗する base 実行に対しては、どのミュータントも自分が起こしていない失敗で「killed」になってしまう。
        // そして、その測定時間が、予算チェックでスイート1回の実行を見積もる単位になる。
        // ベースラインとミュータントの実行は、全体予算より PROBE_RUN_TIMEOUT_MS 手前で終わる時間窓を共有し、revert
        // プローブの枠を丸ごと確保する。こうすれば両者が 600 秒のツール上限を超えることはない（予算 540 秒: ここは最大
        // 240 秒 + revert 300 秒）。
        const mutantDeadline =
          startedAt + TOTAL_BUDGET_MS - PROBE_RUN_TIMEOUT_MS;
        // The probe tree is reused ACROSS reviews too (#6832), so the baseline
        // is not exempt: it can open on whatever the previous review's suite
        // left in it.
        // プローブツリーはレビューを「またいで」も再利用される（#6832）ので、ベースラインも例外ではない:
        // 前回のレビューのスイートが残したものの上で始まり得る。
        const staleBaseline = restoreProbeTreeTracked(probeTree);
        if (staleBaseline !== null) {
          throw new Error(
            `the probe tree could not be put back to the commit: ${staleBaseline}`,
          );
        }
        const baseline = runProbeSuite(
          probeTree,
          probes,
          mutantDeadline,
          now,
          worktree,
          trustContext,
          recordTeardown,
          vmSession,
        );
        noteDependencyFarm(baseline.exposed);
        // A mutant is only evidence against a probe file that is green WITHOUT
        // it: against a file already red the mutant is "killed" by failures it
        // did not cause, and a file that collected nothing proves nothing. Gate
        // PER FILE, not on the whole suite — one unrelated quarantined (all-skip)
        // file is `inconclusive`, not red, and must not take the whole probe down.
        // (`inert` here is the baseline's "all passed" — the same verdict the
        // revert probe reads as "still passed with the source reverted".)
        // ミュータントは、それが無ければ緑であるプローブファイルに対してのみ証拠になる: 既に赤いファイルではミュータントは
        // 自分が起こしていない失敗で「killed」になり、何も収集しなかったファイルは何も証明しない。スイート全体ではなく
        // ファイル「ごと」にゲートする。無関係な隔離済み（全スキップ）ファイル1つは赤ではなく inconclusive であり、
        // プローブ全体を止めてはならない。（ここでの `inert` はベースラインの「全合格」で、revert プローブが「ソースを
        // 戻してもまだ合格」と読むのと同じ判定。）
        const greenProbes = baseline.perFile
          .filter((r) => r.verdict === 'inert')
          .map((r) => r.file);
        if (greenProbes.length === 0) {
          mutantsSkippedForBaseline = candidates.length;
          // Their own reason, not the budget's: the mutants ran zero suites in
          // this branch, and "the mutants used the window" would be a false note.
          // 予算のではなく専用の理由で数える: この分岐ではミュータントは1回もスイートを実行しておらず、「ミュータントが
          // 時間窓を使い切った」は誤った注記になる。
          hunksSkippedForBaseline = hunkCandidates.length;
          noteMutants(
            'mutants not run: no probe file was green in the unmutated baseline (every file was red or collected nothing), so a red mutant run would prove nothing',
          );
        } else {
          const estimatedRunMs = baseline.ms + RUN_ESTIMATE_MARGIN_MS;
          // POSITIVE CONTROL, before any real mutant spends the window: inject
          // one test that must fail into a green probe file and confirm the
          // runner actually goes red. A runner that stays green while executing
          // a false assertion is not running assertions at all — and against a
          // dead runner every real mutant "survives", which is precisely the
          // false gap-report this command exists to prevent. Control green →
          // every survivor this run would report is re-classed inconclusive.
          // (A live review measured the cost of lacking this: four survivors
          // reported off a runner whose collected suite never covered them.)
          // The control pays for its run like any other experiment: without
          // this check it silently ate one budgeted slot and skippedForBudget
          // under-reported by one. No budget for the control — and equally, a
          // control that could not be set up at all — means nothing was
          // validated (null), never a fabricated true or false.
          // Nothing to pre-set here: both loops below run with
          // `harnessValidated` still null, re-check the same budget against a
          // later clock, and set their own counters. Assigning full counts
          // first was dead in every path and worse than dead in one — the hunk
          // loop pushes collocated-probe inconclusives BEFORE its budget
          // check, so its own figure excludes them and this one did not.
          //
          // 日本語
          // 陽性対照（POSITIVE CONTROL）を、実際のミュータントが時間窓を使う前に行う: 緑のプローブファイルに必ず失敗する
          // テストを1つ注入し、ランナーが本当に赤になることを確かめる。偽のアサーションを実行しても緑のままのランナーは
          // そもそもアサーションを実行していない。死んだランナーに対しては実際のミュータントがすべて「生存」し、それこそ
          // このコマンドが防ぐべき偽の隙間報告だ。対照が緑 → この実行が報告する生存者はすべて inconclusive に再分類する。
          // （これが無いことの代償は実際のレビューで測定された: 収集されたスイートが一度もカバーしていないランナーから
          // 4件の生存者が報告された。）
          // 対照も他の実験と同様に実行の代価を払う: このチェックが無かった頃は予算の枠を1つ黙って食い、
          // skippedForBudget が1少なく報告されていた。対照の予算が無い場合も、対照をそもそも準備できなかった場合も、
          // 何も検証されていない（null）のであり、決して捏造した true や false にはしない。
          // ここで事前に設定するものは無い: 下の2つのループはどちらも `harnessValidated` が null のまま実行され、後の
          // 時刻で同じ予算を再確認し、自分のカウンターを設定する。先に全数を代入するのはどの経路でも無意味で、1つの経路
          // では無意味より悪かった。hunk ループは予算チェックの「前」に隣接プローブの inconclusive を push するので、
          // 自身の数値はそれらを除くが、こちらは除いていなかった。
          if (fitsAnotherMutantRun(mutantDeadline - now(), estimatedRunMs)) {
            harnessValidated = runControlMutant(
              probeTree,
              greenProbes[0],
              mutantDeadline,
              now,
              // The dependency root, so this run re-links the farm like the
              // others. Defaulting it to the probe tree made the farm rebuild
              // a no-op here (`exposeDependencies` returns at once when the
              // two are the same) — and the control is the run that decides
              // whether ANY mutant verdict is trusted.
              // 依存関係のルートを渡し、この実行も他と同様にファームを張り直させる。既定でプローブツリーにすると、
              // ここでのファーム再構築が何もしない（両者が同じなら `exposeDependencies` は即座に戻る）。しかも対照は、
              // そもそもどのミュータントの判定を信頼するかを決める実行だ。
              worktree,
              trustContext,
              recordTeardown,
              vmSession,
            );
            if (harnessValidated === null) {
              // THREE causes share this `null` and the note must not name one:
              // the probe target was relinked out of the tree, the restore
              // refused — a content filter is now among its reasons, which is
              // this file's own screen — or the probe file could not be read.
              // Naming the last, as this did, tells an operator the file is
              // missing when the real answer may be that their repository
              // defines a filter; the per-probe records below carry the actual
              // reason, so this one only has to not contradict them. No test
              // was injected and no run happened either way, which is not a
              // verdict about the runner — fall through and let the mutants
              // spend the window as usual.
              // この `null` には「3つ」の原因があり、注記はどれか1つを名指ししてはならない: プローブ対象がツリーの外へ
              // リンクされた、復元が拒否した（その理由にはこのファイル自身の検査であるコンテンツフィルターも含まれる）、
              // またはプローブファイルが読めなかった。以前のように最後の1つを名指しすると、本当の答えはリポジトリが
              // フィルターを定義していることかもしれないのに、運用者に「ファイルが無い」と伝えてしまう。下のプローブごとの
              // 記録が実際の理由を持つので、ここはそれと矛盾しないことだけが求められる。いずれにせよテストは注入されず
              // 実行もされておらず、それはランナーについての判定ではない。そのまま進み、ミュータントに通常どおり時間窓を使わせる。
              noteMutants(
                `the positive control could not be set up (the probe target was relinked, the probe tree could not be restored, or ${greenProbes[0]} could not be read in it), so the harness was NOT validated this run — read every survivor below as unconfirmed by a control`,
              );
            }
          }
          if (harnessValidated === false) {
            // Three causes share this shape — a runner that executes nothing,
            // a collector that skips the injected test, a reporter that drops
            // failures — and none of them can kill, so spending the rest of
            // the window would only manufacture survivors to re-class.
            // この形には3つの原因がある（何も実行しないランナー、注入したテストを飛ばすコレクター、失敗を落とす
            // レポーター）。どれも kill できないので、残りの時間窓を使っても再分類すべき生存者を量産するだけだ。
            mutantsSkippedForControl = candidates.length;
            hunksSkippedForControl = hunkCandidates.length;
            noteMutants(
              'positive control FAILED (the injected always-failing test did not turn the run red — a dead runner, a collector that skipped it, or a reporter that dropped the failure): nothing here can kill, every would-be survivor is reported inconclusive, and the remaining mutant/hunk window was not spent',
            );
          }
          for (const c of harnessValidated === false ? [] : candidates) {
            // The hunk loop's rule, which the mutants needed just as much.
            // A mutant runs against `greenProbes` only, so a file whose OWN
            // test was red in the unmutated baseline has that test excluded
            // from the run — and then "every affected test still passed"
            // is computed over a set that omits the one test most likely to
            // catch the deletion. Measured live on PR #8213: six hunks in
            // `bridge.ts` were correctly held at `inconclusive` because
            // `bridge.test.ts` was not green, while eight mutants in the SAME
            // file were scored `survived` and shipped as findings.
            //
            // The comment below this loop framed the asymmetry as "mutants
            // guard the killed direction, hunks guard the survived one". That
            // is true of an inconclusive RUN; it left the survived direction
            // of a mutant unguarded against an absent covering test. Checked
            // before the budget, because a candidate that cannot yield a
            // verdict should not spend a suite run to say so.
            //
            // 日本語
            // hunk ループの規則で、ミュータントにも同じくらい必要だった。ミュータントは `greenProbes` だけに対して実行される
            // ので、変異前ベースラインで「自身の」テストが赤だったファイルでは、そのテストが実行から除外される。すると
            // 「影響するすべてのテストがまだ合格した」は、削除を最も捕まえそうな1つのテストを除いた集合で計算される。
            // PR #8213 で実測: `bridge.test.ts` が緑でなかったため `bridge.ts` の6つの hunk は正しく inconclusive で保留
            // されたが、「同じ」ファイルの8つのミュータントは `survived` と採点され、指摘として出荷された。
            //
            // このループの下のコメントは、この非対称性を「ミュータントは killed の方向を守り、hunk は survived の方向を
            // 守る」と説明していた。それは inconclusive な「実行」については正しいが、カバーするテストが無い場合の
            // ミュータントの survived の方向は無防備だった。予算より前に確認するのは、判定を出せない候補が、そう言うために
            // スイート1回分を使うべきではないから。
            const heldDetail = heldForRedCollocatedTest(
              'mutant',
              c.file,
              allProbes,
              greenProbes,
              baseline.perFile,
            );
            if (heldDetail) {
              mutantResults.push({
                ...c,
                verdict: 'inconclusive' as const,
                detail: heldDetail,
              });
              continue;
            }
            const remaining = mutantDeadline - now();
            if (!fitsAnotherMutantRun(remaining, estimatedRunMs)) {
              mutantsSkippedForBudget =
                candidates.length - mutantResults.length;
              break;
            }
            mutantResults.push(
              runOneMutant(
                probeTree,
                c,
                greenProbes,
                mutantDeadline,
                now,
                worktree,
                trustContext,
                recordTeardown,
                vmSession,
              ),
            );
          }

          // Per-hunk probes run LAST and out of the same window, on whatever
          // the mutants left. That ordering is the priority statement: a
          // safety-verb mutant is the higher-precision experiment, so it gets
          // the budget first, and a hunk probe is what the leftovers buy. It
          // also means a diff whose mutants consumed the window reports zero
          // hunk probes with `skippedForBudget` set — never a silent zero.
          // hunk ごとのプローブは「最後に」、同じ時間窓から、ミュータントが残した分で実行する。この順序が優先度の表明だ:
          // 安全動詞ミュータントの方が精度の高い実験なので先に予算を得て、hunk プローブは残りで買うもの。これにより、
          // ミュータントが時間窓を使い切った差分は `skippedForBudget` を設定したうえで hunk プローブ0件と報告し、
          // 黙って0件にはならない。
          for (const h of harnessValidated === false ? [] : hunkCandidates) {
            // A hunk whose OWN collocated test the baseline dropped (red, or the
            // case this exists for: a probe-tree import error that collected
            // nothing) cannot be scored `survived`: the other probes passing
            // shows only that THEY do not cover it, not that nothing does, since
            // the one test that would catch it never ran. The mutants hold
            // BOTH halves of this now: an inconclusive run is never `killed`,
            // and — since the loop above gained the same collocated check —
            // an absent covering test is never `survived` there either. The
            // two halves are separate guards; having one was read as having
            // the rule, and eight mutant survivors shipped through the gap.
            // 「自身の」隣接テストをベースラインが落とした hunk（赤、またはこのチェックが想定する、プローブツリーの import
            // エラーで何も収集しなかった場合）は `survived` と採点できない: 他のプローブの合格は「それらが」カバーしない
            // ことを示すだけで、何もカバーしないことは示さない。捕まえるはずの1つのテストが実行されていないからだ。
            // ミュータントは今やこの両半分を持つ: inconclusive な実行は決して killed にならず、上のループが同じ隣接チェックを
            // 得たので、カバーするテストが無い場合もそこで survived にならない。2つの半分は別々のガードで、片方があることを
            // 規則があると読み違え、8件のミュータント生存者が隙間から出荷された。
            const heldDetail = heldForRedCollocatedTest(
              'hunk',
              h.file,
              allProbes,
              greenProbes,
              baseline.perFile,
            );
            if (heldDetail) {
              const { patch: _patch, ...meta } = h;
              hunkResults.push({
                ...meta,
                verdict: 'inconclusive' as const,
                detail: heldDetail,
              });
              continue;
            }
            const remaining = mutantDeadline - now();
            if (!fitsAnotherMutantRun(remaining, estimatedRunMs)) {
              hunksSkippedForBudget =
                hunkCandidates.length - hunkResults.length;
              break;
            }
            hunkResults.push(
              runOneHunkProbe(
                probeTree,
                h,
                greenProbes,
                mutantDeadline,
                now,
                worktree,
                trustContext,
                recordTeardown,
                vmSession,
              ),
            );
          }
        }
      } catch (e) {
        // The baseline, a mutant run, or a restore failed. Not evidence about
        // any statement — mark whatever never got a verdict and keep going, so
        // the revert probe below still runs.
        // ベースライン、ミュータント実行、または復元が失敗した。どの文についての証拠でもない。判定を得られなかったものに
        // 印を付けて続行し、下の revert プローブは引き続き実行されるようにする。
        const detail = `mutation probe could not run: ${e instanceof Error ? e.message : String(e)}`;
        for (const c of candidates.slice(mutantResults.length)) {
          mutantResults.push({
            ...c,
            verdict: 'inconclusive' as const,
            detail,
          });
        }
        for (const { patch: _p, ...h } of hunkCandidates.slice(
          hunkResults.length,
        )) {
          hunkResults.push({ ...h, verdict: 'inconclusive' as const, detail });
        }
      }
    }

    // `probes.length > 0` for the same reason as the mutation gate above: a
    // `runProbeSuite` with no files runs vitest with no filter, which collects
    // whatever the repo holds — minutes of unrelated suite, scored as this
    // probe's evidence.
    // 上の変異ゲートと同じ理由で `probes.length > 0` を条件にする: ファイル指定の無い `runProbeSuite` はフィルター無しで
    // vitest を実行し、リポジトリにあるものを何でも収集する。無関係なスイートを数分かけて実行し、このプローブの証拠として
    // 採点してしまう。
    // 【補足】ここからが revert プローブ: PR が変更したファイルを base から checkout し、追加したファイルを削除した
    // 状態でプローブを実行し、classifyProbeRun() のファイルごとの判定（gated/inert/inconclusive）を results に積む。
    if (created && probes.length > 0) {
      try {
        // The tree must still BE the tree. The mutation phase above can end by
        // detecting that the probe tree was relinked mid-run — and this phase
        // then ran `git checkout base -- …` and `safeRmWithin` with a cwd that
        // resolves through the link into the shared review worktree, which is
        // the one thing this whole command exists to keep untouched. Detection
        // that is followed by the damage it detected is not detection.
        // ツリーがまだツリー自身でなければならない。上の変異フェーズは、プローブツリーが実行中にリンクへ張り替えられた
        // ことを検出して終わることがある。以前はその後このフェーズが、リンクを通じて共有レビュー worktree に解決される
        // cwd で `git checkout base -- …` と `safeRmWithin` を実行していた。それはこのコマンド全体が手を触れずに守るべき
        // 唯一のものだ。検出した損害をそのまま起こすなら、それは検出とは言えない。
        if (probeTargetEscapes(probeTree, '.')) {
          throw new Error(
            'the probe tree no longer resolves to itself (a symlink at its ' +
              'root), so the revert would run against whatever it points at',
          );
        }
        // ...and the tree's REPOSITORY must still be its own. The check above
        // asks the same question of the directory and answers it with an
        // lstat walk, which a rewritten gitfile passes untouched: no symlink
        // is involved, the tree resolves to itself, and the `checkout` below
        // still runs through whatever repository that pointer names —
        // executing its filters on the host.
        //
        // This phase is reached PRECISELY WHEN the gates fired: a restore
        // refusal becomes `inconclusive` without throwing, and the mutation
        // phase's catch continues on purpose "so the revert probe below still
        // runs". Guarding the first two writes and not this one leaves the
        // route open exactly where the other two closed it.
        // …そしてツリーの「リポジトリ」もまだ自分自身のものでなければならない。上のチェックはディレクトリについて同じ問いを
        // lstat の走査で答えるが、書き換えられた gitfile はそれを素通りする: シンボリックリンクは関与せず、ツリーは自分自身に
        // 解決され、下の `checkout` はそのポインターが指すリポジトリを通じて実行され、ホスト上でそのフィルターを実行する。
        //
        // このフェーズに到達するのは「まさにゲートが発火したとき」だ: 復元の拒否は throw せず inconclusive になり、
        // 変異フェーズの catch は「下の revert プローブがまだ実行されるように」意図的に続行する。最初の2つの書き込みだけを
        // 守ってこれを守らないと、他の2つが閉じた場所でちょうど経路が開いたままになる。
        const untrusted = untrustedGitfile(probeTree);
        if (untrusted !== null) {
          throw new Error(`refusing to revert: ${untrusted}`);
        }
        // "Revert to base" is two operations, confined to the throwaway tree. A
        // file the PR MODIFIED is checked out from base; a file the PR ADDED did
        // not exist at base, so it is removed — through `safeRmWithin`, which
        // still refuses to delete through a PR-controlled symlink even here.
        // Removing an added file usually makes the probe fail to compile, which
        // is `inconclusive` — a non-verdict, but an honest one.
        // 「base に戻す」は使い捨てツリー内に限定した2つの操作だ。PR が「変更した」ファイルは base からチェックアウトし、
        // PR が「追加した」ファイルは base に存在しなかったので削除する。削除は `safeRmWithin` 経由で、ここでも PR が
        // 制御するシンボリックリンクを通じた削除は拒否する。追加ファイルを消すとプローブは通常コンパイルできなくなり、
        // それは inconclusive（判定なしだが正直なもの）になる。
        const modified: string[] = [];
        const added: string[] = [];
        for (const p of revert) {
          (existsAtBase(probeTree, base, p) ? modified : added).push(p);
        }
        if (modified.length > 0) {
          // Screened HERE, inside the gate and immediately before the spawn —
          // not above the classification loop, and not above this `if`. Two
          // reasons, and they pull in opposite directions. Below the loop,
          // because that loop runs one synchronous `git cat-file -e` per revert
          // path over a list the plan sizes, so a screen above it leaves a
          // window measured in seconds in which the PR's own suite — which ran
          // between the restore's screen and here, and whose phase catch
          // deliberately continues so this revert still happens — can plant the
          // filter from a detached process. Inside the gate, because a change
          // that only ADDS files runs no checkout at all, and refusing it would
          // lose the whole revert probe to a screen protecting a command that
          // never executes.
          // `checkout base -- <paths>` rewrites files, and a rewrite EXECUTES
          // `filter.<name>.smudge`. Repo-local scope, for the git-lfs reason
          // the restore's screen states. A non-empty answer is a refusal
          // whichever half it came from. The throw lands in this phase's
          // existing catch and is recorded as a probe that did not run.
          //
          // 日本語
          // ここ、つまりゲートの内側で spawn の直前に検査する。分類ループの上でも、この `if` の上でもない。理由は2つで、
          // 互いに逆方向に引っ張る。ループの下に置くのは、そのループが計画の大きさに応じた revert パス一覧に対して1パスごとに
          // 同期の `git cat-file -e` を実行するので、その上で検査すると秒単位の時間窓が残り、その間に PR 自身のスイート
          // （復元の検査とここの間に実行され、そのフェーズの catch はこの revert が起こるよう意図的に続行する）が切り離された
          // プロセスからフィルターを仕込めるから。ゲートの内側に置くのは、ファイルを「追加」するだけの変更はチェックアウトを
          // まったく実行せず、それを拒否すると、実行されないコマンドを守る検査のために revert プローブ全体を失うから。
          // `checkout base -- <paths>` はファイルを書き換え、書き換えは `filter.<name>.smudge` を「実行」する。範囲は
          // リポジトリローカル（git-lfs の理由は復元の検査に記載）。空でない答えはどちら側から来ても拒否。throw はこの
          // フェーズの既存の catch に落ち、実行されなかったプローブとして記録される。
          const revertFilters = checkoutFilterCommands(probeTree);
          if (revertFilters.length > 0) {
            throw new Error(
              filterScreenRefusal(
                revertFilters,
                "this revert's checkout would EXECUTE them",
              ),
            );
          }
          // Same neutralisation the restore's checkout runs: this revert
          // rewrites the PR-modified files, and a `post-checkout` hook or a
          // `core.fsmonitor` command planted in the never-wiped common dir
          // mid-run would otherwise fire here — a surface the filter screen
          // above does not cover, on a checkout the restore hardens and this
          // one used to leave steerable.
          // 復元のチェックアウトと同じ無害化: この revert は PR が変更したファイルを書き換え、決して消されない common
          // ディレクトリに実行中に仕込まれた `post-checkout` フックや `core.fsmonitor` コマンドは、そうしないとここで
          // 発火する。上のフィルター検査がカバーしない面で、復元では強化されていたのに、このチェックアウトでは以前は
          // 操作可能なまま残っていた。
          git(
            probeTree,
            ...CHECKOUT_INERT,
            'checkout',
            base,
            '--',
            ...modified,
          );
        }
        for (const p of added) safeRmWithin(probeTree, p);

        // The probes were screened for symlinks ONCE, from the index, before
        // the baseline — and every run since has executed the PR's own test
        // code, which can replace a probe file with a link at any point. The
        // mutation writers re-check their target immediately before they
        // write; this collection had no equivalent, so a probe relinked out of
        // the tree during an earlier run was collected THROUGH the link here
        // and its verdict scored against code the revert never touched. A
        // probe that escapes is dropped from this run rather than believed.
        // プローブはベースラインの前にインデックスから「1回だけ」シンボリックリンク検査された。それ以降のすべての実行は
        // PR 自身のテストコードを実行しており、それはいつでもプローブファイルをリンクに置き換えられる。変異の書き込み側は
        // 書き込みの直前に対象を再確認するが、この収集には同等のものが無かったので、以前の実行中にツリー外へリンクされた
        // プローブがここでリンク「経由で」収集され、revert が触れていないコードに対して判定が採点された。脱出するプローブは
        // 信じずにこの実行から外す。
        const collectable = probes.filter(
          (p) => !probeTargetEscapes(probeTree, p),
        );
        // Every probe relinked away leaves nothing to run, and `vitest run`
        // with no file argument collects the WHOLE suite — a run whose verdicts
        // belong to files this phase never selected. The `probes.length > 0`
        // gate this phase opened with was taken before the screen above could
        // empty the list. Thrown before the per-probe records below, so the
        // report carries one reason rather than the same file twice.
        // すべてのプローブがリンクで外されると実行するものが無く、ファイル引数なしの `vitest run` はスイート「全体」を
        // 収集する。その判定はこのフェーズが選んでいないファイルのものだ。このフェーズの冒頭の `probes.length > 0` の
        // ゲートは、上の検査が一覧を空にし得る前に通過したもの。下のプローブごとの記録より前に throw するので、レポートには
        // 同じファイルが2回ではなく理由が1つだけ載る。
        if (collectable.length === 0) {
          throw new Error(
            'every probe was relinked out of the probe tree after the baseline — the revert phase had nothing left it could score',
          );
        }
        for (const p of probes) {
          if (collectable.includes(p)) continue;
          results.push({
            file: p,
            verdict: 'inconclusive',
            reason: 'not-run',
            detail:
              'the probe resolves through a symlink out of the probe tree — it was relinked after the baseline, so this run could not score it',
          });
        }

        const revertRun = runProbeSuite(
          probeTree,
          collectable,
          startedAt + TOTAL_BUDGET_MS,
          now,
          worktree,
          trustContext,
          recordTeardown,
          vmSession,
        );
        noteDependencyFarm(revertRun.exposed);
        results.push(...revertRun.perFile);
      } catch (e) {
        // The probe could not be set up or run. That is not evidence about any
        // test — record it and keep going, so the report (and the unreachable
        // findings, which needed no probe at all) still reaches the caller.
        // プローブを準備または実行できなかった。それはどのテストについての証拠でもない。記録して続行し、レポート
        // （とプローブがまったく不要な unreachable の指摘）が呼び出し側に届くようにする。
        const message = e instanceof Error ? e.message : String(e);
        const detail = `probe could not run: ${message}`;
        const reason =
          e instanceof ProbeRunFailure ? e.reason : ('not-run' as const);
        results.push(
          ...probes.map((file) => ({
            file,
            verdict: 'inconclusive' as const,
            reason,
            detail,
          })),
        );
      } finally {
        if (vmSession?.sessionAllocated) {
          const closed = closeGuestSessionSync(
            vmSession.socketPath,
            vmSession.sessionId,
          );
          recordTeardown(closed.ok ? 'clean' : 'partial');
          if (closed.reason) closeReason = closed.reason;
        }
        // Discard the whole probe tree. There is no in-place restore to fail —
        // the shared worktree was never mutated — and a path that survives the
        // discard corrupts nothing: the next run's pre-sweep and cleanup.ts both
        // sweep it. So this is a warning, not the "every later step reads the
        // wrong source" alarm the old in-place restore had to raise.
        //
        // Whether the path is still THERE is the signal, not whether a call
        // threw: `worktree remove` can fail while `rmSync` still frees the path.
        // But keep the reason — a bare "could not remove <path>" tells whoever
        // has to clean it up by hand nothing about why they must.
        //
        // 日本語
        // プローブツリー全体を破棄する。失敗し得るその場での復元は無い（共有 worktree は一度も変更されていない）し、
        // 破棄を生き延びたパスも何も壊さない: 次回実行の事前掃除と cleanup.ts の両方がそれを掃除する。だからこれは警告で
        // あって、旧来のその場復元が上げなければならなかった「以降のすべてのステップが誤ったソースを読む」警報ではない。
        //
        // シグナルは呼び出しが例外を投げたかではなく、パスがまだ「存在する」か: `worktree remove` が失敗しても `rmSync` が
        // パスを解放することはある。ただし理由は保持する。素の「<path> を削除できなかった」では、手で片付ける人に
        // なぜそうしなければならないかが何も伝わらない。
        let removeError: unknown;
        let discard: SweepResult | undefined;
        try {
          discard = discardWorktree(worktree, probeTree);
        } catch (e) {
          removeError = e;
        }
        if (existsSync(probeTree)) {
          cleanupFailure = probeCleanupFailureDetail(
            probeTree,
            removeError,
            String(discard?.stderr ?? ''),
          );
        }
      }
    }
  }

  // A dead runner cannot kill, so its "survivors" are non-evidence: re-class
  // them before findings are derived, keeping the control's verdict upstream
  // of everything a reader acts on.
  // 死んだランナーは kill できないので、その「生存者」は証拠にならない。指摘を導く前に再分類し、対照の判定を
  // 読み手が行動するすべてのものの上流に置く。
  if (harnessValidated === false) {
    const detail =
      'the positive control failed (an injected always-failing test stayed green), so a surviving mutant proves nothing about coverage';
    for (const m of mutantResults) {
      if (m.verdict === 'survived') {
        m.verdict = 'inconclusive';
        m.detail = detail;
      }
    }
    for (const h of hunkResults) {
      if (h.verdict === 'survived') {
        h.verdict = 'inconclusive';
        h.detail = detail;
      }
    }
    // The file-level revert probe's "inert" is the same survivor claim one
    // level up — a dead runner reports every reverted file green too.
    // ファイル単位の revert プローブの inert は、1段上の同じ生存者の主張だ。死んだランナーは戻したファイルもすべて緑と報告する。
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.verdict === 'inert') {
        // Replaced rather than mutated in place: the union makes `reason`
        // mandatory on the arm this becomes, and assigning `verdict` alone
        // would leave the entry untagged — which is the whole failure the
        // union exists to make impossible.
        // その場で書き換えずに置き換える: ユニオン型により、変換後の要素では `reason` が必須になる。`verdict` だけを
        // 代入するとタグなしのエントリが残り、それはユニオンが不可能にするために存在する失敗そのものだ。
        results[i] = {
          file: r.file,
          verdict: 'inconclusive',
          reason: 'control-failed',
          detail,
        };
      }
    }
  }

  // 【補足】レビューに載る指摘（Source: [test]）を組み立てる。種類は4つ:
  // unreachable（収集されないテスト）、inert（revert しても合格）、mutant-survived（変異しても合格）、
  // hunk-survived（hunk を戻しても合格）。メッセージ文字列はそのままレビュー本文に使われる。
  const findings = [
    ...unreachable.map((f) => ({
      file: f,
      kind: 'unreachable' as const,
      message: `\`${f}\` is outside every npm workspace, so the project's test command never collects it. It did not run in this review, and it does not gate this change. Confirm it runs in CI — and check \`ciStatus.skippedCheckNames\`, because the job that would run it is exactly the kind that gets skipped.`,
    })),
    ...results
      .filter((r) => r.verdict === 'inert')
      .map((r) => ({
        file: r.file,
        kind: 'inert' as const,
        message: `\`${r.file}\`: ${r.detail}. It passes whether or not the change is present, so it cannot catch a regression in it.`,
      })),
    ...mutantResults
      .filter((m) => m.verdict === 'survived')
      .map((m) => ({
        file: m.file,
        kind: 'mutant-survived' as const,
        message:
          m.operator === 'coalesce'
            ? `\`${m.file}:${m.line}\`: dropping the \`?? fallback\` from \`${m.statement}\` leaves every affected test green — the fallback is untested, and it is frequently the only thing standing between a miss and a worse default. Add a test that exercises the miss path.`
            : m.operator === 'guard-true'
              ? `\`${m.file}:${m.line}\`: forcing this guard's condition to \`true\` leaves every affected test green — no test pins when the guard must NOT fire. Add a case just on the other side of the condition.`
              : m.operator === 'term-drop'
                ? `\`${m.file}:${m.line}\`: dropping the \`+ CONSTANT\` term from \`${m.statement}\` leaves every affected test green — nothing pins what that term contributes. Add a case where its presence decides the outcome (a boundary, if the expression is arithmetic).`
                : `\`${m.file}:${m.line}\`: deleting the added safety statement \`${m.statement}\` leaves every affected test green. No test in this diff fails when it is removed — confirm an existing test covers it, or add one, so a regression that drops or skips this statement is caught.`,
      })),
    ...hunkResults
      .filter((h) => h.verdict === 'survived')
      .map((h) => {
        const own = collocatedProbe(h.file, probes);
        const restatesInert =
          !!own && results.some((r) => r.verdict === 'inert' && r.file === own);
        return {
          file: h.file,
          kind: 'hunk-survived' as const,
          message: `\`${h.file}:${h.startLine}\` (\`${h.header}\`): reverting this hunk on its own leaves every affected test green. No test in this diff fails when this particular change is undone — confirm an existing test covers it, or add one. (The suite as a whole may still be gated: this says only that THIS change is not what any of it turns on.${
            restatesInert
              ? ' A file-level revert probe also came back inert, so this restates that gap at hunk granularity — read the two as one finding, not two.'
              : ''
          })`,
        };
      }),
  ];

  const count = (v: MutantVerdict) =>
    mutantResults.filter((m) => m.verdict === v).length;
  const result = {
    unreachable,
    probed: results,
    inconclusive: results.filter((r) => r.verdict === 'inconclusive'),
    mutants: {
      probed: mutantResults,
      killed: count('killed'),
      survived: count('survived'),
      inconclusive: count('inconclusive'),
      skippedForBudget: mutantsSkippedForBudget,
      skippedForCap: mutantsSkippedForCap,
      skippedForBaseline: mutantsSkippedForBaseline,
      skippedForControl: mutantsSkippedForControl,
      ...(mutantsNote ? { note: mutantsNote } : {}),
    },
    /**
     * `true` — an injected always-failing test turned the runner red, so this
     * harness can kill. `false` — it stayed green: nothing here can kill, and
     * every survivor was re-classed. `null` — the control never ran (no green
     * baseline, no candidates, no budget, or the probe file was unreadable):
     * the run is neither validated nor refuted, and it is NOT a survivor claim.
     *
     * 日本語
     * `true` — 注入した必ず失敗するテストでランナーが赤になった＝このハーネスは kill できる。`false` — 緑のままだった:
     * ここでは何も kill できず、すべての生存者を再分類した。`null` — 対照が実行されなかった（緑のベースラインが無い、
     * 候補が無い、予算が無い、またはプローブファイルが読めなかった）: 実行は検証も反証もされておらず、生存者の主張ではない。
     */
    harnessValidated,
    hunks: {
      probed: hunkResults,
      killed: hunkResults.filter((h) => h.verdict === 'killed').length,
      survived: hunkResults.filter((h) => h.verdict === 'survived').length,
      inconclusive: hunkResults.filter((h) => h.verdict === 'inconclusive')
        .length,
      skippedForBudget: hunksSkippedForBudget,
      skippedForCap: hunksSkippedForCap,
      skippedForBaseline: hunksSkippedForBaseline,
      skippedForControl: hunksSkippedForControl,
    },
    findings,
    cleanupFailure,
    // 【補足】即時実行関数式（IIFE）`(() => {...})()` で、プローブが実際にどの実行境界（microVM/コンテナ/直接/拒否）で
    // 動いたかと後片付け状態をまとめた値を計算する。
    executionBoundary: (() => {
      const verdict = sandboxRefusal
        ? ({ kind: 'refused', reason: sandboxRefusal } as const)
        : sandboxVerdict(undefined, undefined, undefined, trustContext);
      const mountable = mountRootFor(probeWorktreePath(worktree)) !== null;
      const effectiveBackend =
        verdict.kind === 'refused'
          ? 'refused'
          : verdict.kind === 'microvm'
            ? verdict.backend
            : verdict.kind === 'container' && mountable
              ? 'container'
              : 'direct';
      const boundaryNote =
        teardownState.status === 'failed'
          ? verdict.kind === 'microvm'
            ? `microVM (${verdict.backend}) teardown verification failed — worker may still be running`
            : 'container teardown verification failed — a timed-out probe container may still be running'
          : teardownState.status === 'partial' && verdict.kind === 'microvm'
            ? `microVM (${verdict.backend}) teardown or guest session cleanup could not be fully verified${closeReason ? `: ${closeReason}` : ''}`
            : verdict.kind === 'container' && !mountable
              ? 'probe tree is not under a review temp dir, so probes ran directly rather than in a container'
              : undefined;
      return describeExecutionBoundary({
        backend: effectiveBackend,
        trustContext,
        teardownStatus: teardownState.status,
        ...(boundaryNote !== undefined ? { note: boundaryNote } : {}),
      });
    })(),
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2), 'utf8');
  writeStdoutLine(
    `Wrote test-efficacy report to ${out} (${unreachable.length} unreachable, ${results.length} probed, ${mutantResults.length} mutant(s), ${hunkResults.length} hunk probe(s), ${findings.length} finding(s))`,
  );
  for (const f of findings) {
    writeStdoutLine(`  [test] ${f.kind}: ${f.file}`);
  }
  if (mutantsSkippedForCap > 0) {
    writeStdoutLine(
      // BOTH caps, because this count carries drops from either: with 2
      // deletions and 6 replacements the total is exactly MAX_MUTANTS and the
      // main cap never fires, yet the sub-cap drops 3. Naming only the main cap
      // then sends the reader looking for a pool of 11 candidates that does not
      // exist — the number is right, the reason was not.
      // 「両方の」上限を書く。この数はどちらからの除外も含むから: 削除2件と置換6件なら合計はちょうど MAX_MUTANTS で
      // 主上限は発火しないが、サブ上限が3件落とす。主上限だけを名指しすると、読み手は存在しない11件の候補プールを
      // 探すことになる。数は正しくても理由が正しくなかった。
      `  ${mutantsSkippedForCap} mutant(s) skipped: more candidates than the selection caps (${MAX_MUTANTS} total, ${REPLACEMENT_SUB_CAP} of them replacements)`,
    );
  }
  if (mutantsSkippedForBaseline > 0) {
    writeStdoutLine(
      `  ${mutantsSkippedForBaseline} mutant(s) skipped: no probe file was green in the unmutated baseline`,
    );
  }
  if (mutantsSkippedForBudget > 0) {
    writeStdoutLine(
      `  ${mutantsSkippedForBudget} mutant(s) skipped: the remaining budget cannot fit another suite run`,
    );
  }
  // Both skip counts are printed for the same reason the mutants' are: a hunk
  // probe that never ran must not be readable as a hunk that came back clean.
  // ミュータントと同じ理由で両方のスキップ数を出力する: 実行されなかった hunk プローブを、問題なく戻ってきた hunk と
  // 読めてはならない。
  if (hunksSkippedForCap > 0) {
    writeStdoutLine(
      `  ${hunksSkippedForCap} hunk probe(s) skipped: more hunks than the cap of ${MAX_HUNK_PROBES}`,
    );
  }
  if (hunksSkippedForBudget > 0) {
    writeStdoutLine(
      `  ${hunksSkippedForBudget} hunk probe(s) skipped: the mutants used the window`,
    );
  }
  if (hunksSkippedForBaseline > 0) {
    writeStdoutLine(
      `  ${hunksSkippedForBaseline} hunk probe(s) skipped: no probe file was green in the unmutated baseline`,
    );
  }
  if (mutantsNote) {
    writeStdoutLine(`  ${mutantsNote}`);
  }
  if (cleanupFailure) {
    // A leftover probe worktree does not corrupt the shared tree — it is swept
    // at the start of the next run and by cleanup.ts — so this is a warning, not
    // the non-zero-exit alarm the old in-place restore failure had to raise.
    // 残ったプローブ worktree は共有ツリーを壊さない（次回実行の開始時と cleanup.ts で掃除される）ので、これは警告で
    // あって、旧来のその場復元の失敗が上げなければならなかった非ゼロ終了の警報ではない。
    writeStderrLine(`WARNING: ${cleanupFailure}`);
  }
}

// 【補足】yargs のコマンド定義。`<report>` は必須の位置引数（fetch-pr / plan-diff のレポート JSON のパス）。
// 使用例: qwen review test-efficacy <report> --worktree <dir> --base <sha> --out <json>
// handler は async で runTestEfficacy() の完了を await する。
export const testEfficacyCommand: CommandModule = {
  command: 'test-efficacy <report>',
  describe:
    "Check whether the diff's new tests actually gate its new behaviour (unreachable + revert probe + statement-deletion mutants + per-hunk probes)",
  builder: (yargs) =>
    yargs
      .positional('report', {
        type: 'string',
        demandOption: true,
        describe: 'Path to the fetch-pr / plan-diff report JSON',
      })
      .option('worktree', {
        type: 'string',
        demandOption: true,
        describe: 'Worktree to probe in',
      })
      .option('base', {
        type: 'string',
        demandOption: true,
        describe: 'Base SHA to revert source files to',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'Output JSON path',
      }),
  handler: async (argv) => {
    await runTestEfficacy(argv as unknown as TestEfficacyArgs);
  },
};
