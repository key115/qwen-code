/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isolateOperatorReviewSettings } from './lib/test-utils.js';
import { runBuildTest, type CommandResult } from './build-test.js';
import { relatedTestDir, TEST_COMMAND_RE } from './lib/npm-toolchain.js';
import { buildDiffPlan } from './lib/diff-plan.js';
import { buildPlanReport, stringifyPlanReport } from './lib/report.js';

// 【補足】このファイルの役割: build-test.ts の runBuildTest() が、diff に関係するテストだけを
// 走らせる「vitest related」形式のコマンドを組み立てる挙動を、モックで検証する単体テスト。
// - 実際のコマンドは実行しない。runBuildTest の `exec` オプションに疑似実行関数を渡し、
//   渡されたコマンド文字列とレポート（relatedTests / wholeSuiteReason / note / testScope）を検査する。
// - 対象: どのワークスペースに related を使うか、どういう diff ならスイート全体（npm test）に戻すか、
//   --resume（前回レポートからの継続）時の再計算、時間予算（budget）、注記（note）の文言。
// - 末尾の describe は lib/npm-toolchain.ts の TEST_COMMAND_RE（再実行を許可するコマンドの
//   許可リスト正規表現）がシェルインジェクションになりうる形を拒否することを検証する。
// 実コマンドでの確認は build-test.related.integration.test.ts が担う。

/** A clock the name scan's directory reads advance, when a test asks. */
// テストの指定に応じて、名前を探索する際のディレクトリ読み取りごとに進む時計。
const clock = vi.hoisted(() => ({ now: 0, step: 0 }));
const statfsSyncMock = vi.hoisted(() => vi.fn());
// 【補足】node:fs のモック:
// - statfsSync: ディスク空き容量の測定（lib/disk.ts）を固定値で返すために差し替える
// - readdirSync: 呼ばれるたびに clock.now を clock.step だけ進める。名前スキャン
//   （変更ファイル名に言及するテストの探索）に時間がかかる状況を、Date.now のモックと組み合わせて再現する
// それ以外は本物の fs を使う（一時ディレクトリへ実際に書き込む）。
vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('node:fs');
  const mock = {
    ...actual,
    statfsSync: statfsSyncMock,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      clock.now += clock.step;
      return actual.readdirSync(...args);
    }) as typeof actual.readdirSync,
  };
  return { ...mock, default: mock };
});

// 【補足】全テスト共通の準備: 空き容量を十分（16GiB 相当）に見せ、QWEN_HOME を一時ディレクトリに
// 向けて実行者自身の review 設定の影響を断ち、時計の進み幅を 0 に戻す。
let reviewSettingsIsolation: ReturnType<typeof isolateOperatorReviewSettings>;
beforeEach(() => {
  statfsSyncMock.mockReturnValue({ bavail: 16 * 1024 ** 3, bsize: 1 });
  reviewSettingsIsolation = isolateOperatorReviewSettings();
  clock.step = 0;
});
afterEach(() => {
  reviewSettingsIsolation?.dispose();
  vi.restoreAllMocks();
});

// 【補足】疑似実行関数が返す「成功したコマンド結果」の雛形。
const result = (command: string, output = ''): CommandResult => ({
  command,
  exitCode: 0,
  seconds: 1,
  timedOut: false,
  output,
});

// 【補足】core/src/a.ts を変更したときに期待される related コマンド。npm exec --workspace は
// cwd をそのワークスペースに移すので、パスはワークスペース基準（cli からは ../core/src/a.ts）になる。
const CORE_RUN =
  'npm exec --workspace="packages/core" --yes=false -- vitest related --run "src/a.ts"';
const CLI_RUN =
  'npm exec --workspace="packages/cli" --yes=false -- vitest related --run "../core/src/a.ts"';

