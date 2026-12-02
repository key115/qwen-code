/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The parser and the attribution are the two halves that matter: a wrong
// failing-file parse invents or drops evidence, and a wrong delta turns a
// pre-existing flake into a public Critical (or the reverse). The base rerun
// itself is a seam — one command in one cwd — so the exec is injected.
// 重要なのは失敗ファイルの読み取りと原因の帰属の二つ。
// 解析を間違えると証拠が増減し、差分の判断を誤ると、以前から不安定だったテストを公開する Critical として報告したり、その逆になったりする。
// ベース側の再実行は一つの作業ディレクトリで一つのコマンドを実行するだけなので、exec をテストから渡す。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yargs, { type Argv } from 'yargs';
import {
  testDeltaCommand,
  type TestDeltaArgs,
  failingFilesOf,
  runTestDelta,
  type TestDeltaReport,
} from './test-delta.js';
import type { BuildTestReport, CommandResult } from './build-test.js';

const cmd = (over: Partial<CommandResult>): CommandResult => ({
  command: 'npm test --workspace="packages/core"',
  exitCode: 1,
  seconds: 10,
  timedOut: false,
  output: '',
  ...over,
});

describe('failingFilesOf', () => {
  it('reads FAIL lines (vitest and jest shape) once per file', () => {
    const out = [
      ' FAIL  src/a.test.ts > suite > first case',
      ' FAIL  src/a.test.ts > suite > second case',
      'FAIL src/b.spec.tsx',
    ].join('\n');
    expect(failingFilesOf(out)).toEqual(['src/a.test.ts', 'src/b.spec.tsx']);
  });

  it('reads a vitest ❯ progress line only when it says failed', () => {
    const out = [
      ' ❯ src/red.test.ts (12 tests | 3 failed) 220ms',
      ' ❯ src/green.test.ts (12 tests) 90ms',
    ].join('\n');
    expect(failingFilesOf(out)).toEqual(['src/red.test.ts']);
  });

  it('sees through ANSI color codes', () => {
    const out = '\x1b[31m FAIL \x1b[39m src/x.test.ts > case';
    expect(failingFilesOf(out)).toEqual(['src/x.test.ts']);
  });

  it('keeps the workspace project token IN the identity', () => {
    // Dropping it collapsed same-named files across workspaces, so a PR-caused
    // failure in one package could read as pre-existing because another package
    // has a file by the same name.
    // プロジェクト情報を除くと別ワークスペースの同名ファイルが一つになる。
    // 他パッケージで同名ファイルの失敗があるだけで、PR が原因の失敗を既存と誤認し得る。
    const out = ' FAIL  |@qwen-code/qwen-code| src/commands/x.test.ts > case';
    expect(failingFilesOf(out)).toEqual([
      '@qwen-code/qwen-code::src/commands/x.test.ts',
    ]);
  });

  it("normalises paths against each run's own root before comparing", () => {
    // The two sides run in DIFFERENT roots; comparing absolute paths verbatim
    // made every pre-existing failure a fabricated netNew.
    // 両側の実行ルートは異なる。
    // 絶対パスをそのまま比べると、以前からの失敗もすべて新規の netNew としてしまう。
    expect(
      failingFilesOf(' FAIL  /wt/pr/src/a.test.ts > flaky', '/wt/pr'),
    ).toEqual(['src/a.test.ts']);
    expect(
      failingFilesOf(' FAIL  /wt/base/src/a.test.ts > flaky', '/wt/base'),
    ).toEqual(['src/a.test.ts']);
  });

  it('reads a Windows path shape', () => {
    // A missed parse is an unattributed failure, not a loud error.
    // Backslashes normalise to `/` so a Windows path compares with its
    // POSIX-printed twin on the other side.
    // ファイルを解析できない失敗は原因未特定として扱い、解析エラーで騒がない。
    // バックスラッシュをスラッシュにそろえ、一方が Windows 形式、他方が POSIX 表記でも同じパスを比較できるようにする。
    expect(failingFilesOf(' FAIL  C:\\repo\\src\\x.test.ts > case')).toEqual([
      'C:/repo/src/x.test.ts',
    ]);
  });

  it('names no file from output with no failure lines', () => {
    expect(failingFilesOf('Tests  12 passed (12)')).toEqual([]);
  });
});

