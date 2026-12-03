import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

// 【補足】このファイルの役割: GitHub Actions ワークフロー（.github/workflows/*.yml）の
// 「メタテスト」。セルフホストランナー（self-hosted runner。ジョブ間でワークスペースを使い回す
// 永続プール）で actions/checkout を行う全ジョブが、直前に
// 「Recreate runner Git metadata」ステップ（前のジョブが残した .git を丸ごと消す）を持つことを固定する。
// 前ジョブの残骸（壊れた shallow ファイル、sparse index、悪意あるジョブが仕込んだ git hooks、
// .git を外部ディレクトリへ向けたシンボリックリンク）が次のジョブを壊したり乗っ取ったりするのを防ぐため。
// YAML を yaml パッケージで parse し、ステップの run スクリプトを実際に bash で実行して挙動も確かめる。
// AGENTS.md の「CI 定義を変えたら scripts/tests/*.test.js も更新する」ルールの対象ファイル。
// 実行: リポジトリルートで vitest（scripts 用設定）から読み込まれる【推測】。

// macOS ships rm at /bin/rm, so a hardcoded /usr/bin/rm exits 127 on the macOS
// scripts lane (which collects these files — the vitest exclude is win32-only).
// Resolve external tools the way the workflows themselves do.
//
// 日本語
// macOS では rm が /bin/rm にあるため、/usr/bin/rm を決め打ちすると macOS の scripts レーン
// （このファイル群も対象。vitest の除外設定は Windows（win32）専用）で終了コード 127（コマンドなし）になる。
// ワークフロー自身と同じ方法（`command -v`）で外部コマンドのパスを解決する。
const resolvedBin = (name) =>
  execFileSync('bash', ['-c', `command -v ${name}`], {
    encoding: 'utf8',
  }).trim();
import { expect, it } from 'vitest';

// The qwen-triage entries are DERIVED, not hand-typed: every pool-routed job
// that checks out must reset the workspace git metadata first. A hand-typed
// list missed publish-triage once (the write-PAT job ran on the pool with
// agent-planted hooks executable while this suite stayed green); deriving
// the set means the next pool-routed checkout job reddens here with no edit
// to this file. The checkout intersection is load-bearing: authorize and
// publish-tmux are pool-routed but never check out, so they have no reset
// step to pin. Same derivation shape as e2e-workflow.test.js's pool gate.
// Which labels mean "persistent pool" is DERIVED from the actionlint config:
// every custom self-hosted label must be declared there for actionlint to
// accept a literal runs-on, so a new pool cannot arrive without joining this
// set. Filtering on one pool's name instead dropped `verify` from the matrix
// the moment it moved to the dedicated ecs-verify-pr pool — the guard stopped
// covering the job that executes the most untrusted code, and the floor below
// is what caught it.
//
// 日本語
// qwen-triage の対象ジョブは手書きではなく「導出」する: プール（セルフホスト）で動き、
// かつ checkout するジョブはすべて、先にワークスペースの git メタデータをリセットしなければならない。
// 手書きリストでは一度 publish-triage が漏れた（書き込み権限 PAT を持つジョブが、
// エージェントが仕込んだ hooks を実行可能なままプール上で動いたのに、このスイートは緑のままだった）。
// 導出にしておけば、次にプールで checkout するジョブが追加されたとき、このファイルを編集しなくても
// ここで赤くなる。checkout との積集合は重要: authorize と publish-tmux はプールで動くが checkout しない
// ので、固定すべきリセットステップがない。e2e-workflow.test.js のプール判定と同じ導出方法。
// どのラベルが「永続プール」を意味するかも actionlint 設定から導出する: カスタムの self-hosted ラベルは
// actionlint に literal な runs-on を受理させるためにそこへ必ず宣言されるので、新しいプールが
// この集合に入らずに追加されることはない。以前は 1 つのプール名で絞り込んでいたため、`verify` が
// 専用の ecs-verify-pr プールに移った瞬間にマトリクスから落ちた — 最も信頼できないコードを実行する
// ジョブをガードが守らなくなり、それを検出したのが下の「下限（floor）」テスト。
//
// 【補足】処理の流れ:
//   1. .github/actionlint.yaml の self-hosted-runner.labels をプールラベル一覧として読む。
//   2. isPoolRouted(): runs-on の文字列に 'self-hosted' かプールラベルが含まれればプール行き。
//   3. qwen-triage.yml の全ジョブから「プール行き」かつ「actions/checkout@ を uses するステップあり」を抽出し、
//      ['qwen-triage', ジョブ名] のタプル配列にする（下の it.each のマトリクス行になる）。
//   `job.steps ?? []` の `??` は null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse 相当）。
const poolLabels = parse(readFileSync('.github/actionlint.yaml', 'utf8'))[
  'self-hosted-runner'
].labels;
const isPoolRouted = (runsOn) => {
  const text = String(runsOn ?? '');
  return (
    text.includes('self-hosted') ||
    poolLabels.some((label) => text.includes(label))
  );
};
const triagePoolCheckoutJobs = Object.entries(
  parse(readFileSync('.github/workflows/qwen-triage.yml', 'utf8')).jobs,
)
  .filter(([, job]) => isPoolRouted(job['runs-on']))
  .filter(([, job]) =>
    (job.steps ?? []).some((step) =>
      /^actions\/checkout@/.test(String(step.uses ?? '')),
    ),
  )
  .map(([name]) => ['qwen-triage', name]);