describe('runBuildTest: a suite runs only the tests related to the diff', () => {
  let root: string;
  let planPath: string;

  // 【補足】テスト用ヘルパー:
  // - write: ルート配下にファイルを（親ディレクトリごと）作る
  // - manifest: ワークスペースの package.json を書く
  // - writePlan: 変更ファイル一覧を持つ plan.json（diff 計画）を書く
  // - runWith: 疑似 exec と追加オプションで runBuildTest を呼ぶ（既定は全コマンド成功）
  const write = (file: string, text = ''): void => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const manifest = (dir: string, body: object): void =>
    write(`${dir}/package.json`, JSON.stringify(body));
  const writePlan = (files: string[]): void => {
    planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        diffPathAbsolute: '/dev/null',
        files: files.map((f) => ({ path: f, kind: 'source' })),
      }),
    );
  };
  const runWith = (
    exec: (command: string, cwd: string, timeoutMs: number) => CommandResult = (
      c,
    ) => result(c),
    extra: object = {},
  ) =>
    runBuildTest({
      plan: planPath,
      worktree: root,
      timeout: 60,
      install: false,
      exec,
      ...extra,
    });
  /** A report `--resume` admits for this tree, with what it is given. */
  // 指定した内容を持ち、このツリーで --resume が受理するレポート。
  const previousReport = (extra: object): string => {
    const st = statSync(root);
    const outPath = join(root, 'report.json');
    writeFileSync(
      outPath,
      JSON.stringify({
        toolchain: 'npm',
        run: {
          root,
          tree: { ino: st.ino, birth: Math.round(st.birthtimeMs) },
          plan: Math.round(statSync(planPath).mtimeMs),
        },
        affected: ['packages/core'],
        buildSet: ['packages/core', 'packages/cli'],
        widenedWith: [],
        install: null,
        build: [result('npm run build --workspace="packages/core"')],
        test: [],
        ok: true,
        timedOut: [],
        note: '',
        ...extra,
      }),
    );
    return outPath;
  };

  // 【補足】core と、それに依存する cli の 2 ワークスペースを持つ最小 monorepo を作る。
  // package-lock.json と node_modules を置くのは、ツールチェーンを npm と判定させ、
  // インストール済みとみなさせるため。
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bt-related-'));
    write('package-lock.json', '{}');
    write('node_modules/.package-lock.json', '{}');
    // The vitest `npm exec` runs: the root's.
    // npm exec が実行する Vitest はルートにあるもの。
    write('node_modules/.bin/vitest');
    write(
      'package.json',
      JSON.stringify({ name: 'r', workspaces: ['packages/*'] }),
    );
    manifest('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'vitest run' },
    });
    manifest('packages/cli', {
      name: '@x/cli',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 0', test: 'vitest run' },
    });
    write('packages/core/src/a.ts');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  // 【補足】基本ケース: 変更された core/src/a.ts を、core と（依存側の）cli の両方に related で渡し、
  // 注記に「diff に関係するテストだけを走らせた（スイート全体ではない）」と書くことを確認する。
  it('hands each suite the diff, and says what that leaves out', () => {
    writePlan(['packages/core/src/a.ts']);
    const rep = runWith();
    expect(rep.test.map((t) => t.command)).toEqual([CORE_RUN, CLI_RUN]);
    expect(rep.relatedTests).toEqual(['packages/cli', 'packages/core']);
    expect(rep.wholeSuiteReason).toBeUndefined();
    expect(rep.ok).toBe(true);
    expect(rep.note).toContain(
      'In packages/cli, packages/core, only the tests related to the diff ran',
    );
    expect(rep.note).toContain('not the whole suite');
    // Both shapes stay inside the grammar --resume and test-delta re-run.
    // どちらの形式も --resume と test-delta が再実行を許可する構文に収まる。
    expect(rep.test.filter((t) => !TEST_COMMAND_RE.test(t.command))).toEqual(
      [],
    );
    expect(rep.test.map((t) => relatedTestDir(t.command))).toEqual([
      'packages/core',
      'packages/cli',
    ]);
  });

  // 【補足】import では辿れない依存（テストが文書のパスを文字列で参照する）も拾うことを確認する。
  // 変更された docs/api.md に言及する cli のテストファイルが related の引数に追加される。
  it('adds the tests that name a changed doc', () => {
    write('docs/api.md');
    write('packages/cli/src/api-docs.test.ts', "join(ROOT, 'docs/api.md')");
    writePlan(['packages/core/src/a.ts', 'docs/api.md']);
    const cli = runWith().test.find((t) => t.command.includes('packages/cli'));
    expect(cli?.command).toBe(
      'npm exec --workspace="packages/cli" --yes=false -- vitest related --run ' +
        '"../../docs/api.md" "../core/src/a.ts" "src/api-docs.test.ts"',
    );
  });

  // 【補足】依存側がパッケージ名で import する場合、実際に読まれるのはビルド出力（dist）なので、
  // dist 内の対応ファイルも related に渡す。dist が無ければ対応を示せないので全体実行に戻る。
  it('hands a dependent the build output of the package it imports by name', () => {
    manifest('packages/core', {
      name: '@x/core',
      main: 'dist/index.js',
      scripts: { build: 'exit 0', test: 'vitest run' },
    });
    write('packages/core/dist/index.js');
    write('packages/core/dist/src/a.js');
    writePlan(['packages/core/src/a.ts']);
    expect(runWith().test.map((t) => t.command)).toEqual([
      'npm exec --workspace="packages/core" --yes=false -- vitest related --run "dist/src/a.js" "src/a.ts"',
      'npm exec --workspace="packages/cli" --yes=false -- vitest related --run "../core/dist/src/a.js" "../core/src/a.ts"',
    ]);
    // A build that never produced the entry leaves no path to name.
    // ビルドでエントリーが一度も生成されなければ、そのパスは指定できない。
    rmSync(join(root, 'packages/core/dist'), { recursive: true });
    expect(runWith().test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/core"',
      'npm test --workspace="packages/cli"',
    ]);
  });

  // 【補足】vitest.config.ts のように import グラフで影響を追えない変更があれば、related では
  // 見落としが出るので全スイートを通常実行し、その理由（wholeSuiteReason）を注記に残す。
  it('runs every suite whole when the diff changes what no import reaches, and says why', () => {
    write('packages/core/vitest.config.ts');
    writePlan(['packages/core/src/a.ts', 'packages/core/vitest.config.ts']);
    const rep = runWith();
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/core"',
      'npm test --workspace="packages/cli"',
    ]);
    expect(rep.relatedTests).toBeUndefined();
    expect(rep.wholeSuiteReason).toBe(
      'it changes packages/core/vitest.config.ts',
    );
    expect(rep.note).toContain(
      'Every suite ran whole, not only the tests related to the diff, because it changes packages/core/vitest.config.ts.',
    );
    // A failure note carries it too.
    // 失敗時の注記にも含まれる。
    const failed = runWith((c) =>
      c.startsWith('npm test') ? { ...result(c), exitCode: 1 } : result(c),
    );
    expect(failed.note).toContain('because it changes');
  });

  // 【補足】そもそも vitest でない（jest）スイートしか無ければ related は使えないので、
  // 「全体実行した理由」を書くのは誤解を招く。理由も注記も出さないことを確認する。
  it('gives no reason where no suite could have run related anyway', () => {
    manifest('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'jest' },
    });
    manifest('packages/cli', {
      name: '@x/cli',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 0', test: 'jest' },
    });
    write('packages/core/vitest.config.ts');
    writePlan(['packages/core/src/a.ts', 'packages/core/vitest.config.ts']);
    const rep = runWith();
    expect(rep.wholeSuiteReason).toBeUndefined();
    expect(rep.note).not.toContain('Every suite ran whole');
  });

  // 【補足】リネームは旧パスを import していたテストを related で拾えないので全体実行に戻る。
  // 実際の diff から buildDiffPlan → buildPlanReport で plan を作り、本番と同じ経路で読ませる。
  it('runs every suite whole for a rename, read from the plan the capture writes', () => {
    const diff = [
      'diff --git a/packages/core/src/old.ts b/packages/core/src/a.ts',
      'similarity index 95%',
      'rename from packages/core/src/old.ts',
      'rename to packages/core/src/a.ts',
      '--- a/packages/core/src/old.ts',
      '+++ b/packages/core/src/a.ts',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      '',
    ].join('\n');
    planPath = join(root, 'plan.json');
    writeFileSync(
      planPath,
      stringifyPlanReport(
        buildPlanReport(buildDiffPlan(diff, 400), () => 1, {}, diff),
      ),
    );
    const rep = runWith();
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm test --workspace="packages/core"',
      'npm test --workspace="packages/cli"',
    ]);
    expect(rep.wholeSuiteReason).toBe('it renames packages/core/src/old.ts');
  });

  // 【補足】test スクリプトに --coverage などの追加引数があると、related に置き換えると意味が
  // 変わるので、そのスイートだけ npm test のまま残す（core は related のまま）。
  it('keeps a suite whole whose script is not a plain vitest run', () => {
    manifest('packages/cli', {
      name: '@x/cli',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 0', test: 'vitest run --coverage' },
    });
    writePlan(['packages/core/src/a.ts']);
    const rep = runWith();
    expect(rep.test.map((t) => t.command)).toEqual([
      CORE_RUN,
      'npm test --workspace="packages/cli"',
    ]);
    expect(rep.relatedTests).toEqual(['packages/core']);
  });

  // 【補足】TEST_COMMAND_RE はディレクトリ名に空白を許さないため、related コマンドにすると
  // relatedTestDir() で読み戻せない。その場合は全体実行に戻すことを確認する。
  it('keeps a suite whole whose dir the command grammar cannot read back', () => {
    // A dependent whose dir holds a space: its related command would run,
    // narrowed, with nothing in `relatedTests` to say so.
    // 依存側のディレクトリ名に空白がある場合。
    // 対象を絞ったコマンドを実行しても、relatedTests にその記録が残らなくなる。
    manifest('packages/my pkg', {
      name: '@x/my-pkg',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 0', test: 'vitest run' },
    });
    writePlan(['packages/core/src/a.ts']);
    const rep = runWith();
    expect(rep.test.map((t) => t.command)).toContain(
      'npm test --workspace="packages/my pkg"',
    );
    expect(
      rep.test.filter(
        (t) => t.command.includes('my pkg') && t.command.includes('related'),
      ),
    ).toEqual([]);
  });

  // 【補足】test スクリプトが --config で設定ファイルを指定していれば、related コマンドにも引き継ぐ。
  it('names the config the script names', () => {
    manifest('packages/core', {
      name: '@x/core',
      scripts: {
        build: 'exit 0',
        test: 'vitest run --config vitest.unit.config.ts',
      },
    });
    write('packages/core/vitest.unit.config.ts', 'export default {}');
    writePlan(['packages/core/src/a.ts']);
    expect(runWith().test[0].command).toBe(
      'npm exec --workspace="packages/core" --yes=false -- vitest related --run ' +
        '--config "vitest.unit.config.ts" "src/a.ts"',
    );
  });

  // 【補足】依存側（cli）も変更された場合でも、core のスイートは related のまま全変更パスを受け取る。
  it("leaves a dependency's suite related when its consumer changes too", () => {
    write('packages/cli/src/b.ts');
    writePlan(['packages/core/src/a.ts', 'packages/cli/src/b.ts']);
    expect(runWith().test.map((t) => t.command)).toEqual([
      'npm exec --workspace="packages/cli" --yes=false -- vitest related --run "../core/src/a.ts" "src/b.ts"',
      'npm exec --workspace="packages/core" --yes=false -- vitest related --run "../cli/src/b.ts" "src/a.ts"',
    ]);
  });

  it("keeps a consumer's modules out of what its dependency's suite can import", () => {
    // core cannot import cli: a cli module naming the changed doc is not
    // core's to run, and neither is cli's build output.
    // core から cli はインポートできない。
    // 変更された文書に言及している cli のモジュールも cli のビルド出力も、core が実行する対象ではない。
    write('docs/api.md');
    write('packages/cli/src/names.ts', "'api.md'");
    write('packages/core/src/names.ts', "'api.md'");
    writePlan(['packages/core/src/a.ts', 'docs/api.md']);
    expect(runWith().test.map((t) => t.command)).toEqual([
      'npm exec --workspace="packages/core" --yes=false -- vitest related --run "../../docs/api.md" "src/a.ts" "src/names.ts"',
      'npm exec --workspace="packages/cli" --yes=false -- vitest related --run "../../docs/api.md" "../core/src/a.ts" "../core/src/names.ts" "src/names.ts"',
    ]);
  });

  // 【補足】ワークスペースを持たない単一パッケージのリポジトリ。--workspace を付けず、
  // relatedTests は '.'、注記では '.' ではなく「the root package」と書くことを確認する。
  it('serves a single-package repo, naming its root as prose', () => {
    rmSync(join(root, 'packages'), { recursive: true });
    write(
      'package.json',
      JSON.stringify({ name: 'r', scripts: { test: 'vitest run' } }),
    );
    write('src/a.ts');
    writePlan(['src/a.ts']);
    const rep = runWith();
    expect(rep.test.map((t) => t.command)).toEqual([
      'npm exec --yes=false -- vitest related --run "src/a.ts"',
    ]);
    expect(rep.relatedTests).toEqual(['.']);
    expect(rep.note).toContain(
      'In the root package, only the tests related to the diff ran',
    );
    expect(rep.note).not.toContain('In .,');
  });

  // 【補足】related の実行結果によって注記の主張を変えることを確認する:
  // - テストが 1 件も見つからない: 「関係するテストは無く、何も実行していない」と書く
  // - タイムアウト / 起動時クラッシュ: そのディレクトリについて「related を実行した」とは主張しない
  // 実際に検証していないものを検証済みと読ませないため。
  it('claims no related coverage for a run that found nothing, timed out, or crashed', () => {
    writePlan(['packages/core/src/a.ts']);
    const none = runWith((c) =>
      result(
        c,
        relatedTestDir(c) === 'packages/cli'
          ? 'No test files found, exiting with code 0'
          : ' Test Files  1 passed (1)',
      ),
    );
    expect(none.ok).toBe(true);
    expect(none.note).toContain(
      'In packages/core, only the tests related to the diff ran',
    );
    expect(none.note).toContain(
      'In packages/cli, no test is related to the diff, so none ran.',
    );
    const killed = runWith((c) =>
      relatedTestDir(c) === 'packages/core'
        ? { ...result(c), exitCode: null, timedOut: true }
        : result(c),
    );
    expect(killed.note).toContain(
      'In packages/cli, only the tests related to the diff ran',
    );
    expect(killed.note).not.toContain('packages/cli, packages/core, only');
    // The field still names it: the suite did not run whole.
    // スイート全体は実行していないので、フィールドには引き続きその名前が載る。
    expect(killed.relatedTests).toEqual(['packages/cli', 'packages/core']);
    const crashed = runWith((c) =>
      relatedTestDir(c) === 'packages/core'
        ? { ...result(c, 'Startup Error'), exitCode: 1 }
        : result(c),
    );
    expect(crashed.note).toContain('1 command(s) failed.');
    expect(crashed.note).not.toContain('packages/cli, packages/core, only');
  });

  // 【補足】テスト失敗時でも「related だけを実行した」という範囲の説明は注記に残す。
  it('carries the sentence on a failure too', () => {
    writePlan(['packages/core/src/a.ts']);
    const rep = runWith((c) =>
      relatedTestDir(c) === 'packages/core'
        ? {
            ...result(c, ' FAIL  src/a.test.ts > case'),
            exitCode: 1,
            failingFiles: ['src/a.test.ts'],
          }
        : result(c),
    );
    expect(rep.ok).toBe(false);
    expect(rep.note).toContain('1 command(s) failed.');
    expect(rep.note).toContain(
      'In packages/cli, packages/core, only the tests related to the diff ran',
    );
  });

  // 【補足】名前スキャンにかかった時間を時間予算（budget）から差し引いてから、テストコマンドの
  // 期限（timeoutMs）を決めることを確認する。readdirSync ごとに時計が 1 秒進む設定にして、
  // 「開始時刻 + 期限」が build と test で一致する（同じ予算の残りを使う）ことを検査する。
  it('spends the name scan from the budget before it sets the deadline', () => {
    // Every directory read the scan makes takes a second.
    // スキャン中、ディレクトリの読み取りごとに 1 秒経過する。
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    for (let i = 0; i < 5; i++) write(`packages/cli/src/d${i}/x.ts`);
    writePlan(['packages/core/src/a.ts']);
    const granted: Array<{ command: string; at: number; deadline: number }> =
      [];
    clock.step = 1000;
    runWith(
      (command, _cwd, timeoutMs) => {
        granted.push({ command, at: clock.now, deadline: timeoutMs });
        return result(command);
      },
      { timeout: 600, budget: 300 },
    );
    const build = granted.find((g) => g.command.startsWith('npm run build'))!;
    const test = granted.find((g) => g.command === CORE_RUN)!;
    expect(test.at).toBeGreaterThan(build.at);
    // Both read the same budget: what is left at the moment each started.
    // どちらも同じ時間枠から、それぞれの開始時に残っている時間を読む。
    expect(test.deadline + test.at).toBe(build.deadline + build.at);
  });

  // 【補足】--resume: 予算切れで cli が未実行だった前回レポートから継続し、未実行の related
  // コマンドだけを実行する。relatedTests は前回の値を持ち越さず、実行コマンドから再計算する。
  it('continues a run with the related commands the first call would have run', () => {
    writePlan(['packages/core/src/a.ts']);
    const outPath = previousReport({
      test: [result(CORE_RUN)],
      note: 'the whole-call budget was spent with 1 suite(s) still to run',
      // A dir no command ran: the field is read off the commands, never kept.
      // コマンドが何も実行されなかったディレクトリ。
      // このフィールドは実行したコマンドから導出し、以前の値を持ち越さない。
      relatedTests: ['packages/core', 'packages/web'],
      testScope: {
        workspaces: ['packages/core'],
        notRun: ['packages/cli'],
        caveat: 'the whole-call budget was spent',
      },
    });
    const ran: string[] = [];
    const rep = runWith(
      (c) => {
        ran.push(c);
        return result(c);
      },
      { out: outPath, resume: true },
    );
    expect(ran).toEqual([CLI_RUN]);
    expect(rep.relatedTests).toEqual(['packages/cli', 'packages/core']);
    expect(rep.note).toContain('Continued from a previous build-test call');
    expect(rep.note).toContain(
      'In packages/cli, packages/core, only the tests related to the diff ran',
    );
  });

  // 【補足】前回時間切れで打ち切られたコマンドが継続実行でも再び打ち切られた場合、注意書き
  // （caveat）にはコマンド文字列ではなく「packages/core (related tests)」という人間向けの名前で書く。
  it('names a re-killed command in the provisional clause', () => {
    writePlan(['packages/core/src/a.ts']);
    const outPath = previousReport({
      test: [
        {
          ...result(CORE_RUN),
          exitCode: null,
          timedOut: true,
          clamped: true,
        },
      ],
      ok: false,
      timedOut: [CORE_RUN],
      testScope: { workspaces: ['packages/core'] },
    });
    // A deadline the budget shortened, then killed again: the command RAN and
    // is not still-to-run, so only the provisional clause can name it.
    // 残り時間の都合で期限を短縮し、再び打ち切った場合。
    // コマンド自体は実行されており、未実行の一覧には載らないので、暫定結果についての記述だけがこれを示せる。
    const rep = runWith(
      (c) => ({ ...result(c), exitCode: null, timedOut: true }),
      { out: outPath, resume: true, timeout: 60, budget: 18 },
    );
    expect(rep.testScope?.caveat).toContain('provisional');
    expect(rep.testScope?.caveat).toContain('packages/core (related tests)');
    expect(rep.testScope?.caveat).not.toContain('vitest related --run');
  });

  // 【補足】継続実行でも、全体実行の理由（package.json の変更）を前回レポートに頼らず再計算する。
  it('recomputes the whole-suite reason for a continuation', () => {
    writePlan(['packages/core/package.json', 'packages/core/src/a.ts']);
    const outPath = previousReport({
      test: [],
      testScope: {
        workspaces: ['packages/core'],
        notRun: ['packages/cli'],
      },
    });
    const rep = runWith((c) => result(c), { out: outPath, resume: true });
    expect(rep.test.length).toBeGreaterThan(0);
    expect(rep.wholeSuiteReason).toBe('it changes packages/core/package.json');
    expect(rep.note).toContain('because it changes packages/core/package.json');
  });

  // 【補足】継続実行が書く文章（note / caveat）では、related コマンドをディレクトリ名で呼び、
  // コマンド本体や引数のパス（src/b.ts）を漏らさないことを確認する。
  it('names a related run by its dir in the prose a continuation writes', () => {
    write('packages/core/src/b.ts');
    writePlan(['packages/core/src/a.ts', 'packages/core/src/b.ts']);
    const clamped =
      'npm exec --workspace="packages/core" --yes=false -- vitest related --run "src/a.ts" "src/b.ts"';
    const outPath = previousReport({
      test: [
        { ...result(clamped), exitCode: null, timedOut: true, clamped: true },
      ],
      ok: false,
      timedOut: [clamped],
      testScope: {
        workspaces: ['packages/core'],
        notRun: ['packages/cli'],
        caveat: 'the whole-call budget was spent',
      },
    });
    // A budget the continuation cannot start anything in.
    // 残り時間が短く、継続実行で何も開始できない場合。
    const rep = runWith((c) => result(c), {
      out: outPath,
      resume: true,
      budget: 1,
    });
    expect(rep.testScope?.caveat).toContain('packages/core (related tests)');
    expect(rep.note).toContain('packages/core (related tests)');
    for (const prose of [rep.note, rep.testScope?.caveat ?? '']) {
      expect(prose).not.toContain('vitest related --run');
      expect(prose).not.toContain('src/b.ts');
    }
  });

  // 【補足】pretest / posttest スクリプトがあると、npm exec で直接 vitest を呼ぶ related では
  // それらが実行されなくなるため、絞り込みをせず、その理由を注記に書く。
  it('says why nothing was narrowed when a gate stopped every suite', () => {
    manifest('packages/core', {
      name: '@x/core',
      scripts: { build: 'exit 0', test: 'vitest run', pretest: 'node p.js' },
    });
    manifest('packages/cli', {
      name: '@x/cli',
      dependencies: { '@x/core': '*' },
      scripts: { build: 'exit 0', test: 'vitest run', pretest: 'node p.js' },
    });
    writePlan(['packages/core/src/a.ts']);
    const rep = runWith();
    expect(rep.relatedTests).toBeUndefined();
    expect(rep.note).toContain(
      "No suite's tests were narrowed to the diff (vitest related): it runs a pretest or posttest script.",
    );
  });

  // 【補足】予算不足でスイートが 1 つも実行されなかった場合、「全体実行した」という理由は公開しない。
  it('publishes no whole-suite reason when the budget ran no suite', () => {
    writePlan(['packages/core/package.json', 'packages/core/src/a.ts']);
    const rep = runWith((c) => result(c), { budget: 1 });
    expect(rep.test).toEqual([]);
    expect(rep.wholeSuiteReason).toBeUndefined();
    expect(rep.note).not.toContain('Every suite ran whole');
  });

  // 【補足】PR 作者が付けたパス名に "Caveat:" が含まれていても、注意書きが抑止されないこと
  // （注記の組み立てが文字列検索に頼っていないこと）を確認する。セキュリティ上の回帰テスト。
  it('keeps the scope caveat when a changed path spells "Caveat:"', () => {
    // The whole-suite reason interpolates a PR-authored path; a note guard
    // that greps for the marker would let the path suppress the caveat.
    // A deleted root-level file: the reason embeds its name, and sitting
    // outside every workspace it earns the scope its own caveat.
    // スイート全体を実行した理由には PR のパスが埋め込まれるため、注記から印を文字列検索すると、そのパスによって注意事項の表示まで左右される。
    // ここではルート直下の削除ファイル名が理由に入り、どのワークスペースにも属さないのでスコープ自体にも注意事項が付く。
    writePlan(['Caveat: notes.md', 'packages/core/src/a.ts']);
    const rep = runWith();
    expect(rep.wholeSuiteReason).toBe('it deletes Caveat: notes.md');
    expect(rep.testScope?.caveat).toContain('outside every workspace');
    expect(rep.note).toContain(rep.testScope!.caveat);
  });

  // 【補足】前回レポートが改ざんされ、build-test 自身が生成しえないコマンド（"$(id)" による
  // コマンド置換）を含んでいたら、継続実行を拒否して例外を投げる。レポート経由の任意コマンド実行を防ぐ。
  it('refuses to resume a report whose related command it could not have written', () => {
    writePlan(['packages/core/src/a.ts']);
    const outPath = previousReport({
      buildSet: ['packages/core'],
      test: [
        {
          ...result(
            'npm exec --workspace="packages/core" --yes=false -- vitest related --run "$(id)"',
          ),
          clamped: true,
        },
      ],
      ok: false,
      testScope: { workspaces: ['packages/core'] },
    });
    expect(() =>
      runWith((c) => result(c), { out: outPath, resume: true }),
    ).toThrow(/is not one build-test itself runs/);
  });
});