describe('runTestDelta', () => {
  let dir: string;
  let baseline: string;

  const writeReport = (test: CommandResult[]): string => {
    const p = join(dir, 'bt.json');
    writeFileSync(p, JSON.stringify({ test } as Partial<BuildTestReport>));
    return p;
  };

  const runWith = (
    test: CommandResult[],
    baseOutput: string | ((command: string, cwd: string) => CommandResult),
    now?: () => number,
  ): TestDeltaReport =>
    runTestDelta({
      report: writeReport(test),
      baseline,
      timeout: 60,
      now,
      // Hermetic: the real gate reads the operator's own settings, and this
      // helper's tests are about attribution, not about containment.
      // 実際の判定は利用者自身の設定を読む。
      // このヘルパーのテストは実行環境の分離でなく原因の帰属を確かめるため、設定の影響を切り離す。
      refuse: () => null,
      exec:
        typeof baseOutput === 'function'
          ? // Pass cwd through: swallowing it made the baseline-dir assertion（cwd をそのまま渡す。）
            // impossible to write, which is why the test that promised it
            // never made it.
            // 以前は cwd を破棄していて、ベース側ディレクトリを検査する式を書けず、その検査を約束したテストも実際には確認していなかった。
            (command, cwd) => baseOutput(command, cwd)
          : (command) => cmd({ command, output: baseOutput }),
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qwen-test-delta-'));
    baseline = join(dir, 'base');
    mkdirSync(baseline);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reruns a related run on base as written, like a whole suite', () => {
    const related =
      'npm exec --workspace="packages/core" --yes=false -- vitest related --run "src/a.ts"';
    const ran: string[] = [];
    const r = runWith(
      [
        cmd({
          command: related,
          output: ' FAIL  src/a.test.ts > case\n FAIL  src/b.test.ts > case',
        }),
      ],
      (command) => {
        ran.push(command);
        return cmd({ command, output: ' FAIL  src/b.test.ts > case' });
      },
    );
    expect(ran).toEqual([related]);
    expect(r.netNew).toEqual(['src/a.test.ts']);
    expect(r.shared).toEqual(['src/b.test.ts']);
  });

  it('attributes nothing when the related run on base found no test to run', () => {
    // vitest exits 0 with "No test files found" when nothing the paths name
    // is in the base graph: a base that ran nothing, not a green one.
    // 指定パスに対応するテストがベース側の依存グラフにないと、Vitest は No test files found と出して0で終了する。
    // これはテストを何も走らせていない状態で、全件成功とは区別する。
    const related =
      'npm exec --workspace="packages/core" --yes=false -- vitest related --run "src/new.ts"';
    const r = runWith(
      [cmd({ command: related, output: ' FAIL  src/a.test.ts > case' })],
      (command) =>
        cmd({
          command,
          exitCode: 0,
          output: 'No test files found, exiting with code 0',
        }),
    );
    expect(r.netNew).toEqual([]);
    expect(r.shared).toEqual([]);
    expect(r.note).toContain('found no test to run on base');
    // A green base that ran tests still measures: the failure is the PR's.
    // ベース側が実際にテストを走らせて成功したなら比較は有効で、失敗はPR側のもの。
    const green = runWith(
      [cmd({ command: related, output: ' FAIL  src/a.test.ts > case' })],
      (command) =>
        cmd({ command, exitCode: 0, output: ' Test Files  1 passed (1)' }),
    );
    expect(green.netNew).toEqual(['src/a.test.ts']);
  });

  it('refuses the base-side rerun under `required` instead of running it on the host', () => {
    // The PR side now runs in a container with an env allowlist and no
    // network. Running the base side on the host anyway does not just break
    // the operator's `required` — it makes the two sides incomparable, and
    // this file exists to compare them. So under `required` with no usable
    // containment the answer is "not measured", never a delta between two
    // differently-shaped runs.
    // PR側は許可した環境変数だけを持ち、ネットワークのないコンテナで実行する。
    // ベース側だけホストで実行すると、利用者の required 設定に反するだけでなく両側を比較できなくなる。
    // 分離必須で利用できる環境がなければ「未測定」とし、異なる実行環境での差を報告しない。
    vi.stubEnv('QWEN_REVIEW_SANDBOX', 'required');
    let ran = 0;
    try {
      const r = runTestDelta({
        report: writeReport([cmd({ output: ' FAIL  src/new.test.ts > x' })]),
        baseline,
        timeout: 60,
        exec: (command) => {
          ran += 1;
          return cmd({ command, output: '' });
        },
      });
      // The rerun did not happen at all — asserting only on the note would
      // pass just as well with the host run still going ahead behind it.
      // 再実行自体が行われなかったことを確かめる。
      // 注記だけを検査すると、同じ警告を出しながら裏でホスト実行していても通る。
      expect(ran).toBe(0);
      expect(r.entries).toEqual([]);
      expect(r.netNew).toEqual([]);
      // ...and it says so in the words that stop `netNew: []` from being read
      // as "no regression".
      // netNew: [] を「退行なし」と読ませない言い回しで、未実行であることも伝える。
      expect(r.note).toContain('NOTHING was attributed');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('measures the base side normally when no policy demands containment', () => {
    // The other half of the gate: without `required` nothing changes, so the
    // refusal above cannot be a blanket "test-delta stopped working".
    // 逆側の条件も確認する。
    // required がなければ従来どおり動くので、上の拒否が単に test-delta 全体の停止でないと分かる。
    let ran = 0;
    const r = runTestDelta({
      report: writeReport([cmd({ output: ' FAIL  src/new.test.ts > x' })]),
      baseline,
      timeout: 60,
      refuse: () => null,
      exec: (command) => {
        ran += 1;
        return cmd({ command, output: '' });
      },
    });
    expect(ran).toBe(1);
    expect(r.entries).toHaveLength(1);
  });

  it('attributes a PR-only failure as netNew and a both-sides failure as shared', () => {
    const r = runWith(
      [
        cmd({
          output:
            ' FAIL  src/new.test.ts > broken by pr\n FAIL  src/flaky.test.ts > env',
        }),
      ],
      ' FAIL  src/flaky.test.ts > env',
    );
    expect(r.netNew).toEqual(['src/new.test.ts']);
    expect(r.shared).toEqual(['src/flaky.test.ts']);
    expect(r.note).toContain('do NOT fail on base');
    expect(r.note).toContain('pre-existing');
  });

  it('reruns ONLY the failed commands, in the baseline dir', () => {
    const calls: string[] = [];
    const cwds: string[] = [];
    runWith(
      [
        cmd({ command: 'npm test --workspace="a"', exitCode: 0 }),
        cmd({
          command: 'npm test --workspace="b"',
          output: 'FAIL src/x.test.ts',
        }),
        cmd({
          command: 'npm test --workspace="c"',
          timedOut: true,
          exitCode: null,
        }),
      ],
      (command, cwd) => {
        calls.push(command);
        cwds.push(cwd);
        return cmd({ command, output: '' });
      },
    );
    // Green suites have nothing to attribute; a timeout is infrastructure.
    // 成功したテストは失敗の帰属を調べる対象でなく、時間切れはインフラ側の結果である。
    expect(calls).toEqual(['npm test --workspace="b"']);
    // …and the rerun happens in the BASE tree, which the name promises and
    // nothing asserted: running it in the PR worktree would compare a tree
    // with itself and report every failure pre-existing.
    // 再実行するのがベースツリーであることも確認する。
    // 名前から期待できても既存の検査はなかった。
    // PR作業ツリーで実行してしまうと同じツリーを自身と比べ、失敗がすべて以前からあったという報告になる。
    expect(cwds).toEqual([baseline]);
  });

  it('an empty netNew with everything shared is the pre-existing verdict', () => {
    // The live-run case this exists for: 3 env-sensitive failures that the
    // model previously had to JUDGE as pre-existing become a measurement.
    // この処理を必要とした実例。
    // 以前はモデルが既存かどうか判断していた環境依存の失敗3件を、測定に基づいて示せる。
    const failing =
      ' FAIL  src/extensionManager.test.ts > a\n FAIL  src/session-writer-lease.test.ts > b';
    const r = runWith([cmd({ output: failing })], failing);
    expect(r.netNew).toEqual([]);
    expect(r.shared).toEqual([
      'src/extensionManager.test.ts',
      'src/session-writer-lease.test.ts',
    ]);
  });

  it('discloses a failed command whose failing files could not be parsed', () => {
    const r = runWith(
      [cmd({ output: 'npm error code 1 — no FAIL lines here' })],
      '',
    );
    expect(r.entries[0].unparsed).toBe(true);
    expect(r.netNew).toEqual([]);
    expect(r.note).toContain('no parseable failing file');
    expect(r.note).toContain('judge them by the diff as before');
  });

  it('does NOT read a base that failed to RUN as "nothing fails on base"', () => {
    // An unbuilt base tree, a missing install, a workspace the PR added: each
    // exits non-zero with zero FAIL lines. Reading that as green manufactures
    // the strongest evidence this command emits from a base that never ran.
    // ベースが未ビルド、依存が未導入、PRでワークスペース自体を追加した場合などは、FAIL 行なしの非ゼロで終了する。
    // これを成功と扱うと、ベース側でテストが走っていないのにコマンドが出す最も強い根拠が作られてしまう。
    const r = runWith([cmd({ output: ' FAIL  src/a.test.ts > case' })], () =>
      cmd({
        exitCode: 1,
        output:
          'Error: Cannot find module vitest/dist/cli.js\nnpm error code 1',
      }),
    );
    expect(r.netNew).toEqual([]);
    expect(r.entries[0].shared).toEqual([]);
    expect(r.note).toContain('did not measure the base');
  });

  it('reads an external SIGTERM kill as a timeout, like build-test does', () => {
    // The substring form missed it: no ETIMEDOUT message, no exit code — so
    // timedOut:false with empty output, feeding the base-green path above.
    // 部分文字列だけを調べる方法では、ETIMEDOUT メッセージも終了コードもないこのケースを見逃す。
    // 空の出力で timedOut が偽となり、上のベース成功の経路へ入ってしまう。
    const r = runWith([cmd({ output: ' FAIL  src/a.test.ts > case' })], () =>
      cmd({ timedOut: true, exitCode: null, output: '' }),
    );
    expect(r.netNew).toEqual([]);
  });

  it('treats a timed-out base rerun as infrastructure, not as "nothing fails on base"', () => {
    const r = runWith([cmd({ output: 'FAIL src/x.test.ts' })], () =>
      cmd({ timedOut: true, exitCode: null, output: '' }),
    );
    // The PR-side failure is NOT promoted to netNew off a run that never
    // finished — an unknowable base failing set attributes nothing. (First
    // written asserting only the note, this test passed over an implementation
    // that promoted everything; the two lines below are the actual claim.)
    // 完了しなかったベース実行によってPR側の失敗を netNew に繰り上げない。
    // ベースの失敗集合が不明なら、何も帰属できない。
    // 注記だけを検査した初版では、すべてを新規とする実装でも通った。
    // 下の2行で本来の条件を確かめる。
    expect(r.entries[0].base.timedOut).toBe(true);
    expect(r.netNew).toEqual([]);
    expect(r.entries[0].shared).toEqual([]);
    expect(r.note).toContain('timed out');
  });

  it('does NOT read a base rerun that failed without failing files as green', () => {
    // An install/toolchain failure exits non-zero with zero FAIL lines; scoring
    // it "base green" would promote every PR-side failure to net-new.
    // インストールやツールチェーンの失敗は、FAIL 行なしで非ゼロ終了する。
    // ベース成功と判定すれば、PR側の失敗をすべて新規扱いしてしまう。
    const r = runWith([cmd({ output: 'FAIL src/x.test.ts' })], () =>
      cmd({ exitCode: 1, output: 'npm ERR! missing script: test' }),
    );
    expect(r.netNew).toEqual([]);
    expect(r.entries[0].shared).toEqual([]);
  });

  it('has nothing to do when every PR-side test command passed', () => {
    const r = runWith([cmd({ exitCode: 0 })], '');
    expect(r.entries).toEqual([]);
    expect(r.note).toContain('nothing to attribute');
  });

  it('stops at the whole-command budget and discloses what it skipped', () => {
    // --timeout is PER COMMAND: three failures at the 300s default is 900s
    // against a 600s tool ceiling, killed with NO report at all.
    // The injected clock is the command's own seam — reassigning the global
    // `Date.now` leaks into every other test in the file if an assertion
    // throws before the `finally`.
    // --timeout はコマンドごとであり、既定300秒の失敗3件で計900秒になる。
    // ツール上限600秒に達すればレポートを一切残せない。
    // テストではこのコマンドに渡す時計を使う。
    // グローバルの Date.now を上書きすると、finally の前に検査が例外になった場合、同じファイルの他のテストにも影響が漏れる。
    let t = 0;
    const r = runWith(
      [
        cmd({
          command: 'npm test --workspace="a"',
          output: 'FAIL a/x.test.ts',
        }),
        cmd({
          command: 'npm test --workspace="b"',
          output: 'FAIL b/y.test.ts',
        }),
      ],
      ' FAIL a/x.test.ts',
      () => (t += 300_000),
    );
    expect(r.entries).toHaveLength(1);
    expect(r.note).toContain('budget was exhausted');
    expect(r.note).toContain('npm test --workspace="b"');
    // Structured, not prose-only: the skipped commands must be readable
    // without substring-matching the note.
    // 予算で見送ったコマンドは、注記の部分文字列検索に頼らず構造化フィールドから読める必要がある。
    expect(r.skippedForBudget).toEqual(['npm test --workspace="b"']);
  });

  it('skips a command the remaining window cannot fit, rather than timing it out', () => {
    // The floor is priced against the command's OWN measured duration, the way
    // test-efficacy prices a mutant run. A flat 5s floor admitted this command
    // with 40s left, handed it a 40s deadline, and the guaranteed timeout was
    // then disclosed as "infrastructure, not evidence" — a budget exhaustion
    // wearing the wrong label, and the two tell the reader different things.
    // startedAt, the first command's check, then the second's: 500s of the
    // 540s budget are gone by then, so 40s remain against a 60s slot.
    // 実行開始に必要な残り時間は、test-efficacy が変異版の実行時間を見積もるのと同様、対象コマンド自身の実測値から求める。
    // 一律5秒の下限では残り40秒の時点で開始して期限も40秒となり、予算不足なのに「インフラの時間切れで証拠にならない」と報告していた。
    // 開始時刻、1件目、2件目の時刻を順に調べると、全540秒のうち500秒が経過し、必要な60秒に対し40秒しかない。
    const ticks = [0, 0, 500_000];
    let i = 0;
    const clock = () => ticks[Math.min(i++, ticks.length - 1)];
    const r = runWith(
      [
        cmd({
          command: 'npm test --workspace="a"',
          output: 'FAIL a/x.test.ts',
          seconds: 120,
        }),
        cmd({
          command: 'npm test --workspace="b"',
          output: 'FAIL b/y.test.ts',
          seconds: 120,
        }),
      ],
      ' FAIL a/x.test.ts',
      clock,
    );
    expect(r.skippedForBudget).toEqual(['npm test --workspace="b"']);
    expect(r.note).toContain('budget was exhausted');
    expect(r.note).not.toContain('timed out');
  });

  it('never hands a command outside the emitter grammar to a shell', () => {
    // The report is a file this reads and then executes from with shell:true.
    // A workspace token is a DIRECTORY, and a directory is a name a pull
    // request chooses — so the grammar, not the reader, is the boundary.
    // レポートはファイルから読み取り、そこにあるコマンドを shell: true で実行する。
    // ワークスペースのトークンはPRで名前を決められるディレクトリなので、実行してよいかを分けるのは読み取りそのものではなく、受理するコマンドの文法である。
    const ran: string[] = [];
    const r = runWith(
      [
        cmd({
          command: 'npm test --workspace="packages/x";touch /tmp/pwned;"',
          output: 'FAIL src/a.test.ts',
        }),
      ],
      (command) => {
        ran.push(command);
        return cmd({ command, output: '' });
      },
    );
    expect(ran).toEqual([]);
    expect(r.entries).toEqual([]);
    expect(r.netNew).toEqual([]);
    expect(r.note).toContain('not the shape');
    expect(r.note).toContain('judge them by the diff');
  });

  it('reruns both shapes build-test actually emits', () => {
    const ran: string[] = [];
    runWith(
      [
        cmd({ command: 'npm test', output: 'FAIL src/a.test.ts' }),
        cmd({
          command: 'npm test --workspace="packages/core"',
          output: 'FAIL src/b.test.ts',
        }),
      ],
      (command) => {
        ran.push(command);
        return cmd({ command, output: '' });
      },
    );
    expect(ran).toEqual(['npm test', 'npm test --workspace="packages/core"']);
  });

  it('holds the 30s floor: a FAST command is still skipped, not clamped', () => {
    // The floor is what separates "skipped, judge it by the diff" from
    // "started, timed out, disclosed as infrastructure". A 5s floor admits a
    // one-second command into a twenty-second window, where it gets a deadline
    // it cannot meet and comes back labelled `budgetClamped` — the exact
    // mislabelling the priced floor exists to prevent. Every other budget test
    // leaves the floor non-binding, so only this one moves if it regresses.
    // 開始前の必要時間の下限により、「実行を見送り差分で判断する」と「開始後に時間切れとなりインフラとして報告する」を区別する。
    // 下限が5秒なら実測1秒のコマンドを残り20秒で開始し、満たせない期限で budgetClamped になる。
    // これは実測に基づく下限が防ぐ誤分類で、他の予算テストでは下限に届かないため、このテストだけがその退行を検出する。
    const ticks = [0, 0, 520_000]; // 520s of the 540s budget gone -> 20s left（全540秒のうち520秒が経過し、残り20秒。）
    let i = 0;
    const r = runWith(
      [
        cmd({
          command: 'npm test --workspace="a"',
          output: 'FAIL a/x.test.ts',
          seconds: 1,
        }),
        cmd({
          command: 'npm test --workspace="b"',
          output: 'FAIL b/y.test.ts',
          seconds: 1,
        }),
      ],
      ' FAIL a/x.test.ts',
      () => ticks[Math.min(i++, ticks.length - 1)],
    );
    expect(r.note).toContain('npm test --workspace="b"');
    expect(r.note).toContain('the whole-command budget was exhausted');
    expect(r.note).not.toContain('timed out');
  });

  it('prefers the failing set the run measured over re-parsing trimmed output', () => {
    // The base rerun parses its own raw text; `output` is only the bounded copy
    // that lands in the report. Re-parsing it would lose whatever the trim's
    // omitted middle swallowed, and a SHORT base set fabricates netNew.
    // ベース側は再実行の生テキストを自身で解析する。
    // output はレポート用にサイズ制限したコピーで、そこから解析し直すと省いた中央部分の失敗が消える。
    // ベース側の集合が実際より小さいと、存在しない netNew が生じる。
    const r = runWith(
      [cmd({ output: 'FAIL src/a.test.ts\nFAIL src/b.test.ts' })],
      () => ({
        ...cmd({}),
        output: 'FAIL src/a.test.ts\n\n... [90000 characters omitted] ...\n',
        failingFiles: ['src/a.test.ts', 'src/b.test.ts'],
      }),
    );
    expect(r.netNew).toEqual([]);
    expect(r.shared).toEqual(['src/a.test.ts', 'src/b.test.ts']);
  });

  it("prefers the PR side's capture-time set, so a trimmed netNew survives", () => {
    // The direction that matters: `src/z.test.ts` fails on the PR side only.
    // Re-parsing the trimmed report finds only `src/a.test.ts` and reports an
    // EMPTY netNew — a failure the PR caused, measured away. The report that
    // carries `failingFiles` was measured before the trim, so it still says so.
    // 重要なのは src/z.test.ts がPR側だけで失敗した場合。
    // 省略後のレポートからは src/a.test.ts しか見えず netNew が空になり、PR由来の失敗が消えてしまう。
    // failingFiles を保存したレポートは省略前に測定しているので正しく報告できる。
    const r = runWith(
      [
        cmd({
          output: 'FAIL src/a.test.ts\n\n... [120000 characters omitted] ...\n',
          failingFiles: ['src/a.test.ts', 'src/z.test.ts'],
        }),
      ],
      'FAIL src/a.test.ts',
    );

    expect(r.netNew).toEqual(['src/z.test.ts']);
    expect(r.shared).toEqual(['src/a.test.ts']);
    // The trim marker is still in `output`; the disclosure would be a false
    // alarm now that the set no longer comes from there.
    // output には引き続き省略マーカーがあるが、集合はそこから取らなくなったので、不完全かもしれないという注意はこの場合誤報になる。
    expect(r.entries[0].prTruncated).toBe(false);
    expect(r.note ?? '').not.toContain('may be partial');
  });

  it('treats a malformed failingFiles as no measurement, not a crash', () => {
    // The report is a file anything may have edited. A field that is not a
    // string array must read as "this seam supplied no measurement" — the
    // fallback an absent field has always taken — never reach `.filter` as-is.
    // `[]` too: the producer omits the field when nothing parsed, so an empty
    // array can only be hand-made — taken as authoritative it would skip the
    // reparse and understate both sets.
    // レポートファイルは誰でも編集し得る。
    // 文字列配列でない項目をそのまま .filter へ渡さず、その経路から測定値が得られなかったとして、従来の項目欠落時と同じ代替に進む。
    // 空配列も同様。
    // 生成側は何も解析できなければ項目を省略するため、手で作った空配列を正本にすると再解析を飛ばし、両方の集合が少なくなる。
    for (const bad of ['a string', [null], [{ file: 'x' }], 42, []]) {
      const r = runWith(
        [
          cmd({
            output: 'FAIL src/a.test.ts',
            failingFiles: bad as unknown as string[],
          }),
        ],
        'FAIL src/a.test.ts',
      );
      // The reparse fallback still measures off the stored output.
      // 代替の再解析でも、保存済みの出力から測定する。
      expect(r.shared).toEqual(['src/a.test.ts']);
      expect(r.netNew).toEqual([]);
    }
  });

  it('discloses a PR-side output that was already trimmed', () => {
    // build-test trimmed it before this command ran, so the PR failing set may
    // be short. That understates `shared`; it cannot invent a netNew. Say so.
    // このコマンドの前に build-test が出力を切り詰めたので、PR側の失敗集合に抜けがあり得る。
    // shared が少なくなる可能性はあるが、存在しない netNew が増えることはない。
    // その点を伝える。
    const r = runWith(
      [
        cmd({
          output:
            'FAIL src/a.test.ts\n\n... [120000 characters omitted] ...\nFAIL src/z.test.ts',
        }),
      ],
      'FAIL src/a.test.ts',
    );
    expect(r.note).toContain('may be partial');
    expect(r.entries[0].prTruncated).toBe(true);
  });

  it('says nothing about trimming when the PR output was complete', () => {
    const r = runWith(
      [cmd({ output: 'FAIL src/a.test.ts' })],
      'FAIL src/a.test.ts',
    );
    expect(r.note).not.toContain('may be partial');
    expect(r.entries[0].prTruncated).toBe(false);
  });

  it('says when a rerun died on a BUDGET-shortened deadline, not its own', () => {
    // Otherwise "timed out — infrastructure" sends the reader hunting a hang
    // that is really an exhausted budget, and a rerun with room to spare would
    // have measured it.
    // 実際は予算を使い切ったのに「インフラの時間切れ」とだけ伝えると、読み手は停止したコマンドを探してしまう。
    // 時間を確保して再実行すれば測定できる。
    let t = 0;
    // `runWith` passes timeout: 60, so `remaining` must fall below the 60s
    // per-command deadline while staying above the skip threshold (the
    // command's own 10s duration, floored at 30s). Each call advances 490s:
    // startedAt lands at 490s, the first iteration sees remaining = 540 − 490
    // = 50s — enough to start, not enough to finish — and the second falls
    // past the threshold entirely.
    // runWith が timeout に60秒を渡すので、残りはコマンド上限の60秒未満でありながら、見送りのしきい値（実測10秒を下限30秒まで引き上げた値）を超える必要がある。
    // 時計は呼ぶたび490秒進む。
    // startedAt は490秒、最初の反復で残りは540−490=50秒となり、開始はできても全時間はない。
    // 2回目にはしきい値も下回る。
    const r = runWith(
      [
        cmd({
          command: 'npm test --workspace="a"',
          output: 'FAIL a/x.test.ts',
        }),
        cmd({
          command: 'npm test --workspace="b"',
          output: 'FAIL b/y.test.ts',
        }),
      ],
      (command) => cmd({ command, timedOut: true, exitCode: null, output: '' }),
      () => (t += 490_000),
    );
    expect(r.note).toContain('the whole-command budget shortened');
  });

  it('refuses an unreadable report and a missing base tree without throwing', () => {
    expect(
      runTestDelta({ report: join(dir, 'nope.json'), baseline, timeout: 60 })
        .note,
    ).toMatch(/cannot read/);
    expect(
      runTestDelta({
        report: writeReport([cmd({ output: 'FAIL src/x.test.ts' })]),
        baseline: join(dir, 'no-such-base'),
        timeout: 60,
      }).note,
    ).toMatch(/base-tree/);
  });
});

describe('the CLI option contract', () => {
  // Every test above builds its args by hand. That is how the flag-name bug
  // got into `test-plan`: yargs camel-cases `--build-test` to `buildTest`, a
  // field named for the flag read `undefined` on every real invocation, and
  // the suite stayed green because nothing went through yargs.
  //
  // `--pr-worktree` has the worst failure mode of any flag here: arriving
  // undefined, root stripping silently stops and EVERY pre-existing failure
  // becomes a fabricated netNew. So this test does not assert the parsed
  // shape and stop — it feeds the parsed object straight into runTestDelta
  // and asserts on an attribution only reachable when the root was stripped.
  // 上のテストは引数をすべて手組みしている。
  // そのため test-plan では、yargs が --build-test を buildTest にする一方でフラグ名どおりの項目を読んで、本番だけ毎回 undefined になる不具合が見逃された。
  // ここで最も影響の大きい --pr-worktree が欠けると、パスのルート除去が黙って止まり、以前からの失敗がすべて新規に見える。
  // そこで解析後の形を見るだけでなく、結果を直接 runTestDelta に渡し、両側からルートを除いたときだけ得られる帰属を確かめる。
  let dir: string;
  let baseDir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qwen-test-delta-cli-'));
    baseDir = join(dir, 'base');
    mkdirSync(baseDir);
    writeFileSync(
      join(dir, 'bt.json'),
      JSON.stringify({
        test: [
          {
            command: 'npm test',
            exitCode: 1,
            seconds: 1,
            timedOut: false,
            // Absolute, under the PR worktree root.
            // PR の作業ツリールート配下にある絶対パス。
            output: ' FAIL  /wt/pr/src/flaky.test.ts > env',
          },
        ],
      }),
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('parses --pr-worktree into the field runTestDelta actually reads', () => {
    const parsed = (testDeltaCommand.builder as (y: Argv) => Argv)(
      yargs([]),
    ).parseSync([
      '--report',
      join(dir, 'bt.json'),
      '--baseline',
      baseDir,
      '--pr-worktree',
      '/wt/pr',
    ]) as unknown as TestDeltaArgs;

    const report = runTestDelta({
      ...parsed,
      refuse: () => null,
      // The base side prints the SAME failure under its own root.
      // ベース側は同じ失敗を自身のルートの下のパスとして出力する。
      exec: (command) => ({
        command,
        exitCode: 1,
        seconds: 1,
        timedOut: false,
        output: ` FAIL  ${baseDir}/src/flaky.test.ts > env`,
      }),
    });

    // Reachable ONLY if both roots were stripped: unstripped, the two absolute
    // paths differ and the pre-existing failure is reported as the PR's own.
    // 両側のルートを取り除いた場合だけこの結果になる。
    // 生の絶対パスは異なるため、そのままなら以前からの失敗がPRによるものと報告される。
    expect(report.netNew).toEqual([]);
    expect(report.shared).toEqual(['src/flaky.test.ts']);
  });
});
