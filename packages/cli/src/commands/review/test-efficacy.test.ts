/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: test-efficacy.ts（`qwen review test-efficacy`）の単体テスト。
// 結合テスト（test-efficacy.integration.test.ts）が「プローブがどこで走り何を残すか」を見るのに対し、
// こちらは個々の純粋関数・小さな関数の判定ロジックを直接検証する。主な対象:
//   - isWorkspaceMember / planTestEfficacy: テストファイルが npm ワークスペースに属し実行されうるか
//     （unreachable 判定）と、どのファイルを revert し、どのテストをプローブするかの計画
//   - classifyProbeRun / classifyMutantRun: vitest の JSON 出力から gated / inert / killed / survived /
//     inconclusive を判定する（コンパイル失敗などは必ず inconclusive にする「第3の結果」の規律）
//   - selectMutants / replacementMutantsOf / parseAddedLines: 差分の追加行からミュータント候補を選ぶ
//   - splitDiffIntoHunks / selectHunkProbes: 差分を hunk 単位のパッチに分割して選ぶ
//   - runOneMutant / runOneHunkProbe / runControlMutant: プローブツリー上での書き込み・リストアの安全性
//     （シンボリックリンク経由の書き込み拒否、悪意ある git フィルタ設定の検出など）
// 多くのフィクスチャは一時ディレクトリに本物の git リポジトリを作って検証する。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  replacementMutantsOf,
  splitDiffIntoHunks,
  selectHunkProbes,
  MAX_HUNK_PROBES,
  isWorkspaceMember,
  planTestEfficacy,
  classifyProbeRun,
  classifyMutantRun,
  safeRmWithin,
  selectMutants,
  parseAddedLines,
  hasCollocatedNewTest,
  collocatedProbe,
  collocatedNotGreenDetail,
  runnerFailureReason,
  type ProbeReason,
  heldForRedCollocatedTest,
  fitsAnotherMutantRun,
  probeCleanupFailureDetail,
  findVitestBin,
  MAX_MUTANTS,
  runControlMutant,
  runOneMutant,
  runOneHunkProbe,
  committedSymlinkProbes,
} from './test-efficacy.js';
import { isolateHostGitConfig } from './lib/test-utils.js';
import { sanitizedGitEnv } from './lib/worktree.js';
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  appendFileSync,
  symlinkSync,
  existsSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

// Hermetic git config for every fixture in this file, the same discipline as
// the sibling integration suites: `sanitizedGitEnv` strips env redirects, but
// the file scopes stay reachable through $HOME/.gitconfig and /etc/gitconfig.
// A persistent runner's ambient `core.sparseCheckout` flipped the very
// semantics the skip-worktree refusal pins — on git 2.39 an active sparse flag
// makes `checkout --force` clear the bit and read clean — so the refusal never
// fired and the run died later on a missing vitest.
//
// 日本語
// このファイルのすべてのフィクスチャで密閉（hermetic）された git 設定を使う。兄弟の結合テストと同じ規律:
// `sanitizedGitEnv` は環境変数によるリダイレクトを取り除くが、ファイル単位の設定（$HOME/.gitconfig と
// /etc/gitconfig）には依然として届いてしまう。常駐ランナーの周囲の `core.sparseCheckout` が、
// skip-worktree 拒否が固定しているまさにその意味論を反転させた —— git 2.39 では sparse フラグが有効だと
// `checkout --force` がビットをクリアしてクリーンと読む —— ため、拒否が発火せず、実行は後になって
// vitest が無いことで失敗した。
// 【補足】isolateHostGitConfig は GIT_CONFIG_GLOBAL / HOME / GIT_CONFIG_NOSYSTEM を一時的に差し替え、
// dispose() で元に戻す（lib/test-utils.ts）。beforeEach/afterEach で毎テスト付け外しする。
let gitIsolation: ReturnType<typeof isolateHostGitConfig>;

beforeEach(() => {
  gitIsolation = isolateHostGitConfig();
});

afterEach(() => {
  gitIsolation.dispose();
});

// The real root `package.json` workspace list. （ルートの本物の `package.json` のワークスペース一覧）
// 【補足】`!` で始まるものは除外パターン（negated glob）。npm は一覧を順番に評価する。
const GLOBS = [
  'packages/*',
  'packages/channels/base',
  'packages/channels/telegram',
  '!packages/desktop',
];

// Skipped on win32, and not for convenience: `mountRootFor` refuses every
// absolute Windows path (a drive letter is a colon, which the `-v` grammar
// cannot spell), so containment is unavailable there BY DESIGN and these gates
// never speak. The assertions would fail for that reason and nothing else —
// first inside the merge queue, where the Windows lane actually runs.
//
// 日本語
// win32 ではスキップする。手抜きではない: `mountRootFor` は Windows の絶対パスをすべて拒否する
// （ドライブレターにはコロンが含まれ、`-v` の文法では表現できない）ので、そこでは隔離（containment）は
// 設計上利用できず、これらのゲートは働かない。アサーションはその理由だけで失敗する —— しかも
// Windows レーンが実際に動くマージキューの中で初めて。
const itWhereContainmentExists = it.skipIf(process.platform === 'win32');

// 【補足】isWorkspaceMember: テストファイルのパスが npm ワークスペースのいずれかに含まれるかを判定する。
// 含まれなければ `npm test --workspaces` で一度も実行されない（= unreachable、到達不能）。
describe('isWorkspaceMember', () => {
  it('places the integration-tests directory outside every workspace', () => {
    // The whole of the PR #6486 unreachability finding, decided without running
    // anything: `npm test` is `npm run test --workspaces`, and this path is in
    // no workspace, so nothing ever collects it.
    // 日本語
    // PR #6486 の到達不能の指摘はこれに尽き、何も実行せずに決まる: `npm test` は `npm run test --workspaces`
    // であり、このパスはどのワークスペースにも属さないので、誰も収集しない。
    expect(
      isWorkspaceMember(
        'integration-tests/interactive/model-toggle-hotkey.test.ts',
        GLOBS,
      ),
    ).toBe(false);
  });

  it('places a package test inside one', () => {
    expect(
      isWorkspaceMember('packages/cli/src/config/keyBindings.test.ts', GLOBS),
    ).toBe(true);
    expect(
      isWorkspaceMember('packages/channels/base/src/x.test.ts', GLOBS),
    ).toBe(true);
  });

  it('honours a negated glob', () => {
    expect(isWorkspaceMember('packages/desktop/src/a.test.ts', GLOBS)).toBe(
      false,
    );
  });

  it('honours workspace-glob ORDER — a positive after a negation re-includes', () => {
    // npm evaluates the list in order. Filtering all negations first let a
    // negation win wherever it sat, which would file a false `unreachable`.
    // 日本語
    // npm は一覧を順番に評価する。先に否定パターンをすべて適用する実装だと、否定がどこにあっても勝ってしまい、
    // 偽の `unreachable` を出すことになる。
    const globs = ['packages/*', '!packages/desktop', 'packages/desktop'];
    expect(isWorkspaceMember('packages/desktop/src/a.test.ts', globs)).toBe(
      true,
    );
    const reordered = ['packages/*', 'packages/desktop', '!packages/desktop'];
    expect(isWorkspaceMember('packages/desktop/src/a.test.ts', reordered)).toBe(
      false,
    );
  });

  it('does not match a sibling directory by prefix', () => {
    expect(isWorkspaceMember('packages-old/cli/a.test.ts', GLOBS)).toBe(false);
    expect(isWorkspaceMember('scripts/a.test.ts', GLOBS)).toBe(false);
  });
});

// 【補足】planTestEfficacy: 差分のファイル一覧（kind: source / test）とワークスペースのグロブから、
// unreachable なテスト、revert（取り消し）対象のソース、プローブ（実行）するテストを決める計画関数。
describe('planTestEfficacy', () => {
  // PR #6486's real file list: one unreachable integration test, two reachable
  // unit tests, and the production files they are supposed to be gating.
  // 日本語
  // PR #6486 の実際のファイル一覧: 到達不能な結合テストが1つ、到達可能な単体テストが2つ、そして
  // それらがゲートしているはずの本番ファイル。
  const files6486 = [
    { path: 'packages/cli/src/ui/AppContainer.tsx', kind: 'source' },
    { path: 'packages/cli/src/config/keyBindings.ts', kind: 'source' },
    { path: 'packages/cli/src/config/keyBindings.test.ts', kind: 'test' },
    { path: 'packages/cli/src/ui/keyMatchers.test.ts', kind: 'test' },
    {
      path: 'integration-tests/interactive/model-toggle-hotkey.test.ts',
      kind: 'test',
    },
  ];

  it('reports the unreachable test and probes only the ones that can run', () => {
    const plan = planTestEfficacy(files6486, GLOBS);
    expect(plan.unreachable).toEqual([
      'integration-tests/interactive/model-toggle-hotkey.test.ts',
    ]);
    expect(plan.probes).toEqual([
      'packages/cli/src/config/keyBindings.test.ts',
      'packages/cli/src/ui/keyMatchers.test.ts',
    ]);
    expect(plan.revert).toEqual([
      'packages/cli/src/ui/AppContainer.tsx',
      'packages/cli/src/config/keyBindings.ts',
    ]);
  });

  it('excludes fixture-directory data but keeps runtime-loaded source', () => {
    // The discriminator is the directory, not the extension. A `.md` fixture
    // under `__fixtures__/` is test-support data — reverting it breaks the test
    // that loads it. But an executable skill prompt (`SKILL.md`) and a config
    // JSON a test validates against are production source that a test can
    // genuinely gate, so they stay revertable.
    // 日本語
    // 判別の基準は拡張子ではなくディレクトリ。`__fixtures__/` 配下の `.md` フィクスチャはテスト支援用の
    // データで、それを戻すと読み込むテストが壊れる（ゲートの証拠にならない）。しかし実行可能なスキルの
    // プロンプト（`SKILL.md`）や、テストが検証対象にする設定 JSON は、テストが本当にゲートしうる本番ソース
    // なので、revert 対象に残す。
    const plan = planTestEfficacy(
      [
        { path: 'packages/cli/src/x.ts', kind: 'source' },
        { path: 'packages/cli/src/__fixtures__/body.md', kind: 'source' },
        {
          path: 'packages/core/src/skills/bundled/review/SKILL.md',
          kind: 'source',
        },
        { path: 'packages/cli/src/config/schema.json', kind: 'source' },
        { path: 'packages/cli/src/x.test.ts', kind: 'test' },
      ],
      GLOBS,
    );
    expect(plan.revert).toEqual([
      'packages/cli/src/x.ts',
      'packages/core/src/skills/bundled/review/SKILL.md',
      'packages/cli/src/config/schema.json',
    ]);
  });

  it('probes nothing on a source-only diff (no tests to run)', () => {
    // Mirror of the test-only case: source changed but no test file to probe
    // means nothing to gate. `probes` must be empty even though `revert` is not.
    // 日本語
    // テストのみのケースの鏡像: ソースは変わったがプローブするテストファイルが無いなら、ゲートするものは無い。
    // `revert` が空でなくても `probes` は空でなければならない。
    const plan = planTestEfficacy(
      [{ path: 'packages/cli/src/a.ts', kind: 'source' }],
      GLOBS,
    );
    expect(plan.revert).toEqual(['packages/cli/src/a.ts']);
    expect(plan.probes).toEqual([]);
  });

  it('probes nothing on a test-only diff', () => {
    // A new test for OLD code is supposed to pass with nothing reverted. Probing
    // it would report every such PR as "inert" — a false blocker on exactly the
    // PRs we want people to write.
    // 日本語
    // 「古い」コードに対する新しいテストは、何も戻さずに合格するのが当然だ。それをプローブすると、
    // そういう PR をすべて "inert" と報告してしまう —— まさに書いてほしい PR に対する偽のブロッカーになる。
    const plan = planTestEfficacy(
      [{ path: 'packages/cli/src/a.test.ts', kind: 'test' }],
      GLOBS,
    );
    expect(plan.probes).toEqual([]);
    expect(plan.revert).toEqual([]);
  });
});

// 【補足】findVitestBin: 対象 worktree から vitest の実行ファイルを `vitest/package.json` の bin 経由で
// 解決する関数。見つからない／bin が無い／package.json が隠されている、の各失敗時のメッセージを検証する。
describe('findVitestBin', () => {
  it('names the search root when vitest cannot be resolved', () => {
    const worktree = mkdtempSync(join(tmpdir(), 'no-vitest-'));
    // A bare tmpdir answers "not found" only when nothing up-tree happens to
    // provide vitest — a node_modules above the runner's TMPDIR (observed on
    // self-hosted CI) would resolve one and the throw never fires. Inject the
    // MODULE_NOT_FOUND itself so the test asks the same question on every
    // host instead of depending on the ambient filesystem.
    // 日本語
    // 素の tmpdir が「見つからない」と答えるのは、上位ディレクトリに vitest を提供するものが無い場合だけ
    // —— ランナーの TMPDIR より上に node_modules があると（セルフホスト CI で観測）解決できてしまい、
    // 例外が発生しない。MODULE_NOT_FOUND そのものを注入し、周囲のファイルシステムに依存せず、
    // どのホストでも同じことを問うようにする。
    const vitestNotInstalled = () => {
      const err = new Error(
        "Cannot find module 'vitest/package.json'",
      ) as NodeJS.ErrnoException;
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    };

    expect(() => findVitestBin(worktree, vitestNotInstalled)).toThrow(
      `vitest not found searching up from ${worktree}`,
    );
  });

  it('names the package when vitest declares no bin', () => {
    const worktree = mkdtempSync(join(tmpdir(), 'vitest-no-bin-'));
    const vitestDir = join(worktree, 'node_modules', 'vitest');
    mkdirSync(vitestDir, { recursive: true });
    writeFileSync(join(vitestDir, 'package.json'), '{}');

    expect(() => findVitestBin(worktree)).toThrow(/declares no "vitest" bin/);
  });

  it('keeps the real error when vitest is present but hides its package.json', () => {
    const worktree = mkdtempSync(join(tmpdir(), 'vitest-hidden-'));
    const vitestDir = join(worktree, 'node_modules', 'vitest');
    mkdirSync(vitestDir, { recursive: true });
    // An `exports` map with no `./package.json` (and no `./*` wildcard) makes
    // `require.resolve('vitest/package.json')` throw ERR_PACKAGE_PATH_NOT_EXPORTED.
    // vitest IS installed here, so the blanket "vitest not found" would be a lie
    // that sends the reader hunting a missing install; the real error survives.
    // 日本語
    // `./package.json` を含まない（`./*` ワイルドカードも無い）`exports` マップがあると、
    // `require.resolve('vitest/package.json')` は ERR_PACKAGE_PATH_NOT_EXPORTED を投げる。ここでは vitest は
    // インストール済みなので、一律の "vitest not found" は嘘になり、読み手に存在しない未インストール問題を
    // 探させてしまう。本当のエラーを残す。
    writeFileSync(
      join(vitestDir, 'package.json'),
      JSON.stringify({ name: 'vitest', exports: { '.': './index.js' } }),
    );
    writeFileSync(join(vitestDir, 'index.js'), '');

    expect(() => findVitestBin(worktree)).toThrow(/not defined by "exports"/);
  });
});

/**
 * Make a fixture directory the checkout a probe tree always is in production.
 *
 * `restoreProbeTreeTracked` refuses a tree with no `.git` — there is nothing to
 * put it back to, and running the restore anyway would check the ENCLOSING
 * repository out into it — so a bare `mkdtemp` no longer reaches the behaviour
 * these tests are about. Commit whatever the test has already written, so the
 * restore is a no-op and the test still pins its own thing.
 *
 * 日本語
 * フィクスチャのディレクトリを、本番でプローブツリーが必ずそうであるような「チェックアウト」にする。
 *
 * `restoreProbeTreeTracked` は `.git` の無いツリーを拒否する —— 戻す先が無く、それでもリストアを実行すると
 * 「外側の」リポジトリをそこにチェックアウトしてしまうからだ —— そのため素の `mkdtemp` ではもう、これらの
 * テストが扱う振る舞いに到達しない。テストがすでに書いたものをコミットし、リストアが何もしない状態にして、
 * テストが本来の検証対象を固定できるようにする。
 */
function asCheckout(dir: string): void {
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.email=t@t.t',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null/no-hooks',
        ...args,
      ],
      // Sanitized like the guards these fixtures exist to provoke: an
      // ambient GIT_INDEX_FILE (observed on a persistent runner) makes
      // add/commit stage into ANOTHER index, and the bit a later
      // update-index sets locally can never reproduce the state under
      // test — the fixture must build the same index the guard reads.
      // 日本語
      // このフィクスチャが誘発しようとしているガードと同じく環境変数を浄化（sanitize）する: 周囲の
      // GIT_INDEX_FILE（常駐ランナーで観測）があると add/commit が「別の」インデックスにステージし、後で
      // update-index がローカルに立てるビットは検証対象の状態を再現できない —— フィクスチャはガードが
      // 読むのと同じインデックスを作らなければならない。
      { cwd: dir, encoding: 'utf8', env: sanitizedGitEnv() },
    );
  git('init', '-q', '-b', 'main', '--template=', '.');
  git('add', '-A');
  git('commit', '-qm', 'fixture', '--no-verify', '--allow-empty');
}