// 【補足】TEST_COMMAND_RE が related 形式について、relatedCommand が書く形だけを受理し、
// シェルや vitest が別の意味に解釈しうる形（--yes=false 欠落、"-x" のようなオプション扱い、
// 空白入りパス、$(id)、引用符なし、; による連結、絶対パス）をすべて拒否することを検証する。
describe('TEST_COMMAND_RE: the related form', () => {
  it('admits what relatedCommand writes, and nothing a shell or vitest would read differently', () => {
    const admitted = [
      'npm test',
      'npm test --workspace="packages/a"',
      'npm exec --yes=false -- vitest related --run "src/a.ts"',
      'npm exec --workspace="packages/a" --yes=false -- vitest related --run --config "vitest.config.ts" "../b/src/x.ts" "src/y.test.ts"',
      'npm exec --workspace="packages/a" --yes=false -- vitest related --run --config "../shared/v.config.ts" "src/a.ts"',
    ];
    expect(admitted.filter((c) => !TEST_COMMAND_RE.test(c))).toEqual([]);
    const refused = [
      'npm exec --workspace="packages/a" --yes=false -- vitest related --run',
      'npm exec --workspace="packages/a" -- vitest related --run "src/a.ts"',
      'npm exec --workspace="packages/a" --yes=false -- vitest related --run "-x"',
      'npm exec --workspace="packages/a" --yes=false -- vitest related --run "a b.ts"',
      'npm exec --workspace="packages/a" --yes=false -- vitest related --run "$(id)"',
      'npm exec --workspace="packages/a" --yes=false -- vitest related --run src/a.ts',
      'npm exec --workspace="packages/a" --yes=false -- vitest related --run "src/a.ts"; id',
      'npm exec --workspace="packages/a" --yes=false -- vitest related --run --config "-x" "src/a.ts"',
      // An absolute config is code from outside the tree.
      // 絶対パスで指定された設定はツリー外のコードである。
      'npm exec --workspace="packages/a" --yes=false -- vitest related --run --config "/tmp/x.mjs" "src/a.ts"',
      'npm exec --workspace="packages/a" --yes=false -- vitest related --run "/etc/x.ts"',
      'npm test; id',
    ];
    expect(refused.filter((c) => TEST_COMMAND_RE.test(c))).toEqual([]);
  });
});