// A floor, not an exact list: the derivation reads the UN-EVALUATED runs-on
// expression, so rewriting one job's routing into a `vars.` lookup (or moving
// its checkout behind a composite action) silently drops that row and the
// guard stops covering it. Assert the jobs known to be pool-routed with a
// checkout are present, so a filter that stops matching names the job it
// lost; a NEW pool job still joins the matrix with no edit here.
//
// 日本語
// これは完全一致リストではなく「下限（floor）」: 導出は「評価前」の runs-on 式を読むため、あるジョブの
// ルーティングを `vars.` 参照に書き換えたり、checkout を composite action の中へ移したりすると、
// その行が黙って落ちてガード対象から外れる。そこで、プール行き＋checkout ありと分かっているジョブが
// 含まれていることを検証し、フィルタが一致しなくなったときにどのジョブを失ったかが名前で分かるようにする。
// 新しいプールジョブは、ここを編集しなくてもマトリクスに加わる。
// 【補足】expect.arrayContaining は「少なくともこれらを含む」判定（順序・余分な要素は問わない）。
it('derives every known pool-routed checkout job in qwen-triage', () => {
  expect(triagePoolCheckoutJobs.map(([, name]) => name)).toEqual(
    expect.arrayContaining([
      'triage',
      'publish-triage',
      'tmux-testing',
      'verify',
    ]),
  );
});

// 【補足】検証対象のマトリクス。各要素は [ワークフロー名（.yml を除く）, ジョブ名, healAbove?]。
// 3 番目の true は「リセットの直上に Restore workspace ownership（所有権の修復）ステップもあること」を
// 追加で要求する行（下の it.each 内の if (healAbove) 参照）。
const jobs = [
  ['desktop-release', 'prepare'],
  ...triagePoolCheckoutJobs,
  ...[
    'test',
    'lint_and_static',
    'integration_no_ak',
    'integration_cli',
    'web_shell_e2e_smoke',
  ].map((name) => ['ci', name]),
  // The E2E pool legs check out on the same shared workspace, and a leftover
  // sparse index from another lane breaks them the same way: checkout's
  // clean/reset skip the sparse-excluded paths, then `sparse-checkout disable`
  // aborts with "not uptodate; will not remove from working tree" and leaves
  // no .github/ behind. Run 43010833061 lost the sandbox:docker leg at the very
  // next step, which could not resolve .github/actions/self-hosted-node.
  // 日本語: E2E のプールレーンも同じ共有ワークスペースで checkout するので、別レーンが残した
  // sparse index（sparse-checkout の状態）で同じように壊れる: checkout の clean/reset は sparse で
  // 除外されたパスを飛ばし、その後 `sparse-checkout disable` が "not uptodate; will not remove from
  // working tree" で中断して .github/ が残らない。Run 43010833061 では sandbox:docker レーンが直後の
  // ステップで .github/actions/self-hosted-node を解決できず失敗した。
  ...['build', 'e2e-test-linux', 'e2e-interactive-opentui'].map((name) => [
    'e2e',
    name,
  ]),
  ['qwen-pr-safety-precheck', 'precheck', true],
  ...[
    'test',
    'flyway-migrations',
    'mysql-integration',
    'daemon-e2e',
    'hosted-harness-mysql',
    'hosted-failover-e2e',
  ].map((name) => ['sdk-java', name]),
  ...['issue-autofix', 'build-cli', 'review-address'].map((name) => [
    'qwen-autofix',
    name,
  ]),
  ...['classify', 'act'].map((name) => ['qwen-ci-flaky-rerun', name]),
  // The managed lanes joined the persistent fleet with the trusted-PR
  // routing split (#17279). The fleet reuses workspaces between jobs, so
  // they inherit the same leftovers as the lanes above: the kernel leg's
  // first fleet run (43621213542) died in checkout's recreate path on
  // root-owned files.
  // 日本語: managed 系レーンは信頼済み PR のルーティング分離（#17279）で永続フリートに加わった。
  // フリートはジョブ間でワークスペースを再利用するため、上のレーンと同じ残骸を引き継ぐ:
  // kernel レーンの初回フリート実行（43621213542）は、root 所有のファイルのせいで checkout の
  // 再作成処理で落ちた。
  ['managed-agent-loop', 'managed-loop', true],
  ['web-shell-managed-host', 'build', true],
  // The visuals capture took the same trusted-PR split, so its fleet arm
  // inherits the reused workspace and needs the heal directly above the reset.
  // 日本語: visuals の capture も同じ信頼済み PR 分離を採用したので、フリート側では再利用ワークスペースを
  // 引き継ぎ、リセットの直上に所有権修復（heal）が必要。
  ['web-shell-visuals', 'capture', true],
  // tui-parity was already fleet-routed but only healed ownership: a
  // leftover sparse index from qwen-triage's non-cone publisher checkout
  // still broke its checkout (runs 43621213523 and 43621721648 lost the
  // parity job with no .github/actions/self-hosted-node on disk).
  // 日本語: tui-parity はもともとフリートで動いていたが、所有権の修復しかしていなかった: qwen-triage の
  // non-cone な publisher checkout が残した sparse index のせいで checkout が壊れた
  // （run 43621213523 と 43621721648 で .github/actions/self-hosted-node がディスク上になく parity ジョブが失敗）。
  ...['parity', 'noflicker'].map((name) => ['tui-parity', name, true]),
];