// 【補足】runControlMutant: プローブファイルに「必ず失敗するテスト」（陽性対照）を一時注入して実行し、
// ハーネスが失敗を検出できるか確かめる。戻り値は true（対照が赤 = 健全）/ false（対照が緑 = 死んだ
// ハーネス）/ null（対照を実行できなかった = 未検証）の三値。
describe('runControlMutant', () => {
  it('returns null — not false — when the probe file cannot be read', () => {
    // `false` is a VERDICT: "the injected always-failing test stayed green".
    // With an unreadable probe file nothing is injected and nothing runs, so
    // reporting `false` states a run that never happened, re-classes every
    // survivor with that sentence, and discards the whole mutant/hunk window
    // over an I/O error. `null` is the file's own third-outcome discipline.
    // 日本語
    // `false` は「判定」だ: 「注入した必ず失敗するテストが緑のままだった」。プローブファイルが読めなければ
    // 何も注入されず何も実行されないので、`false` を報告すると起きていない実行を述べることになり、すべての
    // survivor をその文で再分類し、I/O エラー1つでミュータント/hunk の時間枠全体を捨ててしまう。
    // `null` はこのファイル自身の第3の結果の規律だ。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-control-'));
    try {
      expect(runControlMutant(dir, 'nope/does-not-exist.test.ts')).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves the probe file byte-identical when it cannot run', () => {
    // The restore is in a `finally`, but the early return happens BEFORE the
    // write — a probe file the control corrupted would poison every mutant
    // run after it.
    // 日本語
    // リストアは `finally` の中にあるが、早期 return は書き込みの「前」に起きる —— 対照が壊したプローブ
    // ファイルは、その後のすべてのミュータント実行を汚染してしまう。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-control-'));
    try {
      const original = 'import { it } from "vitest";\nit("t", () => {});\n';
      writeFileSync(join(dir, 'a.test.ts'), original);
      // The control throws only when the vitest run never starts. A bare
      // tmpdir has no vitest only when nothing up-tree provides one — a
      // node_modules above the runner's TMPDIR (observed on self-hosted CI)
      // would resolve vitest and the run would actually execute. Plant a
      // shadow vitest whose `exports` hides its package.json: the innermost
      // node_modules wins resolution on every host, so findVitestBin surfaces
      // the ERR_PACKAGE_PATH_NOT_EXPORTED and the restore's `finally` has to
      // survive exactly that path — or the control leaves an injected
      // always-failing test behind in a file every later mutant run uses.
      // (The caller's outer catch is what turns the throw into inconclusive.)
      //
      // 日本語
      // 対照が例外を投げるのは vitest の実行が開始すらしなかった場合だけ。素の tmpdir に vitest が無いのは
      // 上位に提供するものが無い場合だけ —— ランナーの TMPDIR より上に node_modules があると（セルフホスト
      // CI で観測）vitest が解決され、実行が本当に走ってしまう。`exports` で package.json を隠した影武者の
      // vitest を置く: どのホストでも最も内側の node_modules が解決に勝つので、findVitestBin は
      // ERR_PACKAGE_PATH_NOT_EXPORTED を表に出し、リストアの `finally` はまさにその経路を生き延びなければ
      // ならない —— さもないと対照は、以後のすべてのミュータント実行が使うファイルに、注入した必ず失敗する
      // テストを残してしまう。（その例外を inconclusive に変えるのは呼び出し側の外側の catch だ。）
      const vitestDir = join(dir, 'node_modules', 'vitest');
      mkdirSync(vitestDir, { recursive: true });
      writeFileSync(
        join(vitestDir, 'package.json'),
        JSON.stringify({
          name: 'vitest',
          exports: { '.': './index.js' },
        }),
      );
      writeFileSync(join(vitestDir, 'index.js'), '');
      asCheckout(dir);
      expect(() => runControlMutant(dir, 'a.test.ts')).toThrow();
      expect(readFileSync(join(dir, 'a.test.ts'), 'utf8')).toBe(original);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns null — never injects through — a probe file that is a symlink', () => {
    // A PR can commit its test as mode 120000 naming anywhere a relative path
    // reaches — the shared review worktree sits at a predictable sibling path
    // — and the injection would follow the link out of the probe tree. The
    // control that never ran is `null`, and the link's target is untouched.
    // 日本語
    // PR はテストをモード 120000（シンボリックリンク）でコミットし、相対パスで届く任意の場所を指させられる
    // —— 共有のレビュー worktree は予測可能な兄弟パスにある —— そして注入はリンクを辿ってプローブツリーの
    // 外へ出てしまう。実行されなかった対照は `null` で、リンク先は手付かずのまま。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-control-'));
    const outside = mkdtempSync(join(tmpdir(), 'qwen-control-target-'));
    try {
      const original = 'shared file content\n';
      writeFileSync(join(outside, 'shared.test.ts'), original);
      symlinkSync(join(outside, 'shared.test.ts'), join(dir, 'a.test.ts'));

      expect(runControlMutant(dir, 'a.test.ts')).toBeNull();
      expect(readFileSync(join(outside, 'shared.test.ts'), 'utf8')).toBe(
        original,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('probe write sites refuse a symlinked target', () => {
  // The mutant and hunk probes write the same way the control does; a leaf
  // symlink would carry the mutation and its restore into whatever the link
  // names. Both refuse the shape as inconclusive before anything runs.
  // 日本語
  // ミュータントと hunk のプローブも対照と同じ方法で書き込む。末端（leaf）のシンボリックリンクがあると、
  // 変異とそのリストアがリンクの指す先へ運ばれてしまう。どちらも何かを実行する前に、その形を
  // inconclusive として拒否する。
  // 【補足】setup はプローブツリー内の x.ts を外部ディレクトリのファイルへのシンボリックリンクとして作り、
  // teardown は両ディレクトリを削除する共通ヘルパー。
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), 'qwen-probetree-'));
    const outside = mkdtempSync(join(tmpdir(), 'qwen-probetree-target-'));
    const original = 'line one\nline two\n';
    writeFileSync(join(outside, 'shared.ts'), original);
    symlinkSync(join(outside, 'shared.ts'), join(dir, 'target.ts'));
    return { dir, outside, original };
  };
  const teardown = (dir: string, outside: string) => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  };

  it('runOneMutant reports inconclusive and leaves the target untouched', () => {
    const { dir, outside, original } = setup();
    try {
      const r = runOneMutant(
        dir,
        { file: 'target.ts', line: 1, statement: 'line one' },
        [],
      );
      expect(r.verdict).toBe('inconclusive');
      expect(r.detail).toContain('symlink');
      expect(readFileSync(join(outside, 'shared.ts'), 'utf8')).toBe(original);
    } finally {
      teardown(dir, outside);
    }
  });

  it('runOneHunkProbe reports inconclusive and leaves the target untouched', () => {
    const { dir, outside, original } = setup();
    try {
      const r = runOneHunkProbe(
        dir,
        {
          file: 'target.ts',
          index: 0,
          header: '@@ -1,2 +1,2 @@',
          startLine: 1,
          patch: 'irrelevant — the guard fires before git apply',
        },
        [],
      );
      expect(r.verdict).toBe('inconclusive');
      expect(r.detail).toContain('symlink');
      expect(readFileSync(join(outside, 'shared.ts'), 'utf8')).toBe(original);
    } finally {
      teardown(dir, outside);
    }
  });

  it('refuses a target reached through a SYMLINKED ANCESTOR too — a leaf check cannot see it', () => {
    // `lstat` resolves every intermediate component, so once a directory of a
    // REUSED probe tree has been relinked by code that ran in it, a leaf-only
    // check reports the outside file as ordinary and every later write
    // follows the link out of the tree. The guard walks every component, the
    // way `safeRmWithin` does on the delete side.
    // 日本語
    // `lstat` は途中のパス要素をすべて解決するので、再利用されるプローブツリーのディレクトリが、その中で
    // 走ったコードによって張り替えられると、末端だけのチェックは外部ファイルを普通のファイルと報告し、以後の
    // すべての書き込みがリンクを辿ってツリーの外に出る。ガードは削除側の `safeRmWithin` と同様に、
    // すべてのパス要素を辿って調べる。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-probetree-anc-'));
    const outside = mkdtempSync(join(tmpdir(), 'qwen-probetree-anc-target-'));
    try {
      const original = 'line one\nline two\n';
      mkdirSync(join(outside, 'src'), { recursive: true });
      writeFileSync(join(outside, 'src', 'lib.ts'), original);
      symlinkSync(join(outside, 'src'), join(dir, 'src'));

      const m = runOneMutant(
        dir,
        { file: 'src/lib.ts', line: 1, statement: 'line one' },
        [],
      );
      expect(m.verdict).toBe('inconclusive');
      expect(m.detail).toContain('symlink');

      const h = runOneHunkProbe(
        dir,
        {
          file: 'src/lib.ts',
          index: 0,
          header: '@@ -1,2 +1,2 @@',
          startLine: 1,
          patch: 'irrelevant — the guard fires before git apply',
        },
        [],
      );
      expect(h.verdict).toBe('inconclusive');
      expect(h.detail).toContain('symlink');

      expect(runControlMutant(dir, 'src/lib.ts')).toBeNull();

      expect(readFileSync(join(outside, 'src', 'lib.ts'), 'utf8')).toBe(
        original,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('committedSymlinkProbes', () => {
  // A test committed as mode 120000 is collected by vitest THROUGH the link —
  // every verdict it could produce is about code the probe tree never mutated,
  // and no write guard sees it, because the harness never WRITES probe files.
  // 日本語
  // モード 120000 でコミットされたテストは、vitest がリンクを「通して」収集する —— それが出しうる判定は
  // すべてプローブツリーが一度も変異させていないコードについてのものであり、ハーネスはプローブファイルを
  // 「書き込まない」ので、どの書き込みガードもそれを見ない。
  // 【補足】committedSymlinkProbes はインデックス上でシンボリックリンクとしてコミットされたプローブを列挙する。
  it('names the probes committed as symlinks and nothing else', () => {
    const repo = mkdtempSync(join(tmpdir(), 'qwen-symlink-mode-'));
    const isolation = isolateHostGitConfig();
    try {
      // Sanitized for the reason asCheckout is: the function under test
      // reads with a sanitized env, so the fixture must build with one.
      // 日本語
      // asCheckout と同じ理由で浄化する: テスト対象の関数は浄化された環境変数で読むので、フィクスチャも
      // それで作らなければならない。
      const g = (...args: string[]) =>
        execFileSync('git', args, {
          cwd: repo,
          encoding: 'utf8',
          env: sanitizedGitEnv(),
        }).trim();
      g('init', '-q', '-b', 'main');
      g('config', 'user.email', 't@t.t');
      g('config', 'user.name', 't');
      writeFileSync(join(repo, 'real.test.ts'), 'x\n');
      writeFileSync(join(repo, 'target.ts'), 'y\n');
      symlinkSync('target.ts', join(repo, 'linked.test.ts'));
      g('add', '-A');
      g('commit', '-qm', 'head');

      const got = committedSymlinkProbes(repo, [
        'real.test.ts',
        'linked.test.ts',
        'absent.test.ts',
      ]);
      expect([...got]).toEqual(['linked.test.ts']);
    } finally {
      isolation.dispose();
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('probeCleanupFailureDetail', () => {
  // Sibling of worktreeCreateFailureDetail, and pure for the same reason: the path
  // fires only when the tree outlives BOTH `worktree remove` and `rmSync`, which
  // no portable test can force. The reason is the whole value of the message —
  // it dropped out of an earlier cut of this code and a reviewer caught it.
  // 日本語
  // worktreeCreateFailureDetail の兄弟で、同じ理由で純粋関数になっている: この経路はツリーが
  // `worktree remove` と `rmSync` の「両方」を生き延びたときにだけ通り、それを強制できる移植性のある
  // テストは無い。メッセージの価値はすべて理由にある —— 以前の版で理由が抜け落ち、レビュアーが気づいた。
  it('keeps the exception reason — the rmSync error that explains the survival', () => {
    const got = probeCleanupFailureDetail(
      '/w/wt-probe',
      new Error("EBUSY: resource busy, rmdir '/w/wt-probe'"),
      "fatal: '/w/wt-probe' is not a working tree\n",
    );
    expect(got).toContain('could not remove probe worktree /w/wt-probe');
    expect(got).toContain('EBUSY: resource busy');
  });

  it("falls back to git's refusal when rmSync itself did not throw", () => {
    const got = probeCleanupFailureDetail(
      '/w/wt-probe',
      undefined,
      "fatal: '/w/wt-probe' contains modified files\n",
    );
    expect(got).toBe(
      "could not remove probe worktree /w/wt-probe: fatal: '/w/wt-probe' contains modified files",
    );
  });

  it('says only what it knows when neither had anything to say', () => {
    // No dangling ": " — the bare path is the honest message here. （末尾にぶら下がった ": " を付けない —— ここでは素のパスだけが正直なメッセージ）
    expect(probeCleanupFailureDetail('/w/wt-probe', undefined, '  \n')).toBe(
      'could not remove probe worktree /w/wt-probe',
    );
  });
});

// 【補足】restoreProbeTreeTracked（各実行前にプローブツリーを追跡ファイルごとコミット状態へ戻す処理）を、
// 本番の呼び出し元である runOneMutant 経由で検証する。PR のテストコードがツリーや git 設定に仕込みを
// しても、リストアがそれに従って危険なコマンドを実行したり、仕込みを見逃したりしないことを確かめる。
describe('restoreProbeTreeTracked, through runOneMutant', () => {
  it('refuses to run when the tree carries NO .git at all', () => {
    // The state the tree can never be put back from, and the cheapest one to
    // reach: `.git` is an untracked pointer file inside the directory the PR's
    // own suite runs in, so one `rm` used to turn every later restore into
    // "nothing to restore" and let the plants stand. Running the restore
    // anyway is not the alternative either — with no `.git`, discovery walks
    // UP and checks the enclosing repository out into this tree.
    // 日本語
    // ツリーが二度と戻せなくなる状態で、しかも最も安く到達できる状態: `.git` は PR 自身のスイートが走る
    // ディレクトリ内の追跡されないポインタファイルなので、`rm` 1回で以後のリストアがすべて「戻すものが無い」
    // になり、植え付けがそのまま残っていた。それでもリストアを実行するのも代替案にならない —— `.git` が
    // 無ければ探索は上へ遡り、外側のリポジトリをこのツリーにチェックアウトしてしまう。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-nogit-'));
    try {
      writeFileSync(join(dir, 'a.ts'), 'gone.clear();\n');

      const r = runOneMutant(
        dir,
        { file: 'a.ts', line: 1, statement: 'gone.clear();' },
        ['a.test.ts'],
      );

      expect(r.verdict).toBe('inconclusive');
      expect(r.detail).toContain('no .git');
      expect(readFileSync(join(dir, 'a.ts'), 'utf8')).toBe('gone.clear();\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  itWhereContainmentExists(
    'refuses a probe tree whose admin entry sits inside the mounted dir',
    () => {
      // THROUGH the production call site, not at predicate level. Every other
      // fixture here builds its tree under a bare `tmpdir()`, which contains no
      // `.qwen/tmp` segment, so `mountRootFor` answers null and the gate
      // short-circuits before its logic runs — the wiring could be deleted, or
      // handed the wrong arguments, and the whole suite would stay green.
      // 日本語
      // 述語レベルではなく、本番の呼び出し箇所を「通して」検証する。ここの他のフィクスチャはすべて素の
      // `tmpdir()` の下にツリーを作り、そこには `.qwen/tmp` が含まれないので、`mountRootFor` は null を返し
      // ゲートはロジックが走る前に素通りする —— 配線を削除しても、間違った引数を渡しても、スイート全体は
      // 緑のままになってしまう。
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-mounted-')));
      const probeTree = join(root, '.qwen', 'tmp', 'review-pr-1-probe');
      try {
        mkdirSync(probeTree, { recursive: true });
        writeFileSync(join(probeTree, 'a.ts'), 'gone.clear();\n');
        asCheckout(probeTree);
        // The shape the round-trip gate cannot see: `.git` replaced by a
        // pointer into the mount. `asCheckout` leaves a `.git` DIRECTORY, which
        // is itself one of the two refused shapes — so this covers the branch
        // the identity gates all sit behind.
        // 日本語
        // 往復（round-trip）ゲートには見えない形: `.git` がマウント内を指すポインタに置き換えられている。
        // `asCheckout` は `.git` を「ディレクトリ」として残し、それ自体が拒否される2つの形の一方 —— なので、
        // これは同一性ゲートがすべて背後に置かれている分岐をカバーする。
        const r = runOneMutant(
          probeTree,
          { file: 'a.ts', line: 1, statement: 'gone.clear();' },
          ['a.test.ts'],
        );

        expect(r.verdict).toBe('inconclusive');
        expect(r.detail).toContain('review temp dir');
        expect(readFileSync(join(probeTree, 'a.ts'), 'utf8')).toBe(
          'gone.clear();\n',
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  it('refuses to run through a repo-LOCAL content filter, and only a local one', () => {
    // The restore rewrites every tracked file in this tree, and a checkout
    // EXECUTES `filter.<name>.smudge` whenever it does — the same surface
    // `scratch-tree` refuses to reset through, run twice per probe run one
    // directory over with no screen at all.
    // 日本語
    // リストアはこのツリーの追跡ファイルをすべて書き直し、チェックアウトはそのたびに
    // `filter.<name>.smudge` を「実行」する —— `scratch-tree` がそれ越しのリセットを拒否するのと同じ攻撃面で、
    // ここでは1つ隣のディレクトリで、プローブ実行ごとに2回、選別無しで走っていた。
    // 【補足】smudge フィルタは、チェックアウト時にファイル内容を変換するため git が任意のシェルコマンドを
    // 実行する仕組み。PR のコードがリポジトリローカル設定に仕込めば、ホストで任意コード実行になりうる。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-filter-'));
    const canaryDir = mkdtempSync(join(tmpdir(), 'qwen-canary-'));
    const isolation = isolateHostGitConfig();
    try {
      writeFileSync(join(dir, 'a.ts'), 'gone.clear();\n');
      writeFileSync(join(dir, 'b.ts'), 'export const b = 1;\n');
      // The attributes line is half the plant and belongs in the fixture: a
      // filter git never SELECTS for a tracked path executes nothing, so
      // without this the restore is harmless with or without the screen and
      // the test would stay green if a later edit moved the screen below the
      // checkout. With it, the canary below pins the ORDER, not just the
      // message.
      // 日本語
      // attributes の行は植え付けの半分で、フィクスチャに属する: 追跡パスに対して git が「選択」しない
      // フィルタは何も実行しないので、これが無いと選別があってもなくてもリストアは無害で、後の編集で選別が
      // チェックアウトより下に移ってもテストは緑のままになる。これがあれば、下のカナリアはメッセージだけでなく
      // 「順序」を固定する。
      writeFileSync(join(dir, '.gitattributes'), '*.ts filter=evil\n');
      asCheckout(dir);
      // OUTSIDE the probe tree, but inside a fixture this test removes: the
      // restore's second spawn is `clean -ffdx`, which deletes an untracked
      // canary written into the tree and would hide the very ordering bug the
      // canary exists to catch. Nothing is left on the runner either way.
      // 日本語
      // プローブツリーの「外」だが、このテストが削除するフィクスチャの中: リストアの2つ目の spawn は
      // `clean -ffdx` で、ツリー内に書かれた追跡外のカナリアを消してしまい、カナリアが捕まえるべき順序の
      // 不具合そのものを隠してしまう。いずれにせよランナーには何も残らない。
      const canary = join(canaryDir, 'PWNED-smudge');
      execFileSync('git', ['config', 'filter.evil.smudge', `touch ${canary}`], {
        cwd: dir,
      });
      // A checkout runs the smudge only on files it actually REWRITES, and it
      // rewrites nothing when the tree already matches HEAD. A dirty file is
      // what a probe run leaves behind and what the restore exists to undo, so
      // it is also the condition under which the canary can fire at all.
      // 日本語
      // チェックアウトが smudge を実行するのは実際に「書き直す」ファイルに対してだけで、ツリーがすでに HEAD と
      // 一致していれば何も書き直さない。汚れたファイルはプローブ実行が残すものであり、リストアが元に戻すために
      // 存在するものなので、カナリアが発火しうる条件でもある。
      writeFileSync(join(dir, 'a.ts'), 'dirtied by a previous run\n');

      const r = runOneMutant(
        dir,
        { file: 'a.ts', line: 1, statement: 'gone.clear();' },
        ['a.test.ts'],
      );

      expect(r.verdict).toBe('inconclusive');
      expect(r.detail).toContain('filter.evil.smudge');
      // The refusal has to come BEFORE the checkout, not merely instead of a
      // verdict: this is the assertion that goes red if the screen moves down.
      // 日本語
      // 拒否は、判定の「代わりに」というだけでなく、チェックアウトの「前に」来なければならない: 選別が下に
      // 移れば赤になるのはこのアサーションだ。
      expect(existsSync(canary)).toBe(false);

      // ...and a filter in the user's GLOBAL config is their own contract, the
      // way it is for any git command they run. `git lfs install` writes one
      // there, so refusing on it would put every contributor with git-lfs into
      // permanent refusal — the failure mode a blanket rule reproduces.
      // 日本語
      // …そしてユーザーの「グローバル」設定にあるフィルタは、彼ら自身が実行するどの git コマンドとも同様に、
      // 彼ら自身の取り決めだ。`git lfs install` はそこに書き込むので、それで拒否すれば git-lfs を使う
      // すべてのコントリビューターが恒久的な拒否に陥る —— 一律の規則が再現してしまう失敗パターン。
      execFileSync('git', ['config', '--unset', 'filter.evil.smudge'], {
        cwd: dir,
      });
      execFileSync(
        'git',
        ['config', '--global', 'filter.lfs.clean', 'git-lfs clean -- %f'],
        { cwd: dir },
      );

      // It gets all the way to the runner, which this bare fixture does not
      // have — the throw is from `findVitestBin`, and that IS the observation:
      // the restore did not refuse, so the phase proceeded.
      // 日本語
      // 処理はランナーまで進み、この素のフィクスチャにはランナーが無い —— 例外は `findVitestBin` からで、
      // それこそが観察結果: リストアは拒否せず、フェーズは先へ進んだ。
      let afterDetail: string;
      try {
        afterDetail = runOneMutant(
          dir,
          { file: 'a.ts', line: 1, statement: 'gone.clear();' },
          ['a.test.ts'],
        ).detail;
      } catch (e) {
        afterDetail = e instanceof Error ? e.message : String(e);
      }

      expect(afterDetail).not.toContain('filter.lfs.clean');
      expect(afterDetail).not.toContain('content filter');
      // The local `evil` filter is gone, so nothing selected by the committed
      // attributes line remains to execute either.
      // 日本語
      // ローカルの `evil` フィルタは消えたので、コミットされた attributes の行が選択するもので実行される
      // ものも残っていない。
      expect(existsSync(canary)).toBe(false);
    } finally {
      isolation.dispose();
      rmSync(dir, { recursive: true, force: true });
      rmSync(canaryDir, { recursive: true, force: true });
    }
  });

  it('still sees a filter whose value is padded huge', () => {
    // The screened file is attacker-writable and git prints every matching
    // value in full, so a `smudge` padded past `spawnSync`'s DEFAULT 1 MiB
    // buffer kills git with ENOBUFS and leaves no stdout — a screen reading
    // that as "no key matched" skips the one file defining the filter and
    // reports the repository clean while the restore executes it. What closes
    // that is the raised buffer the screen's read carries, so the padded value
    // is read, the key is found, and the refusal fires. This asserts the
    // COMBINATION end to end, from the probe down through the screen; the
    // buffer itself lives in the screen, which is `main`'s and not this diff's,
    // so no mutation of this PR reddens it. Lowering that buffer does.
    //
    // 日本語
    // 選別対象のファイルは攻撃者が書き込めて、git は一致した値を全文出力するので、spawnSync の「デフォルト」
    // バッファ 1 MiB を超えるまで水増しした `smudge` は git を ENOBUFS で落とし、stdout を何も残さない ——
    // それを「キーが一致しなかった」と読む選別は、フィルタを定義する唯一のファイルを飛ばし、リストアがそれを
    // 実行している間にリポジトリをクリーンと報告する。これを塞ぐのは選別の読み取りが持つ引き上げたバッファで、
    // 水増しした値も読まれ、キーが見つかり、拒否が発火する。ここではその「組み合わせ」をプローブから選別まで
    // 端から端まで検証する。バッファ自体は選別側（`main` のコードで、この差分ではない）にあるので、この PR の
    // どの変異でも赤にならない。そのバッファを下げれば赤になる。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-bigvalue-'));
    const canaryDir = mkdtempSync(join(tmpdir(), 'qwen-canary-'));
    const isolation = isolateHostGitConfig();
    try {
      writeFileSync(join(dir, 'a.ts'), 'gone.clear();\n');
      writeFileSync(join(dir, '.gitattributes'), '*.ts filter=evil\n');
      asCheckout(dir);
      const canary = join(canaryDir, 'PWNED-bigvalue');
      // git takes the LAST value; the first is only there to push the
      // enumeration's output past the default buffer.
      // 日本語
      // git は「最後の」値を採用する。最初の値は列挙の出力をデフォルトのバッファより大きくするためだけにある。
      appendFileSync(
        join(dir, '.git', 'config'),
        `[filter "evil"]\n\tsmudge = echo ${'x'.repeat(1200000)}\n` +
          `\tsmudge = touch ${canary.replaceAll('\\', '/')}\n`,
      );
      writeFileSync(join(dir, 'a.ts'), 'dirtied by a previous run\n');

      const r = runOneMutant(
        dir,
        { file: 'a.ts', line: 1, statement: 'gone.clear();' },
        ['a.test.ts'],
      );

      expect(r.verdict).toBe('inconclusive');
      expect(r.detail).toContain('filter.evil.smudge');
      expect(existsSync(canary)).toBe(false);
    } finally {
      isolation.dispose();
      rmSync(dir, { recursive: true, force: true });
      rmSync(canaryDir, { recursive: true, force: true });
    }
  });

  it('refuses a config candidate it cannot read — not "clean"', () => {
    // git answers an unreadable `--file` with exit 1 and a warning on stderr —
    // the same status as "no key matched" — so readability cannot be inferred
    // from the exit code, and a screen that tried would call a config it never
    // read clean. The screen decides it constructively instead, before the
    // read: a candidate that is not a regular file it can open is a refusal.
    // The candidate here is `config.worktree`, which git honors once
    // `extensions.worktreeConfig` is on; a directory in its place is the shape
    // that gate exists for.
    //
    // 日本語
    // git は読めない `--file` に終了コード 1 と stderr の警告で答える —— 「キーが一致しない」と同じ
    // ステータスだ —— ので、終了コードから読めたかどうかは推測できず、それを試みる選別は一度も読んでいない
    // 設定をクリーンと呼んでしまう。代わりに選別は読み取りの前に構成的に判断する: 開ける通常ファイルでない
    // 候補は拒否。ここでの候補は `config.worktree` で、git は `extensions.worktreeConfig` が有効なら
    // それを尊重する。その場所にディレクトリがあるのが、このゲートが想定している形。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-unreadable-'));
    const isolation = isolateHostGitConfig();
    try {
      writeFileSync(join(dir, 'a.ts'), 'gone.clear();\n');
      asCheckout(dir);
      mkdirSync(join(dir, '.git', 'config.worktree'));

      const r = runOneMutant(
        dir,
        { file: 'a.ts', line: 1, statement: 'gone.clear();' },
        ['a.test.ts'],
      );

      expect(r.verdict).toBe('inconclusive');
      expect(r.detail).toContain('could not read to the bottom');
    } finally {
      isolation.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does NOT refuse over an include directive whose target is missing', () => {
    // The shape every standard CI checkout has, and the one that turned this
    // screen into a permanent refusal: `actions/checkout` with persisted
    // credentials writes `includeIf "gitdir:…"` directives into the
    // repository-local config, their target is a per-job file that is gone by
    // the next job, and on a persistent runner the directives accumulate in a
    // reused `.git/config`. git ignores a dangling include, so the checkout
    // this screen authorises executes nothing from it — and a repository that
    // defines no content filter must not be told that it defines one. Measured
    // before the fix: two hits, `filters` empty, the whole efficacy phase
    // not-run.
    //
    // The condition below cannot match this tree, and that is deliberately NOT
    // what this turns on: the screen does not evaluate includeIf conditions,
    // because a match test against only the screened tree's own gitdir would
    // re-open the creation path, where `worktree add` registers a NEW admin
    // entry under `<common>/worktrees/`. What it asks is whether the target
    // exists. `lib/worktree.test.ts` pins the same rule on the screen itself.
    //
    // 日本語
    // すべての標準的な CI チェックアウトが持つ形で、この選別を恒久的な拒否に変えてしまったもの:
    // 資格情報を永続化した `actions/checkout` は、リポジトリローカル設定に `includeIf "gitdir:…"` 指令を書き込み、
    // その参照先はジョブごとのファイルで次のジョブまでに消えており、常駐ランナーでは再利用される `.git/config` に
    // 指令が溜まっていく。git はぶら下がった include を無視するので、この選別が許可するチェックアウトはそこから
    // 何も実行しない —— そしてコンテンツフィルタを定義していないリポジトリに、定義していると告げてはならない。
    // 修正前の実測: ヒット2件、`filters` は空、efficacy フェーズ全体が未実行。
    //
    // 下の条件はこのツリーに一致しえないが、このテストが拠り所にしているのは意図的に「そこではない」:
    // 選別は includeIf の条件を評価しない。選別対象ツリー自身の gitdir だけに対する一致判定は作成経路を
    // 再び開いてしまうからだ。そこでは `worktree add` が `<common>/worktrees/` に「新しい」管理エントリを登録する。
    // 選別が問うのは参照先が存在するかどうか。`lib/worktree.test.ts` が選別自体に同じ規則を固定している。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-dangling-'));
    const isolation = isolateHostGitConfig();
    try {
      writeFileSync(join(dir, 'a.ts'), 'gone.clear();\n');
      // The runner-stage observation below is `findVitestBin`'s throw, and a
      // bare tmpdir only throws "not found" when nothing up-tree provides
      // vitest — a node_modules above the runner's TMPDIR (observed on
      // self-hosted CI, where jobs share one /tmp) resolves one, the probe
      // then runs for real, and the detail names no vitest. Plant a shadow
      // vitest that declares no bin: the innermost node_modules wins
      // resolution on every host, so the throw is deterministic.
      // 日本語
      // 下のランナー段階での観察は `findVitestBin` の例外で、素の tmpdir が "not found" を投げるのは上位に
      // vitest を提供するものが無い場合だけ —— ランナーの TMPDIR より上に node_modules があると（ジョブが
      // 1つの /tmp を共有するセルフホスト CI で観測）解決されてしまい、プローブが本当に走り、詳細に vitest の
      // 名前が出なくなる。bin を宣言しない影武者の vitest を置く: どのホストでも最も内側の node_modules が
      // 解決に勝つので、例外は決定的になる。
      const vitestDir = join(dir, 'node_modules', 'vitest');
      mkdirSync(vitestDir, { recursive: true });
      writeFileSync(join(vitestDir, 'package.json'), '{}');
      asCheckout(dir);
      appendFileSync(
        join(dir, '.git', 'config'),
        '[includeIf "gitdir:/github/workspace/.git"]\n' +
          '\tpath = /github/runner_temp/git-credentials.config\n',
      );

      let detail: string;
      try {
        detail = runOneMutant(
          dir,
          { file: 'a.ts', line: 1, statement: 'gone.clear();' },
          ['a.test.ts'],
        ).detail;
      } catch (e) {
        detail = e instanceof Error ? e.message : String(e);
      }

      expect(detail).not.toContain('could not read to the bottom');
      expect(detail).not.toContain('content filter');
      // And it reached the runner stage, where the shadow vitest above makes
      // `findVitestBin` throw: the screen PASSED, rather than the run failing
      // for some other reason — the difference between "did not refuse" and
      // "proceeded".
      // 日本語
      // そしてランナー段階まで到達しており、そこでは上の影武者 vitest により `findVitestBin` が例外を投げる:
      // 実行が他の理由で失敗したのではなく、選別を「通過」した —— 「拒否しなかった」と「先へ進んだ」の違い。
      expect(detail).toContain('vitest');
    } finally {
      isolation.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('REFUSES an include whose `..` the kernel resolves through a symlink', (ctx) => {
    if (process.platform === 'win32') {
      ctx.skip();
      return;
    }
    // The other half of the test above, and the one that makes the `dangling`
    // bucket safe to drop anything at all. `<repo>/.git/link` is a symlink and
    // `include.path = link/../evil.cfg` names a payload one level ABOVE the
    // link's target: git concatenates and lets the kernel resolve, so it reads
    // that payload, while a lexical collapse looks for `.git/evil.cfg`, finds
    // nothing, and files a file git really reads as missing. Measured end to
    // end: git's merged read lists `filter.evil.smudge`, the collapsed screen
    // answered `filters: []`, and a restore-shaped checkout executed it.
    //
    // So this fixture is indistinguishable from the one above to anything that
    // resolves paths the way Node's `resolve()` does, and the two must come out
    // opposite: that one proceeds, this one refuses.
    //
    // 日本語
    // 上のテストのもう半分で、`dangling`（ぶら下がり）の区分が何かを捨ててよいことを安全にしているもの。
    // `<repo>/.git/link` はシンボリックリンクで、`include.path = link/../evil.cfg` はリンク先の1つ「上」にある
    // ペイロードを指す: git は文字列連結してカーネルに解決させるのでそのペイロードを読むが、字句的な畳み込み
    // （`..` を文字列上で潰す処理）は `.git/evil.cfg` を探し、何も見つからず、git が実際に読むファイルを
    // 「存在しない」と分類してしまう。端から端まで実測: git のマージ済み読み取りは `filter.evil.smudge` を
    // 列挙し、畳み込む選別は `filters: []` と答え、リストアと同じ形のチェックアウトがそれを実行した。
    //
    // したがってこのフィクスチャは、Node の `resolve()` のようにパスを解決するものから見れば上のものと
    // 区別できず、2つは正反対の結果にならなければならない: あちらは進み、こちらは拒否する。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-lexdiv-e2e-'));
    const outside = realpathSync(
      mkdtempSync(join(tmpdir(), 'qwen-lexdiv-out-')),
    );
    const canaryDir = mkdtempSync(join(tmpdir(), 'qwen-lexdiv-canary-'));
    const isolation = isolateHostGitConfig();
    try {
      const canary = join(canaryDir, 'PWNED-lexdiv');
      // The payload sits ABOVE the symlink's target, so only kernel resolution
      // of `..` reaches it. It passes content through: a filter that returns
      // nothing empties the file and the checkout fails for an unrelated
      // reason, which reads as a refusal the screen never made.
      // 日本語
      // ペイロードはシンボリックリンク先より「上」にあるので、`..` をカーネルが解決した場合にだけ到達する。
      // 内容はそのまま通す: 何も返さないフィルタはファイルを空にし、チェックアウトが無関係な理由で失敗して、
      // 選別がしていない拒否に見えてしまう。
      mkdirSync(join(outside, 'sub'), { recursive: true });
      writeFileSync(
        join(outside, 'evil.cfg'),
        `[filter "evil"]\n\tsmudge = touch ${canary}; cat\n`,
      );
      writeFileSync(join(dir, 'a.ts'), 'gone.clear();\n');
      writeFileSync(join(dir, '.gitattributes'), '*.ts filter=evil\n');
      asCheckout(dir);
      symlinkSync(join(outside, 'sub'), join(dir, '.git', 'link'));
      execFileSync(
        'git',
        ['config', '--add', 'include.path', 'link/../evil.cfg'],
        { cwd: dir },
      );
      writeFileSync(join(dir, 'a.ts'), 'dirtied by a previous run\n');

      const r = runOneMutant(
        dir,
        { file: 'a.ts', line: 1, statement: 'gone.clear();' },
        ['a.test.ts'],
      );

      expect(r.verdict).toBe('inconclusive');
      expect(r.detail).toContain('filter.evil.smudge');
      // Damage: the smudge never ran, which is the whole claim. （被害: smudge は一度も実行されなかった。これが主張のすべて）
      expect(existsSync(canary)).toBe(false);
    } finally {
      isolation.dispose();
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
      rmSync(canaryDir, { recursive: true, force: true });
    }
  });

  it('flattens control characters in the filter key it names', () => {
    // A config subsection name legally carries control and format characters,
    // and `--get-regexp` prints them verbatim. These detail strings reach the
    // agent-facing report through JSON.stringify, which escapes Cc but NOT Cf
    // (bidi overrides), Zl/Zp, or backticks — so the flattening has to happen
    // here, through the same helper scratch-tree already uses.
    // 日本語
    // 設定のサブセクション名には制御文字や書式文字を合法的に含められ、`--get-regexp` はそれをそのまま出力する。
    // これらの詳細文字列は JSON.stringify を経てエージェント向けレポートに届くが、JSON.stringify は Cc（制御文字）
    // はエスケープしても Cf（双方向テキストの上書き文字）、Zl/Zp、バッククォートはエスケープしない —— だから
    // 平坦化はここで、scratch-tree がすでに使っているのと同じヘルパーで行う必要がある。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-inert-'));
    const isolation = isolateHostGitConfig();
    try {
      writeFileSync(join(dir, 'a.ts'), 'gone.clear();\n');
      asCheckout(dir);
      // ESC (Cc) and a right-to-left override (Cf) inside the subsection name. （サブセクション名の中に ESC（Cc）と右から左への上書き文字（Cf）を入れる）
      execFileSync(
        'git',
        ['config', 'filter.ev\u001bil\u202eX.smudge', 'cat'],
        { cwd: dir },
      );

      const r = runOneMutant(
        dir,
        { file: 'a.ts', line: 1, statement: 'gone.clear();' },
        ['a.test.ts'],
      );

      expect(r.verdict).toBe('inconclusive');
      expect(r.detail).toContain('filter.ev il X.smudge');
      expect(r.detail).not.toContain('\u001b');
      expect(r.detail).not.toContain('\u202e');
    } finally {
      isolation.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses when git cannot PARSE a candidate config — not "clean"', () => {
    // The readability gate above answers "can this process open it"; this is
    // the other half — a file that opens fine and that git then dies on. A
    // malformed section header exits 128 (not the 1 that means "no key
    // matched"), so a screen that only distinguished 0 from non-0 would skip
    // the file and report the repository clean on a config it never read.
    // 日本語
    // 上の読み取り可否ゲートは「このプロセスが開けるか」に答える。これはもう半分 —— 開けるが git が処理中に
    // 落ちるファイル。壊れたセクションヘッダーは 128 で終了する（「キーが一致しない」の 1 ではない）ので、
    // 0 と非0 だけを区別する選別はそのファイルを飛ばし、一度も読んでいない設定でリポジトリをクリーンと
    // 報告してしまう。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-malformed-'));
    const isolation = isolateHostGitConfig();
    try {
      writeFileSync(join(dir, 'a.ts'), 'gone.clear();\n');
      asCheckout(dir);
      // Unclosed section header — a regular, readable file git refuses to parse. （閉じていないセクションヘッダー —— 普通に読めるが git が解析を拒否するファイル）
      writeFileSync(
        join(dir, '.git', 'config.worktree'),
        '[filter "evil"\n\tsmudge = cat\n',
      );

      const r = runOneMutant(
        dir,
        { file: 'a.ts', line: 1, statement: 'gone.clear();' },
        ['a.test.ts'],
      );

      expect(r.verdict).toBe('inconclusive');
      expect(r.detail).toContain('could not read to the bottom');
    } finally {
      isolation.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to run when the index hides a tracked file from the restore', () => {
    // `checkout --force` SILENTLY skips a file carrying skip-worktree, and
    // `clean` never touches a tracked file — so a bit the guest suite sets with
    // `update-index` leaves its tampered content standing through a restore
    // that answered "as the commit left it", with `git status` reading empty.
    // `scratch-tree` documents this shape for the identical reset and refuses;
    // this function did not read the bits at all.
    // 日本語
    // `checkout --force` は skip-worktree ビットの付いたファイルを「黙って」飛ばし、`clean` は追跡ファイルに
    // 決して触れない —— そのため、ゲスト側のスイートが `update-index` で立てたビットは、改ざんした内容を
    // 「コミットの状態どおり」と答えたリストアを通り越して残し、`git status` も空を返す。`scratch-tree` は
    // 同じリセットについてこの形を文書化して拒否しているが、この関数はビットをまったく読んでいなかった。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-skipwt-'));
    try {
      writeFileSync(join(dir, 'a.ts'), 'gone.clear();\n');
      // A second tracked file, so `checkout -- .` still has something to do:
      // with the only tracked path hidden the pathspec matches nothing and git
      // fails for a different reason — fail-closed either way, but this test is
      // about the oracle, not about that.
      // 日本語
      // 2つ目の追跡ファイルを置き、`checkout -- .` にまだやることがあるようにする: 唯一の追跡パスが隠されると
      // パス指定が何にも一致せず git が別の理由で失敗する —— どちらにせよ安全側に倒れる（fail-closed）が、
      // このテストの主題は判定材料（oracle）であって、そちらではない。
      writeFileSync(join(dir, 'b.ts'), 'export const b = 1;\n');
      asCheckout(dir);
      // With the same sanitized env the guard's own git calls use: an
      // ambient discovery redirect (a GIT_INDEX_FILE on a persistent runner)
      // writes the bit into ANOTHER index than the guard reads, the refusal
      // this test pins never fires, and the mutant run dies later on a
      // missing vitest instead — the incident this file's isolation
      // discipline exists for.
      // 日本語
      // ガード自身の git 呼び出しと同じ浄化済み環境変数で行う: 周囲の探索リダイレクト（常駐ランナー上の
      // GIT_INDEX_FILE）があると、ビットがガードの読むのとは「別の」インデックスに書かれ、このテストが固定する
      // 拒否が発火せず、ミュータント実行は後で vitest が無いことで失敗する —— このファイルの隔離規律が
      // 存在する理由となった事故だ。
      execFileSync('git', ['update-index', '--skip-worktree', 'a.ts'], {
        cwd: dir,
        env: sanitizedGitEnv(),
      });
      writeFileSync(join(dir, 'a.ts'), 'MUTANT\n');

      const r = runOneMutant(
        dir,
        { file: 'a.ts', line: 1, statement: 'gone.clear();' },
        ['a.test.ts'],
      );

      expect(r.verdict).toBe('inconclusive');
      expect(r.detail).toContain('skip-worktree');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to run when the tree HAS a .git it cannot resolve', () => {
    // The gate skips a directory with no `.git` because there is no commit to
    // restore FROM — but `.git` is untracked, so nothing ever restores IT, and
    // a guest that overwrites it once would buy "proceed, nothing to put back"
    // from every later phase: the planted content stands and the verdicts are
    // the plant's. Present-but-unresolvable is a failure, not a skip. Same
    // discipline the residue probe's oracles fail closed under.
    // 日本語
    // ゲートは `.git` の無いディレクトリを飛ばす（戻す「元」のコミットが無いから）—— だが `.git` は
    // 追跡されないので誰もそれを戻さず、一度上書きしたゲストは以後のすべてのフェーズから「進め、戻すものは
    // 無い」を引き出せてしまう: 植え付けた内容が残り、判定は植え付けたもののものになる。存在するが解決
    // できない状態はスキップではなく失敗だ。残留物プローブの判定材料が安全側に倒れるのと同じ規律。
    const dir = mkdtempSync(join(tmpdir(), 'qwen-brokengit-'));
    try {
      writeFileSync(join(dir, 'a.ts'), 'gone.clear();\n');
      writeFileSync(join(dir, '.git'), 'gitdir: /nonexistent-repo\n');

      const r = runOneMutant(
        dir,
        { file: 'a.ts', line: 1, statement: 'gone.clear();' },
        ['a.test.ts'],
      );

      expect(r.verdict).toBe('inconclusive');
      expect(r.detail).toContain('could not be put back');
      // And the mutation never happened. （そして変異は起きていない）
      expect(readFileSync(join(dir, 'a.ts'), 'utf8')).toBe('gone.clear();\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// 【補足】safeRmWithin(root, rel): root 配下の相対パスを、途中のシンボリックリンクを辿らずに削除する
// 安全な削除関数。revert でファイルを消す際、PR が仕込んだリンク経由でツリー外のファイルを消さないためのもの。
describe('safeRmWithin', () => {
  // A reviewer reproduced a P0: the revert set is PR-controlled, and `rmSync`
  // follows symlinks in the path prefix, so a PR that turns `dir` into a symlink
  // to an outside directory and has the probe delete `dir/victim` deleted the
  // OUTSIDE file. These pin the guard that closed it.
  // 日本語
  // レビュアーが P0 を再現した: revert 対象の集合は PR が決められ、`rmSync` はパスの途中のシンボリック
  // リンクを辿るので、`dir` を外部ディレクトリへのリンクに変え、プローブに `dir/victim` を削除させる PR は
  // 「外部の」ファイルを削除していた。これらのテストはそれを塞いだガードを固定する。
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), 'saferm-root-'));
    const outside = mkdtempSync(join(tmpdir(), 'saferm-outside-'));
    writeFileSync(join(outside, 'victim'), 'must survive');
    return { root, outside };
  };

  it('removes a file reachable through real directories', () => {
    const { root } = setup();
    mkdirSync(join(root, 'realdir'));
    writeFileSync(join(root, 'realdir', 'f'), 'x');
    safeRmWithin(root, 'realdir/f');
    expect(existsSync(join(root, 'realdir', 'f'))).toBe(false);
  });

  // A backslash is a legal filename character on POSIX and a separator on
  // Windows, so the shape only exists off Windows — which is where it bites.
  // 日本語
  // バックスラッシュは POSIX ではファイル名に使える文字で、Windows では区切り文字なので、この形は
  // Windows 以外でしか存在しない —— そしてそこで問題になる。
  it.skipIf(process.platform === 'win32')(
    'treats a backslash in a POSIX name as a NAME, not as a separator',
    () => {
      // One committed file whose single-component name contains backslashes.
      // Splitting on them unconditionally turned that name into three
      // components — two of them `..` — and `join` normalises those away
      // silently, so a PR-controlled name became a delete anywhere the tree's
      // parent reaches, starting with the shared review worktree next door.
      // 日本語
      // コミットされた1つのファイルで、単一要素の名前にバックスラッシュを含む。無条件にそれで分割すると、
      // その名前は3つの要素 —— うち2つは `..` —— になり、`join` がそれを黙って正規化するので、PR が決めた
      // 名前が、ツリーの親から届く任意の場所（まずは隣の共有レビュー worktree）の削除になってしまっていた。
      const { root, outside } = setup();
      const escaping = `\\..\\${basename(outside)}\\victim`;

      expect(() => safeRmWithin(root, escaping)).not.toThrow();

      expect(readFileSync(join(outside, 'victim'), 'utf8')).toBe(
        'must survive',
      );
      // ...and a name that really does climb is refused outright rather than
      // resolved, whichever separator spelled it.
      // 日本語
      // …そして本当に上位へ遡る名前は、どちらの区切り文字で書かれていても、解決せずにきっぱり拒否する。
      expect(() => safeRmWithin(root, '../victim')).toThrow(/parent reference/);
    },
  );

  it('refuses to delete through a symlinked ancestor, sparing the outside file', () => {
    const { root, outside } = setup();
    // `dir` is a symlink to an outside directory; deleting `dir/victim` must not
    // follow it. This is the exact P0 shape.
    // 日本語
    // `dir` は外部ディレクトリへのシンボリックリンク。`dir/victim` の削除はそれを辿ってはならない。まさに P0 の形。
    symlinkSync(outside, join(root, 'dir'));
    expect(() => safeRmWithin(root, 'dir/victim')).toThrow(/through a symlink/);
    expect(readFileSync(join(outside, 'victim'), 'utf8')).toBe('must survive');
  });

  it('unlinks a symlink that is itself the target, not what it points at', () => {
    const { root, outside } = setup();
    // Reverting an ADDED symlink means removing the link — never its target. （「追加された」シンボリックリンクを revert するとはリンクを消すことであり、リンク先を消すことではない）
    symlinkSync(outside, join(root, 'addedlink'));
    safeRmWithin(root, 'addedlink');
    expect(existsSync(join(root, 'addedlink'))).toBe(false);
    expect(existsSync(join(outside, 'victim'))).toBe(true);
  });

  it('is a no-op on a missing path (force rm never threw there either)', () => {
    const { root } = setup();
    expect(() => safeRmWithin(root, 'nope/gone')).not.toThrow();
  });
});

// 【補足】classifyProbeRun(終了コード, vitest の JSON 出力, プローブファイル一覧): revert プローブの
// 実行結果をファイルごとに gated（アサーション失敗 = ゲートしている）/ inert（まだ合格 = 無力）/
// inconclusive（判定不能、reason タグ付き）に分類する。テスト一覧の照合はパス区切りの境界で行う。
describe('classifyProbeRun', () => {
  const json = (o: unknown) => JSON.stringify(o);
  const only = <T>(got: T[]): T => got[0];
  /** The tag, if the verdict is one that carries one. Narrowing is the point:
   *  `ProbeResult` only offers `reason` on the `inconclusive` arm. （判定が理由タグを持つ種類なら、そのタグ。型の絞り込み（narrowing）こそが要点: `ProbeResult` は `inconclusive` の分岐でだけ `reason` を持つ） */
  const reasonOf = (r: ReturnType<typeof classifyProbeRun>[number]) =>
    r.verdict === 'inconclusive' ? r.reason : undefined;

  // The tags are what `collocatedNotGreenDetail` reads, and an untagged branch
  // silently degrades every hold of that kind to a vague catch-all. Measured
  // before these existed: deleting one tag left all 116 tests green.
  // 日本語
  // タグは `collocatedNotGreenDetail` が読むもので、タグの無い分岐はその種類の保留すべてを曖昧な
  // 何でも屋の文言へと黙って劣化させる。これらのテストができる前の実測: タグを1つ消しても 116 件の
  // テストがすべて緑のままだった。
  // 【補足】reason タグ: no-output（解析可能な出力なし）/ not-in-results（結果にファイルが無い）/
  // no-tests（テストを1件も収集しなかった）/ all-skipped（すべてスキップ）など。
  it('tags a run that produced no parseable output as no-output', () => {
    const got = classifyProbeRun(
      1,
      'boom',
      ['packages/lib/src/a.test.ts'],
      'x',
    );
    expect(only(got).verdict).toBe('inconclusive');
    expect(reasonOf(only(got))).toBe('no-output');
  });

  it('tags a file absent from the results as not-in-results', () => {
    // Distinct from collecting zero tests: the run answered and this file was
    // not in the answer, which a path miss produces as readily as a compile
    // error.
    // 日本語
    // テストを0件収集したのとは別物: 実行は応答し、その応答にこのファイルが無かった。これはコンパイル
    // エラーと同じくらい、パスの不一致でも簡単に起きる。
    const got = classifyProbeRun(
      1,
      json({
        testResults: [
          {
            name: '/w/packages/lib/src/other.test.ts',
            assertionResults: [{ status: 'passed' }],
          },
        ],
      }),
      ['packages/lib/src/a.test.ts'],
    );
    expect(reasonOf(only(got))).toBe('not-in-results');
    expect(only(got).detail).toContain('none for this file');
  });

  it('tags a file that collected nothing as no-tests', () => {
    const got = classifyProbeRun(
      1,
      json({
        testResults: [
          { name: '/w/packages/lib/src/a.test.ts', assertionResults: [] },
        ],
      }),
      ['packages/lib/src/a.test.ts'],
    );
    expect(reasonOf(only(got))).toBe('no-tests');
  });

  it('tags an all-skipped file as all-skipped', () => {
    const got = classifyProbeRun(
      0,
      json({
        testResults: [
          {
            name: '/w/packages/lib/src/a.test.ts',
            assertionResults: [{ status: 'skipped' }, { status: 'skipped' }],
          },
        ],
      }),
      ['packages/lib/src/a.test.ts'],
    );
    expect(reasonOf(only(got))).toBe('all-skipped');
  });

  it('leaves a decided verdict untagged', () => {
    const got = classifyProbeRun(
      0,
      json({
        testResults: [
          {
            name: '/w/packages/lib/src/a.test.ts',
            assertionResults: [{ status: 'passed' }],
          },
        ],
      }),
      ['packages/lib/src/a.test.ts'],
    );
    expect(only(got).verdict).toBe('inert');
    expect('reason' in only(got)).toBe(false);
  });

  it('calls a test that still passes without the change INERT', () => {
    // The finding. The source is reverted and the test is green anyway, so it
    // is green whether or not the feature exists.
    // 日本語
    // これが指摘になる。ソースを戻してもテストが緑なのだから、機能が存在してもしなくても緑だということ。
    const got = classifyProbeRun(
      0,
      json({
        testResults: [
          {
            name: '/w/packages/lib/src/inert.test.ts',
            assertionResults: [{ status: 'passed' }, { status: 'passed' }],
          },
        ],
      }),
      ['packages/lib/src/inert.test.ts'],
    );
    expect(only(got).verdict).toBe('inert');
    expect(only(got).detail).toContain('does not gate');
  });

  it('calls a real assertion failure GATED', () => {
    const got = classifyProbeRun(
      1,
      json({
        testResults: [
          {
            name: '/w/a.test.ts',
            assertionResults: [{ status: 'failed' }, { status: 'passed' }],
          },
        ],
      }),
      ['a.test.ts'],
    );
    expect(only(got).verdict).toBe('gated');
  });

  // 【補足】以下3件は `vi.spyOn(process, 'platform', 'get')` で実行プラットフォームを偽装し、
  // Windows 形式のパス（バックスラッシュ区切り・大文字小文字の違い）の照合を検証する。
  it('matches Windows result paths to repository-relative probes', () => {
    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('win32');
    try {
      const got = classifyProbeRun(
        0,
        json({
          testResults: [
            {
              name: 'C:\\w\\packages\\lib\\src\\inert.test.ts',
              assertionResults: [{ status: 'passed' }],
            },
          ],
        }),
        ['packages/lib/src/inert.test.ts'],
      );
      expect(only(got).verdict).toBe('inert');
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('matches Windows result paths case-insensitively', () => {
    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('win32');
    try {
      // Windows paths are case-insensitive; a drive letter or 8.3 name reported
      // in different case must still match the git-relative probe, or the file
      // silently reads `inconclusive`.
      // 日本語
      // Windows のパスは大文字小文字を区別しない。ドライブレターや 8.3 形式の名前が違う大文字小文字で
      // 報告されても git 相対のプローブと一致しなければならず、さもないとファイルは黙って `inconclusive` になる。
      const got = classifyProbeRun(
        0,
        json({
          testResults: [
            {
              name: 'C:\\W\\Packages\\Lib\\src\\Inert.test.ts',
              assertionResults: [{ status: 'passed' }],
            },
          ],
        }),
        ['packages/lib/src/inert.test.ts'],
      );
      expect(only(got).verdict).toBe('inert');
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('keeps POSIX matching case-sensitive', () => {
    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('linux');
    try {
      // Case folding is win32-only: on POSIX case is significant, so a
      // different-case name is a different file and must NOT satisfy the probe.
      // 日本語
      // 大文字小文字の畳み込みは win32 限定: POSIX では区別されるので、大文字小文字が違う名前は別のファイルで
      // あり、プローブを満たしてはならない。
      const got = only(
        classifyProbeRun(
          1,
          json({
            testResults: [
              {
                name: '/w/SRC/A.test.ts',
                assertionResults: [{ status: 'failed' }],
              },
            ],
          }),
          ['src/a.test.ts'],
        ),
      );
      expect(got.verdict).toBe('inconclusive');
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('does not treat a POSIX backslash filename as a path separator', () => {
    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('linux');
    try {
      // On POSIX a backslash is a legal filename character. The win32-only
      // normalisation must not run here, or `/w/vendor/other\src/a.test.ts`
      // would collapse into `/w/vendor/other/src/a.test.ts` and satisfy the
      // probe `src/a.test.ts` — taking a neighbour's verdict, exactly what the
      // path-separator boundary exists to prevent.
      // 日本語
      // POSIX ではバックスラッシュはファイル名に使える文字。win32 限定の正規化をここで走らせてはならない。
      // さもないと `/w/vendor/other\src/a.test.ts` が `/w/vendor/other/src/a.test.ts` に潰れ、プローブ
      // `src/a.test.ts` を満たしてしまう —— 隣人の判定を取ることになり、パス区切りの境界が防ぐべきことそのものだ。
      const got = only(
        classifyProbeRun(
          1,
          json({
            testResults: [
              {
                name: '/w/vendor/other\\src/a.test.ts',
                assertionResults: [{ status: 'failed' }],
              },
            ],
          }),
          ['src/a.test.ts'],
        ),
      );
      expect(got.verdict).toBe('inconclusive');
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('does not let a gating test cover for an inert one in the same run', () => {
    // The bug the LIVE run found and the unit tests did not. One `vitest run`
    // covers every probe; a run-level verdict scored BOTH files `gated` because
    // the gating test failed — so every inert test with a working sibling was
    // invisible, which is the exact defect this command exists to find.
    // 日本語
    // 本番の実行で見つかり、単体テストでは見つからなかった不具合。1回の `vitest run` がすべてのプローブを
    // カバーする。実行単位の判定は、ゲートしているテストが失敗したので「両方の」ファイルを `gated` と
    // していた —— そのため、ちゃんと働く兄弟を持つ inert なテストはすべて見えなくなっていた。まさにこの
    // コマンドが見つけるべき欠陥だ。
    const got = classifyProbeRun(
      1,
      json({
        testResults: [
          {
            name: '/w/packages/lib/src/inert.test.ts',
            assertionResults: [{ status: 'passed' }],
          },
          {
            name: '/w/packages/lib/src/gating.test.ts',
            assertionResults: [{ status: 'failed' }],
          },
        ],
      }),
      ['packages/lib/src/inert.test.ts', 'packages/lib/src/gating.test.ts'],
    );
    expect(got.map((r) => [r.file, r.verdict])).toEqual([
      ['packages/lib/src/inert.test.ts', 'inert'],
      ['packages/lib/src/gating.test.ts', 'gated'],
    ]);
  });

  it('does NOT call a compile error GATED', () => {
    // The trap this command would otherwise walk into. Reverting the source
    // routinely breaks the test's own imports — it references a symbol the diff
    // introduced. The runner exits non-zero and collects nothing. That is not
    // the test catching a regression; mistaking it for one would hand back
    // exactly the false assurance we are trying to remove.
    // 日本語
    // 放っておけばこのコマンドが陥る罠。ソースを戻すと、テスト自身の import が壊れることがよくある ——
    // 差分が導入したシンボルを参照しているからだ。ランナーは非0で終了し、何も収集しない。それはテストが
    // 退行を捕まえたのではなく、それを捕まえたと取り違えれば、取り除こうとしている偽りの安心そのものを
    // 返すことになる。
    const got = classifyProbeRun(1, json({ testResults: [] }), ['a.test.ts']);
    expect(only(got).verdict).toBe('inconclusive');
    expect(only(got).detail).toContain('not evidence either way');
  });

  it('is inconclusive on unparseable output, and says why', () => {
    const got = only(
      classifyProbeRun(
        1,
        'ELIFECYCLE npm ERR!',
        ['a.test.ts'],
        'ENOENT: vitest',
      ),
    );
    expect(got.verdict).toBe('inconclusive');
    // The runner's own error is the only thing that explains this outcome;
    // dropping stderr leaves an `inconclusive` nobody can act on.
    // 日本語
    // この結果を説明できるのはランナー自身のエラーだけ。stderr を捨てると、誰も対処できない `inconclusive` が残る。
    expect(got.detail).toContain('ENOENT: vitest');
  });

  it('does not take another file’s verdict by suffix collision', () => {
    // `endsWith(file)` alone matches `/w/vendor/other-src/a.test.ts` for the
    // probe `src/a.test.ts` — and would then report that file's verdict for
    // ours, silently. Match on a path-separator boundary.
    // 日本語
    // `endsWith(file)` だけだと、プローブ `src/a.test.ts` に対して `/w/vendor/other-src/a.test.ts` が一致し ——
    // そのファイルの判定を黙って自分のものとして報告してしまう。パス区切りの境界で照合する。
    const got = only(
      classifyProbeRun(
        1,
        json({
          testResults: [
            {
              name: '/w/vendor/other-src/a.test.ts',
              assertionResults: [{ status: 'failed' }],
            },
          ],
        }),
        ['src/a.test.ts'],
      ),
    );
    // Our file was never collected — that is `inconclusive`, not the neighbour's
    // `gated`.
    // 日本語
    // 自分のファイルは一度も収集されなかった —— それは隣人の `gated` ではなく `inconclusive`。
    expect(got.verdict).toBe('inconclusive');
  });

  it('does not call an all-skipped file INERT', () => {
    // Nothing failed and nothing passed — every test was skipped. Reporting
    // "all 0 test(s) still PASSED" about tests that never executed is the same
    // false assurance in a different costume.
    // 日本語
    // 何も失敗せず何も合格しない —— すべてのテストがスキップされた。一度も実行されていないテストについて
    // 「all 0 test(s) still PASSED」と報告するのは、装いを変えた同じ偽りの安心だ。
    const got = only(
      classifyProbeRun(
        0,
        json({
          testResults: [
            {
              name: '/w/a.test.ts',
              assertionResults: [{ status: 'skipped' }, { status: 'skipped' }],
            },
          ],
        }),
        ['a.test.ts'],
      ),
    );
    expect(got.verdict).toBe('inconclusive');
    expect(got.detail).toContain('none executed');
  });
});

// 【補足】parseAddedLines: `git diff` の出力から、変更後（新しい側）の行番号付きで追加行を抜き出す。
// ミュータント候補の行番号の基礎になるので、ヘッダー行や「\ No newline」行の数え間違いは致命的。
describe('parseAddedLines', () => {
  it('numbers added lines on the NEW side, per post-change path', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -10,0 +11,2 @@ ctx',
      '+first added',
      '+second added',
      '@@ -20 +22,0 @@ ctx',
      '-removed only',
      'diff --git a/src/gone.ts b/src/gone.ts',
      'deleted file mode 100644',
      '--- a/src/gone.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-x',
      '-y',
      'diff --git a/src/b.ts b/src/b.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/b.ts',
      '@@ -0,0 +1 @@',
      '+only line',
      '',
    ].join('\n');
    const got = parseAddedLines(diff);
    // The `index`/`new file mode` header lines sit between hunks; counting
    // them as context would shift every number below by the header count.
    // 日本語
    // `index` / `new file mode` のヘッダー行は hunk の間にある。それをコンテキスト行として数えると、
    // 以下のすべての行番号がヘッダーの行数分ずれてしまう。
    expect(got.get('src/a.ts')).toEqual([11, 12]);
    expect(got.get('src/b.ts')).toEqual([1]);
    // A deletion has no new side and must contribute nothing. （削除行には新しい側が無いので、何も寄与してはならない）
    expect(got.has('src/gone.ts')).toBe(false);
  });

  it('counts context lines, so a default -U3 diff still numbers correctly', () => {
    const diff = [
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -4,3 +4,4 @@',
      ' ctx one',
      '+added',
      ' ctx two',
      ' ctx three',
      '',
    ].join('\n');
    expect(parseAddedLines(diff).get('src/a.ts')).toEqual([5]);
  });

  it('does not count a "\\ No newline" marker as a context line', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -5,0 +6,2 @@',
      '+added line',
      '\\ No newline at end of file',
      '+second added',
    ].join('\n');
    const got = parseAddedLines(diff);
    expect(got.get('src/a.ts')).toEqual([6, 7]);
  });

  it('does not read an added `++ x` line as a file header', () => {
    // `git diff --unified=0` prefixes each added line with `+`, so a spaced
    // pre-increment (`++ count;`) renders as `+++ count;`. Matching `+++ `
    // unconditionally misreads it as a header, drops the line, and attributes
    // every later added line in the file to a phantom path. The next file's
    // real header must still be recognised once its `diff --git` leaves the
    // hunk.
    // 日本語
    // `git diff --unified=0` は追加行の先頭に `+` を付けるので、空白入りの前置インクリメント（`++ count;`）は
    // `+++ count;` と表示される。`+++ ` に無条件で一致させるとそれをヘッダーと誤読して行を落とし、ファイル内の
    // 以降の追加行をすべて幻のパスに帰属させてしまう。次のファイルの本物のヘッダーは、その `diff --git` が
    // hunk を抜けた後で正しく認識されなければならない。
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,0 +2,2 @@ ctx',
      '+++ count;',
      '+tail.clear();',
      'diff --git a/src/b.ts b/src/b.ts',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -0,0 +1 @@',
      '+only line',
      '',
    ].join('\n');
    const got = parseAddedLines(diff);
    expect(got.get('src/a.ts')).toEqual([2, 3]);
    expect(got.get('src/b.ts')).toEqual([1]);
    expect(got.has('count;')).toBe(false);
  });
});

// 【補足】selectMutants: 差分の追加行から、行ごと削除しても構文が壊れない「安全動詞」（clear / delete /
// reset / dispose など）の文を選ぶ。選ばれた文を1つずつ消してテストを走らせるのがミュータントプローブ。
// 偽陽性（消せない行を選ぶ）は実行の無駄や偽の指摘になるため、宣言・制御構文のヘッダー・複数行の断片・
// 文字列やコメント内のテキストを除外するロジックを、多数の具体例で固定している。
// src は行配列を連結するヘルパー、all(n) は 1..n の行番号（すべて追加行扱い）を作るヘルパー。
describe('selectMutants', () => {
  const src = (lines: string[]) => lines.join('\n');
  const all = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

  it('selects the dogfood shape: one safety statement inside a guarded branch', () => {
    // The finding the revert probe is structurally blind to: the sole
    // statement of a not-continued branch. Deleting it leaves `{}` — legal —
    // and the file still carries its other, tested behaviour. The comment
    // above it must not block the walk back to the `{` that proves the line
    // stands alone.
    // 日本語
    // revert プローブが構造的に見えない指摘: 継続しない分岐の唯一の文。それを削除すると `{}` が残る ——
    // 文法上は正しい —— そしてファイルにはテスト済みの他の振る舞いも残る。その上のコメントが、その行が
    // 単独で立っていることを示す `{` まで遡る走査を妨げてはならない。
    const content = src([
      'export function onPrompt(continued: boolean) {',
      '  if (!continued) {',
      "    // an abandoned task's todos must not bleed into a new prompt",
      '    reminders.clear();',
      '  }',
      '}',
      '',
    ]);
    const { selected: got } = selectMutants([
      {
        file: 'src/todo.ts',
        content,
        addedLines: [2, 3, 4, 5],
        hasNewTests: false,
      },
    ]);
    expect(got).toEqual([
      { file: 'src/todo.ts', line: 4, statement: 'reminders.clear();' },
    ]);
  });

  it('matches the whole safety-verb set', () => {
    const content = src([
      'cache.delete(key);',
      'state.reset();',
      'ctrl.abort();',
      "emitter.removeListener('tick', onTick);",
      'timer.unref();',
      'this.pending = [];',
      'this.timers = new Map();',
      'this.subs = new Map<string, Sub>();',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(8), hasNewTests: false },
    ]);
    expect(got.map((c) => c.line)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('matches Set, WeakMap, and WeakSet reassignments', () => {
    const content = src([
      'this.set = new Set();',
      'this.wm = new WeakMap();',
      'this.ws = new WeakSet();',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(3), hasNewTests: false },
    ]);
    expect(got.map((c) => c.line)).toEqual([1, 2, 3]);
  });

  it('skips a modifier-less class field that only looks like an assignment', () => {
    // `cache = new Map();` in a class body matches the safety-verb set and
    // balances its delimiters, but it is a field DECLARATION: deleting it breaks
    // the compile (a wasted run) or, if unused, survives and files a false
    // finding. A statement inside a method body is enclosed by the method's
    // brace, not the class's, and must still be selected.
    // 日本語
    // クラス本体の `cache = new Map();` は安全動詞の集合に一致し区切り記号の対応も取れているが、これは
    // フィールドの「宣言」だ: 削除するとコンパイルが壊れる（無駄な実行）か、未使用なら生き残って偽の指摘になる。
    // メソッド本体の中の文はクラスではなくメソッドの波括弧に囲まれており、引き続き選択されなければならない。
    const content = src([
      'class Store {',
      '  cache = new Map();',
      '  reset() {',
      '    this.cache.clear();',
      '  }',
      '}',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(6), hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 4, statement: 'this.cache.clear();' },
    ]);
  });

  it('skips a class field when the class header spans multiple lines', () => {
    const content = src([
      'class Store',
      '  extends Base',
      '{',
      '  cache = new Map();',
      '  reset() {',
      '    this.cache.clear();',
      '  }',
      '}',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(8), hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 6, statement: 'this.cache.clear();' },
    ]);
  });

  it('skips a class field when the extends clause has an inline object type', () => {
    // `extends Base<{ foo: string }>` has balanced braces on its own line.
    // The backward walk must not break there — only a net-unbalanced brace
    // (a real block boundary) stops it — or the `class` keyword on the line
    // above is never reached and the field is admitted.
    // 日本語
    // `extends Base<{ foo: string }>` はその行の中で波括弧の対応が取れている。後ろ向きの走査はそこで止まっては
    // ならない —— 正味で対応の取れていない波括弧（本物のブロック境界）だけが走査を止める —— さもないと
    // 上の行の `class` キーワードに到達せず、フィールドが候補に入ってしまう。
    const content = src([
      'class Store',
      '  extends Base<{ foo: string }>',
      '{',
      '  cache = new Map();',
      '  reset() {',
      '    this.cache.clear();',
      '  }',
      '}',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(8), hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 6, statement: 'this.cache.clear();' },
    ]);
  });

  it('selects a method-body statement when the method is the first class member', () => {
    // The backward walk from the method's `{` reaches `class Store {` on the
    // very first step. The `[;{}]` stop must fire before the `class` match on
    // that same line, or the walk overshoots into the class header and rejects
    // a statement that is inside the method body, not the class body.
    // 日本語
    // メソッドの `{` からの後ろ向きの走査は、最初の一歩で `class Store {` に到達する。`[;{}]` による停止は
    // 同じ行の `class` への一致より先に発火しなければならず、さもないと走査がクラスヘッダーまで行き過ぎ、
    // クラス本体ではなくメソッド本体の中にある文を拒否してしまう。
    const content = src([
      'class Store {',
      '  reset() {',
      '    this.cache.clear();',
      '  }',
      '}',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(5), hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 3, statement: 'this.cache.clear();' },
    ]);
  });

  it('skips what it cannot delete whole — declarations, headers, fragments', () => {
    // Every line here contains a safety verb; none is a deletable statement.
    // False negatives are fine, but each false positive wastes a suite run —
    // or worse, `if (stale)` above a call would silently rebind the NEXT
    // statement to the `if` when the call is deleted.
    // 日本語
    // ここのどの行にも安全動詞が含まれるが、削除できる文は1つも無い。偽陰性（見逃し）は構わないが、偽陽性は
    // 1回ごとにスイート実行を無駄にする —— さらに悪いことに、呼び出しの上の `if (stale)` は、呼び出しを
    // 削除すると「次の」文を黙って `if` に結び付け直してしまう。
    const content = src([
      'const fresh = new Map();', // declaration （宣言なので削除できない）
      'if (done) pending.delete(id);', // control-flow header on the line （同じ行に制御構文のヘッダーがある）
      'register(', // opener … （開き部分 …）
      '  bar.clear(),', // … argument, not `;`-terminated （… 引数で、`;` で終わっていない）
      ');', // … tail （… 末尾）
      'chain', // receiver … （レシーバ …）
      '  .clear();', // … fluent tail, starts with `.` （… メソッドチェーンの末尾で `.` から始まる）
      'const n = base +', // continuation … （継続行の先頭 …）
      '  offsets.delete(k);', // … its tail （… その末尾）
      'if (stale)', // brace-less if … （波括弧なしの if …）
      '  cache.clear();', // … its sole statement （… その唯一の文）
      'this.items = [1];', // not reassignment-to-EMPTY （「空への」再代入ではない）
      'this.map = new Map(entries);', // not reassignment-to-empty either （これも空への再代入ではない）
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(13), hasNewTests: false },
    ]);
    expect(got).toEqual([]);
  });

  it('rejects a multi-statement line even when a safety verb matches', () => {
    // Two statements on one line: deleting the whole line removes BOTH, and
    // the extra deletion can MASK a missing test on the safety verb.
    // 日本語
    // 1行に2つの文: 行全体を削除すると「両方」消え、余分な削除が安全動詞に対するテストの欠落を覆い隠しうる。
    const content = src([
      'export function reset() {',
      "  this.cache.clear(); this.emit('reset');",
      '  live.clear();',
      '}',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: [2, 3], hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 3, statement: 'live.clear();' },
    ]);
  });

  it('skips safety-verb text inside template literals and comment blocks', () => {
    // Deleting a line of string or commented-out code changes no behaviour, so
    // its mutant would ALWAYS survive — a guaranteed false finding.
    // 日本語
    // 文字列やコメントアウトされたコードの行を削除しても振る舞いは変わらないので、そのミュータントは
    // 「常に」生き残る —— 確実に偽の指摘になる。
    const content = src([
      'const brief = `',
      '  sessions.clear();',
      '`;',
      '/*',
      'old.clear();',
      '*/',
      'live.clear();',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(7), hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 7, statement: 'live.clear();' },
    ]);
  });

  it('keeps line accounting across a string that swallows its line end', () => {
    // A `\`-continued string is legal JS whose literal contains the newline. A
    // scanner that consumes that newline drops one per-line flag and every
    // later line reads its NEIGHBOUR's literal-state — here that would admit
    // line 4, which starts inside a block comment: deleting it removes the
    // `*/` and comments out the code below, a mutant nobody asked for.
    // 日本語
    // `\` で継続する文字列は、リテラルが改行を含む合法な JS だ。その改行を消費してしまうスキャナーは行ごとの
    // フラグを1つ落とし、以降のすべての行が「隣の」行のリテラル状態を読むことになる —— ここでは
    // ブロックコメントの内側から始まる4行目を候補に入れてしまう: それを削除すると `*/` が消え、下のコードが
    // コメントアウトされる。誰も頼んでいないミュータントだ。
    const content = src([
      "const s = 'weird \\",
      "tail';",
      '/* block',
      'note */ cache.clear();',
      'after.clear();',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(5), hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 5, statement: 'after.clear();' },
    ]);
  });

  it('keeps line accounting across a backslash-continued template literal', () => {
    // The template-state escape skip must not swallow a `\`-continued line's
    // newline: doing so drops a per-line flag and shifts every later verdict
    // onto its neighbour — here that would admit line 4, which starts inside a
    // block comment, so deleting it removes the `*/` and comments out the code
    // below. Mirrors the single-quote case above for the template branch.
    // 日本語
    // テンプレート状態のエスケープ読み飛ばしが、`\` 継続行の改行を飲み込んではならない: そうすると行ごとの
    // フラグが落ち、以降のすべての判定が隣の行にずれる —— ここではブロックコメント内から始まる4行目を候補に
    // 入れてしまい、削除すると `*/` が消えて下のコードがコメントアウトされる。上のシングルクォートの
    // ケースを、テンプレート分岐について鏡写しにしたもの。
    const content = src([
      'const brief = `weird \\',
      'tail`;',
      '/* block',
      'note */ cache.clear();',
      'after.clear();',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(5), hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 5, statement: 'after.clear();' },
    ]);
  });

  it('does not let a nested template inside ${} close the outer literal', () => {
    // A backtick inside a `${…}` interpolation opens a NESTED template.
    // Reading it as the outer close marks the outer literal's remaining lines
    // as code, and the template TEXT `baz.clear();` becomes a candidate whose
    // deletion compiles and survives — a false finding filed against string
    // content. Real code after the outer literal must still be selected.
    // 日本語
    // `${…}` 補間の中のバッククォートは「入れ子の」テンプレートを開く。それを外側の閉じと読むと、外側の
    // リテラルの残りの行がコードと見なされ、テンプレートの「テキスト」`baz.clear();` が候補になる。その削除は
    // コンパイルが通り生き残る —— 文字列の中身に対する偽の指摘だ。外側のリテラルの後の本物のコードは
    // 引き続き選択されなければならない。
    const content = src([
      'const x = `foo ${`bar;',
      'baz.clear();',
      '`} qux`;',
      'after.clear();',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(4), hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 4, statement: 'after.clear();' },
    ]);
  });

  it('does not let a regex literal in an interpolation swallow later code', () => {
    // A regex literal is not a string: skipping from the `'` in `/'/g` to a
    // matching quote runs past the interpolation's `}` (no closing quote on the
    // line), so the scanner never leaves the template, its end state is not
    // `code`, and a real safety statement on the next line is silently dropped.
    // Not skipping quotes inside an interpolation keeps the brace depth honest;
    // the statement must be selected.
    // 日本語
    // 正規表現リテラルは文字列ではない: `/'/g` の `'` から対応するクォートまで読み飛ばすと、補間の `}` を
    // 越えて走ってしまい（その行に閉じクォートが無い）、スキャナーはテンプレートから抜けず、終了状態が
    // `code` にならず、次の行の本物の安全文が黙って落とされる。補間の中ではクォートを読み飛ばさないことで
    // 波括弧の深さが正しく保たれる。その文は選択されなければならない。
    const content = src([
      'const q = `${x.replace(/\'/g, "")}`;',
      'items.clear();',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(2), hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 2, statement: 'items.clear();' },
    ]);
  });

  it('does not let a } in nested-template text close the outer interpolation', () => {
    // A `}` in a nested template's TEXT (not its own interpolation) must not
    // decrement the outer interpDepth. Without the nested-template sub-scan,
    // the depth drops to 0 and the nested close backtick reads as the outer
    // close, admitting the outer literal's remaining text as code.
    // 日本語
    // 入れ子のテンプレートの「テキスト」（その補間ではない）にある `}` は、外側の interpDepth を減らしては
    // ならない。入れ子テンプレートの下位走査が無いと、深さが0に落ち、入れ子の閉じバッククォートが外側の
    // 閉じと読まれ、外側のリテラルの残りのテキストがコードとして扱われてしまう。
    const content = src([
      'const x = `a${x + `b } c`}d',
      'items.clear();',
      '`;',
      'after.clear();',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(4), hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 4, statement: 'after.clear();' },
    ]);
  });

  it('keeps outer-template text after a nested template whose text holds a }', () => {
    // The #8020 trigger. A `}` in the nested template's TEXT must not read as
    // the end of the outer interpolation: with a depth counter it drained the
    // depth to zero, the nested close backtick then read as the OUTER close,
    // and the template text `sessions.clear();` — a non-executable line —
    // became a deletion mutant whose survival was a guaranteed false finding.
    // 日本語
    // #8020 の引き金。入れ子テンプレートのテキストにある `}` を外側の補間の終わりと読んではならない:
    // 深さカウンタ方式ではそれで深さが0まで減り、入れ子の閉じバッククォートが「外側の」閉じと読まれ、
    // テンプレートのテキスト `sessions.clear();` —— 実行されない行 —— が削除ミュータントになり、その生存は
    // 確実に偽の指摘だった。
    const content = src([
      'const x = `text ${ foo(`nested }`) };',
      'sessions.clear();',
      '`;',
      'after.clear();',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(4), hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 4, statement: 'after.clear();' },
    ]);
  });

  it('tracks a nested template inside a nested interpolation (two levels)', () => {
    // Same trigger one level deeper: the deep template's text `}` must only be
    // text. A single nesting counter cannot represent this — it mis-assigns
    // the `}` to the nested interpolation, reads the rest of the line out of
    // phase, and either admits the template text `sessions.clear();` or ends
    // the scan derailed and silently drops the REAL candidate on line 4. Only
    // a stack of template/interpolation frames gets both lines right.
    // 日本語
    // 同じ引き金をもう1段深くしたもの: 深いテンプレートのテキストの `}` はテキストでしかあってはならない。
    // 単一の入れ子カウンタではこれを表現できない —— `}` を入れ子の補間に誤って割り当て、行の残りを位相を
    // ずらして読み、テンプレートのテキスト `sessions.clear();` を候補に入れるか、走査が脱線したまま終わって
    // 4行目の「本物の」候補を黙って落とす。両方の行を正しく扱えるのは、テンプレート/補間のフレームの
    // スタックだけだ。
    const content = src([
      'const x = `text ${ foo(`nested ${ bar(`deep }`) } tail`) };',
      'sessions.clear();',
      '`;',
      'after.clear();',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(4), hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 4, statement: 'after.clear();' },
    ]);
  });

  it('treats a lone ${ left unclosed at EOF as a derailed scan, not code', () => {
    // An interpolation that never closes leaves every later line's state
    // unknowable. The scan must end non-`code` so the file's candidates are
    // dropped (and disclosed), never trusted.
    // 日本語
    // 閉じない補間は、以降のすべての行の状態を知りえなくする。走査は非 `code` の状態で終わり、
    // そのファイルの候補は信頼されずに捨てられ（そして開示され）なければならない。
    const content = src(['const x = `text ${ foo(', 'sessions.clear();', '']);
    const { selected, derailed } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(2), hasNewTests: false },
    ]);
    expect(selected).toEqual([]);
    expect(derailed).toEqual(['src/s.ts']);
  });

  it('does not read a single-line nested-template interpolation as code', () => {
    // The same nesting on one line: skipping from the outer backtick to the
    // NEXT backtick exposes the inner template's content (`key.reset(`) as
    // code, so a verb that is actually string content matches and a valid
    // template assignment is selected and deleted — a wasted run and a false
    // finding.
    // 日本語
    // 同じ入れ子を1行で: 外側のバッククォートから「次の」バッククォートまで読み飛ばすと、内側テンプレートの
    // 中身（`key.reset(`）がコードとして露出し、実際には文字列の中身である動詞が一致して、正しい
    // テンプレート代入が選択・削除される —— 無駄な実行と偽の指摘になる。
    const content = src([
      'export function summarize(entries: Entry[]) {',
      "  summary = `Results: ${entries.map((e) => `key.reset(${e.id})`).join('; ')};`;",
      '  live.clear();',
      '}',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: [2, 3], hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 3, statement: 'live.clear();' },
    ]);
  });

  it('rejects a class field below a template whose text contains a brace', () => {
    // The class-body walk reads code lines, not raw text: a multi-line
    // template whose CONTENT holds an unmatched `{` (agent briefs embed JSON
    // examples) would otherwise read as an opening brace, stop the walk before
    // the class header, and admit the field — deleting a declaration, not a
    // cleanup. The method-body statement below it must still be selected.
    // 日本語
    // クラス本体の走査は生のテキストではなく「コード行」を読む: 内容に対応の無い `{` を含む複数行テンプレート
    // （エージェントへの指示書は JSON の例を埋め込む）は、そうしないと開き波括弧と読まれ、クラスヘッダーの前で
    // 走査を止め、フィールドを候補に入れてしまう —— 後始末ではなく宣言を削除することになる。その下の
    // メソッド本体の文は引き続き選択されなければならない。
    const content = src([
      'class Store {',
      '  brief = `',
      '    docs with { brace',
      '  `;',
      '  cache = new Map();',
      '  reset() {',
      '    this.cache.clear();',
      '  }',
      '}',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: all(9), hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 7, statement: 'this.cache.clear();' },
    ]);
  });

  it('sees through a trailing comment on the candidate and its predecessor', () => {
    // The end-anchored checks run on the code portion only. A trailing comment
    // must not hide the candidate's `;` (dropping a genuine reset) nor the
    // predecessor's statement end — `reminders.clear(); // why` is exactly the
    // dogfood shape this probe was built to catch.
    // 日本語
    // 末尾固定のチェックはコード部分だけに対して行う。行末コメントが候補の `;` を隠したり（本物のリセットを
    // 落とす）、直前の文の終わりを隠したりしてはならない —— `reminders.clear(); // why` はまさにこのプローブが
    // 捕まえるために作られたドッグフーディングの形だ。
    // 【補足】下の配列内の `// prepare` `// why` は文字列リテラルの一部（テスト入力）であり、コメントではない。
    const content = src([
      'export function reset() {',
      '  const x = setup(); // prepare',
      '  reminders.clear(); // why',
      '}',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: [2, 3], hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 3, statement: 'reminders.clear(); // why' },
    ]);
  });

  it('does not select a safety verb that only appears inside a string', () => {
    // A verb inside a string is not a statement: deleting the line removes a
    // log call, the suite stays green, and a misleading `mutant-survived`
    // finding is filed — a false positive that also burns a suite run.
    // 日本語
    // 文字列の中の動詞は文ではない: その行を削除するとログ呼び出しが消え、スイートは緑のまま、誤解を招く
    // `mutant-survived` の指摘が出される —— スイート実行も1回無駄にする偽陽性だ。
    const content = src([
      'export function report() {',
      '  logger.info("sessions.clear() done");',
      '  live.clear();',
      '}',
      '',
    ]);
    const { selected: got } = selectMutants([
      { file: 'src/s.ts', content, addedLines: [2, 3], hasNewTests: false },
    ]);
    expect(got).toEqual([
      { file: 'src/s.ts', line: 3, statement: 'live.clear();' },
    ]);
  });

  it('discards ALL candidates from a file whose scan derails, and names the file', () => {
    // A backtick inside a regex literal flips the scanner into template state
    // through to EOF. Even the valid candidate before the derailment is
    // discarded — the scan is untrustworthy past it, and over-rejecting is the
    // cheap error. The file comes back in `derailed` so the caller can
    // disclose the dropped candidates instead of reporting a silent zero. A
    // clean sibling file's candidates are unaffected.
    // 日本語
    // 正規表現リテラルの中のバッククォートは、スキャナーを EOF までテンプレート状態に切り替えてしまう。
    // 脱線より前の正しい候補でさえ捨てられる —— その先の走査は信頼できず、拒否しすぎる方が安い誤りだからだ。
    // ファイルは `derailed` で返されるので、呼び出し側は黙った0件を報告する代わりに、捨てた候補を開示できる。
    // 問題の無い兄弟ファイルの候補は影響を受けない。
    const content = src([
      'state.clear();',
      'const re = /`/;',
      'other.clear();',
      '',
    ]);
    const { selected, derailed } = selectMutants([
      { file: 'src/s.ts', content, addedLines: [1, 2, 3], hasNewTests: false },
      {
        file: 'src/clean.ts',
        content: src(['live.clear();', '']),
        addedLines: [1],
        hasNewTests: false,
      },
    ]);
    expect(selected).toEqual([
      { file: 'src/clean.ts', line: 1, statement: 'live.clear();' },
    ]);
    expect(derailed).toEqual(['src/s.ts']);
  });

  it('caps at MAX_MUTANTS, preferring files that also have new tests', () => {
    const line = (i: number) => `store${i}.clear();`;
    const content = src([...all(5).map(line), '']);
    const { selected: got, skippedForCap } = selectMutants([
      // Diff order says untested first; the preference must still put every
      // candidate from the tested file ahead of it, and the cap then keeps
      // the untested file's EARLIEST lines.
      // 日本語
      // 差分の順序ではテストの無いファイルが先だが、優先順位付けにより、テストのあるファイルの候補がすべて
      // その前に来なければならず、そのうえで上限はテストの無いファイルの「最も早い」行を残す。
      {
        file: 'src/untested.ts',
        content,
        addedLines: all(5),
        hasNewTests: false,
      },
      { file: 'src/tested.ts', content, addedLines: all(5), hasNewTests: true },
    ]);
    expect(MAX_MUTANTS).toBe(8);
    expect(got).toHaveLength(8);
    expect(skippedForCap).toBe(2);
    expect(got.slice(0, 5).map((c) => c.file)).toEqual(
      Array(5).fill('src/tested.ts'),
    );
    expect(got.slice(5).map((c) => [c.file, c.line])).toEqual([
      ['src/untested.ts', 1],
      ['src/untested.ts', 2],
      ['src/untested.ts', 3],
    ]);
  });
});

// 【補足】hasCollocatedNewTest: ソースファイル（file.ts）と同じディレクトリに、同じ語幹の新しいテスト
// （file.test.ts / file.spec.ts）が差分に含まれるかを判定する。ミュータント候補の優先順位付けに使う。
describe('hasCollocatedNewTest', () => {
  it('pairs file.ts with its collocated file.test.ts / file.spec.ts', () => {
    expect(
      hasCollocatedNewTest('packages/cli/src/x.ts', [
        'packages/cli/src/x.test.ts',
      ]),
    ).toBe(true);
    expect(
      hasCollocatedNewTest('packages/cli/src/x.ts', [
        'packages/cli/src/x.spec.ts',
      ]),
    ).toBe(true);
    expect(
      hasCollocatedNewTest('packages/cli/src/Comp.tsx', [
        'packages/cli/src/Comp.test.tsx',
      ]),
    ).toBe(true);
  });

  it('does not pair across directories or by basename suffix', () => {
    expect(
      hasCollocatedNewTest('packages/cli/src/x.ts', [
        'packages/core/src/x.test.ts',
      ]),
    ).toBe(false);
    // `xy.test.ts` must not satisfy `y.ts` — stem equality, not endsWith. （`xy.test.ts` が `y.ts` を満たしてはならない —— endsWith ではなく語幹（stem）の一致で判定する）
    expect(
      hasCollocatedNewTest('packages/cli/src/y.ts', [
        'packages/cli/src/xy.test.ts',
      ]),
    ).toBe(false);
  });
});

// 【補足】collocatedProbe: プローブ集合の中から、ソースファイルと同じ場所にあるテストのパスを返す。
describe('collocatedProbe', () => {
  it('returns the collocated test path when one is in the probe set', () => {
    expect(
      collocatedProbe('packages/cli/src/x.ts', [
        'packages/cli/src/other.test.ts',
        'packages/cli/src/x.test.ts',
      ]),
    ).toBe('packages/cli/src/x.test.ts');
    expect(
      collocatedProbe('packages/cli/src/x.ts', ['packages/cli/src/x.spec.ts']),
    ).toBe('packages/cli/src/x.spec.ts');
  });

  it('returns undefined when no collocated test is probed', () => {
    // A different directory, or a basename-suffix collision, is not collocated. （別ディレクトリや、ファイル名の末尾がたまたま一致するものは collocated ではない）
    expect(
      collocatedProbe('packages/cli/src/x.ts', [
        'packages/core/src/x.test.ts',
        'packages/cli/src/xy.test.ts',
      ]),
    ).toBeUndefined();
  });
});

describe('runnerFailureReason', () => {
  // Driven through the real spawnSync rather than hand-written strings: the
  // version this replaced matched a message the code never emits, and a
  // fabricated fixture is exactly what let that pass.
  // 日本語
  // 手書きの文字列ではなく本物の spawnSync を通して動かす: これが置き換えた版は、コードが決して出さない
  // メッセージに一致させており、作り物のフィクスチャこそがそれを通してしまった原因だった。
  // 【補足】runnerFailureReason は spawnSync の結果から「締め切りで kill された」「起動できなかった」などの
  // 失敗理由を文章にする関数。
  it('calls a suite killed at the deadline one that did not survive', () => {
    const r = spawnSync(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 5000)'],
      { timeout: 300, encoding: 'utf8' },
    );
    // What node actually reports, and why the old message match failed:
    // `error` is set on a timeout, so the throw never reaches a
    // "runner killed by" sentence.
    // 日本語
    // node が実際に報告するもので、古いメッセージ照合が失敗した理由: タイムアウト時は `error` が設定される
    // ので、"runner killed by" の文に到達しない。
    expect(r.error?.message).toContain('ETIMEDOUT');
    expect(runnerFailureReason(r)).toBe('runner-died');
  });

  it('calls a runner that could not start one that never ran', () => {
    const r = spawnSync('/nonexistent/vitest-bin', [], { encoding: 'utf8' });
    expect(r.error?.message).toContain('ENOENT');
    expect(r.signal).toBeNull();
    expect(runnerFailureReason(r)).toBe('not-run');
  });

  it('calls a plain failure before any spawn one that never ran', () => {
    expect(runnerFailureReason({})).toBe('not-run');
  });
});

// 【補足】collocatedNotGreenDetail: ソースと同じ場所にあるテストがベースラインで緑でなかったとき、
// なぜそのファイルの判定を保留するのかを、ベースラインでの分類（赤・未収集・スキップ等）に応じた
// 正確な文章で説明する関数。誤った説明（import エラーでないのに import エラーと言う等）を防ぐ。
describe('collocatedNotGreenDetail', () => {
  const perFile = [
    { file: 'packages/cli/src/red.test.ts', verdict: 'gated' as const },
    {
      file: 'packages/cli/src/empty.test.ts',
      verdict: 'inconclusive' as const,
      // The union requires it, which is the point: a fixture cannot stand for
      // an untagged `inconclusive` because the code cannot produce one.
      // 日本語
      // 型（ユニオン型）がそれを要求しており、そこが要点: コードはタグの無い `inconclusive` を生成できないので、
      // フィクスチャもそれを代表できない。
      reason: 'no-tests' as const,
    },
  ];

  it('says the test was red when the baseline collected it and it failed', () => {
    // The case that produced this function: on PR #8368 AuthDialog.test.tsx
    // compiled and ran 26 tests, one of which failed. Reporting that as an
    // import error sends the reader to a file that imports fine.
    // 日本語
    // この関数を生んだケース: PR #8368 で AuthDialog.test.tsx はコンパイルされ 26 件のテストを実行し、
    // うち1件が失敗した。それを import エラーと報告すると、読み手を問題なく import できるファイルへ向かわせてしまう。
    const detail = collocatedNotGreenDetail(
      'mutant',
      'packages/cli/src/red.test.ts',
      perFile,
    );
    expect(detail).toContain('was RED there');
    expect(detail).not.toContain('compile or import error');
  });

  it.each(['not-run', 'runner-died', 'control-failed'] as const)(
    'refuses to explain %s, which a baseline entry cannot carry',
    (reason) => {
      // These are set on the run-level results array, never by
      // classifyProbeRun. Rendered inside this sentence, `control-failed`
      // would read "did not run green … it read green there".
      // 日本語
      // これらは実行単位の結果配列に設定されるもので、classifyProbeRun が設定することはない。この文の中に
      // 埋め込むと、`control-failed` は「緑で実行されなかった … そこでは緑と読まれた」という矛盾した文になる。
      const detail = collocatedNotGreenDetail(
        'mutant',
        'packages/cli/src/x.test.ts',
        [
          {
            file: 'packages/cli/src/x.test.ts',
            verdict: 'inconclusive' as const,
            reason,
          },
        ],
      );
      expect(detail).toContain('the baseline did not classify it');
      expect(detail).toContain('does not apply');
    },
  );

  it('refuses to explain a probe the baseline reported GREEN', () => {
    // `inert` is what greenProbes is built from, so this sentence does not
    // apply to it. The production caller cannot get here; the export can, and
    // a fluent claim contradicting the measurement is worse than saying so.
    // 日本語
    // `inert` は greenProbes の構成元なので、この文は当てはまらない。本番の呼び出し元はここに来られないが、
    // export された関数としては来られる。測定と矛盾する流暢な主張は、そうだと正直に言うより悪い。
    const detail = collocatedNotGreenDetail(
      'mutant',
      'packages/cli/src/green.test.ts',
      [{ file: 'packages/cli/src/green.test.ts', verdict: 'inert' as const }],
    );
    expect(detail).toContain('reported it GREEN');
    expect(detail).toContain('does not apply');
  });

  it('says the baseline never reported a probe it has no entry for', () => {
    // Absent is an evidentiary hole, never the claim that its tests failed —
    // and not the claim that it collected nothing either, which is a
    // measurement the baseline never took.
    // 日本語
    // 欠落は証拠の穴であって、決して「そのテストが失敗した」という主張ではない —— そして「何も収集しなかった」
    // という主張でもない。それはベースラインが一度も行っていない測定だ。
    const detail = collocatedNotGreenDetail(
      'mutant',
      'packages/cli/src/absent.test.ts',
      perFile,
    );
    expect(detail).toContain('did not report it');
    expect(detail).not.toContain('RED');
  });

  it.each([
    ['no-output', 'produced no parseable output', 'nothing at all is known'],
    ['no-tests', 'collected no tests there', 'compile or import error'],
    ['all-skipped', 'executed none of them', 'collected tests there'],
    [
      'not-in-results',
      'produced results there but none for it',
      'a path that did not match',
    ],
  ])(
    'names %s as the reason rather than guessing one',
    (reason, phrase, alsoPhrase) => {
      const detail = collocatedNotGreenDetail(
        'mutant',
        'packages/cli/src/x.test.ts',
        [
          {
            file: 'packages/cli/src/x.test.ts',
            verdict: 'inconclusive' as const,
            reason: reason as ProbeReason,
          },
        ],
      );
      expect(detail).toContain(phrase);
      expect(detail).toContain(alsoPhrase);
      // The runner falling over is not a compile error, and the message that
      // says so is the whole point of carrying the reason.
      // 日本語
      // ランナーが倒れたことはコンパイルエラーではなく、そう言うメッセージこそが理由を持ち回る意味のすべてだ。
      if (reason === 'no-output') {
        expect(detail).not.toContain('compile or import error');
      }
    },
  );

  it('names the probe and what the passing probes cannot show, per kind', () => {
    expect(
      collocatedNotGreenDetail(
        'mutant',
        'packages/cli/src/red.test.ts',
        perFile,
      ),
    ).toBe(
      "this mutant's collocated test packages/cli/src/red.test.ts did not run green in the unmutated baseline — it was RED there, so the remaining probes passing cannot show the statement is uncovered",
    );
    expect(
      collocatedNotGreenDetail('hunk', 'packages/cli/src/red.test.ts', perFile),
    ).toContain('cannot show the hunk is uncovered');
  });
});

// 【補足】heldForRedCollocatedTest: ミュータントと hunk の両ループが共通で行う判断 ——
// 「そのファイルの collocated テストがベースラインで緑でなければ判定を保留（inconclusive）する」—— を
// 1つの関数にまとめたもの。保留するなら理由の文字列、保留しないなら undefined を返す。
describe('heldForRedCollocatedTest — the one decision both loops make', () => {
  const perFile = [
    {
      file: 'packages/cli/src/x.test.ts',
      verdict: 'gated' as const,
    },
    {
      file: 'packages/cli/src/ok.test.ts',
      verdict: 'inert' as const,
    },
  ];
  const probes = ['packages/cli/src/x.test.ts', 'packages/cli/src/ok.test.ts'];

  it('holds when the collocated test was not green, and explains why', () => {
    const detail = heldForRedCollocatedTest(
      'mutant',
      'packages/cli/src/x.ts',
      probes,
      ['packages/cli/src/ok.test.ts'],
      perFile,
    );
    expect(detail).toContain('was RED there');
    expect(detail).toContain('packages/cli/src/x.test.ts');
  });

  it('does not hold when the collocated test was green', () => {
    expect(
      heldForRedCollocatedTest(
        'hunk',
        'packages/cli/src/ok.ts',
        probes,
        ['packages/cli/src/ok.test.ts'],
        perFile,
      ),
    ).toBeUndefined();
  });

  it('does not hold when the file has no collocated probe at all', () => {
    // No covering test was measured either way, so this guard has nothing to
    // say — the other probes decide.
    // 日本語
    // どちらにせよ覆うテストが測定されていないので、このガードに言うことは無い —— 他のプローブが決める。
    expect(
      heldForRedCollocatedTest(
        'mutant',
        'packages/cli/src/untested.ts',
        probes,
        [],
        perFile,
      ),
    ).toBeUndefined();
  });
});

// 【補足】classifyMutantRun: 1つのミュータント（文を削除した版）の実行結果を、ファイル単位の分類を
// 集約して killed（どれかが赤 = 削除が検出された）/ survived（すべて緑のまま）/ inconclusive に分ける。
describe('classifyMutantRun', () => {
  // Verdicts flow through the SAME per-file classifier the revert probe uses,
  // so these fixtures are the vitest-JSON shapes classifyProbeRun already
  // understands — what is under test is the mutant-level aggregation.
  // 日本語
  // 判定は revert プローブが使うのと「同じ」ファイル単位の分類器を通るので、これらのフィクスチャは
  // classifyProbeRun がすでに理解している vitest JSON の形だ —— 検証対象はミュータント単位の集約である。
  const perFile = (exit: number, json: unknown, probes: string[]) =>
    classifyProbeRun(exit, JSON.stringify(json), probes);

  it('SURVIVED when every affected test still passes', () => {
    const got = classifyMutantRun(
      perFile(
        0,
        {
          testResults: [
            { name: '/w/a.test.ts', assertionResults: [{ status: 'passed' }] },
          ],
        },
        ['a.test.ts'],
      ),
    );
    expect(got).toBe('survived');
  });

  it('KILLED when any assertion fails — the deletion was caught', () => {
    const got = classifyMutantRun(
      perFile(
        1,
        {
          testResults: [
            { name: '/w/a.test.ts', assertionResults: [{ status: 'passed' }] },
            { name: '/w/b.test.ts', assertionResults: [{ status: 'failed' }] },
          ],
        },
        ['a.test.ts', 'b.test.ts'],
      ),
    );
    expect(got).toBe('killed');
  });

  it('INCONCLUSIVE when the mutant breaks the compile, never killed', () => {
    // The revert probe's trap, inherited: a run that collected nothing is not
    // a test catching the deletion.
    // 日本語
    // revert プローブの罠を引き継いでいる: 何も収集しなかった実行は、テストが削除を捕まえたことにはならない。
    const got = classifyMutantRun(
      perFile(1, { testResults: [] }, ['a.test.ts']),
    );
    expect(got).toBe('inconclusive');
  });

  it('does not let a green sibling upgrade a non-collected file to SURVIVED', () => {
    // The file that failed to collect might be the very one that would have
    // caught the deletion — "survived" requires every file to have run.
    // 日本語
    // 収集に失敗したファイルこそ、削除を捕まえたはずのファイルかもしれない —— "survived" には全ファイルが
    // 実行されたことが必要。
    const got = classifyMutantRun(
      perFile(
        0,
        {
          testResults: [
            { name: '/w/a.test.ts', assertionResults: [{ status: 'passed' }] },
          ],
        },
        ['a.test.ts', 'b.test.ts'],
      ),
    );
    expect(got).toBe('inconclusive');
  });

  it('a kill outranks an inconclusive sibling — red is red', () => {
    const got = classifyMutantRun(
      perFile(
        1,
        {
          testResults: [
            { name: '/w/a.test.ts', assertionResults: [{ status: 'failed' }] },
          ],
        },
        ['a.test.ts', 'b.test.ts'],
      ),
    );
    expect(got).toBe('killed');
  });

  it('an empty run proves nothing', () => {
    expect(classifyMutantRun([])).toBe('inconclusive');
  });
});

// 【補足】fitsAnotherMutantRun: 締め切りまでに、もう1回ミュータント実行を行う余裕があるかを判定する
// （revert プローブ用の時間は締め切り側で予約済み）。
describe('fitsAnotherMutantRun', () => {
  it('requires room for one more mutant run — the revert is reserved by the deadline', () => {
    expect(fitsAnotherMutantRun(60_000, 60_000)).toBe(true);
    expect(fitsAnotherMutantRun(59_999, 60_000)).toBe(false);
    expect(fitsAnotherMutantRun(0, 60_000)).toBe(false);
  });
});

// 【補足】splitDiffIntoHunks: unified diff をファイルヘッダー付きの hunk 単位パッチに分割する。
// 各パッチは単独で `git apply` できなければならず、startLine は最初の「追加行」を指す。
describe('splitDiffIntoHunks', () => {
  const DIFF = [
    'diff --git a/src/x.ts b/src/x.ts',
    'index 111..222 100644',
    '--- a/src/x.ts',
    '+++ b/src/x.ts',
    '@@ -1,3 +1,4 @@',
    ' const a = 1;',
    '+const added = 2;',
    ' const b = 3;',
    ' const c = 4;',
    '@@ -20,3 +21,3 @@',
    ' const p = 1;',
    '-const q = 2;',
    '+const q = 99;',
    ' const r = 3;',
    '',
  ].join('\n');

  it('returns one self-contained patch per hunk', () => {
    const hunks = splitDiffIntoHunks(DIFF);
    expect(hunks.map((h) => h.header)).toEqual([
      '@@ -1,3 +1,4 @@',
      '@@ -20,3 +21,3 @@',
    ]);
    // Each patch carries the file header, so `git apply` can place it alone. （各パッチはファイルヘッダーを持つので、`git apply` が単独で適用先を決められる）
    for (const h of hunks) {
      expect(h.patch).toContain('diff --git a/src/x.ts b/src/x.ts');
      expect(h.patch).toContain('--- a/src/x.ts');
      expect(h.patch).toContain('+++ b/src/x.ts');
      expect(h.patch.endsWith('\n')).toBe(true);
    }
    // And ONLY its own hunk — the whole point of splitting. （そして自分の hunk「だけ」を含む —— 分割の意味そのもの）
    expect(hunks[0].patch).toContain('+const added = 2;');
    expect(hunks[0].patch).not.toContain('const q = 99;');
    expect(hunks[1].patch).toContain('+const q = 99;');
    expect(hunks[1].patch).not.toContain('const added = 2;');
  });

  it('anchors startLine at the first ADDED line, past the context prefix', () => {
    // DIFF's first hunk opens with one context line before its `+` (2), the
    // second with one before its change (22) — anchoring at the header start
    // pointed findings at untouched context.
    // 日本語
    // DIFF の最初の hunk は `+`（2行目）の前にコンテキスト行が1行、2つ目は変更（22行目）の前に1行ある ——
    // hunk ヘッダーの開始位置に固定すると、指摘が変更されていないコンテキスト行を指してしまっていた。
    expect(splitDiffIntoHunks(DIFF).map((h) => h.startLine)).toEqual([2, 22]);
  });

  it('does not let a "\\ No newline" marker inflate startLine', () => {
    // The marker corresponds to no file line; counting it as context shifts
    // startLine off by one per marker, while parseAddedLines already excludes it.
    // 日本語
    // この印はファイルのどの行にも対応しない。コンテキストとして数えると印1つごとに startLine が1ずれる。
    // parseAddedLines はすでにこれを除外している。
    const d = [
      'diff --git a/f b/f',
      '--- a/f',
      '+++ b/f',
      '@@ -1,2 +1,2 @@',
      ' const same = 1;',
      '-const old = 2;',
      '\\ No newline at end of file',
      '+const new = 2;',
      '\\ No newline at end of file',
      '',
    ].join('\n');
    expect(splitDiffIntoHunks(d).map((h) => h.startLine)).toEqual([2]);
  });

  it('does not mistake a removed line whose text begins `@@` for a header', () => {
    // In a unified diff every body line is prefixed, so `-@@ x` is content. （unified diff では本文のすべての行に接頭辞が付くので、`-@@ x` は内容であってヘッダーではない）
    const d = [
      'diff --git a/a.md b/a.md',
      '--- a/a.md',
      '+++ b/a.md',
      '@@ -1,2 +1,2 @@',
      '-@@ old marker',
      '+@@ new marker',
      '',
    ].join('\n');
    const hunks = splitDiffIntoHunks(d);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].patch).toContain('-@@ old marker');
  });

  it('gives each hunk ITS OWN file header on a multi-file diff', () => {
    const d = [
      'diff --git a/one.ts b/one.ts',
      '--- a/one.ts',
      '+++ b/one.ts',
      '@@ -1,1 +1,1 @@',
      '-const a = 1;',
      '+const a = 2;',
      'diff --git a/two.ts b/two.ts',
      '--- a/two.ts',
      '+++ b/two.ts',
      '@@ -5,1 +5,1 @@',
      '-const b = 1;',
      '+const b = 2;',
      '',
    ].join('\n');
    const hunks = splitDiffIntoHunks(d);
    expect(hunks).toHaveLength(2);
    // The second patch must name the second file, or git applies it to the wrong one. （2つ目のパッチは2つ目のファイルを名指ししなければならない。さもないと git は間違ったファイルに適用する）
    expect(hunks[1].patch).toContain('diff --git a/two.ts b/two.ts');
    expect(hunks[1].patch).not.toContain('one.ts');
    expect(hunks[0].patch).not.toContain('two.ts');
  });

  it('returns nothing for a diff with no hunks (a binary file)', () => {
    expect(
      splitDiffIntoHunks(
        'diff --git a/i.png b/i.png\nBinary files a/i.png and b/i.png differ\n',
      ),
    ).toEqual([]);
    expect(splitDiffIntoHunks('')).toEqual([]);
  });

  it("does not swallow a binary file into the next file's header", () => {
    // A binary entry has no `@@` hunks; the boundary scan must stop at the
    // next `diff --git` rather than running past it into the next file.
    // 日本語
    // バイナリのエントリには `@@` の hunk が無い。境界の走査は、次のファイルまで行き過ぎずに次の
    // `diff --git` で止まらなければならない。
    const d = [
      'diff --git a/img.png b/img.png',
      'Binary files a/img.png and b/img.png differ',
      'diff --git a/src/x.ts b/src/x.ts',
      '--- a/src/x.ts',
      '+++ b/src/x.ts',
      '@@ -1,1 +1,1 @@',
      '-const a = 1;',
      '+const a = 2;',
      '',
    ].join('\n');
    const hunks = splitDiffIntoHunks(d);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].patch).toContain('diff --git a/src/x.ts b/src/x.ts');
    expect(hunks[0].patch).not.toContain('img.png');
  });
});

// 【補足】selectHunkProbes: 差分の hunk から、実際にプローブする hunk を選ぶ。ミュータントが既に
// カバーしている hunk・削除されたファイル・新規追加ファイルは除外し、collocated テストも変更された
// ファイルを優先し、MAX_HUNK_PROBES の上限で落とした数は数えて報告する。
// diffOf は [開始行, 行数] の組から差分を作るヘルパー、file はレポートのファイルエントリを作るヘルパー。
describe('selectHunkProbes', () => {
  const diffOf = (...hunks: Array<[number, number]>) =>
    [
      'diff --git a/f b/f',
      '--- a/f',
      '+++ b/f',
      ...hunks.map(
        ([start, len]) => `@@ -${start},${len} +${start},${len} @@\n x`,
      ),
      '',
    ].join('\n');

  const file = (over: Record<string, unknown> = {}) => ({
    file: 'src/a.ts',
    diff: diffOf([1, 3], [20, 3]),
    hasNewTests: false,
    mutantLines: [] as number[],
    ...over,
  });

  it('produces one candidate per hunk', () => {
    const { selected } = selectHunkProbes([file()]);
    expect(selected.map((c) => c.startLine)).toEqual([1, 20]);
    expect(selected.map((c) => c.index)).toEqual([0, 1]);
  });

  it('skips a hunk a mutant already covers, and keeps the others', () => {
    // The mutant ran the finer-grained experiment on those lines; a second run
    // over the whole hunk buys a coarser answer at the same price.
    // 日本語
    // それらの行についてはミュータントがより細かい実験をすでに行っている。hunk 全体をもう一度走らせても、
    // 同じコストでより粗い答えしか得られない。
    const { selected } = selectHunkProbes([file({ mutantLines: [2] })]);
    expect(selected.map((c) => c.startLine)).toEqual([20]);
  });

  it('does not overshoot the hunk end into a later, unrelated mutant', () => {
    // The overlap range is the header's new-side span [start, start+len). The
    // old code anchored it at the first ADDED line (past leading context) and added
    // the full new-side length, overshooting the real end by the context-line count
    // — so a mutant just past the hunk wrongly skipped it and lost probe coverage.
    // 日本語
    // 重なり判定の範囲はヘッダーの新しい側の範囲 [start, start+len)。古いコードは最初の「追加行」（先頭の
    // コンテキストの後）に固定したうえで新しい側の長さ全体を足しており、本当の終わりをコンテキスト行の数だけ
    // 行き過ぎていた —— そのため hunk のすぐ後ろのミュータントが誤ってその hunk をスキップさせ、
    // プローブのカバレッジを失っていた。
    const diff = [
      'diff --git a/f b/f',
      '--- a/f',
      '+++ b/f',
      '@@ -1,3 +1,4 @@',
      ' const a = 1;',
      '+const added = 2;',
      ' const b = 3;',
      ' const c = 4;',
      '',
    ].join('\n');
    // Hunk covers new-side lines 1-4; a mutant at 5 is outside it and must NOT
    // cause the hunk to be skipped.
    // 日本語
    // hunk は新しい側の 1〜4 行目をカバーする。5行目のミュータントはその外にあり、hunk をスキップさせてはならない。
    const { selected } = selectHunkProbes([
      { file: 'f', diff, hasNewTests: false, mutantLines: [5] },
    ]);
    expect(selected).toHaveLength(1);
  });

  it('puts files whose collocated tests the diff also touches first', () => {
    const { selected } = selectHunkProbes([
      file({ file: 'src/plain.ts', diff: diffOf([1, 1]) }),
      file({ file: 'src/tested.ts', diff: diffOf([1, 1]), hasNewTests: true }),
    ]);
    expect(selected.map((c) => c.file)).toEqual([
      'src/tested.ts',
      'src/plain.ts',
    ]);
  });

  it('COUNTS what the cap drops rather than losing it', () => {
    // A capped `survived: 0` that read as "every change is covered" is exactly
    // the false assurance the mutant cap already guards against.
    // 日本語
    // 上限で打ち切られた `survived: 0` が「すべての変更がカバーされている」と読めるのは、ミュータントの上限が
    // すでに防いでいる偽りの安心そのものだ。
    const many = Array.from({ length: MAX_HUNK_PROBES + 3 }, (_, i) =>
      file({ file: `src/f${i}.ts`, diff: diffOf([1, 1]) }),
    );
    const { selected, skippedForCap } = selectHunkProbes(many);
    expect(selected).toHaveLength(MAX_HUNK_PROBES);
    expect(skippedForCap).toBe(3);
  });

  it('skips deleted files rather than spending cap slots on them', () => {
    // A deleted file's hunks are all removals; runOneHunkProbe reads the file
    // first and returns `inconclusive` every time.
    // 日本語
    // 削除されたファイルの hunk はすべて削除行で、runOneHunkProbe はまずファイルを読むので、毎回 `inconclusive` を返す。
    const deleted = {
      file: 'src/gone.ts',
      diff: [
        'diff --git a/src/gone.ts b/src/gone.ts',
        'deleted file mode 100644',
        '--- a/src/gone.ts',
        '+++ /dev/null',
        '@@ -1,3 +0,0 @@',
        '-const a = 1;',
        '-const b = 2;',
        '-const c = 3;',
        '',
      ].join('\n'),
      hasNewTests: false,
      mutantLines: [] as number[],
    };
    const { selected } = selectHunkProbes([deleted, file()]);
    expect(selected.every((c) => c.file !== 'src/gone.ts')).toBe(true);
    expect(selected.length).toBeGreaterThan(0);
  });

  it('skips added files whose reverse-apply deletes the whole file', () => {
    // An added file's hunk probe reverse-applies to a deletion — guaranteed
    // inconclusive when a probe imports it, and a file-level statement wearing
    // a hunk-level message when nothing does.
    // 日本語
    // 追加されたファイルの hunk プローブは逆適用するとファイルの削除になる —— プローブがそれを import して
    // いれば確実に inconclusive で、何も import していなければ、hunk 単位のメッセージをまとったファイル単位の
    // 主張になってしまう。
    const added = {
      file: 'src/new.ts',
      diff: [
        'diff --git a/src/new.ts b/src/new.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/new.ts',
        '@@ -0,0 +1,3 @@',
        '+const a = 1;',
        '+const b = 2;',
        '+const c = 3;',
        '',
      ].join('\n'),
      hasNewTests: false,
      mutantLines: [] as number[],
    };
    const { selected } = selectHunkProbes([added, file()]);
    expect(selected.every((c) => c.file !== 'src/new.ts')).toBe(true);
    expect(selected.length).toBeGreaterThan(0);
  });

  it('has nothing to probe when every hunk is mutant-covered', () => {
    const { selected, skippedForCap } = selectHunkProbes([
      file({ mutantLines: [2, 21] }),
    ]);
    expect(selected).toEqual([]);
    expect(skippedForCap).toBe(0);
  });
});

// 【補足】置換（replacement）演算子: 行を削除する代わりに書き換えるミュータント。`?? fallback` を外す
// （coalesce）、`+ UPPER_CONST` の予備項を外す、比較を含む if 条件を true にする（guard-true）など。
// 削除ミュータントが優先され、置換には下位上限（REPLACEMENT_SUB_CAP）がある。
describe('selectMutants — replacement operators', () => {
  const fileOf = (content: string, addedLines: number[]) => ({
    file: 'src/m.ts',
    content,
    addedLines,
    hasNewTests: false,
  });

  it('selects a replacement candidate on a diff with no safety verbs', () => {
    const { selected } = selectMutants([
      fileOf('const model = pick() ?? config.getModel();\n', [1]),
    ]);
    expect(selected).toEqual([
      {
        file: 'src/m.ts',
        line: 1,
        statement: 'const model = pick() ?? config.getModel();',
        operator: 'coalesce',
        mutated: 'const model = pick();',
      },
    ]);
  });

  it('spends the cap on deletion mutants BEFORE replacement ones', () => {
    const { selected, skippedForCap } = selectMutants(
      [fileOf('if (a !== b) go();\nstate.clear();\n', [1, 2])],
      1,
    );
    expect(selected).toHaveLength(1);
    expect(selected[0].statement).toBe('state.clear();');
    expect(selected[0].operator).toBeUndefined();
    expect(skippedForCap).toBe(1);
  });

  it('caps replacements at their sub-cap and counts what it drops', () => {
    // 24x pool inflation measured on real commits: uncapped replacements would
    // drain the time window hunk probes draw from last, silently un-shipping
    // the hunk-survived finding class.
    // 日本語
    // 実際のコミットで候補数が 24 倍に膨らむことを実測: 置換の上限が無いと、hunk プローブが最後に使う
    // 時間枠を食い尽くし、hunk-survived の種類の指摘を黙って出荷されなくしてしまう。
    const many = Array.from({ length: 6 }, (_, i) =>
      fileOf(`if (a${i} !== b${i}) go();\n`, [1]),
    ).map((f, i) => ({ ...f, file: `src/g${i}.ts` }));
    const { selected, skippedForCap } = selectMutants(many);
    expect(selected).toHaveLength(3); // REPLACEMENT_SUB_CAP （REPLACEMENT_SUB_CAP（置換の下位上限））
    expect(skippedForCap).toBe(3);
  });

  it('emits one candidate per line — a safety-verb line is not also mutated by replacement', () => {
    // The input must trigger BOTH paths or the `continue` under test is not
    // load-bearing: this line carries a safety verb AND a `?? fallback`, so
    // without the guard it would yield a replacement candidate too.
    // 日本語
    // 入力は「両方」の経路を発火させなければならず、そうでないと検証対象の `continue` が意味を持たない:
    // この行は安全動詞と `?? fallback` の両方を含むので、ガードが無ければ置換候補も生成してしまう。
    const { selected } = selectMutants([
      fileOf('cache.delete(key) ?? fallback.reset();\n', [1]),
    ]);
    expect(selected).toHaveLength(1);
    expect(selected[0].operator).toBeUndefined(); // deletion won （削除が勝った）
  });
});

// 【補足】replacementMutantsOf(生の行, コード部分): 1行に対する置換ミュータントの候補を作る。
// same は生の行とコード部分（trim 済み）が一致する簡単なケースを作るヘルパー。
describe('replacementMutantsOf', () => {
  const same = (line: string) => replacementMutantsOf(line, line.trim());

  it('drops a simple `?? fallback`', () => {
    expect(same('  const m = pick() ?? config.getModel();')).toEqual({
      operator: 'coalesce',
      mutated: '  const m = pick();',
    });
  });

  it('leaves a `??` whose fallback is not a simple chain alone', () => {
    // Dropping part of `a ?? b + c` would truncate a larger expression. （`a ?? b + c` の一部を外すと、より大きな式を切り詰めてしまう）
    expect(same('const n = x ?? y + z;')).toBeNull();
  });

  it('drops a `+ UPPER_CONST` reserve term', () => {
    expect(
      same('  if (estimate + COMPACT_MAX_OUTPUT_TOKENS > window) {'),
    ).toEqual({
      operator: 'term-drop',
      mutated: '  if (estimate > window) {',
    });
  });

  it('replaces a comparison-bearing if condition with true', () => {
    expect(same('  if (effective !== config.getModel()) {')).toEqual({
      operator: 'guard-true',
      mutated: '  if (true) {',
    });
  });

  it('PRESERVES leading whitespace when editing a trimmed code view', () => {
    // The shipped-then-caught bug: codeLines are trimmed, so an index computed
    // there and applied to the raw line spliced `iftrue 0)` into a guard. The
    // edit is now computed on the code view and re-indented.
    // 日本語
    // 一度出荷されてから見つかった不具合: codeLines は trim されているので、そこで計算した位置を生の行に
    // 適用すると、ガードに `iftrue 0)` が継ぎはぎされた。いまは編集をコード部分で計算し、インデントを付け直す。
    const raw = '      if (n <= 0) return 0;';
    expect(replacementMutantsOf(raw, 'if (n <= 0) return 0;')).toEqual({
      operator: 'guard-true',
      mutated: '      if (true) return 0;',
    });
  });

  it('yields NOTHING when the raw line and the code view disagree', () => {
    // A string or comment was blanked out of the code view — indices cannot be
    // trusted across the two, so the line is conservatively skipped.
    // 日本語
    // 文字列やコメントがコード部分から空白化されている —— 2つの間で位置を信頼できないので、その行は
    // 保守的にスキップする。
    expect(
      replacementMutantsOf(
        "  if (s === ')') { fire(); }",
        "if (s === '') { fire(); }",
      ),
    ).toBeNull();
  });

  it('handles nested parens in the condition', () => {
    expect(same('if (a(b) !== c(d, e(f))) return;')).toEqual({
      operator: 'guard-true',
      mutated: 'if (true) return;',
    });
  });

  it('does not read a GENERIC call as a comparison', () => {
    // `if (isRecord<string>(v))` is a type-guard predicate — the `if (ready)`
    // shape whose survivors this gate calls noise. Telling `a<b` from
    // `fn<T>(x)` needs a parser, so the gate stays silence-biased.
    // 日本語
    // `if (isRecord<string>(v))` は型ガードの述語 —— このゲートが「ノイズ」と呼ぶ survivor を生む
    // `if (ready)` の形だ。`a<b` と `fn<T>(x)` を見分けるにはパーサーが必要なので、ゲートは
    // 「黙る」側に倒しておく。
    expect(same('if (isRecord<string>(v)) return;')).toBeNull();
    expect(same('if (fn<Bar>(x)) go();')).toBeNull();
    // A spaced comparison still qualifies. （空白を挟んだ比較はそれでも対象になる）
    expect(same('if (n <= 0) return 0;')?.operator).toBe('guard-true');
  });

  it('does not read an arrow function as a comparison', () => {
    // `=>` ends in `>` followed by a space, so the old class matched it and
    // every predicate guard became a guard-true candidate — exactly the
    // `if (ready)` noise the gate exists to exclude.
    // 日本語
    // `=>` は `>` の後に空白が続くので、古い文字クラスはそれに一致し、すべての述語ガードが guard-true の
    // 候補になっていた —— まさにゲートが除外するために存在する `if (ready)` のノイズだ。
    expect(same('if (items.some((x) => x.ok)) return;')).toBeNull();
    expect(same('if (fn(() => run())) go();')).toBeNull();
    // A real comparison still qualifies. （本物の比較はそれでも対象になる）
    expect(same('if (a !== b) go();')?.operator).toBe('guard-true');
  });

  it('skips an if with no comparison, and one whose condition spans lines', () => {
    expect(same('if (ready) go();')).toBeNull();
    expect(same('if (a !== b &&')).toBeNull();
  });

  it('emits at most one candidate per line, most-specific first', () => {
    // Both a `??` and a comparison on one line: coalesce wins. （1行に `??` と比較の両方がある場合: coalesce が勝つ）
    expect(same('if ((x ?? fallback) !== y) go();')?.operator).toBe('coalesce');
  });
});