// 【補足】マトリクスの各行について 2 段階で検証する:
//   A. 静的検証（YAML 構造）: 'Recreate runner Git metadata' ステップが存在し、self-hosted のときだけ動き、
//      直後のステップが actions/checkout であること。healAbove 行では直上に所有権修復ステップがあること。
//   B. 動的検証（実行）: 一時ディレクトリに偽のワークスペースを作り、そのステップの run スクリプトを
//      実際に bash -e で実行して、(1) 壊れた .git を消して git init し直せること、
//      (2) .git がシンボリックリンクのときリンク先（外部リポジトリ）を消さずにリンクだけ消すこと
//      （"without following links"）、(3) ワークスペース内の node_modules 等は残すこと、
//      (4) .git が無い状態で再実行しても失敗しない（冪等）ことを確かめる。
// it.each の '%s / %s' はマトリクス行の値で置換されるテスト名。
it.each(jobs)(
  '%s / %s replaces runner Git metadata before checkout without following links',
  (workflow, name, healAbove) => {
    const { steps } = parse(
      readFileSync(`.github/workflows/${workflow}.yml`, 'utf8'),
    ).jobs[name];
    const index = steps.findIndex(
      (step) => step.name === 'Recreate runner Git metadata',
    );
    expect(index).toBeGreaterThanOrEqual(0);
    expect(steps[index].if).toBe("${{ runner.environment == 'self-hosted' }}");
    expect(steps[index + 1].uses).toMatch(/^actions\/checkout@/);
    // The reset covers index state; the heal covers permissions, and only the
    // pair clears both leftovers. The managed rows therefore ask for the heal
    // directly above the reset as well — deleting it keeps the reset green and
    // lets run 43621213542's failure return, because root-owned files fail
    // `git clean` before the reset can help. Opt-in per row: qwen-triage heals
    // after its reset, and desktop-release and the flaky-rerun rows carry no
    // heal step at all, so a global assertion would red them.
    //
    // 日本語
    // リセットは index 状態を、heal（所有権修復）はパーミッションを扱い、2 つ揃って初めて両方の残骸が消える。
    // そのため managed 系の行はリセットの直上に heal があることも要求する — heal を消してもリセットの
    // 検証は緑のままだが、root 所有のファイルがリセットより前に `git clean` を失敗させるので、
    // run 43621213542 の失敗が再発してしまう。行ごとのオプトイン: qwen-triage はリセットの後に heal し、
    // desktop-release と flaky-rerun の行には heal ステップ自体がないので、全行一律の検証にすると赤くなる。
    if (healAbove) {
      expect(
        steps[index - 1].name,
        `${workflow} / ${name} must heal ownership directly above the metadata reset`,
      ).toBe('Restore workspace ownership');
      // The name alone is not the heal: gated on github-hosted it never runs on
      // the fleet whose leftovers it exists for, while the reset below keeps
      // this row green. Pin the same gate the reset carries.
      // 日本語: ステップ名だけでは heal とは言えない: github-hosted 条件で絞られていると、まさにその残骸
      // のためにあるフリート上では動かず、それでも下のリセットがこの行を緑にしてしまう。
      // リセットと同じ if 条件（self-hosted）であることを固定する。
      expect(
        steps[index - 1].if,
        `${workflow} / ${name} must heal on the self-hosted arm, not hosted`,
      ).toBe("${{ runner.environment == 'self-hosted' }}");
    }

    const root = mkdtempSync(join(tmpdir(), 'qwen-checkout-'));
    try {
      const workspace = join(root, 'workspace');
      const external = join(root, 'external');
      mkdirSync(workspace);
      mkdirSync(external);
      const cached = join(workspace, 'node_modules');
      const preserved = join(external, 'keep');
      mkdirSync(cached);
      writeFileSync(preserved, 'keep external repository');
      // A real runner always provides these. Steps that neutralise the global
      // and system Git config write an empty file under RUNNER_TEMP and export
      // the scopes through GITHUB_ENV, so the fixture has to offer both or it
      // would exercise those steps against paths that do not exist.
      // 日本語: 本物のランナーは常にこれらを用意する。グローバル/システムの Git 設定を無効化する
      // ステップは RUNNER_TEMP 配下に空ファイルを書き、そのスコープを GITHUB_ENV 経由で export するので、
      // フィクスチャ側も両方を用意しないと、存在しないパスに対してステップを動かすことになる。
      const runnerTemp = join(root, 'runner-temp');
      mkdirSync(runnerTemp);
      const githubEnv = join(root, 'gh-env');
      writeFileSync(githubEnv, '');
      const git = (...args) =>
        execFileSync('git', args, { cwd: workspace, stdio: 'pipe' });
      // 【補足】recover(): ワークフロー YAML から取り出したステップの run 文字列を、ランナー相当の
      // 環境変数付きで bash -e（エラーで即終了）として実行する。YAML の中身そのものを動かすので、
      // ワークフロー側のスクリプトを壊すとここが落ちる。
      const recover = () =>
        execFileSync('bash', ['-e', '-c', steps[index].run], {
          cwd: workspace,
          env: {
            ...process.env,
            GITHUB_WORKSPACE: workspace,
            RUNNER_TEMP: runnerTemp,
            GITHUB_ENV: githubEnv,
            // Steps that use the guard's verified base need those binaries and
            // an output file; a real runner always supplies GITHUB_OUTPUT.
            // 日本語: ガードの検証済みベースを使うステップにはこれらのバイナリと出力ファイルが必要。
            // 本物のランナーは常に GITHUB_OUTPUT を提供する。
            GITHUB_OUTPUT: join(root, 'gh-output'),
            RM_BIN: resolvedBin('rm'),
            // The patrol's rebuild also validates every component of the
            // system_path it hands checkout. Derive it from the same binary so
            // the two checks stand or fall together on any host.
            // 日本語: パトロールの再構築処理は checkout に渡す system_path の各要素も検証する。
            // 同じ rm バイナリのディレクトリから導出し、どのホストでも 2 つの検証が一緒に成否するようにする。
            SYSTEM_PATH: resolvedBin('rm').replace(/\/[^/]+$/, ''),
            MKTEMP_BIN: resolvedBin('mktemp'),
          },
        });

      // 【補足】ケース 1: .git/shallow に不正な内容を書いて git を壊す → recover で .git が消え、
      // git init し直せば正常なリポジトリになることを確認。
      git('init', '--quiet');
      writeFileSync(
        join(workspace, '.git', 'shallow'),
        'broken shallow boundary',
      );
      expect(() => git('rev-parse', '--is-shallow-repository')).toThrow();
      recover();
      expect(existsSync(join(workspace, '.git'))).toBe(false);
      git('init', '--quiet');
      expect(
        git('rev-parse', '--is-shallow-repository').toString().trim(),
      ).toBe('false');

      // 【補足】ケース 2: .git を外部ディレクトリへのシンボリックリンクにする（攻撃者がリンク先を
      // 消させようとする想定）→ recover 後もリンク先のファイルと node_modules が残ること、
      // さらに .git が無い状態で 2 回目の recover を呼んでも失敗しないこと（冪等性）を確認。
      rmSync(join(workspace, '.git'), { recursive: true });
      symlinkSync(external, join(workspace, '.git'));
      recover();
      expect(readFileSync(preserved, 'utf8')).toBe('keep external repository');
      expect(existsSync(cached)).toBe(true);
      recover();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
