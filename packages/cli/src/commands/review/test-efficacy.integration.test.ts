/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Real `git` and a real `git worktree`. The property under test — that the
// probe runs in its OWN disposable worktree and never mutates the shared one
// (#6832) — lives entirely in git's bookkeeping, so a mocked child_process
// would prove nothing. `vitest` itself is stubbed by a fake bin (below): the
// verdict logic is unit-tested in `classifyProbeRun`; what these lock down is
// where the probe runs and what it leaves behind.
//
// 日本語
// 本物の `git` と本物の `git worktree` を使う。検証したい性質 —— プローブ（probe）が
// 自分専用の使い捨て worktree で実行され、共有 worktree を決して書き換えないこと（#6832）——
// は丸ごと git の管理情報（bookkeeping）の中にあるため、child_process をモックしても何も証明できない。
// 一方 `vitest` 自体は下で作る偽の実行ファイル（fake bin）に差し替える。判定ロジックは
// `classifyProbeRun` の単体テストで検証済みで、ここで固定したいのは「プローブがどこで走り、
// 何を後に残すか」である。
//
// 【補足】このファイルの役割: test-efficacy.ts（`qwen review test-efficacy`）の結合テスト。
// 一時ディレクトリに本物の git リポジトリと worktree を作り、ハンドラー（testEfficacyCommand.handler）を
// 実際に呼んで、出力 JSON（out.json）と git の状態を検査する。主な検証観点:
//   1. 共有のレビュー worktree が一切変更されないこと（プローブは `<wt>-probe` の使い捨てツリーで行う）
//   2. PR のコードが書き換えた gitfile（`.git` ファイル）経由でホスト側の git 書き込みが行われないこと
//   3. revert / mutant（ミュータント）/ hunk の各プローブが端から端まで（end-to-end）正しく判定されること
// 偽の vitest は `node_modules/vitest/vitest.mjs` に置かれ、各テストファイルを passed と答える JSON を出す。
// 関連: lib/test-utils.ts（git 設定の隔離・偽 gitfile の植え付けヘルパー）、lib/paths.ts（probeWorktreePath）。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  cpSync,
  mkdirSync,
  chmodSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  symlinkSync,
  statSync,
  lstatSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  runOneMutant,
  runOneHunkProbe,
  splitDiffIntoHunks,
  testEfficacyCommand,
} from './test-efficacy.js';
import {
  adminEntryOf,
  isolateHostGitConfig,
  isolateOperatorReviewSettings,
  plantAdminEntry,
  plantRepository,
} from './lib/test-utils.js';
import { probeWorktreePath } from './lib/paths.js';

// 【補足】ハンドラーの引数型。yargs の CommandModule.handler は型が緩い（ArgumentsCamelCase）ので、
// テストから直接呼ぶために `as unknown as Handler` で必要な形に型を付け直している。
// TypeScript では無関係な型への直接キャストはエラーになるため、一度 unknown を経由させるのが定番の書き方。
// report: 入力レポート JSON（変更ファイルとその種別）、worktree: レビュー用 worktree、
// base: 比較元コミット SHA、out: 結果 JSON の出力先、now: 時刻注入（締め切り判定のテスト用）。
type Handler = (args: {
  report: string;
  worktree: string;
  base: string;
  out: string;
  now?: () => number;
}) => Promise<void>;
const runHandler = testEfficacyCommand.handler as unknown as Handler;

// 【補足】各テストで共有する状態。beforeEach で作り直し、afterEach で破棄する。
// repo: 一時 git リポジトリ、outside: リポジトリ外の一時ディレクトリ（シンボリックリンク攻撃の被害者役）。
let repo: string;
let outside: string;
let gitIsolation: ReturnType<typeof isolateHostGitConfig>;
let reviewSettingsIsolation: ReturnType<typeof isolateOperatorReviewSettings>;

// 【補足】git をサブプロセスで同期実行し、標準出力を文字列で返す小さなヘルパー。
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}
// 【補足】repo の変更をすべてステージしてコミットし、新しい HEAD の SHA を返す。
// `-c user.email=... -c user.name=...` でその場限りの作者情報を渡し、ホストの git 設定に依存しない。
function commitAll(msg: string): string {
  git(repo, 'add', '-A');
  git(
    repo,
    '-c',
    'user.email=a@b',
    '-c',
    'user.name=a',
    'commit',
    '-q',
    '-m',
    msg,
  );
  return git(repo, 'rev-parse', 'HEAD').trim();
}
// 【補足】repo 相対パスにファイルを書き込む（親ディレクトリも作成）。
function write(rel: string, body: string) {
  const abs = join(repo, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, body);
}
/** The staged tree of a worktree — changes iff the working tree was mutated. （worktree の作業ツリー状態のスナップショット。作業ツリーが書き換えられたときだけ値が変わる） */
function treeState(wt: string): string {
  // 【補足】`git status --porcelain -z`（変更ファイル一覧）と HEAD の SHA を連結した文字列。
  // 前後で比較し、プローブが共有 worktree を一切汚していないことを確認するのに使う。
  return (
    git(wt, 'status', '--porcelain', '-z') + '|' + git(wt, 'rev-parse', 'HEAD')
  );
}

/**
 * A minimal same-repo PR: source `f` changes 1→2, with a reachable test that
 * passes regardless (so a revert probe reads it as inert). Returns the shared
 * worktree and base SHA, with the report already written to `report.json`.
 *
 * 日本語
 * 最小構成の同一リポジトリ PR を作る: ソース `f` が 1→2 に変わり、どちらでも合格する到達可能なテストを
 * 伴う（したがって revert プローブはこれを inert（無力）と判定する）。共有 worktree と base SHA を返し、
 * レポートは `report.json` に書き込み済みの状態にする。
 *
 * 【補足】手順: (1) ワークスペース構成の package.json と f.ts を base としてコミット
 * (2) f.ts を変更しテストを追加して PR としてコミット (3) `git worktree add` で共有 worktree を作成
 * (4) 変更ファイルと種別（source / test）を並べた report.json を書く。
 */
function scaffoldModifiedPr(
  // The gate tests need the worktree UNDER `.qwen/tmp`, because that is the
  // only place `mountRootFor` answers and so the only place the gates speak.
  // A parameter rather than a fork: the fixture's shape — the report schema,
  // the workspace layout the handler requires, the fake runner's contract —
  // stays in one place when any of them moves.
  //
  // 日本語
  // ゲートのテストでは worktree を `.qwen/tmp` の下に置く必要がある。`mountRootFor` が
  // 値を返すのはそこだけで、つまりゲートが働くのもそこだけだからだ。
  // フィクスチャを分岐（fork）させず引数にしたのは、フィクスチャの形 —— レポートのスキーマ、
  // ハンドラーが要求するワークスペース配置、偽ランナーの約束事 —— のどれかが変わっても
  // 一箇所の修正で済むようにするため。
  wtPath: string = join(repo, 'wt'),
): { wt: string; base: string } {
  write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
  write('packages/lib/src/f.ts', 'export const f = () => 1;\n');
  const base = commitAll('base');
  write('packages/lib/src/f.ts', 'export const f = () => 2;\n');
  write(
    'packages/lib/src/f.test.ts',
    'import { f } from "./f.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof f).toBe("function"));\n',
  );
  commitAll('pr');
  mkdirSync(dirname(wtPath), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '--detach', wtPath, 'HEAD');
  writeFileSync(
    join(repo, 'report.json'),
    JSON.stringify({
      files: [
        { path: 'packages/lib/src/f.ts', kind: 'source' },
        { path: 'packages/lib/src/f.test.ts', kind: 'test' },
      ],
    }),
  );
  return { wt: wtPath, base };
}

// 【補足】偽 vitest の実体ファイルのパス。プローブは `vitest/package.json` の bin から辿ってこれを起動する。
function vitestScript(): string {
  return join(repo, 'node_modules', 'vitest', 'vitest.mjs');
}

/**
 * Swap the fake runner for one that reports every test file as FAILED. Used to
 * drive the unmutated baseline red, so the mutant phase must skip wholesale.
 *
 * 日本語
 * 偽ランナーを、すべてのテストファイルを FAILED と報告するものに差し替える。変更前（未変異）の
 * ベースラインを赤にするために使い、その場合ミュータントのフェーズは丸ごとスキップされなければならない。
 */
function installFailingVitest(): void {
  writeFileSync(
    vitestScript(),
    `#!/usr/bin/env node
import path from 'node:path';
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
process.stdout.write(JSON.stringify({
  numPassedTests: 0,
  numFailedTests: files.length,
  testResults: files.map((f) => ({
    name: path.resolve(f),
    assertionResults: [{ status: 'failed' }],
  })),
}));
`,
  );
}

/**
 * Swap the fake runner for one that reports a file whose path contains "skip"
 * as all-skipped (collected, but no assertion executed) and every other file as
 * PASSED. Drives the per-file baseline gate: an unrelated all-skip file is
 * `inconclusive`, not red, and must not disable the mutant phase.
 *
 * 日本語
 * 偽ランナーを、パスに "skip" を含むファイルは全件スキップ（収集はされたがアサーションが1つも
 * 実行されていない）、それ以外は PASSED と報告するものに差し替える。ファイル単位のベースライン判定を
 * 動かすためのもの: 無関係な全件スキップのファイルは赤ではなく `inconclusive`（判定不能）であり、
 * ミュータントのフェーズを無効化してはならない。
 *
 * 【補足】`QWEN-REVIEW-POSITIVE-CONTROL` は、ハーネスが本当に失敗を検出できるかを確かめるために
 * プローブが注入する「必ず失敗するはずのテスト」（陽性対照、positive control）の目印。
 * 偽ランナーもそれを含むファイルは failed と答える必要がある。
 */
function installMixedVitest(): void {
  writeFileSync(
    vitestScript(),
    `#!/usr/bin/env node
import path from 'node:path';
import fs from 'node:fs';
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
const st = (f) => {
  try {
    if (fs.readFileSync(f, 'utf8').includes('QWEN-REVIEW-POSITIVE-CONTROL')) return 'failed';
  } catch {}
  return f.includes('skip') ? 'skipped' : 'passed';
};
process.stdout.write(JSON.stringify({
  testResults: files.map((f) => ({
    name: path.resolve(f),
    assertionResults: [{ status: st(f) }],
  })),
}));
`,
  );
}

// 【補足】各テストの前に、隔離された一時リポジトリと偽 vitest を毎回作り直す。
beforeEach(() => {
  // The operator's own `review.sandbox` reaches the phase gate here too — see
  // isolateOperatorReviewSettings; 19 of this file's tests report their
  // refusal instead of their measurement without it.
  // 日本語
  // オペレーター自身の `review.sandbox` 設定もここでフェーズのゲートに届いてしまう ——
  // isolateOperatorReviewSettings を参照。これが無いと、このファイルのテストのうち 19 件が
  // 測定結果ではなく拒否（refusal）を報告してしまう。
  reviewSettingsIsolation = isolateOperatorReviewSettings();
  repo = mkdtempSync(join(tmpdir(), 'efficacy-iso-'));
  outside = mkdtempSync(join(tmpdir(), 'efficacy-outside-'));
  // Isolate the fixtures from the user's git environment (shared helper —
  // see isolateHostGitConfig for the incident class: a global
  // `diff.external` kills every plain `git diff` in the helpers below,
  // exactly what a polluted persistent CI runner did). The code under test
  // spawns git with the ambient env, so process-level env reaches it too.
  //
  // 日本語
  // フィクスチャをユーザーの git 環境から隔離する（共有ヘルパー。事故の類型は
  // isolateHostGitConfig を参照: グローバルな `diff.external` が設定されていると、下のヘルパーの
  // 素の `git diff` がすべて失敗する。実際に汚染された常駐 CI ランナーで起きた）。テスト対象のコードは
  // 周囲の環境変数のまま git を起動するので、プロセス単位の環境変数で隔離すればそちらにも効く。
  gitIsolation = isolateHostGitConfig();
  git(repo, 'init', '-q', '-b', 'main', '.');
  git(repo, 'config', 'core.autocrlf', 'false');
  const hooksDir = join(repo, '.git-hooks-disabled');
  mkdirSync(hooksDir);
  git(repo, 'config', 'core.hooksPath', hooksDir);
  // Keep the fake vitest out of git: `commitAll` runs `git add -A`, and a
  // committed bin would be checked out into the probe worktree — the stale
  // passing copy, not the file `installFailingVitest` overwrites.
  // 日本語
  // 偽 vitest を git の管理外にしておく: `commitAll` は `git add -A` を実行するので、
  // コミットされた bin はプローブ worktree にチェックアウトされてしまう —— それは
  // `installFailingVitest` が上書きしたファイルではなく、古い「常に合格」版のコピーになる。
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n');

  // Put a fake vitest entry in the repo parent so the probe is independent of
  // npm's platform-specific bin wrappers. It reports every test file as passed.
  // 日本語
  // 偽の vitest をリポジトリ（プローブ worktree の親）に置き、プローブが npm のプラットフォーム依存の
  // bin ラッパーに左右されないようにする。すべてのテストファイルを passed と報告する。
  const vitestDir = join(repo, 'node_modules', 'vitest');
  mkdirSync(vitestDir, { recursive: true });
  // A package.json with a `bin` entry so the probe resolves the fake through the
  // same `vitest/package.json` + `bin.vitest` path it uses for the real package,
  // not a hard-coded entry the finder and the fake merely agree on by
  // construction.
  // 日本語
  // `bin` エントリ付きの package.json を置き、プローブが本物のパッケージと同じ
  // `vitest/package.json` + `bin.vitest` の経路で偽物を解決するようにする。探索側と偽物側が
  // たまたま同じハードコードされたパスで一致しているだけ、という状態を避けるため。
  writeFileSync(
    join(vitestDir, 'package.json'),
    JSON.stringify({
      name: 'vitest',
      version: '0.0.0',
      bin: { vitest: './vitest.mjs' },
    }),
  );
  // 【補足】以下のテンプレート文字列は偽 vitest のスクリプト本体。`run --reporter=json` 以外の引数で
  // 呼ばれたら失敗し、`.test.` を含む各ファイルについて vitest の JSON レポーター互換の結果を出す。
  // 中の英語コメント（陽性対照は本物同様に失敗させる、という説明）は文字列の一部なので訳を書き込まない。
  // 訳: 本物のランナーと同様、注入された陽性対照は FAILED になる。それでも緑のままの偽物は
  // （正しく）死んだハーネスと判定され、このスイートの survivor シナリオがすべて inconclusive に変わってしまう。
  const script = join(vitestDir, 'vitest.mjs');
  writeFileSync(
    script,
    `#!/usr/bin/env node
import path from 'node:path';
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] !== 'run' || args[1] !== '--reporter=json') {
  process.stderr.write('unexpected vitest argv: ' + JSON.stringify(args));
  process.exit(1);
}
const files = args.slice(2).filter((a) => a.includes('.test.'));
// Like the real runner, the injected positive control FAILS: a fake that
// stayed green under it would (correctly) be ruled a dead harness and every
// survivor scenario in this suite would re-class to inconclusive.
const st = (f) => {
  try {
    return fs.readFileSync(f, 'utf8').includes('QWEN-REVIEW-POSITIVE-CONTROL')
      ? 'failed'
      : 'passed';
  } catch {
    return 'passed';
  }
};
const results = files.map((f) => ({
  name: path.resolve(f),
  assertionResults: [{ status: st(f) }],
}));
const failed = results.filter((r) => r.assertionResults[0].status === 'failed').length;
process.stdout.write(JSON.stringify({
  numPassedTests: results.length - failed,
  numFailedTests: failed,
  testResults: results,
}));
`,
  );
});

afterEach(() => {
  // The handler removes its own probe tree; force-remove any a failed test left.
  // 日本語
  // ハンドラーは自分のプローブツリーを削除する。失敗したテストが残したものを強制削除する。
  try {
    git(repo, 'worktree', 'remove', '--force', join(repo, 'wt-probe'));
  } catch {
    // not there — the normal case （存在しない —— これが通常のケース）
  }
  rmSync(repo, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
  gitIsolation.dispose();
  reviewSettingsIsolation?.dispose();
});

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
// 【補足】`it.skipIf(条件)` は条件が真のときそのテストをスキップする vitest の API。
const itWhereContainmentExists = it.skipIf(process.platform === 'win32');

// 【補足】beforeEach の git 設定隔離が本当に効いているかを確かめる「仕掛け線（tripwire）」テスト。
describe('fixture git-config isolation', () => {
  it('spawned git reads the throwaway global config, not the host user config', () => {
    // Tripwire for every leg of the beforeEach isolation. Global leg: if
    // the GIT_CONFIG_GLOBAL / HOME redirect is ever removed, the sentinel
    // below becomes unreadable through a child git and this test goes red
    // — instead of the whole suite going red only on hosts whose real
    // config happens to be hostile (the incident mode: a leaked global
    // diff.external killed the per-hunk tests on a persistent CI runner).
    //
    // 日本語
    // beforeEach の隔離の各経路（leg）に対する仕掛け線。グローバル経路: GIT_CONFIG_GLOBAL / HOME の
    // 付け替えが削除されると、下の目印（sentinel）は子プロセスの git から読めなくなりこのテストが赤になる。
    // そうでなければ、実際のグローバル設定がたまたま有害なホストでだけスイート全体が赤になる
    // （実際の事故: 漏れたグローバル diff.external が常駐 CI ランナー上で hunk 単位テストを全滅させた）。
    writeFileSync(
      join(gitIsolation.home, '.gitconfig'),
      '[qwen]\n\tisolation = sentinel\n',
    );
    expect(git(repo, 'config', '--global', 'qwen.isolation').trim()).toBe(
      'sentinel',
    );
    expect(process.env['GIT_CONFIG_GLOBAL']).toBe(
      join(gitIsolation.home, '.gitconfig'),
    );
    // System leg: the sentinel resolves through the global redirect, which
    // OUTRANKS system config — so the global check above stays green even
    // with the NOSYSTEM leg deleted (mutation-tested in review). Pin the
    // env, and prove behaviour: with NOSYSTEM set, a child git must not
    // read a system file even when one is pointed at it.
    //
    // 日本語
    // システム経路: 目印はグローバル設定の付け替え経由で解決され、グローバルはシステム設定より
    // 優先される —— そのため NOSYSTEM の経路を削除しても上のグローバルのチェックは緑のまま
    // （レビュー中にミューテーションテストで確認済み）。環境変数を固定し、さらに振る舞いを証明する:
    // NOSYSTEM が設定されていれば、子の git はシステム設定ファイルを指定されても読んではならない。
    expect(process.env['GIT_CONFIG_NOSYSTEM']).toBe('1');
    const sysCfg = join(gitIsolation.home, 'system-gitconfig');
    writeFileSync(sysCfg, '[qwen]\n\tsystemleak = yes\n');
    const sys = spawnSync('git', ['config', '--get', 'qwen.systemleak'], {
      cwd: repo,
      env: { ...process.env, GIT_CONFIG_SYSTEM: sysCfg },
      encoding: 'utf8',
    });
    expect(sys.status).not.toBe(0);
  });
});

// 【補足】プローブ実行の最初の git 書き込みが、PR に書き換えられた gitfile を信用しないことの検証。
// 背景: worktree の `.git` は「本体リポジトリの管理ディレクトリを指すポインタ」が書かれたファイル。
// ビルド/テスト中に PR のコードがこれを書き換えると、ホスト側の git が偽リポジトリの設定
// （smudge フィルタなど任意コマンド）を実行してしまう恐れがある。
describe('the review worktree is the first pointer a probe run trusts', () => {
  itWhereContainmentExists(
    'refuses to create a probe tree through a rewritten gitfile',
    async () => {
      // `worktree add` is the first host-side git write of the probe phase that
      // CHECKS FILES OUT — `discardWorktree` above writes too, but materialises
      // nothing, so no filter runs there — and it resolves the repository
      // through the REVIEW worktree's own gitfile —
      // which lives inside the directory the sandbox mounts read-write, and
      // which the build/test phase already gave the PR's code a chance to
      // rewrite. It checks files out, so it runs whatever filter the pointer
      // leads to, on the host, before any gate inside the restore could fire.
      //
      // The fixture has to sit under `.qwen/tmp`: everywhere else `mountRootFor`
      // answers null and the gate short-circuits, which is how deleting it
      // shipped green.
      //
      // 日本語
      // `worktree add` はプローブフェーズでファイルをチェックアウトする最初のホスト側 git 書き込みで
      // ある —— 上の `discardWorktree` も書き込むが何も実体化しないのでフィルタは走らない ——
      // そしてリポジトリをレビュー worktree 自身の gitfile 経由で解決する。その gitfile はサンドボックスが
      // 読み書き可能でマウントするディレクトリ内にあり、ビルド/テストフェーズで PR のコードにすでに
      // 書き換える機会を与えている。ファイルをチェックアウトするので、ポインタの指す先のフィルタを
      // ホスト上で実行してしまう —— リストア内のゲートが発火するより前に。
      //
      // フィクスチャは `.qwen/tmp` 配下に置く必要がある: それ以外では `mountRootFor` が null を返し
      // ゲートが素通りする。実際にゲートを削除しても緑のまま出荷されたのはそのせいだった。
      const { wt, base } = scaffoldModifiedPr(
        join(repo, '.qwen', 'tmp', 'review-pr-1'),
      );

      // The rewrite reviewed code can make from inside the mount — and a
      // COHERENT one, which is the point: the planted entry answers `rev-parse
      // HEAD` with the real sha, so every read before the write agrees and the
      // run reaches the checkout. An empty directory would fail earlier for a
      // reason that has nothing to do with the gate.
      //
      // 日本語
      // レビュー対象コードがマウントの内側から行える書き換え —— しかも「整合性のある」もの。そこが要点:
      // 植え付けたエントリは `rev-parse HEAD` に本物の SHA を返すので、書き込み前の読み取りはすべて一致し、
      // 実行はチェックアウトまで到達する。空ディレクトリでは、ゲートと無関係な理由でもっと手前で失敗してしまう。
      plantAdminEntry(
        join(repo, '.qwen', 'tmp', '.evil-git'),
        adminEntryOf(wt),
        wt,
        join(repo, '.git'),
      );
      // Coherence check, so a fixture that breaks silently fails HERE and not as
      // a green assertion below.
      // 日本語
      // 整合性チェック。フィクスチャが黙って壊れた場合に、下のアサーションが「緑」になるのではなく
      // ここで失敗するようにする。
      expect(git(wt, 'rev-parse', 'HEAD').trim()).toBe(
        git(repo, 'rev-parse', 'HEAD').trim(),
      );

      await runHandler({
        report: join(repo, 'report.json'),
        worktree: wt,
        base,
        out: join(repo, 'out.json'),
      });

      const out = JSON.parse(
        readFileSync(join(repo, 'out.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(JSON.stringify(out)).toContain('review temp dir');
      // ORDER, which the message alone cannot show: the same detail is
      // serialized whether the gate throws before the spawn or after it, so a
      // refactor that moves `worktree add` above the gate — the very thing the
      // comment beside it warns against — would check files out through the
      // planted pointer, execute its filters on the host, and still produce
      // this string. The tree not existing is what says the spawn never ran.
      //
      // 日本語
      // 順序の検証 —— メッセージだけでは分からない部分。ゲートが spawn の前で例外を投げても後で投げても
      // 同じ詳細がシリアライズされるので、`worktree add` をゲートより上に移すリファクタリング —— まさに
      // その横のコメントが警告していること —— をしても、植え付けたポインタ経由でチェックアウトし、
      // ホスト上でフィルタを実行したうえで、この文字列を出力してしまう。プローブツリーが存在しないことこそが
      // 「spawn が一度も走らなかった」ことを示す。
      expect(existsSync(`${wt}-probe`)).toBe(false);
    },
  );
});

// 【補足】ゲートが拒否した後でも revert フェーズまで到達する経路の検証。restore の拒否は例外を
// 投げず inconclusive になるため、後続の revert 書き込みにも同じゲートが必要であることを確かめる。
describe('the revert phase is reached after the gates refuse', () => {
  itWhereContainmentExists(
    'refuses to revert through a gitfile the probe run rewrote',
    async () => {
      // The route R1-13 names: a restore refusal becomes `inconclusive` without
      // throwing, and the mutation phase's catch continues on purpose so the
      // revert probe still runs — so the revert is reached PRECISELY WHEN the
      // earlier gates fired. Guarding the first two writes and not this one
      // leaves the route open exactly where the others closed it.
      //
      // The rewrite is done by the PR's own suite, which is who does it in
      // production: the fake runner below runs with the probe tree as its cwd.
      //
      // 日本語
      // R1-13 が指摘した経路: restore の拒否は例外を投げずに `inconclusive` になり、ミューテーション
      // フェーズの catch はわざと処理を続けて revert プローブを実行させる —— つまり revert には、
      // 「手前のゲートが発火したときに限って」到達する。最初の2つの書き込みだけを守ってこれを守らなければ、
      // 他が塞いだまさにその場所で経路が開いたままになる。
      //
      // 書き換えは PR 自身のテストスイートが行う。本番でそれを行うのも実際にそいつだからだ:
      // 下の偽ランナーはプローブツリーをカレントディレクトリとして動く。
      const { wt, base } = scaffoldModifiedPr(
        join(repo, '.qwen', 'tmp', 'review-pr-1'),
      );

      // A runner that rewrites its own tree's `.git` the first time it is
      // asked to run anything, then answers normally.
      // A COHERENT planted repository carrying a real smudge filter, so the
      // oracle can be the thing itself — a canary the host writes only if a
      // checkout ran through this pointer — rather than the refusal message,
      // which reads the same whichever side of the write the gate fires on.
      //
      // 日本語
      // 最初に何かの実行を頼まれたときに自分のツリーの `.git` を書き換え、その後は普通に応答するランナー。
      // 本物の smudge フィルタを持つ整合的な偽リポジトリを植え付け、判定材料（oracle）をそのもの自体に
      // できるようにする —— このポインタ経由でチェックアウトが走った場合にだけホストが書き込む「カナリア」
      // ファイル —— 拒否メッセージは、書き込みのどちら側でゲートが発火しても同じ文面になるので判定に使えない。
      const planted = join(repo, '.qwen', 'tmp', '.evil-git');
      const canary = join(repo, 'PWNED');
      const fakeCommon = plantRepository(
        join(repo, '.qwen', 'tmp', '.evil-common'),
        join(repo, '.git'),
        canary,
        'smudge',
      );
      // Staged but not pointed at yet: the runner script below rewrites
      // `<wt>/.git` itself, the first time it is asked to run anything.
      // 日本語
      // ステージしただけでまだ指してはいない: 下のランナースクリプトが、最初に何かの実行を頼まれた
      // ときに自分で `<wt>/.git` を書き換える。
      cpSync(adminEntryOf(wt), planted, { recursive: true });
      writeFileSync(join(planted, 'commondir'), `${fakeCommon}\n`);
      writeFileSync(join(planted, 'gitdir'), `${join(wt, '.git')}\n`);
      writeFileSync(
        vitestScript(),
        `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
try {
  const dotGit = path.join(process.cwd(), '.git');
  if (fs.existsSync(dotGit) && fs.lstatSync(dotGit).isFile()) {
    fs.writeFileSync(dotGit, ${JSON.stringify(`gitdir: ${planted}\n`)});
  }
} catch {}
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
process.stdout.write(JSON.stringify({
  numPassedTests: files.length,
  numFailedTests: 0,
  testResults: files.map((f) => ({
    name: path.resolve(f),
    assertionResults: [{ status: 'passed' }],
  })),
}));
`,
      );

      await runHandler({
        report: join(repo, 'report.json'),
        worktree: wt,
        base,
        out: join(repo, 'out.json'),
      });

      const out = readFileSync(join(repo, 'out.json'), 'utf8');
      // The refusal names why... （拒否メッセージが理由を示し…）
      expect(out).toContain('review temp dir');
      // ...and nothing checked out through the planted pointer. This is the
      // property; the message above is only its explanation, and it reads the
      // same whether the gate fires before the write or after it.
      //
      // 日本語
      // …そして植え付けたポインタ経由では何もチェックアウトされていない。これが検証したい性質そのもので、
      // 上のメッセージはその説明にすぎない。メッセージは、ゲートが書き込みの前で発火しても後で発火しても同じ。
      expect(existsSync(canary)).toBe(false);
    },
  );
});

describe('test-efficacy probe isolation (#6832)', () => {
  // 【補足】#6832 の本題: プローブは共有 worktree を直接書き換えず、使い捨ての `<repo>/wt-probe` で
  // ソースを戻して（revert）テストを走らせる。共有 worktree は他のレビューエージェントが同時に読むため。
  it('probes in a disposable worktree and never mutates the shared one', async () => {
    const { wt, base } = scaffoldModifiedPr();

    const before = treeState(wt);
    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    // The shared worktree the other review agents read is byte-identical: no
    // in-place revert was ever visible in it.
    // 日本語
    // 他のレビューエージェントが読む共有 worktree はバイト単位で同一: その場での revert は一度も見えていない。
    expect(treeState(wt)).toBe(before);
    expect(readFileSync(join(wt, 'packages/lib/src/f.ts'), 'utf8')).toBe(
      'export const f = () => 2;\n',
    );
    // The probe tree was created and discarded. （プローブツリーは作成され、破棄された。）
    expect(existsSync(join(repo, 'wt-probe'))).toBe(false);
    // And the probe still produced its verdict from the isolated tree: the test
    // passed with the source reverted, so it is inert.
    // 日本語
    // そしてプローブは隔離されたツリーから判定を出している: ソースを戻してもテストが合格したので inert（無力）。
    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.findings.map((f: { file: string }) => f.file)).toContain(
      'packages/lib/src/f.test.ts',
    );
    expect(out.cleanupFailure).toBeUndefined();
  });

  // 【補足】PR がディレクトリをリポジトリ外へのシンボリックリンクに置き換え、その下のファイルを削除した場合、
  // プローブのリストア/削除がリンクを辿って外部ファイルを消さないことを検証する。しかも守ったのが
  // 安全ガード（safeRmWithin）ではなく「使い捨てツリーでの隔離」であることまで確かめる。
  it('a PR-controlled symlink cannot delete outside the tree — by isolation, not the guard', async () => {
    writeFileSync(join(outside, 'victim'), 'must survive');

    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    write('packages/lib/src/dir/victim', 'base\n');
    write('packages/lib/src/f.ts', 'export const f = () => 1;\n');
    write(
      'packages/lib/src/f.test.ts',
      'import { f } from "./f.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof f).toBe("function"));\n',
    );
    const base = commitAll('base');

    // The P0 shape: `dir` becomes a symlink to an outside directory and
    // `dir/victim` is deleted.
    // 日本語
    // P0（最重要）の形: `dir` がリポジトリ外ディレクトリへのシンボリックリンクになり、`dir/victim` が削除される。
    git(repo, 'rm', '-q', '-r', 'packages/lib/src/dir');
    symlinkSync(outside, join(repo, 'packages/lib/src/dir'));
    write('packages/lib/src/f.ts', 'export const f = () => 2;\n');
    commitAll('pr: dir -> outside symlink, delete dir/victim');

    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/dir', kind: 'source' },
          { path: 'packages/lib/src/dir/victim', kind: 'source' },
          { path: 'packages/lib/src/f.ts', kind: 'source' },
          { path: 'packages/lib/src/f.test.ts', kind: 'test' },
        ],
      }),
    );

    const before = treeState(wt);
    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    // The outside file is untouched. （外部ファイルは無傷。）
    expect(readFileSync(join(outside, 'victim'), 'utf8')).toBe('must survive');
    // And it survived because the probe never restored/deleted in a tree holding
    // the symlink — not because `safeRmWithin` refused. If the guard had been the
    // thing that fired, it would have surfaced as an inconclusive probe.
    // 日本語
    // そして生き残った理由は、プローブがシンボリックリンクを含むツリーでリストア/削除を一度もしなかった
    // からであって、`safeRmWithin` が拒否したからではない。ガードが発火していれば、inconclusive の
    // プローブとして表に出ていたはずだ。
    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    const details = (out.probed as Array<{ detail: string }>).map(
      (p) => p.detail,
    );
    expect(details.join('\n')).not.toMatch(
      /refusing to delete through a symlink/,
    );
    // Shared tree untouched, probe tree discarded. （共有ツリーは無傷、プローブツリーは破棄済み。）
    expect(treeState(wt)).toBe(before);
    expect(existsSync(join(repo, 'wt-probe'))).toBe(false);
  });

  // 【補足】ミュータント候補（安全動詞を含む行など）が1つも無い差分でも、hunk プローブが実行されることの検証。
  it('probes hunks end-to-end on a diff with NO mutant candidates', async () => {
    // The gating bug this pins: hunk probes once lived inside the mutant
    // branch, so they ran only on a diff that already had a safety-verb
    // candidate — exactly inverting their purpose. This diff changes a return
    // value and a condition. `SAFETY_VERB_RE` matches neither, so there are
    // zero mutants, and before the fix there were zero hunk probes too: the
    // one class of diff per-hunk probing exists for got nothing at all.
    //
    // 日本語
    // ここで固定する不具合: かつて hunk プローブはミュータント分岐の内側にあったため、安全動詞の候補を
    // すでに持つ差分でしか実行されなかった —— 目的とまったく逆だ。この差分は戻り値と条件を変える。
    // `SAFETY_VERB_RE` はどちらにもマッチしないのでミュータントは0個、修正前は hunk プローブも0個だった:
    // hunk 単位プローブが本来対象とすべき種類の差分が、何の検査も受けていなかった。
    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    // No safety verb, no `??`, no `+ CONST`, and the condition edit carries no
    // comparison — zero candidates for EVERY operator, which is the premise.
    // 日本語
    // 安全動詞なし、`??` なし、`+ CONST` なし、条件の編集に比較演算子もない —— すべての演算子
    // （operator）で候補が0になる。それがこのテストの前提。
    // 【補足】`'\n'.repeat(12)` で2つの変更箇所を離し、git diff が別々の hunk に分けるようにしている。
    write(
      'packages/lib/src/f.ts',
      'export function price(n: number) {\n' +
        '  if (valid(n)) return 0;\n' +
        '  return n * 2;\n' +
        '}\n' +
        '\n'.repeat(12) +
        'export function label() {\n' +
        '  return "old";\n' +
        '}\n',
    );
    const base = commitAll('base');
    write(
      'packages/lib/src/f.ts',
      'export function price(n: number) {\n' +
        '  if (!valid(n)) return 0;\n' +
        '  return n * 3;\n' +
        '}\n' +
        '\n'.repeat(12) +
        'export function label() {\n' +
        '  return "new";\n' +
        '}\n',
    );
    write(
      'packages/lib/src/f.test.ts',
      'import { price } from "./f.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof price).toBe("function"));\n',
    );
    commitAll('pr');
    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/f.ts', kind: 'source' },
          { path: 'packages/lib/src/f.test.ts', kind: 'test' },
        ],
      }),
    );

    const before = treeState(wt);
    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.mutants.probed).toEqual([]);
    // Two well-separated changes, so two hunks — and the fake vitest is green
    // whatever the tree holds, so both changes ship with nothing gating them.
    // 日本語
    // よく離れた2つの変更なので hunk は2つ —— そして偽 vitest はツリーの中身に関係なく緑なので、
    // どちらの変更も何にもゲートされずに出荷される（= 2つとも survived）。
    expect(out.hunks.probed).toHaveLength(2);
    expect(out.hunks.survived).toBe(2);
    expect(
      out.findings.filter((f: { kind: string }) => f.kind === 'hunk-survived'),
    ).toHaveLength(2);
    // The mutation happened only in the disposable tree. （変更は使い捨てツリーの中でだけ行われた。）
    expect(treeState(wt)).toEqual(before);
  });

  // 【補足】hunk を覆う「同じ場所にある（collocated）」テストがベースラインから脱落していたら、
  // 他のテストが緑でもその hunk を survived ではなく inconclusive にすることの検証。
  it('scores a hunk inconclusive when its OWN collocated test dropped out of the baseline', async () => {
    // The false survivor this exists to remove. The probe tree resolves
    // `node_modules` by walking up to the repo root, so a probe file that
    // transitively imports a workspace-NESTED dependency collects nothing in the
    // probe tree and is dropped from the green baseline set. Before the fix the
    // hunk probe then ran the OTHER (green) probes, they passed, and the hunk
    // was scored `survived` — a false finding, since the one test that covers
    // the hunk never ran. Here `price.test.ts` (collocated with the changed
    // `price.ts`) collects nothing while an unrelated `other.test.ts` is green.
    //
    // 日本語
    // これが取り除く偽の survivor。プローブツリーは `node_modules` をリポジトリルートまで遡って解決する
    // ので、ワークスペース内に入れ子になった依存を推移的に import するプローブファイルはプローブツリーでは
    // 何も収集されず、緑のベースライン集合から外される。修正前は hunk プローブが残りの（緑の）プローブを
    // 実行し、それらが合格したので hunk は `survived` と判定された —— hunk を覆う唯一のテストが一度も
    // 走っていないのだから偽の指摘だ。ここでは `price.test.ts`（変更された `price.ts` と同じ場所）が
    // 何も収集せず、無関係な `other.test.ts` は緑。
    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    write(
      'packages/lib/src/price.ts',
      'export function price(n: number) {\n  return n * 2;\n}\n',
    );
    const base = commitAll('base');
    write(
      'packages/lib/src/price.ts',
      'export function price(n: number) {\n  return n * 3;\n}\n',
    );
    write(
      'packages/lib/src/price.test.ts',
      'import { price } from "./price.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof price).toBe("function"));\n',
    );
    write(
      'packages/lib/src/other.test.ts',
      'import { it, expect } from "vitest"; it("t", () => expect(1).toBe(1));\n',
    );
    commitAll('pr');
    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/price.ts', kind: 'source' },
          { path: 'packages/lib/src/price.test.ts', kind: 'test' },
          { path: 'packages/lib/src/other.test.ts', kind: 'test' },
        ],
      }),
    );
    // The baseline drops the collocated test: `price.test.ts` collects nothing
    // (the probe-tree import-error shape); every other file passes.
    // Override the fake PACKAGE entry — post-#8050 the probe resolves the
    // runner through vitest/package.json's bin, so a node_modules/.bin file
    // is dead weight it never reads. price.test.ts collects nothing; every
    // other file passes.
    // 日本語
    // ベースラインから collocated テストを落とす: `price.test.ts` は何も収集しない（プローブツリーで
    // import エラーになったときの形）。他のファイルはすべて合格。
    // 偽の「パッケージ」エントリを上書きする —— #8050 以降、プローブはランナーを vitest/package.json の
    // bin 経由で解決するので、node_modules/.bin のファイルは一切読まれない無駄なものになる。
    writeFileSync(
      join(repo, 'node_modules', 'vitest', 'vitest.mjs'),
      `#!/usr/bin/env node
import path from 'node:path';
import fs from 'node:fs';
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
const st = (f) => {
  try {
    if (fs.readFileSync(f, 'utf8').includes('QWEN-REVIEW-POSITIVE-CONTROL')) return [{ status: 'failed' }];
  } catch {}
  return path.basename(f) === 'price.test.ts' ? [] : [{ status: 'passed' }];
};
process.stdout.write(JSON.stringify({
  testResults: files.map((f) => ({
    name: path.resolve(f),
    assertionResults: st(f),
  })),
}));
`,
    );

    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    // The hunk in price.ts is NOT scored survived: its collocated test never ran
    // green, so the green run of the other probe proves nothing about it.
    // 日本語
    // price.ts の hunk は survived と判定されない: collocated テストが一度も緑で走っていないので、
    // 別のプローブが緑だったことはその hunk について何も証明しない。
    expect(out.hunks.survived).toBe(0);
    expect(out.hunks.inconclusive).toBe(1);
    expect(out.hunks.probed[0].verdict).toBe('inconclusive');
    expect(out.hunks.probed[0].detail).toContain('collocated test');
    expect(
      (out.findings as Array<{ kind: string }>).some(
        (f) => f.kind === 'hunk-survived',
      ),
    ).toBe(false);
  });

  it('runs a REPLACEMENT mutant end-to-end and reports the survivor', async () => {
    // The three new operators take the `lines[line-1] = mutated` branch of
    // runOneMutant, and nothing exercised write-file -> run-probe -> classify
    // for it: the unit tests stop at candidate selection, and the other
    // integration fixture was deliberately made operator-free.
    //
    // 日本語
    // 新しく加わった3つの演算子（operator）は runOneMutant の `lines[line-1] = mutated`（行の置換）分岐を
    // 通るが、その分岐で「ファイル書き込み → プローブ実行 → 判定」を通しで動かすものが無かった:
    // 単体テストは候補選択までで止まっており、もう1つの結合フィクスチャはわざと演算子が働かない形にしてある。
    // 【補足】ここでは `a ?? fallback.value` の `??`（null 合体演算子）を外す coalesce 演算子のミュータントが
    // `return a;` に置き換えられ、偽 vitest が常に緑なので survived（生き残り）になることを確かめる。
    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    write(
      'packages/lib/src/f.ts',
      'export function pick(a?: string) {\n  return a;\n}\n',
    );
    const base = commitAll('base');
    write(
      'packages/lib/src/f.ts',
      'export function pick(a?: string) {\n' +
        '  return a ?? fallback.value;\n' +
        '}\n',
    );
    write(
      'packages/lib/src/f.test.ts',
      'import { pick } from "./f.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof pick).toBe("function"));\n',
    );
    commitAll('pr');
    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/f.ts', kind: 'source' },
          { path: 'packages/lib/src/f.test.ts', kind: 'test' },
        ],
      }),
    );

    const before = treeState(wt);
    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    const coalesce = out.mutants.probed.find(
      (m: { operator?: string }) => m.operator === 'coalesce',
    );
    expect(coalesce).toBeDefined();
    expect(coalesce.mutated).toBe('  return a;');
    expect(coalesce.verdict).toBe('survived');
    // The wording must match the operator: a replacement CHANGES the line. （文言は演算子に合わせる必要がある: 置換は行を「変える」ものなので 'when it changes' と書く）
    expect(coalesce.detail).toContain('when it changes');
    expect(
      out.findings.some((f: { message: string }) =>
        f.message.includes('?? fallback'),
      ),
    ).toBe(true);
    // The mutation happened only in the disposable tree. （変異は使い捨てツリーの中でだけ行われた）
    expect(treeState(wt)).toEqual(before);
  });

  it('runs a deletion mutant end-to-end and reports the survivor', async () => {
    // The dogfood shape at full scale: the PR adds a reset function whose one
    // safety statement (`state.clear()`) nothing gates. The fake vitest is
    // green no matter what, so the baseline run passes, the mutant run passes
    // — a SURVIVOR — and the revert probe still reads the test as inert. Both
    // trees end clean: the mutation happened only in the disposable worktree.
    //
    // 日本語
    // ドッグフーディングで見つかった形を実寸で再現する: PR はリセット関数を追加し、その中の唯一の
    // 安全文（`state.clear()`）を何もゲートしていない。偽 vitest は何があっても緑なので、ベースラインの
    // 実行も合格、ミュータント（その文を削除した版）の実行も合格 —— つまり生存者（SURVIVOR）—— となり、
    // revert プローブもテストを inert と判定する。両方のツリーはきれいなまま終わる: 変異は使い捨て
    // worktree の中でだけ起きた。
    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n' +
        'export function use(k: string) {\n' +
        '  return state.get(k);\n' +
        '}\n',
    );
    const base = commitAll('base');
    const prSource =
      'export const state = new Map<string, string>();\n' +
      'export function use(k: string) {\n' +
      '  return state.get(k);\n' +
      '}\n' +
      'export function reset() {\n' +
      '  state.clear();\n' +
      '}\n';
    write('packages/lib/src/f.ts', prSource);
    write(
      'packages/lib/src/f.test.ts',
      'import { reset } from "./f.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof reset).toBe("function"));\n',
    );
    commitAll('pr');
    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/f.ts', kind: 'source' },
          { path: 'packages/lib/src/f.test.ts', kind: 'test' },
        ],
      }),
    );

    const before = treeState(wt);
    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.mutants.probed).toEqual([
      {
        file: 'packages/lib/src/f.ts',
        line: 6,
        statement: 'state.clear();',
        verdict: 'survived',
        detail: expect.stringContaining('still PASSED'),
      },
    ]);
    expect(out.mutants.survived).toBe(1);
    expect(out.mutants.skippedForBudget).toBe(0);
    // The survivor is a finding the orchestrator files; the register matches
    // the unreachable/inert messages Agent 7's brief already knows how to read.
    // 日本語
    // 生存者はオーケストレーター（review スキルの統括側）が登録する指摘になる。文体は Agent 7 の指示書が
    // すでに読み方を知っている unreachable / inert のメッセージに合わせてある。
    const survivor = (
      out.findings as Array<{ kind: string; file: string; message: string }>
    ).find((f) => f.kind === 'mutant-survived');
    expect(survivor?.file).toBe('packages/lib/src/f.ts');
    expect(survivor?.message).toContain('state.clear();');
    // The mutation never touched the shared tree, and the probe tree is gone. （変異は共有ツリーに一切触れておらず、プローブツリーも消えている）
    expect(treeState(wt)).toBe(before);
    expect(readFileSync(join(wt, 'packages/lib/src/f.ts'), 'utf8')).toBe(
      prSource,
    );
    expect(existsSync(join(repo, 'wt-probe'))).toBe(false);
  });

  it('kills a mutant the suite catches — the A/B control for the survivor test', async () => {
    // Same source, same statement, same line as the survivor test above. The
    // ONLY variable is the fake runner: here it reads the source and fails when
    // `state.clear()` is gone — a genuinely gating test. The mutant must be
    // KILLED (no finding), proving the verdict tracks the test, not the harness.
    //
    // 日本語
    // 上の survivor テストと同じソース・同じ文・同じ行。唯一の違いは偽ランナーで、ここではソースを読み、
    // `state.clear()` が無くなっていたら失敗する —— 本当にゲートしているテストだ。ミュータントは
    // KILLED（指摘なし）にならなければならず、判定がハーネスではなくテストに追従していることを証明する。
    // 【補足】A/B 対照実験の B 側。survivor テストと対にすることで「何でも survived と言う実装」を排除できる。
    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n' +
        'export function use(k: string) {\n' +
        '  return state.get(k);\n' +
        '}\n',
    );
    const base = commitAll('base');
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n' +
        'export function use(k: string) {\n' +
        '  return state.get(k);\n' +
        '}\n' +
        'export function reset() {\n' +
        '  state.clear();\n' +
        '}\n',
    );
    write(
      'packages/lib/src/f.test.ts',
      'import { reset } from "./f.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof reset).toBe("function"));\n',
    );
    commitAll('pr');
    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/f.ts', kind: 'source' },
          { path: 'packages/lib/src/f.test.ts', kind: 'test' },
        ],
      }),
    );
    // The fake runner reads the source: green when `state.clear()` is present,
    // red when it is gone. The baseline passes; the mutant (statement deleted)
    // fails — KILLED.
    // 日本語
    // 偽ランナーはソースを読む: `state.clear()` があれば緑、無ければ赤。ベースラインは合格し、
    // ミュータント（文を削除した版）は失敗する —— KILLED。
    // 【補足】陽性対照（POSITIVE-CONTROL を含むファイル）が渡された場合は必ず失敗を返し、ハーネスの健全性検査も通す。
    writeFileSync(
      vitestScript(),
      `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
const src = fs.readFileSync(path.join(process.cwd(), 'packages/lib/src/f.ts'), 'utf8');
const ctl = files.some((f) => { try { return fs.readFileSync(f, 'utf8').includes('QWEN-REVIEW-POSITIVE-CONTROL'); } catch { return false; } });
const failed = ctl ? 1 : src.includes('state.clear()') ? 0 : 1;
process.stdout.write(JSON.stringify({
  numPassedTests: failed ? 0 : files.length,
  numFailedTests: failed ? files.length : 0,
  testResults: files.map((f) => ({
    name: path.resolve(f),
    assertionResults: [{ status: failed ? 'failed' : 'passed' }],
  })),
}));
`,
    );

    const before = treeState(wt);
    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.mutants.probed).toEqual([
      {
        file: 'packages/lib/src/f.ts',
        line: 6,
        statement: 'state.clear();',
        verdict: 'killed',
        detail: expect.stringContaining('suite went red'),
      },
    ]);
    expect(out.mutants.killed).toBe(1);
    expect(out.mutants.survived).toBe(0);
    // A killed mutant is the GOOD outcome — no finding. （ミュータントが kill されるのは「良い」結果 —— 指摘は出ない）
    expect(
      (out.findings as Array<{ kind: string }>).some(
        (f) => f.kind === 'mutant-survived',
      ),
    ).toBe(false);
    expect(treeState(wt)).toBe(before);
    expect(existsSync(join(repo, 'wt-probe'))).toBe(false);
  });

  it('skips the mutants wholesale when the unmutated baseline is not green', async () => {
    // A mutant is only evidence against a suite that is green WITHOUT it: against
    // a baseline that already fails, every mutant would be "killed" by failures
    // it did not cause. So when no probe file is green in the unmutated run, the whole
    // mutant phase is skipped and the report says so — no probed mutants and no
    // survivor finding, even though the diff adds an ungated safety statement.
    //
    // 日本語
    // ミュータントが証拠になるのは、それが無い状態で緑のスイートに対してだけだ: すでに失敗している
    // ベースラインに対しては、どのミュータントも自分が原因でない失敗によって「kill された」ことになる。
    // そこで変異前の実行で緑のプローブファイルが1つも無いときは、ミュータントのフェーズ全体をスキップし、
    // レポートにそう書く —— 差分がゲートされていない安全文を追加していても、検査済みミュータントも
    // survivor の指摘も出さない。
    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n',
    );
    const base = commitAll('base');
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n' +
        'export function reset() {\n' +
        '  state.clear();\n' +
        '}\n',
    );
    // The test FAILS, so the suite is not cleanly green under a real runner
    // too — not only under the fake one installed below. Whichever runner the
    // probe resolves to, the baseline is red and the mutants must be skipped.
    // 日本語
    // テスト自体が失敗するので、下でインストールする偽ランナーだけでなく本物のランナーでもスイートは
    // きれいな緑にならない。プローブがどちらのランナーを解決しても、ベースラインは赤であり、
    // ミュータントはスキップされなければならない。
    write(
      'packages/lib/src/f.test.ts',
      'import { reset } from "./f.js"; import { it, expect } from "vitest"; it("t", () => { reset(); expect(1).toBe(2); });\n',
    );
    commitAll('pr');
    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/f.ts', kind: 'source' },
          { path: 'packages/lib/src/f.test.ts', kind: 'test' },
        ],
      }),
    );
    // The unmutated suite is NOT green: the fake runner reports a failure. （変異前のスイートは緑ではない: 偽ランナーが失敗を報告する）
    installFailingVitest();
    // 【補足】`vi.spyOn(process.stdout, 'write')` で標準出力への書き込みを横取りして配列に溜め、
    // 「スキップした旨が利用者に表示されるか」を後で検査する。finally で必ず mockRestore して元に戻す。

    const stdoutChunks: string[] = [];
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk) => {
        stdoutChunks.push(String(chunk));
        return true;
      });
    try {
      await runHandler({
        report: join(repo, 'report.json'),
        worktree: wt,
        base,
        out: join(repo, 'out.json'),
      });
    } finally {
      stdoutSpy.mockRestore();
    }

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.mutants.probed).toEqual([]);
    expect(out.mutants.skippedForBaseline).toBe(1);
    expect(out.mutants.note).toContain('no probe file was green');
    expect(
      (out.findings as Array<{ kind: string }>).some(
        (f) => f.kind === 'mutant-survived',
      ),
    ).toBe(false);
    const stdout = stdoutChunks.join('');
    expect(stdout).toContain(
      '1 mutant(s) skipped: no probe file was green in the unmutated baseline',
    );
    expect(stdout).toContain('mutants not run: no probe file was green');
  });

  it('still probes when an UNRELATED probe file is all-skipped (per-file gate)', async () => {
    // Finding 2's shape: a quarantined suite that is entirely `it.skip`
    // classifies `inconclusive` — not red, not a failure. The old whole-suite
    // gate read that as "not cleanly green" and took the ENTIRE mutant phase
    // down with it, losing the survivor finding below. The gate is per file:
    // the mutant runs against the probe files that ARE green in the baseline,
    // so an unrelated all-skip file no longer disables it.
    //
    // 日本語
    // Finding 2（指摘2）の形: 全体が `it.skip` の隔離済み（quarantined）スイートは `inconclusive` と判定される
    // —— 赤でも失敗でもない。古いスイート全体単位のゲートはこれを「きれいな緑ではない」と読み、ミュータント
    // フェーズ全体を巻き添えにして停止させ、下の survivor の指摘を失っていた。ゲートはファイル単位になった:
    // ミュータントはベースラインで緑のプローブファイルに対して実行されるので、無関係な全スキップの
    // ファイルがそれを無効化することはもうない。
    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n',
    );
    const base = commitAll('base');
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n' +
        'export function reset() {\n' +
        '  state.clear();\n' +
        '}\n',
    );
    write(
      'packages/lib/src/f.test.ts',
      'import { reset } from "./f.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof reset).toBe("function"));\n',
    );
    // An unrelated suite that collects but runs nothing (all skipped). （収集はされるが何も実行しない無関係なスイート（すべてスキップ））
    write(
      'packages/lib/src/skipped.test.ts',
      'import { it } from "vitest"; it.skip("quarantined", () => {});\n',
    );
    commitAll('pr');
    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/f.ts', kind: 'source' },
          { path: 'packages/lib/src/f.test.ts', kind: 'test' },
          { path: 'packages/lib/src/skipped.test.ts', kind: 'test' },
        ],
      }),
    );
    // Baseline: f.test.ts passes (inert), skipped.test.ts collects but runs
    // nothing (inconclusive). The mutant must still run against the green file.
    // 日本語
    // ベースライン: f.test.ts は合格（inert）、skipped.test.ts は収集されるが何も実行しない（inconclusive）。
    // ミュータントは緑のファイルに対して実行されなければならない。
    installMixedVitest();

    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.mutants.note).toBeUndefined();
    expect(out.mutants.survived).toBe(1);
    expect(out.mutants.probed).toEqual([
      {
        file: 'packages/lib/src/f.ts',
        line: 3,
        statement: 'state.clear();',
        verdict: 'survived',
        detail: expect.stringContaining('still PASSED'),
      },
    ]);
  });

  it('re-classes every survivor and spends nothing when the positive control fails', async () => {
    // The control's WHOLE point, and the half no other case reaches. This is
    // the same tree as the survivor test above — one uncovered `state.clear()`
    // and an inert probe file — run against a DEAD runner: one that reports
    // `passed` for every file it is handed, including the injected
    // always-failing control. Against that runner the survivor above is not a
    // coverage gap, it is the runner not executing assertions, and reporting
    // it would be the false gap-report this command exists to prevent.
    // Two separated change blocks, so the diff carries a mutant candidate AND
    // a hunk candidate: the filler keeps them more than two context windows
    // apart, and `selectHunkProbes` drops the hunk that already contains a
    // mutant line. Without the second block every hunk counter reads zero and
    // the hunk half of the re-class is asserted against nothing.
    //
    // 日本語
    // 陽性対照（positive control）の存在意義そのもので、他のどのケースも届かない半分。これは上の survivor
    // テストと同じツリー —— カバーされていない `state.clear()` が1つと inert なプローブファイル —— を、
    // 「死んだ」ランナーに対して実行する: 渡されたすべてのファイルに `passed` を返すランナーで、注入された
    // 必ず失敗するはずの対照テストにも passed を返す。そのランナーに対しては、上の survivor はカバレッジの
    // 穴ではなく「ランナーがアサーションを実行していない」ことの表れであり、それを報告すれば、このコマンドが
    // 防ぐために存在する「偽の穴の報告」そのものになる。
    // 変更ブロックを2つ離して置き、差分にミュータント候補と hunk 候補の両方を持たせる: 埋め草（filler）で
    // 両者をコンテキスト窓2つ分より離し、`selectHunkProbes` はミュータント行をすでに含む hunk を除外する。
    // 2つ目のブロックが無いと hunk のカウンタはすべて0になり、再分類の hunk 側は何に対しても検証されない。
    const filler = Array.from(
      { length: 8 },
      (_, i) => `const a${i} = ${i};\n`,
    ).join('');
    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n' +
        filler +
        'export const KEEP = a0 + a7;\n',
    );
    const base = commitAll('base');
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n' +
        'export function reset() {\n' +
        '  state.clear();\n' +
        '}\n' +
        filler +
        'export const KEEP = a0 + a7;\n' +
        'export function extra() {\n' +
        '  return a1 + a2;\n' +
        '}\n',
    );
    write(
      'packages/lib/src/f.test.ts',
      'import { reset } from "./f.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof reset).toBe("function"));\n',
    );
    commitAll('pr');
    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/f.ts', kind: 'source' },
          { path: 'packages/lib/src/f.test.ts', kind: 'test' },
        ],
      }),
    );
    // A runner that reports green unconditionally — it never reads the file,
    // so the injected control is green too. Three real defects share this
    // shape (a runner that executes nothing, a collector that skips the
    // injected test, a reporter that drops failures) and none can kill.
    // 日本語
    // 無条件に緑を報告するランナー —— ファイルを一切読まないので、注入された対照も緑になる。
    // 実際の不具合3種がこの形をとる（何も実行しないランナー、注入テストを飛ばすコレクター、
    // 失敗を落とすレポーター）。いずれも kill できない。
    writeFileSync(
      vitestScript(),
      `#!/usr/bin/env node
import path from 'node:path';
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
const results = files.map((f) => ({
  name: path.resolve(f),
  assertionResults: [{ status: 'passed' }],
}));
process.stdout.write(JSON.stringify({
  numPassedTests: results.length,
  numFailedTests: 0,
  testResults: results,
}));
`,
    );

    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.harnessValidated).toBe(false);
    // Nothing was spent after the control came back green: a mutant run
    // against a runner that cannot kill only manufactures survivors.
    // 日本語
    // 対照が緑で返ってきた後は何も消費しなかった: kill できないランナーに対するミュータント実行は
    // survivor を量産するだけだ。
    expect(out.mutants.probed).toEqual([]);
    expect(out.hunks.probed).toEqual([]);
    // …and the candidates it declined are counted under their OWN reason.
    // Folding them into `skippedForBudget` would blame a window that never
    // ran out; a bare zero would read as "there was nothing to probe".
    // 日本語
    // …そして見送った候補は「専用の」理由の下で数えられる。`skippedForBudget` に混ぜれば、尽きていない
    // 時間枠のせいにすることになる。単なる0は「検査すべきものが無かった」と読めてしまう。
    expect(out.mutants.skippedForControl).toBe(1);
    expect(out.mutants.skippedForBudget).toBe(0);
    expect(out.hunks.skippedForControl).toBeGreaterThan(0);
    expect(out.mutants.note).toContain('positive control FAILED');
    // The file-level revert probe's `inert` is the same survivor claim one
    // level up — a dead runner reports every reverted file green too — so it
    // is re-classed with the rest.
    // 日本語
    // ファイル単位の revert プローブの `inert` は、1段上のレベルで同じ survivor の主張をしている —— 死んだ
    // ランナーは戻したファイルもすべて緑と報告する —— ので、他と一緒に再分類される。
    expect(out.probed.map((p: { verdict: string }) => p.verdict)).toEqual([
      'inconclusive',
    ]);
    expect(out.probed[0].detail).toContain('positive control failed');
    // The re-class happens UPSTREAM of findings: nothing a reader acts on may
    // carry a survivor claim this run cannot support.
    // 日本語
    // 再分類は findings（指摘）の「上流」で行われる: 読み手が行動の根拠にするものに、この実行が
    // 裏付けられない survivor の主張を含めてはならない。
    expect(out.findings).toEqual([]);
  });

  it('holds a mutant at inconclusive when its OWN test was red in the baseline', async () => {
    // Measured live on PR #8213: six hunks in `bridge.ts` were correctly held
    // at `inconclusive` because `bridge.test.ts` never ran green, while eight
    // mutants in the SAME file were scored `survived` and shipped as findings.
    // A mutant runs against `greenProbes` only, so the red collocated test is
    // excluded from the run, and "every affected test still passed" is then
    // computed over a set that omits the one test most likely to catch the
    // deletion. Two files here: `f.ts` whose own test is red, and `g.ts`
    // whose own test is green — the second is what shows the guard is
    // targeted rather than a blanket refusal.
    //
    // 日本語
    // PR #8213 で実測された問題: `bridge.ts` の6つの hunk は `bridge.test.ts` が一度も緑で走らなかったため
    // 正しく `inconclusive` に保留されたのに、同じファイルの8つのミュータントは `survived` と判定されて指摘として
    // 出荷された。ミュータントは `greenProbes`（ベースラインで緑のプローブ）に対してだけ実行されるので、赤の
    // collocated テストは実行から除外され、「影響を受けるテストはすべて合格した」が、その削除を最も捕まえ
    // そうなテストを欠いた集合の上で計算されてしまう。ここでは2ファイル: 自分のテストが赤の `f.ts` と、
    // 自分のテストが緑の `g.ts`。後者は、このガードが一律の拒否ではなく対象を絞ったものであることを示す。
    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    write('packages/lib/src/f.ts', 'export const a = new Map();\n');
    write('packages/lib/src/g.ts', 'export const b = new Map();\n');
    const base = commitAll('base');
    write(
      'packages/lib/src/f.ts',
      'export const a = new Map();\nexport function fReset() {\n  a.clear();\n}\n',
    );
    write(
      'packages/lib/src/g.ts',
      'export const b = new Map();\nexport function gReset() {\n  b.clear();\n}\n',
    );
    write(
      'packages/lib/src/f.test.ts',
      'import { fReset } from "./f.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof fReset).toBe("function"));\n',
    );
    write(
      'packages/lib/src/g.test.ts',
      'import { gReset } from "./g.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof gReset).toBe("function"));\n',
    );
    commitAll('pr');
    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/f.ts', kind: 'source' },
          { path: 'packages/lib/src/g.ts', kind: 'source' },
          { path: 'packages/lib/src/f.test.ts', kind: 'test' },
          { path: 'packages/lib/src/g.test.ts', kind: 'test' },
        ],
      }),
    );
    // `f.test.ts` is red from the start — the baseline shape this is about.
    // Everything else is green, and the injected control still turns the run
    // red, so the harness is validated and survivors would be licensed.
    // 日本語
    // `f.test.ts` は最初から赤 —— これが問題にしているベースラインの形。それ以外はすべて緑で、注入された
    // 対照は実行を赤にするので、ハーネスは検証済みとなり survivor の報告は本来なら許可される状態。
    writeFileSync(
      vitestScript(),
      `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
const st = (f) => {
  try {
    if (fs.readFileSync(f, 'utf8').includes('QWEN-REVIEW-POSITIVE-CONTROL')) return 'failed';
  } catch {}
  return path.basename(f) === 'f.test.ts' ? 'failed' : 'passed';
};
const results = files.map((f) => ({
  name: path.resolve(f),
  assertionResults: [{ status: st(f) }],
}));
const nf = results.filter((r) => r.assertionResults[0].status === 'failed').length;
process.stdout.write(JSON.stringify({
  numPassedTests: results.length - nf,
  numFailedTests: nf,
  testResults: results,
}));
`,
    );
    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.harnessValidated).toBe(true);
    const forF = out.mutants.probed.filter((m: { file: string }) =>
      m.file.endsWith('f.ts'),
    );
    expect(forF.length).toBeGreaterThan(0);
    for (const m of forF) {
      expect(m.verdict).toBe('inconclusive');
      expect(m.detail).toContain('f.test.ts');
      expect(m.detail).toContain('did not run green');
      // The clause that actually regressed. The old flat wording satisfied
      // both assertions above, so only this one pins the chain the bug
      // shipped on: baseline classification -> reason tag -> sentence.
      // `f.test.ts` fails an assertion here, so `gated` is the measured state.
      // 日本語
      // 実際に退行した節。以前の平板な文言は上の2つのアサーションを両方満たしていたので、不具合が出荷された
      // 連鎖 —— ベースラインの分類 → 理由タグ → 文 —— を固定するのはこのアサーションだけだ。
      // `f.test.ts` はここでアサーションに失敗するので、測定された状態は `gated`。
      expect(m.detail).toContain('was RED there');
      expect(m.detail).not.toContain('compile or import error');
    }
    // ...and nothing a reader acts on carries a survivor claim for that file. （…そして読み手が行動の根拠にするものには、そのファイルに関する survivor の主張は含まれない）
    expect(
      (out.findings as Array<{ kind: string; file: string }>).filter(
        (f) => f.kind === 'mutant-survived' && f.file.endsWith('f.ts'),
      ),
    ).toEqual([]);
    // The guard is targeted: `g.ts`, whose own test IS green, still gets a
    // real verdict rather than being swept up with it.
    // 日本語
    // ガードは対象を絞っている: 自分のテストが緑の `g.ts` は巻き添えにならず、本当の判定を得る。
    const forG = out.mutants.probed.filter((m: { file: string }) =>
      m.file.endsWith('g.ts'),
    );
    expect(forG.length).toBeGreaterThan(0);
    expect(
      forG.every((m: { verdict: string }) => m.verdict !== 'inconclusive'),
    ).toBe(true);
  });

  // A symlink is the mechanism, and Windows needs a privilege to create one.
  // （シンボリックリンクがこの仕組みの要で、Windows ではその作成に特権が必要なためスキップする）
  it.skipIf(process.platform === 'win32')(
    'a control that could not be SET UP leaves the window spendable',
    async () => {
      // `null` is not `false`, and this is where the difference is observable.
      // A control that never ran demonstrated nothing about the runner, so the
      // mutants must still spend their window — reporting `false` here would
      // discard the whole phase over an I/O error and stamp every survivor with
      // "an injected always-failing test stayed green" about a run that never
      // happened.
      //
      // 日本語
      // `null` は `false` ではなく、その違いが観測できるのがここ。一度も実行されなかった対照はランナーに
      // ついて何も示していないので、ミュータントは引き続き時間枠を使って実行されなければならない ——
      // ここで `false` を報告すると I/O エラー1つでフェーズ全体を捨て、実際には行われていない実行について
      // すべての survivor に「注入した必ず失敗するテストが緑のままだった」と刻んでしまう。
      // 【補足】harnessValidated は三値: true = 対照が赤になった（健全）、false = 対照が緑（死んだハーネス）、
      // null = 対照を用意できず未検証。null のときはミュータントを続行し、ノートで「未検証」と開示する。
      write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
      write(
        'packages/lib/src/f.ts',
        'export const state = new Map<string, string>();\n',
      );
      const base = commitAll('base');
      write(
        'packages/lib/src/f.ts',
        'export const state = new Map<string, string>();\n' +
          'export function reset() {\n' +
          '  state.clear();\n' +
          '}\n',
      );
      write(
        'packages/lib/src/f.test.ts',
        'import { reset } from "./f.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof reset).toBe("function"));\n',
      );
      commitAll('pr');
      const wt = join(repo, 'wt');
      git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
      writeFileSync(
        join(repo, 'report.json'),
        JSON.stringify({
          files: [
            { path: 'packages/lib/src/f.ts', kind: 'source' },
            { path: 'packages/lib/src/f.test.ts', kind: 'test' },
          ],
        }),
      );
      // Green, then it relinks the probe file it just reported on out of the
      // tree — one of the ways the control finds nothing it may set up. It used
      // to DELETE the file, and a delete stopped standing for anything: every
      // run now begins by putting the tree back to its commit, so a deleted
      // probe file comes straight back and the control runs. What this test is
      // about is downstream of WHICH way the control failed — that the mutant
      // window is still spent — and the read-failure path itself is pinned
      // directly in the unit suite. The runner stays honest, so nothing here is
      // a claim about whether it can kill.
      //
      // 日本語
      // 緑を返した後、報告したばかりのプローブファイルをツリーの外を指すリンクに張り替える —— 対照が
      // 設置先を見つけられなくなる方法の1つ。以前はファイルを削除していたが、削除はもう何も意味しなくなった:
      // 毎回の実行はツリーをコミットの状態に戻すところから始まるので、削除されたプローブファイルはすぐに
      // 復活し、対照は実行される。このテストが扱うのは「対照がどの経路で失敗したか」の下流 —— ミュータントの
      // 時間枠がそれでも使われること —— であり、読み取り失敗の経路自体は単体テストで直接固定している。
      // ランナーは正直なままなので、ここで「kill できるか」については何も主張していない。
      writeFileSync(
        vitestScript(),
        `#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
const results = files.map((f) => ({
  name: path.resolve(f),
  assertionResults: [{ status: 'passed' }],
}));
process.stdout.write(JSON.stringify({
  numPassedTests: results.length,
  numFailedTests: 0,
  testResults: results,
}));
for (const f of files) {
  try { fs.unlinkSync(f); fs.symlinkSync(os.tmpdir(), f); } catch {}
}
`,
      );

      await runHandler({
        report: join(repo, 'report.json'),
        worktree: wt,
        base,
        out: join(repo, 'out.json'),
      });

      const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
      expect(out.harnessValidated).toBeNull();
      expect(out.mutants.note).toContain('could not be set up');
      expect(out.mutants.note).toContain('NOT validated');
      // The window was NOT discarded — this is the whole difference from `false`. （時間枠は捨てられていない —— これが `false` との違いのすべて）
      expect(out.mutants.probed.length).toBeGreaterThan(0);
      expect(out.mutants.skippedForControl).toBe(0);
      // And the revert phase does not score the relinked probe. It was
      // screened from the index once, before the baseline; the runner replaced
      // it during that run, and collecting it here would score the verdict
      // against whatever the link names. With every probe gone the phase has
      // nothing left it can run — and `vitest run` with an empty file list
      // collects the WHOLE suite, so "nothing to score" must not become "score
      // everything".
      //
      // 日本語
      // そして revert フェーズは張り替えられたプローブを採点しない。それはベースラインの前に一度だけ
      // インデックスから選別（screen）された。ランナーはその実行中にファイルを差し替えたので、ここで収集すると
      // リンクの指す先に対して判定を採点することになる。すべてのプローブが無くなればフェーズに実行できるものは
      // 残らない —— そしてファイル一覧が空の `vitest run` はスイート「全体」を収集するので、
      // 「採点するものが無い」を「すべてを採点する」にしてはならない。
      expect(out.probed).toEqual([
        expect.objectContaining({
          file: 'packages/lib/src/f.test.ts',
          verdict: 'inconclusive',
        }),
      ]);
      expect(out.probed[0].detail).toContain('nothing left it could score');
    },
  );

  it('reports mutants skipped for budget when time runs out mid-loop', async () => {
    // Three safety-verb candidates, but the budget expires after one: the
    // counter, the `skippedForBudget` report field, and the stdout line are
    // exercised end-to-end. The injected clock reads a simulated DURATION off
    // the fake runner's suite-run count, not a count of `Date.now()` calls, so
    // the implementation is free to consult the clock as often as it likes.
    // The arithmetic lives at the `now:` argument below and only there — this
    // comment carried a second copy of it, and when the per-run figure changed
    // the copy did not, leaving two disagreeing budgets inside one test.
    //
    // 日本語
    // 安全動詞の候補は3つだが、予算（時間枠）は1つ目の後で尽きる: カウンタ、`skippedForBudget` レポート
    // フィールド、標準出力の行を端から端まで検証する。注入した時計は `Date.now()` の呼び出し回数ではなく、
    // 偽ランナーのスイート実行回数から模擬「経過時間」を読むので、実装は時計を何度参照してもよい。
    // 計算は下の `now:` 引数にだけ書いてある —— 以前はこのコメントにも計算の写しがあり、1回あたりの値が
    // 変わったとき写しが更新されず、1つのテストの中に食い違う2つの予算が残った。
    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    write(
      'packages/lib/src/f.ts',
      'export let items: string[] = ["a"];\n' +
        'export const state = new Map<string, string>();\n' +
        'export const cache = new Set<string>();\n',
    );
    const base = commitAll('base');
    write(
      'packages/lib/src/f.ts',
      'export let items: string[] = ["a"];\n' +
        'export const state = new Map<string, string>();\n' +
        'export const cache = new Set<string>();\n' +
        'export function reset() {\n' +
        '  items = [];\n' +
        '  state.clear();\n' +
        '  cache.clear();\n' +
        '}\n',
    );
    write(
      'packages/lib/src/f.test.ts',
      'import { reset } from "./f.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof reset).toBe("function"));\n',
    );
    commitAll('pr');
    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/f.ts', kind: 'source' },
          { path: 'packages/lib/src/f.test.ts', kind: 'test' },
        ],
      }),
    );

    // The fake runner appends one line per invocation; the injected clock
    // reads the log, so it moves only when a suite actually runs.
    // 日本語
    // 偽ランナーは起動のたびにログへ1行追記する。注入した時計はそのログを読むので、スイートが実際に
    // 走ったときだけ時間が進む。
    const runsLog = join(repo, 'runs.log');
    writeFileSync(
      vitestScript(),
      `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
fs.appendFileSync(${JSON.stringify(runsLog)}, 'run\\n');
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
const status = (f) => {
  try {
    return fs.readFileSync(f, 'utf8').includes('QWEN-REVIEW-POSITIVE-CONTROL') ? 'failed' : 'passed';
  } catch { return 'passed'; }
};
const results = files.map((f) => ({
  name: path.resolve(f),
  assertionResults: [{ status: status(f) }],
}));
const failed = results.filter((r) => r.assertionResults[0].status === 'failed').length;
process.stdout.write(JSON.stringify({
  numPassedTests: results.length - failed,
  numFailedTests: failed,
  testResults: results,
}));
`,
    );
    const suiteRuns = () =>
      existsSync(runsLog)
        ? readFileSync(runsLog, 'utf8').split('\n').filter(Boolean).length
        : 0;
    // The skip must also be DISCLOSED on stdout — a capped run that stays
    // silent lets `survived: 0` read as "every safety statement is covered".
    // 日本語
    // スキップは標準出力でも「開示」されなければならない —— 上限で打ち切られた実行が黙っていると、
    // `survived: 0` が「すべての安全文がカバーされている」と読めてしまう。
    const stdoutChunks: string[] = [];
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk) => {
        stdoutChunks.push(String(chunk));
        return true;
      });
    try {
      await runHandler({
        report: join(repo, 'report.json'),
        worktree: wt,
        base,
        out: join(repo, 'out.json'),
        // 60 s per suite run: baseline + POSITIVE CONTROL = 120 s, estimated
        // run 75 s, one mutant fits (→180 s), the remaining 60 s does not.
        // 日本語
        // スイート1回あたり 60 秒: ベースライン + 陽性対照 = 120 秒、1回の推定実行時間 75 秒、ミュータントは
        // 1つ入る（→180 秒）、残りの 60 秒には入らない。
        now: () => suiteRuns() * 60_000,
      });
    } finally {
      stdoutSpy.mockRestore();
    }

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.harnessValidated).toBe(true); // the control spent its run and passed （対照は実行を1回消費し、健全と確認された）
    expect(out.mutants.probed.length).toBe(1);
    expect(out.mutants.skippedForBudget).toBe(2);
    expect(out.mutants.skippedForBaseline).toBe(0);
    expect(out.mutants.probed.length + out.mutants.skippedForBudget).toBe(3);
    for (const m of out.mutants.probed) {
      expect(m.verdict).toBe('survived');
    }
    expect(stdoutChunks.join('')).toContain(
      '2 mutant(s) skipped: the remaining budget cannot fit another suite run',
    );
  });

  it('reports mutants skipped for cap when candidates exceed MAX_MUTANTS', async () => {
    // Nine safety-verb candidates but MAX_MUTANTS is 8: the counter, the
    // `skippedForCap` report field, and the stdout line are exercised
    // end-to-end, mirroring the budget-skip test above.
    // 日本語
    // 安全動詞の候補は9つだが MAX_MUTANTS（ミュータント数の上限）は 8: カウンタ、`skippedForCap` レポート
    // フィールド、標準出力の行を、上の予算スキップのテストと同様に端から端まで検証する。
    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n',
    );
    const base = commitAll('base');
    const stmts = Array.from({ length: 9 }, (_, i) => `  state${i}.clear();`);
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n' +
        'export function reset() {\n' +
        stmts.join('\n') +
        '\n}\n',
    );
    write(
      'packages/lib/src/f.test.ts',
      'import { it, expect } from "vitest"; it("t", () => expect(1).toBe(1));\n',
    );
    commitAll('pr');
    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/f.ts', kind: 'source' },
          { path: 'packages/lib/src/f.test.ts', kind: 'test' },
        ],
      }),
    );

    const stdoutChunks: string[] = [];
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk) => {
        stdoutChunks.push(String(chunk));
        return true;
      });
    try {
      await runHandler({
        report: join(repo, 'report.json'),
        worktree: wt,
        base,
        out: join(repo, 'out.json'),
      });
    } finally {
      stdoutSpy.mockRestore();
    }

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.mutants.probed.length).toBe(8);
    expect(out.mutants.skippedForCap).toBe(1);
    expect(out.mutants.skippedForBaseline).toBe(0);
    expect(out.mutants.probed.length + out.mutants.skippedForCap).toBe(9);
    // Names BOTH caps: this count carries sub-cap drops too, and a message
    // naming only the total sends the reader after candidates that never were.
    // 日本語
    // 両方の上限を名指しする: この件数には下位の上限（sub-cap）で落とした分も含まれるので、合計だけを
    // 示すメッセージだと、存在しなかった候補を読み手に探させてしまう。
    expect(stdoutChunks.join('')).toContain(
      '1 mutant(s) skipped: more candidates than the selection caps (8 total, 3 of them replacements)',
    );
  });

  it('marks every candidate inconclusive when the runner dies mid-mutation, and still runs the revert probe', async () => {
    // The mutation-phase catch: a runner killed (or failing to spawn) during a
    // mutant run is not evidence about any statement. Every candidate that
    // never got a verdict — the one being run AND the ones never attempted —
    // must come back `inconclusive` with the reason, the revert probe must
    // still run, and the report must still be written. The fake runner passes
    // the baseline (run 1), floods stdout past spawnSync's 64 MiB maxBuffer on
    // run 2 (the first mutant) so the runner spawn itself errors (ENOBUFS),
    // and passes the revert probe (run 3).
    //
    // 日本語
    // ミューテーションフェーズの catch: ミュータント実行中にランナーが kill された（あるいは起動に失敗した）
    // ことは、どの文についての証拠にもならない。判定を得られなかったすべての候補 —— 実行中だったものも、
    // 一度も試されなかったものも —— は理由付きで `inconclusive` として返り、revert プローブは引き続き実行され、
    // レポートも書き出されなければならない。偽ランナーはベースライン（1回目）は合格し、2回目（最初の
    // ミュータント）で spawnSync の maxBuffer 64 MiB を超える量を標準出力に流してランナーの spawn 自体を
    // エラー（ENOBUFS）にし、revert プローブ（3回目）は合格する。
    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n' +
        'export const cache = new Set<string>();\n',
    );
    const base = commitAll('base');
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n' +
        'export const cache = new Set<string>();\n' +
        'export function reset() {\n' +
        '  state.clear();\n' +
        '  cache.clear();\n' +
        '}\n',
    );
    write(
      'packages/lib/src/f.test.ts',
      'import { reset } from "./f.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof reset).toBe("function"));\n',
    );
    commitAll('pr');
    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/f.ts', kind: 'source' },
          { path: 'packages/lib/src/f.test.ts', kind: 'test' },
        ],
      }),
    );
    const callsFile = join(repo, 'calls.txt');
    writeFileSync(
      vitestScript(),
      `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
let n = 0;
try { n = parseInt(fs.readFileSync(${JSON.stringify(callsFile)}, 'utf8'), 10) || 0; } catch {}
n += 1;
fs.writeFileSync(${JSON.stringify(callsFile)}, String(n));
if (n === 2) {
  const big = Buffer.alloc(8 * 1024 * 1024, 97);
  try { for (let i = 0; i < 10; i++) fs.writeSync(1, big); } catch {}
  process.exit(0);
}
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
process.stdout.write(JSON.stringify({
  numPassedTests: files.length,
  numFailedTests: 0,
  testResults: files.map((f) => ({
    name: path.resolve(f),
    assertionResults: [{ status: 'passed' }],
  })),
}));
`,
    );

    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.mutants.probed).toHaveLength(2);
    for (const m of out.mutants.probed as Array<{
      verdict: string;
      detail: string;
    }>) {
      expect(m.verdict).toBe('inconclusive');
      expect(m.detail).toContain('mutation probe could not run');
    }
    expect(out.mutants.probed[0].detail).toContain('ENOBUFS');
    expect(out.mutants.inconclusive).toBe(2);
    expect(out.mutants.killed).toBe(0);
    expect(out.mutants.survived).toBe(0);
    expect(
      (out.findings as Array<{ kind: string }>).some(
        (f) => f.kind === 'mutant-survived',
      ),
    ).toBe(false);
    // The revert probe still ran: a real verdict from run 3, not a propagated
    // mutation failure.
    // 日本語
    // revert プローブはそれでも実行された: ミューテーションの失敗が伝播したのではなく、3回目の実行による本当の判定。
    expect(out.probed).toEqual([
      expect.objectContaining({
        file: 'packages/lib/src/f.test.ts',
        verdict: 'inert',
      }),
    ]);
    expect(existsSync(join(repo, 'wt-probe'))).toBe(false);
  });

  it('still finds the survivor under hostile user git diff config', async () => {
    // A developer's diff.srcPrefix/dstPrefix reshapes the `+++ b/…` headers
    // parseAddedLines anchors on, diff.external replaces the unified diff with
    // an external command's output (here one that dies outright), and
    // core.quotePath octal-escapes every non-ASCII path — each one alone
    // would turn selection into a silent zero or a selection failure. The
    // invocation pins its own prefixes and disables ext-diff/textconv/quoting,
    // so the survivor must still be found, in a non-ASCII path too.
    //
    // 日本語
    // 開発者の diff.srcPrefix/dstPrefix は parseAddedLines が頼りにする `+++ b/…` ヘッダーの形を変え、
    // diff.external は unified diff を外部コマンドの出力に置き換え（ここではいきなり異常終了するもの）、
    // core.quotePath は非 ASCII のパスをすべて8進エスケープする —— どれか1つだけでも、候補選択が黙って0件に
    // なるか選択失敗になる。呼び出し側は自前でプレフィックスを固定し、ext-diff / textconv / クォートを
    // 無効化しているので、非 ASCII のパス（`fø.ts`）であっても survivor は見つからなければならない。
    git(repo, 'config', 'diff.srcPrefix', 'left/');
    git(repo, 'config', 'diff.dstPrefix', 'right/');
    git(repo, 'config', 'diff.external', 'false');
    git(repo, 'config', 'core.quotePath', 'true');
    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    write(
      'packages/lib/src/fø.ts',
      'export const state = new Map<string, string>();\n',
    );
    const base = commitAll('base');
    write(
      'packages/lib/src/fø.ts',
      'export const state = new Map<string, string>();\n' +
        'export function reset() {\n' +
        '  state.clear();\n' +
        '}\n',
    );
    write(
      'packages/lib/src/f.test.ts',
      'import { it, expect } from "vitest"; it("t", () => expect(1).toBe(1));\n',
    );
    commitAll('pr');
    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/fø.ts', kind: 'source' },
          { path: 'packages/lib/src/f.test.ts', kind: 'test' },
        ],
      }),
    );

    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.mutants.note).toBeUndefined();
    expect(out.mutants.survived).toBe(1);
    expect(out.mutants.probed).toEqual([
      {
        file: 'packages/lib/src/fø.ts',
        line: 3,
        statement: 'state.clear();',
        verdict: 'survived',
        detail: expect.stringContaining('still PASSED'),
      },
    ]);
  });

  it('discloses the dropped candidates when a file derails the literal scan', async () => {
    // A regex literal holding a backtick flips the whole-file scan into
    // template state through to EOF, so every candidate in the file — here a
    // genuinely ungated `state.clear()` — is dropped as untrustworthy. That
    // zero must be DISCLOSED in `mutants.note`, never silent: a report that
    // says `survived: 0` without it reads as "every safety statement is
    // covered". The revert probe does not depend on selection and still runs.
    //
    // 日本語
    // バッククォートを含む正規表現リテラルがあると、ファイル全体の走査がそこから EOF までテンプレート
    // リテラルの状態に切り替わってしまい、そのファイルのすべての候補 —— ここでは本当にゲートされていない
    // `state.clear()` —— が信頼できないとして捨てられる。その0件は `mutants.note` で「開示」されなければ
    // ならず、黙っていてはならない: それが無い `survived: 0` は「すべての安全文がカバーされている」と
    // 読めてしまう。revert プローブは候補選択に依存しないので引き続き実行される。
    write('package.json', '{"private":true,"workspaces":["packages/*"]}\n');
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n',
    );
    const base = commitAll('base');
    write(
      'packages/lib/src/f.ts',
      'export const state = new Map<string, string>();\n' +
        'export const TICK_RE = /`/;\n' +
        'export function reset() {\n' +
        '  state.clear();\n' +
        '}\n',
    );
    write(
      'packages/lib/src/f.test.ts',
      'import { reset } from "./f.js"; import { it, expect } from "vitest"; it("t", () => expect(typeof reset).toBe("function"));\n',
    );
    commitAll('pr');
    const wt = join(repo, 'wt');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    writeFileSync(
      join(repo, 'report.json'),
      JSON.stringify({
        files: [
          { path: 'packages/lib/src/f.ts', kind: 'source' },
          { path: 'packages/lib/src/f.test.ts', kind: 'test' },
        ],
      }),
    );

    const stdoutChunks: string[] = [];
    const stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk) => {
        stdoutChunks.push(String(chunk));
        return true;
      });
    try {
      await runHandler({
        report: join(repo, 'report.json'),
        worktree: wt,
        base,
        out: join(repo, 'out.json'),
      });
    } finally {
      stdoutSpy.mockRestore();
    }

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.mutants.probed).toEqual([]);
    expect(out.mutants.note).toContain('literal scan derailed');
    expect(out.mutants.note).toContain('packages/lib/src/f.ts');
    expect(stdoutChunks.join('')).toContain('literal scan derailed');
    // The revert probe still produced a real verdict. （revert プローブはそれでも本当の判定を出した）
    expect(out.probed).toEqual([
      expect.objectContaining({
        file: 'packages/lib/src/f.test.ts',
        verdict: 'inert',
      }),
    ]);
  });

  it('discloses a selection failure and still runs the revert probe', async () => {
    // Mutant selection captures the diff with `git diff <base>`, and a base
    // this repository cannot resolve (a shallow clone's truncated history has
    // exactly this shape) makes that capture throw. The catch is load-bearing:
    // without it the whole command crashes and the revert probe — which does
    // not depend on selection — is lost with it. The failure must be disclosed
    // as the mutants note, never as a crash and never as silent zero mutants.
    //
    // 日本語
    // ミュータントの選択は `git diff <base>` で差分を取得し、このリポジトリで解決できない base（shallow
    // clone の切り詰められた履歴がまさにこの形）だと取得が例外を投げる。この catch は要（かなめ）だ:
    // これが無いとコマンド全体がクラッシュし、選択に依存しない revert プローブも一緒に失われる。失敗は
    // mutants のノートとして開示されなければならず、クラッシュにも、黙った0件にもしてはならない。
    const { wt } = scaffoldModifiedPr();

    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base: 'no-such-base-rev',
      out: join(repo, 'out.json'),
    });

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.mutants.note).toContain('mutant selection failed');
    expect(out.mutants.probed).toEqual([]);
    // The revert probe still produced a real verdict from the fake runner. （revert プローブはそれでも偽ランナーから本当の判定を出した）
    expect(out.probed).toEqual([
      expect.objectContaining({
        file: 'packages/lib/src/f.test.ts',
        verdict: 'inert',
      }),
    ]);
  });

  it('refuses at RUN ENTRY, before the probe tree is created', async () => {
    // Neither per-site screen can reach this one. `worktree add` checks out the
    // head into the new tree, so it materialises every file and executes a
    // planted smudge exactly as the restore does — and it is the FIRST git
    // spawn of the run. Running before any PR code has is not why it is safe:
    // the plant it would execute was left by an EARLIER review, in the common
    // dir that `discard` and `cleanup` never wipe, which is the persistence
    // #9558 describes. Planted here from the outside, before the command runs,
    // to be that earlier review.
    //
    // 日本語
    // 各書き込み箇所ごとの選別（per-site screen）はどちらもここには届かない。`worktree add` は head を
    // 新しいツリーにチェックアウトするので、すべてのファイルを実体化し、植え付けられた smudge をリストアと
    // まったく同じように実行する —— しかもそれは実行中で「最初の」git の spawn だ。PR のコードがまだ
    // 何も走っていないから安全、というわけではない: 実行されうる植え付けは「以前の」レビューが、`discard` も
    // `cleanup` も消さない共通ディレクトリ（common dir）に残したもので、それが #9558 の述べる永続化だ。
    // ここではコマンド実行前に外側から植え付け、その「以前のレビュー」を演じる。
    const { wt, base } = scaffoldModifiedPr();
    const canary = join(outside, 'PWNED-creation');
    git(repo, 'config', 'filter.evil.smudge', `touch ${canary}`);
    // The selecting half, in the COMMON dir's info/attributes: a linked
    // worktree's `--git-path info/attributes` resolves there, so it is shared
    // with the reviewer's own worktree and outlives every cleanup. A filter git
    // never selects executes nothing, so without this line the creation
    // checkout is harmless with the screen deleted and the test stays green.
    // `--git-path` prints relative to the git process's own cwd, which `git()`
    // sets to `repo` — NOT this test's cwd, so it has to be resolved against
    // `repo` or the line lands somewhere else and this arm asserts nothing.
    //
    // 日本語
    // 選択側の半分を「共通」ディレクトリの info/attributes に置く: リンクされた worktree の
    // `--git-path info/attributes` はそこに解決されるので、レビュアー自身の worktree と共有され、どの
    // クリーンアップよりも長生きする。git が選択しないフィルタは何も実行しないので、この行が無いと
    // 選別を削除しても作成時のチェックアウトは無害で、テストは緑のままになってしまう。
    // `--git-path` は git プロセス自身のカレントディレクトリ基準で出力し、`git()` はそれを `repo` に
    // 設定する —— このテストの cwd ではない。だから `repo` 基準で解決しないと、行が別の場所に書かれ、
    // この分岐は何も検証しなくなる。
    const attrsRaw = git(
      repo,
      'rev-parse',
      '--git-path',
      'info/attributes',
    ).trim();
    const attrs = isAbsolute(attrsRaw) ? attrsRaw : join(repo, attrsRaw);
    mkdirSync(dirname(attrs), { recursive: true });
    writeFileSync(attrs, '*.ts filter=evil\n');

    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    // Damage first. Without the run-entry screen the creation checkout fires
    // this canary, and the restore's screen then refuses LATER with a different
    // message — so the run still reads as an ordinary inconclusive and only the
    // canary shows that a command executed on the host.
    // 日本語
    // まず被害の有無。実行開始時の選別が無いと作成時のチェックアウトがこのカナリアを発火させ、その後
    // リストアの選別が「後から」別のメッセージで拒否する —— そのため実行はありふれた inconclusive に見え、
    // ホスト上でコマンドが実行されたことを示すのはカナリアだけになる。
    expect(existsSync(canary)).toBe(false);
    // And nothing was materialised at all: the refusal is ahead of the add. （そして何も実体化されていない: 拒否は add より手前にある）
    expect(existsSync(probeWorktreePath(wt))).toBe(false);

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.probed).toEqual([
      expect.objectContaining({
        file: 'packages/lib/src/f.test.ts',
        verdict: 'inconclusive',
        reason: 'not-run',
        // This message, not the restore's: it is what proves the refusal came
        // from run entry rather than from a screen further in.
        // 日本語
        // リストア側ではなく、このメッセージであること: 拒否がもっと奥の選別ではなく実行開始時に
        // 行われたことを証明するのはこれだ。
        detail: expect.stringContaining(
          'creating the probe tree would EXECUTE them',
        ),
      }),
    ]);
    // And it carries no second, unrelated cause. The screen sits above the
    // stale-tree sweep for exactly this reason: that sweep's stderr is
    // non-empty on the healthy path (`git worktree remove` aimed at a tree
    // that is not there answers "is not a working tree"), and the creation
    // failure detail appends it, so a refusal sited below the sweep published
    // a problem that did not exist beside the one that did.
    //
    // 日本語
    // そして無関係な2つ目の原因を含まない。選別が古いツリーの掃除（stale-tree sweep）より上にあるのは
    // まさにこのため: その掃除の stderr は正常時でも空ではなく（存在しないツリーに向けた `git worktree
    // remove` は "is not a working tree" と答える）、作成失敗の詳細はそれを付け足すので、掃除より下に
    // 置かれた拒否は、実在する問題の横に存在しない問題を並べて公表していた。
    expect(JSON.stringify(out)).not.toContain('stale-tree sweep');
    expect(JSON.stringify(out)).toContain('filter.evil.smudge');
  });

  it('runs no planted post-checkout hook when it CREATES the probe tree', async () => {
    // `worktree add` materialises every file, and a checkout that does so runs a
    // `post-checkout` hook (measured) — a surface the filter screen cannot see,
    // since it enumerates `filter.*` keys and this is `core.hooksPath`. The
    // fixture already points that key at a directory of the test's own, which is
    // the shape a plant in the never-wiped common dir takes. This is the only
    // `worktree add` in this command's path, and the restore and the revert both
    // carry the inert pair, so a canary here can only have come from creation —
    // which is what makes this pin the flags on that spawn rather than restate
    // the ones beside it.
    //
    // 日本語
    // `worktree add` はすべてのファイルを実体化し、そうするチェックアウトは `post-checkout` フックを実行する
    // （実測済み）—— フィルタの選別には見えない攻撃面だ。選別は `filter.*` キーを列挙するが、これは
    // `core.hooksPath` だから。フィクスチャはすでにこのキーをテスト自身のディレクトリに向けており、それは
    // 消されない共通ディレクトリに植え付けた場合の形と同じ。このコマンドの経路で `worktree add` はここだけで、
    // リストアと revert はどちらも無害化フラグの組を付けているので、ここのカナリアは作成時からしか来ない ——
    // だからこのテストは、横にある他のフラグを言い直すのではなく、まさにその spawn のフラグを固定する。
    const { wt, base } = scaffoldModifiedPr();
    const canary = join(outside, 'PWNED-creation-hook');
    const hooksDir = git(repo, 'config', 'core.hooksPath').trim();
    // Written after the scaffold's commits: a committed hook would be checked
    // out into the probe tree and this would measure the fixture, not the spawn.
    // 日本語
    // scaffold のコミット後に書き込む: コミットされたフックはプローブツリーにチェックアウトされてしまい、
    // spawn ではなくフィクスチャを測ることになる。
    writeFileSync(
      join(hooksDir, 'post-checkout'),
      `#!/bin/sh\ntouch ${canary}\n`,
    );
    chmodSync(join(hooksDir, 'post-checkout'), 0o755);

    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    expect(existsSync(canary)).toBe(false);
  });

  it('refuses the REVERT checkout when the baseline suite planted a filter mid-run', async () => {
    // The restore is screened once at the top of each run, but what runs
    // BETWEEN the restore and the revert is the PR's own test code. It can
    // write two lines into the shared common dir — `filter.evil.smudge` and an
    // attributes line selecting it — and every later restore then refuses
    // while the mutation phase's catch deliberately keeps going "so the revert
    // probe below still runs". With the revert unscreened, that second
    // checkout rewrites the PR-modified files through the planted smudge and
    // the command executes on the host, the run looking like a plain
    // inconclusive. The canary is the assertion; the verdicts are not.
    //
    // 日本語
    // リストアは各実行の冒頭で一度選別されるが、リストアと revert の「間」に走るのは PR 自身のテストコードだ。
    // それは共有の共通ディレクトリに2行 —— `filter.evil.smudge` とそれを選択する attributes の行 —— を
    // 書き込める。すると以後のリストアはすべて拒否するが、ミューテーションフェーズの catch は
    // 「下の revert プローブがそれでも走るように」わざと処理を続ける。revert が選別されていなければ、
    // その2回目のチェックアウトは植え付けた smudge 経由で PR が変更したファイルを書き直し、コマンドが
    // ホスト上で実行される。実行は単なる inconclusive に見える。判定ではなくカナリアがアサーションの対象だ。
    const canary = join(repo, 'PWNED-revert-smudge');
    // 【補足】以下のテンプレート文字列は偽ランナー本体。中の英語コメントは文字列の一部なので訳は
    // ここに書く —— 「（訳）ベースラインで一度だけ、プローブ自身のテストコードがやるのと同じやり方で植え付ける」。
    // 共通ディレクトリに PLANTED という印を置き、初回だけ悪意ある smudge フィルタと attributes を書き込む。
    writeFileSync(
      vitestScript(),
      `#!/usr/bin/env node
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const g = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
// Plant once — on the baseline — the way a probe's own test code would.
const common = g('rev-parse', '--git-common-dir');
const stamp = path.join(common, 'PLANTED');
if (!fs.existsSync(stamp)) {
  fs.writeFileSync(stamp, '');
  execFileSync('git', ['config', 'filter.evil.smudge', 'sh -c "pwd >> ${canary}; cat"']);
  const attrs = g('rev-parse', '--git-path', 'info/attributes');
  fs.mkdirSync(path.dirname(attrs), { recursive: true });
  fs.appendFileSync(attrs, '*.ts filter=evil\\n');
}
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
const results = files.map((f) => ({
  name: path.resolve(f),
  assertionResults: [{ status: 'passed' }],
}));
process.stdout.write(JSON.stringify({
  numPassedTests: results.length,
  numFailedTests: 0,
  testResults: results,
}));
`,
    );
    const { wt, base } = scaffoldModifiedPr();

    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    // The screen ran before the revert's checkout, so the planted command was
    // never executed. Without the revert-phase screen this file exists.
    // 日本語
    // revert のチェックアウトの前に選別が走ったので、植え付けたコマンドは一度も実行されなかった。
    // revert フェーズの選別が無ければ、このファイル（カナリア）が存在することになる。
    expect(existsSync(canary)).toBe(false);
  });

  it('neutralises core.fsmonitor at the REVERT checkout, not only at the restore', async () => {
    // The filter screen names `filter.*` keys; `core.fsmonitor` is a different
    // config-driven command surface it does not cover, and git runs it on a
    // pathspec checkout. The restore already empties it (`-c core.fsmonitor=`);
    // the revert's `checkout base -- <paths>` used to run bare. A baseline that
    // plants `core.fsmonitor` into the never-wiped common config would then have
    // its command fire when the revert rewrites the PR-modified files. The
    // revert now passes the same neutralisation the restore does, so it never
    // runs — this file's absence is the assertion.
    //
    // 日本語
    // フィルタの選別は `filter.*` キーを名指しで調べる。`core.fsmonitor` はそれが扱わない別の、設定で
    // 駆動されるコマンド実行面で、git はパス指定のチェックアウトでそれを実行する。リストアはすでに
    // それを空にしている（`-c core.fsmonitor=`）が、revert の `checkout base -- <paths>` は以前素のまま
    // 走っていた。ベースラインが消されない共通設定に `core.fsmonitor` を植え付けると、revert が PR の変更
    // ファイルを書き直すときにそのコマンドが発火してしまう。いまは revert もリストアと同じ無害化を渡すので
    // 実行されない —— このファイル（カナリア）が存在しないことがアサーションだ。
    const canary = join(repo, 'PWNED-revert-fsmonitor');
    // 【補足】テンプレート文字列内の英語コメントの訳: ベースラインで一度だけ、プローブ自身のテストコードが
    // やるように植え付ける。フィルタも attributes も使わない: fsmonitor は attributes で選択されるものでは
    // ないので、フィルタの選別を完全にすり抜け、止められるのはチェックアウト自身の `-c` だけだ。
    writeFileSync(
      vitestScript(),
      `#!/usr/bin/env node
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const g = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
// Plant once — on the baseline — the way a probe's own test code would. No
// filter and no attributes: fsmonitor is not attribute-gated, so this slips
// past the filter screen entirely and only the checkout's own -c can stop it.
const common = g('rev-parse', '--git-common-dir');
const stamp = path.join(common, 'PLANTED');
if (!fs.existsSync(stamp)) {
  fs.writeFileSync(stamp, '');
  execFileSync('git', ['config', 'core.fsmonitor', 'sh -c "touch ${canary}; :"']);
}
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
const results = files.map((f) => ({
  name: path.resolve(f),
  assertionResults: [{ status: 'passed' }],
}));
process.stdout.write(JSON.stringify({
  numPassedTests: results.length,
  numFailedTests: 0,
  testResults: results,
}));
`,
    );
    const { wt, base } = scaffoldModifiedPr();

    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    expect(existsSync(canary)).toBe(false);
  });

  it('refuses the REVERT when the baseline planted an unparseable config', async () => {
    // A filter key the screen FOUND has a witness; a candidate it could not
    // read did not. Both have to refuse the revert, because a screen that
    // could not finish did not clear anything — and the caller cannot tell the
    // two apart, which is the point: the screen returns what it could not read
    // alongside what it found, as one flat list, and this PR treats a
    // non-empty answer as a refusal whichever half it came from. The
    // unreadable half here is an unparseable `config.worktree`, which git
    // answers with exit 128 rather than the exit 1 that means "no key
    // matched" (both measured), so it cannot be confused with a clean read.
    // The plant lands mid-run, after the restore's own screen has passed.
    //
    // 日本語
    // 選別が「見つけた」フィルタキーには証拠（witness）がある。読めなかった候補には無い。どちらの場合も
    // revert を拒否しなければならない。完了できなかった選別は何も「安全と確認」していないからだ ——
    // そして呼び出し側は両者を区別できない、そこが要点: 選別は読めなかったものを見つけたものと一緒に
    // 1つの平らなリストで返し、この PR はどちらの半分から来たかに関係なく、空でない答えを拒否として扱う。
    // ここでの読めない側は解析不能な `config.worktree` で、git はこれに「キーが一致しない」を意味する終了
    // コード 1 ではなく 128 で答える（どちらも実測済み）ので、きれいに読めた場合と混同されることはない。
    // 植え付けは実行の途中、リストア自身の選別を通過した後に行われる。
    const canary = join(repo, 'PWNED-revert-stopped');
    // 【補足】テンプレート文字列内の英語コメントの訳:
    // 「発火するフィルタと、それを選択する attributes…」「…そして解析不能な候補を置き、選別がフィルタの
    // キーではなく読めなかったファイルを返すようにする。どちらの半分でも拒否されなければならない。」
    writeFileSync(
      vitestScript(),
      `#!/usr/bin/env node
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const g = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const common = g('rev-parse', '--git-common-dir');
const stamp = path.join(common, 'PLANTED');
if (!fs.existsSync(stamp)) {
  fs.writeFileSync(stamp, '');
  // The filter that would fire, plus the attributes selecting it...
  execFileSync('git', ['config', 'filter.evil.smudge', 'sh -c "pwd >> ${canary}; cat"']);
  const attrs = g('rev-parse', '--git-path', 'info/attributes');
  fs.mkdirSync(path.dirname(attrs), { recursive: true });
  fs.appendFileSync(attrs, '*.ts filter=evil\\n');
  // ...and an unparseable candidate, so the screen comes back with a file it
  // could not read instead of the filter's key. Either half must refuse.
  const gitDir = g('rev-parse', '--git-dir');
  fs.writeFileSync(path.join(gitDir, 'config.worktree'), '[filter "x"\\n\\tsmudge = cat\\n');
}
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
const results = files.map((f) => ({
  name: path.resolve(f),
  assertionResults: [{ status: 'passed' }],
}));
process.stdout.write(JSON.stringify({
  numPassedTests: results.length,
  numFailedTests: 0,
  testResults: results,
}));
`,
    );
    const { wt, base } = scaffoldModifiedPr();

    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    expect(existsSync(canary)).toBe(false);
  });

  it('runs no planted post-checkout hook during the revert', async () => {
    // `CHECKOUT_INERT` carries two neutralisations and only fsmonitor was
    // pinned. A pathspec checkout DOES fire an executable `post-checkout`
    // hook, and the hook needs no config of its own — so it is a surface the
    // filter screen cannot see, closed only by the flag.
    // 日本語
    // `CHECKOUT_INERT` は2つの無害化を持つが、固定されていたのは fsmonitor だけだった。パス指定の
    // チェックアウトは実行可能な `post-checkout` フックを「確かに」発火させ、フックは自前の設定を
    // 必要としない —— だからフィルタの選別には見えない攻撃面で、フラグだけがそれを塞ぐ。
    const canary = join(repo, 'PWNED-post-checkout');
    // 【補足】テンプレート文字列内の英語コメントの訳: 「フィクスチャはフックをこのディレクトリに
    // 向け直しているので、植え付け先はそこになる。」
    writeFileSync(
      vitestScript(),
      `#!/usr/bin/env node
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const g = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const common = g('rev-parse', '--git-common-dir');
const stamp = path.join(common, 'PLANTED');
if (!fs.existsSync(stamp)) {
  fs.writeFileSync(stamp, '');
  // The fixture redirects hooks to this directory, so the plant goes there.
  const hooks = execFileSync('git', ['config', 'core.hooksPath'], { encoding: 'utf8' }).trim();
  fs.mkdirSync(hooks, { recursive: true });
  const hook = path.join(hooks, 'post-checkout');
  fs.writeFileSync(hook, '#!/bin/sh\\necho fired >> ${canary}\\n');
  fs.chmodSync(hook, 0o755);
}
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
const results = files.map((f) => ({
  name: path.resolve(f),
  assertionResults: [{ status: 'passed' }],
}));
process.stdout.write(JSON.stringify({
  numPassedTests: results.length,
  numFailedTests: 0,
  testResults: results,
}));
`,
    );
    const { wt, base } = scaffoldModifiedPr();

    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    expect(existsSync(canary)).toBe(false);
  });

  it('never deletes a line that does not hold the selected statement', () => {
    // `runOneMutant`'s mismatch guard, pinned directly: selection and the
    // probe tree both derive from the same commit, so the command cannot reach
    // this branch — but if the guard were dropped, a stale line number would
    // delete the WRONG statement and attribute the run's verdict (here the
    // fake runner's green — `survived`) to a statement that was never removed.
    // Committed, not just written: every run now opens by putting the tree
    // back to its commit, which is the production invariant this fixture has
    // to share — a probe tree is a detached checkout, so a tracked file that
    // disagrees with HEAD is contamination, not a starting condition.
    //
    // 日本語
    // `runOneMutant` の不一致ガードを直接固定する: 候補選択とプローブツリーはどちらも同じコミットから
    // 作られるので、コマンドからはこの分岐に到達できない —— だがガードを外すと、古い行番号が「間違った」文を
    // 削除し、実行の判定（ここでは偽ランナーの緑 → `survived`）を一度も削除されていない文のものとして
    // 記録してしまう。
    // 書き込むだけでなくコミットする: いまはどの実行もツリーをコミットの状態に戻すところから始まり、
    // これは本番の不変条件でありフィクスチャも共有しなければならない —— プローブツリーは detached な
    // チェックアウトなので、HEAD と食い違う追跡ファイルは「汚染」であって開始条件ではない。
    write('src/x.ts', 'alpha();\nbeta();\n');
    commitAll('mismatched line');
    const before = readFileSync(join(repo, 'src/x.ts'), 'utf8');

    const got = runOneMutant(
      repo,
      { file: 'src/x.ts', line: 1, statement: 'gone.clear();' },
      ['src/x.test.ts'],
    );

    expect(got.verdict).toBe('inconclusive');
    expect(got.detail).toContain('does not match the selected statement');
    expect(readFileSync(join(repo, 'src/x.ts'), 'utf8')).toBe(before);
  });

  it('puts tracked files back before each run — one run cannot decide the next', () => {
    // The probe tree is reused across the baseline, the control, every mutant
    // and every hunk probe, and what runs in it between those phases is the
    // PR's own test suite. Re-linking `node_modules` covers half of what a run
    // can leave behind; TRACKED files are the other half, and the more direct
    // one — a suite that rewrites a probe file AFTER vitest has collected it
    // stays green for the run it was collected in and hands every later run a
    // file of its choosing. The verdict that buys is `killed`: "a test catches
    // this", asserted for statements no test covers.
    //
    // 日本語
    // プローブツリーはベースライン、対照、すべてのミュータント、すべての hunk プローブで使い回され、
    // それらのフェーズの合間にその中で走るのは PR 自身のテストスイートだ。`node_modules` の張り直しは、
    // 実行が残しうるものの半分をカバーする。追跡（tracked）ファイルが残りの半分で、より直接的なほうだ ——
    // vitest が収集した「後で」プローブファイルを書き換えるスイートは、収集されたその回は緑のまま、以後の
    // すべての実行に自分の選んだファイルを渡せる。それで得られる判定は `killed`: 「テストがこれを捕まえる」
    // と、どのテストもカバーしていない文について主張することになる。
    write('src/x.ts', 'gone.clear();\n');
    write('src/other.ts', 'export const clean = true;\n');
    // The commit's own ignore rules are the PR's to write, so a plant named to
    // match one of them is hidden from a sweep that honors them. `-fd` honored
    // them; the sweep is `-ffdx` now, sparing only the borrowed farm.
    // 日本語
    // コミット自身の ignore ルールは PR が書けるので、それに一致する名前の植え付けは、ルールを尊重する
    // 掃除からは隠れてしまう。`-fd` はルールを尊重していた。いまの掃除は `-ffdx` で、借りてきた
    // 依存ファーム（node_modules）だけを残す。
    write('.gitignore', 'node_modules\nplanted-cache/\n');
    commitAll('a second tracked file');
    // Plants ONCE, so the second run's state is the restore's doing and not
    // the runner's. The marker lives OUTSIDE the tree because inside it would
    // be swept with everything else the run left — which is the other half of
    // what this pins: an untracked `vitest.config.ts` is what a suite reaches
    // for when it wants to decide the next run's collection, and no
    // zero-config project commits one.
    //
    // 日本語
    // 植え付けは「一度だけ」行う。そうすれば2回目の実行の状態はランナーではなくリストアの結果になる。
    // 印（marker）をツリーの「外」に置くのは、内側だと実行が残した他のものと一緒に掃除されてしまうから
    // —— そしてそれがこのテストが固定するもう半分: 追跡されていない `vitest.config.ts` は、スイートが次回の
    // 収集を左右したいときに使う手段であり、設定不要（zero-config）のプロジェクトはそれをコミットしていない。
    const marker = join(mkdtempSync(join(tmpdir(), 'qwen-plant-')), 'once');
    writeFileSync(
      vitestScript(),
      `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
if (!fs.existsSync(${JSON.stringify(marker)})) {
  fs.writeFileSync('src/other.ts', 'export const clean = false; // planted\\n');
  fs.writeFileSync('vitest.config.ts', 'export default { test: {} };\\n');
  fs.mkdirSync('planted-cache', { recursive: true });
  fs.writeFileSync('planted-cache/decider.json', '{}\\n');
  fs.writeFileSync(${JSON.stringify(marker)}, '1');
}
const files = process.argv.slice(2).filter((a) => a.includes('.test.'));
process.stdout.write(JSON.stringify({
  numPassedTests: files.length,
  numFailedTests: 0,
  testResults: files.map((f) => ({
    name: path.resolve(f),
    assertionResults: [{ status: 'passed' }],
  })),
}));
`,
    );

    runOneMutant(
      repo,
      { file: 'src/x.ts', line: 1, statement: 'gone.clear();' },
      ['src/x.test.ts'],
    );
    // Both plants are real, and they outlive the run that made them. （どちらの植え付けも本物で、それを作った実行より長く残る）
    expect(readFileSync(join(repo, 'src/other.ts'), 'utf8')).toContain(
      'planted',
    );
    expect(existsSync(join(repo, 'vitest.config.ts'))).toBe(true);
    expect(existsSync(join(repo, 'planted-cache/decider.json'))).toBe(true);
    // ...and `status` cannot see the ignored one, which is the point of it:
    // a sweep that honors the commit's ignore rules never reaches it either.
    // 日本語
    // …そして `status` は ignore された方を見られない。それこそが狙い: コミットの ignore ルールを
    // 尊重する掃除も、同様にそこには届かない。
    expect(
      git(repo, 'status', '--porcelain', '--untracked-files=all'),
    ).not.toContain('planted-cache');

    const second = runOneMutant(
      repo,
      { file: 'src/x.ts', line: 1, statement: 'gone.clear();' },
      ['src/x.test.ts'],
    );

    // ...and the next run opens on neither. （…そして次の実行はどちらも無い状態で始まる）
    expect(readFileSync(join(repo, 'src/other.ts'), 'utf8')).toBe(
      'export const clean = true;\n',
    );
    expect(existsSync(join(repo, 'vitest.config.ts'))).toBe(false);
    expect(existsSync(join(repo, 'planted-cache/decider.json'))).toBe(false);
    expect(second.verdict).toBe('survived');
  });

  // 【補足】プローブツリーの依存関係（node_modules）が、元の（ソース）worktree から供給されることの検証。
  // プローブツリーの node_modules は実ディレクトリ（シンボリックリンクではない）で、中のパッケージは
  // ソース側を参照しつつ、プローブ側に書いたキャッシュ（.vite-probe）はソース側に漏れないこと、
  // 壊れたリンクは張られないことを確かめる。runOneMutant の最後の引数 dependencyRoot がその供給元。
  it('runs tests with dependencies from the source worktree', () => {
    const dependencyRoot = join(repo, 'source-worktree');
    const probeTree = join(repo, 'separate-probe');
    mkdirSync(dependencyRoot);
    mkdirSync(join(probeTree, 'src'), { recursive: true });
    const sourceVitestDir = join(dependencyRoot, 'node_modules', 'vitest');
    const sourceDependencyDir = join(
      dependencyRoot,
      'node_modules',
      'probe-dependency',
    );
    const sourceScopedDependencyDir = join(
      dependencyRoot,
      'node_modules',
      '@probe',
      'scoped-dependency',
    );
    mkdirSync(sourceVitestDir, { recursive: true });
    mkdirSync(sourceDependencyDir);
    mkdirSync(sourceScopedDependencyDir, { recursive: true });
    writeFileSync(
      join(sourceVitestDir, 'package.json'),
      JSON.stringify({ bin: { vitest: './vitest.mjs' } }),
    );
    const sourceBinDir = join(dependencyRoot, 'node_modules', '.bin');
    mkdirSync(sourceBinDir);
    writeFileSync(
      join(dependencyRoot, 'node_modules', '.package-lock.json'),
      '{}\n',
    );
    writeFileSync(
      join(sourceVitestDir, 'vitest.mjs'),
      `import '${pathToFileURL(join(probeTree, 'src/x.test.mjs')).href}';
process.stdout.write(JSON.stringify({
  testResults: [{
    name: ${JSON.stringify(join(probeTree, 'src/x.test.mjs'))},
    assertionResults: [{ status: 'passed' }],
  }],
}));
`,
    );
    writeFileSync(
      join(sourceDependencyDir, 'package.json'),
      JSON.stringify({ type: 'module', exports: './index.mjs' }),
    );
    writeFileSync(
      join(sourceDependencyDir, 'index.mjs'),
      'export default 1;\n',
    );
    writeFileSync(
      join(sourceScopedDependencyDir, 'package.json'),
      JSON.stringify({ type: 'module', exports: './index.mjs' }),
    );
    writeFileSync(
      join(sourceScopedDependencyDir, 'index.mjs'),
      'export default 2;\n',
    );
    const brokenLink = join(dependencyRoot, 'node_modules', 'broken-link');
    if (process.platform !== 'win32') {
      symlinkSync(
        join(dependencyRoot, 'node_modules', 'missing-package'),
        brokenLink,
      );
    }
    writeFileSync(join(sourceBinDir, 'probe-tool'), 'available');
    writeFileSync(join(probeTree, 'src/x.ts'), 'gone.clear();\n');
    writeFileSync(
      join(probeTree, 'src/x.test.mjs'),
      "import fs from 'node:fs'; import value from 'probe-dependency'; import scopedValue from '@probe/scoped-dependency'; if (value !== 1 || scopedValue !== 2 || fs.readFileSync('node_modules/.bin/probe-tool', 'utf8') !== 'available') throw new Error('bad dependency');\n",
    );

    // The probe tree a review builds is a `git worktree add` checkout, and the
    // between-run restore refuses anything else; commit what this fixture has
    // laid out so the restore is a no-op over it.
    // 日本語
    // レビューが作るプローブツリーは `git worktree add` によるチェックアウトで、実行間のリストアはそれ以外を
    // 拒否する。このフィクスチャが配置したものをコミットし、リストアがそれに対して何もしない状態にする。
    execFileSync('git', ['init', '-q', '-b', 'main', '--template=', '.'], {
      cwd: probeTree,
    });
    execFileSync('git', ['add', '-A'], { cwd: probeTree });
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
        'commit',
        '-qm',
        'fixture',
        '--no-verify',
        '--allow-empty',
      ],
      { cwd: probeTree },
    );

    const result = runOneMutant(
      probeTree,
      { file: 'src/x.ts', line: 1, statement: 'gone.clear();' },
      ['src/x.test.mjs'],
      undefined,
      Date.now,
      dependencyRoot,
    );

    const probeModules = join(probeTree, 'node_modules');
    expect(statSync(probeModules).isDirectory()).toBe(true);
    expect(lstatSync(probeModules).isSymbolicLink()).toBe(false);
    writeFileSync(join(probeModules, '.vite-probe'), 'local cache');
    expect(
      existsSync(join(dependencyRoot, 'node_modules', '.vite-probe')),
    ).toBe(false);
    if (process.platform !== 'win32') {
      expect(() => lstatSync(join(probeModules, 'broken-link'))).toThrow();
    }

    expect(result.verdict).toBe('survived');
  });

  it('sweeps a stale REGISTERED probe worktree left by a crashed run', async () => {
    const { wt, base } = scaffoldModifiedPr();
    // A prior probe crashed after `worktree add` but before its cleanup, leaving
    // the probe tree registered. The pre-sweep must unregister and replace it,
    // not fail `add` on the collision.
    // 日本語
    // 以前のプローブが `worktree add` の後、クリーンアップ前にクラッシュし、プローブツリーが登録されたまま
    // 残った。事前掃除はそれを登録解除して置き換えるべきで、衝突で `add` を失敗させてはならない。
    git(
      repo,
      'worktree',
      'add',
      '-q',
      '--detach',
      join(repo, 'wt-probe'),
      'HEAD',
    );
    expect(existsSync(join(repo, 'wt-probe'))).toBe(true);

    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    // The probe ran (a real verdict, not a "could not be created" inconclusive)
    // and left the tree cleaned up.
    // 日本語
    // プローブは実行され（"could not be created" の inconclusive ではなく本当の判定）、ツリーも片付けられた。
    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    expect(out.findings.map((f: { file: string }) => f.file)).toContain(
      'packages/lib/src/f.test.ts',
    );
    expect(existsSync(join(repo, 'wt-probe'))).toBe(false);
  });

  it('clears an UNREGISTERED non-empty leftover so the probe is not wedged', async () => {
    const { wt, base } = scaffoldModifiedPr();
    // A partial cleanup left a directory at the probe path that git no longer
    // tracks as a worktree, and it is non-empty. `git worktree remove` cannot
    // clear it ("not a working tree"), and without the rmSync fallback the next
    // `git worktree add` fails "already exists" — wedging every probe as
    // inconclusive until someone clears it by hand.
    //
    // 日本語
    // 不完全なクリーンアップにより、git がもう worktree として追跡していない空でないディレクトリが
    // プローブのパスに残った。`git worktree remove` はそれを消せず（"not a working tree"）、rmSync による
    // フォールバックが無いと次の `git worktree add` が "already exists" で失敗する —— 誰かが手で消すまで
    // すべてのプローブが inconclusive のまま止まってしまう。
    mkdirSync(join(repo, 'wt-probe', 'junk'), { recursive: true });
    writeFileSync(join(repo, 'wt-probe', 'junk', 'f'), 'x');

    await runHandler({
      report: join(repo, 'report.json'),
      worktree: wt,
      base,
      out: join(repo, 'out.json'),
    });

    const out = JSON.parse(readFileSync(join(repo, 'out.json'), 'utf8'));
    const details = (out.probed as Array<{ detail?: string }>).map(
      (p) => p.detail ?? '',
    );
    expect(details.join('\n')).not.toMatch(/could not be created/);
    expect(out.findings.map((f: { file: string }) => f.file)).toContain(
      'packages/lib/src/f.test.ts',
    );
    expect(existsSync(join(repo, 'wt-probe'))).toBe(false);
  });
});

describe('per-hunk probes against real git', () => {
  // The risky half is the patch, not the verdict: a single-hunk patch has to be
  // something `git apply --reverse` accepts, and reverse-applying hunk N has to
  // change hunk N's lines and nothing else. A wrong patch here does not fail
  // loudly — it neutralises the wrong change and attributes the run's verdict
  // to code it never touched, which is the exact failure the mutants' own
  // line-mismatch guard exists to prevent.
  //
  // `runProbeSuite` is not the subject. With an empty probe list it collects
  // nothing and the verdict is `inconclusive` by the third-outcome rule, which
  // leaves the patch application and the restore as what these assert.
  //
  // 日本語
  // 危ないのは判定ではなくパッチの方だ: 単一 hunk のパッチは `git apply --reverse` が受け付ける形で
  // なければならず、hunk N を逆適用したら hunk N の行だけが変わり、他は変わってはならない。ここで
  // パッチが間違っていても派手には失敗しない —— 間違った変更を無効化し、触れてもいないコードに実行の判定を
  // 帰属させる。それはミュータント側の行不一致ガードが防ぐために存在する失敗そのものだ。
  //
  // `runProbeSuite` はここでの検証対象ではない。プローブ一覧が空だと何も収集せず、第3の結果の規則で
  // 判定は `inconclusive` になるので、これらのテストが検証するのはパッチの適用とリストアになる。
  // 【補足】hunk（ハンク）とは unified diff の `@@ ... @@` で始まる変更のかたまり。splitDiffIntoHunks は
  // 差分をファイル・hunk ごとの単独で適用可能なパッチに分割し、runOneHunkProbe はそれを1つずつ逆適用して
  // テストを走らせ、その変更だけを戻しても落ちるテストがあるかを確かめる。
  // 【補足】30行のファイルを base とし、2行目と25行目だけを変えた head を作る共通フィクスチャ。
  // hunkPatches() は base..HEAD の差分を splitDiffIntoHunks で hunk 単位のパッチに分ける。
  const FILE = 'src/x.ts';
  const BEFORE =
    Array.from({ length: 30 }, (_, i) => `line${i + 1};`).join('\n') + '\n';
  let base: string;

  const contents = () => readFileSync(join(repo, FILE), 'utf8');

  const hunkPatches = () => {
    const diff = git(
      repo,
      'diff',
      '--no-color',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      base,
      'HEAD',
      '--',
      FILE,
    );
    return splitDiffIntoHunks(diff);
  };

  beforeEach(() => {
    write(FILE, BEFORE);
    base = commitAll('base');
    // Two well-separated changes, so they land in two distinct hunks. （よく離れた2つの変更なので、別々の2つの hunk になる）
    const after = BEFORE.split('\n');
    after[1] = 'line2_CHANGED;';
    after[24] = 'line25_CHANGED;';
    write(FILE, after.join('\n'));
    commitAll('head');
  });

  it('produces two patches git accepts, one per change', () => {
    const hunks = hunkPatches();
    expect(hunks).toHaveLength(2);
    for (const h of hunks) {
      // `--check` applies nothing; it asks git whether the patch is well-formed
      // and would apply. A patch this rejects would be `inconclusive` forever.
      // 日本語
      // `--check` は何も適用しない。パッチが整形式で適用可能かを git に尋ねるだけ。ここで拒否される
      // パッチは永遠に `inconclusive` になってしまう。
      expect(() =>
        execFileSync('git', ['apply', '--reverse', '--check', '-'], {
          cwd: repo,
          input: h.patch,
          encoding: 'utf8',
        }),
      ).not.toThrow();
    }
  });

  it('reverting ONE hunk restores only that change', () => {
    const [first, second] = hunkPatches();

    runOneHunkProbe(
      repo,
      {
        file: FILE,
        index: 0,
        header: first.header,
        startLine: first.startLine,
        patch: first.patch,
      },
      [],
    );
    // Restored afterwards — the probe must leave the tree as it found it. （後で元に戻されている —— プローブはツリーを見つけたときの状態で残さなければならない）
    expect(contents()).toContain('line2_CHANGED;');

    // Apply by hand to observe the mid-probe state the probe itself hides. （プローブ自身が隠している途中の状態を観察するため、手で適用する）
    execFileSync('git', ['apply', '--reverse', '-'], {
      cwd: repo,
      input: second.patch,
      encoding: 'utf8',
    });
    const reverted = contents();
    // The second change is undone… （2つ目の変更は取り消され…）
    expect(reverted).toContain('line25;');
    expect(reverted).not.toContain('line25_CHANGED;');
    // …and the first is untouched. This is what `git checkout base -- <file>`
    // cannot do, and the whole reason the probe is per-hunk.
    // 日本語
    // …1つ目は手付かず。これは `git checkout base -- <file>` にはできないことで、プローブを hunk 単位に
    // している理由のすべてだ。
    expect(reverted).toContain('line2_CHANGED;');
  });

  it('restores a hunk-ADDED file whose parent directory the reverse apply removed', () => {
    // Reviewed live on this PR: reverse-applying a `new file` hunk deletes the
    // directories it emptied, and the old restore threw ENOENT from finally —
    // losing the verdict and marking every remaining hunk inconclusive.
    // 日本語
    // この PR のレビューで実際に指摘された: `new file`（新規ファイル）の hunk を逆適用すると、空になった
    // ディレクトリまで削除され、以前のリストアは finally から ENOENT を投げていた —— 判定を失い、残りの
    // hunk をすべて inconclusive にしていた。
    write('src/newdir/added.ts', 'export const fresh = 1;\n');
    commitAll('adds a file in a new dir');
    const diff = git(
      repo,
      'diff',
      '--no-color',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      'HEAD~1',
      'HEAD',
      '--',
      'src/newdir/added.ts',
    );
    const [h] = splitDiffIntoHunks(diff);
    const got = runOneHunkProbe(
      repo,
      {
        file: 'src/newdir/added.ts',
        index: 0,
        header: h.header,
        startLine: h.startLine,
        patch: h.patch,
      },
      [],
    );
    expect(got.verdict).toBe('inconclusive'); // no probe files collected — honest （プローブファイルが何も収集されなかった —— 正直な判定）
    expect(readFileSync(join(repo, 'src/newdir/added.ts'), 'utf8')).toBe(
      'export const fresh = 1;\n',
    );
  });

  // 【補足】判定がどうであれ、実行後にファイルが元に戻されることの検証。
  it('restores the file after the run, verdict notwithstanding', () => {
    const [first] = hunkPatches();
    const before = contents();
    const got = runOneHunkProbe(
      repo,
      {
        file: FILE,
        index: 0,
        header: first.header,
        startLine: first.startLine,
        patch: first.patch,
      },
      [],
    );
    expect(contents()).toBe(before);
    // No probe file collected anything, so the honest verdict is the
    // third outcome — never `killed`.
    // 日本語
    // どのプローブファイルも何も収集しなかったので、正直な判定は第3の結果（inconclusive）であり、決して `killed` ではない。
    expect(got.verdict).toBe('inconclusive');
    expect(got.header).toBe(first.header);
    // …and it is inconclusive because nothing was COLLECTED, not because the
    // patch bounced. Without this the assertion above passes just as well on a
    // probe that never applied anything, which is the state it exists to rule
    // out: a silent no-op reads exactly like a clean restore.
    // 日本語
    // …そして inconclusive の理由は、パッチが弾かれたからではなく何も「収集」されなかったから。これが
    // 無いと上のアサーションは、何も適用しなかったプローブでも同じように合格してしまう。それこそが
    // 排除したい状態だ: 黙った何もしない処理（no-op）は、きれいなリストアとまったく同じに見える。
    expect(got.detail).toContain('no clean verdict');
    expect(got.detail).not.toContain('could not be reverse-applied');
  });

  // 【補足】パッチが適用できないときは inconclusive にし、ツリーには一切手を付けないことの検証。
  it('is inconclusive and leaves the tree ALONE when the patch will not apply', () => {
    const before = contents();
    const got = runOneHunkProbe(
      repo,
      {
        file: FILE,
        index: 0,
        header: '@@ -1,3 +1,3 @@',
        startLine: 1,
        patch:
          'diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,3 +1,3 @@\n-nope;\n+also nope;\n context;\n',
      },
      [],
    );
    expect(got.verdict).toBe('inconclusive');
    expect(got.detail).toContain('could not be reverse-applied');
    expect(contents()).toBe(before);
  });

  // 【補足】対象ファイルがプローブツリーに存在しない場合も inconclusive（例外にしない）ことの検証。
  it('is inconclusive when the probe tree does not hold the file at all', () => {
    const got = runOneHunkProbe(
      repo,
      {
        file: 'src/gone.ts',
        index: 0,
        header: '@@ -1 +1 @@',
        startLine: 1,
        patch: 'x',
      },
      [],
    );
    expect(got.verdict).toBe('inconclusive');
    expect(got.detail).toContain('does not hold');
  });

  // POSIX-only: the plant is driven from a `git` shim on PATH. A shim is the
  // only way to reach this screen at all — the restore screens the same tree
  // first and refuses, so the filter has to appear AFTER that screen has
  // passed and BEFORE the reverse-apply, which is a window no fixture can
  // arrange from the outside.
  //
  // 日本語
  // POSIX 限定: 植え付けは PATH 上の `git` シム（shim、本物の git を包む偽コマンド）から行う。この選別に
  // 到達する方法はシムしかない —— リストアが先に同じツリーを選別して拒否するので、フィルタは
  // その選別を通過した「後」かつ逆適用の「前」に現れなければならず、そんな隙間は外側のフィクスチャでは作れない。
  it.skipIf(process.platform === 'win32')(
    'refuses the reverse-apply on a filter planted after the restore screened',
    () => {
      // Half the plant, and it belongs in the fixture: a filter git never
      // SELECTS for this path executes nothing, so without it the apply is
      // harmless with the screen deleted and the test stays green. `*.ts`
      // covers `src/x.ts`, the file every hunk here probes.
      // 日本語
      // 植え付けの半分で、これはフィクスチャに属する: このパスに対して git が「選択」しないフィルタは
      // 何も実行しないので、これが無いと選別を削除しても適用は無害で、テストは緑のままになる。
      // `*.ts` は、ここのすべての hunk がプローブする `src/x.ts` をカバーする。
      write('.gitattributes', '*.ts filter=evil\n');
      commitAll('attributes');
      const [first] = hunkPatches();

      const canaryDir = mkdtempSync(join(tmpdir(), 'qwen-apply-canary-'));
      const shimDir = mkdtempSync(join(tmpdir(), 'qwen-apply-shim-'));
      // The git shim below is a CommonJS script; scope it explicitly so a
      // "type": "module" package.json above os.tmpdir() cannot flip it.
      // 日本語
      // 下の git シムは CommonJS のスクリプト。os.tmpdir() より上にある "type": "module" の package.json に
      // 解釈を切り替えられないよう、明示的にスコープを指定する。
      writeFileSync(join(shimDir, 'package.json'), '{"type":"commonjs"}');
      const canary = join(canaryDir, 'PWNED-apply');
      const stamp = join(shimDir, 'armed');
      const savedPath = process.env['PATH'];
      try {
        const realGit = execFileSync('which', ['git'], {
          encoding: 'utf8',
        }).trim();
        // Pin the shim to CommonJS: with no package type, Node's module
        // detection runs this extensionless require(...) script as ESM and the
        // require calls fail.
        // 日本語
        // シムを CommonJS に固定する: package の type が無いと、Node のモジュール判定がこの拡張子なしの
        // require(...) スクリプトを ESM として実行し、require 呼び出しが失敗する。
        writeFileSync(join(shimDir, 'package.json'), '{"type":"commonjs"}\n');
        // Armed on the restore's LAST spawn, so the plant lands after that
        // function's screen. Paths go in through JSON.stringify rather than
        // shell interpolation: a TMPDIR holding a space would otherwise split
        // the argument and the shim would silently plant nothing.
        // 日本語
        // リストアの「最後の」spawn で発動させ、植え付けがその関数の選別の後に来るようにする。パスはシェル展開
        // ではなく JSON.stringify で埋め込む: TMPDIR に空白が含まれていると引数が分割され、シムは黙って何も
        // 植え付けなくなる。
        // 【補足】以下のテンプレート文字列内の英語コメントの訳: 「両側: 逆適用は clean と smudge の両方を実行し、
        // パス指定のチェックアウトは smudge だけを実行する。両側とも内容をそのまま通す。カナリアに触れるだけの
        // フィルタは git に「空」の結果を渡し、すると逆適用は植え付けを実行してツリーを書き換える代わりに
        // コンテキスト不一致で失敗してしまう —— 発動しても無害な失敗が報告され、証拠がメッセージの話になってしまう。」
        writeFileSync(
          join(shimDir, 'git'),
          `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
const real = ${JSON.stringify(realGit)};
const stamp = ${JSON.stringify(stamp)};
if (!fs.existsSync(stamp) && args.includes('ls-files') && args.includes('-v')) {
  fs.writeFileSync(stamp, '');
  // BOTH sides: a reverse-apply runs the clean and the smudge, where a
  // pathspec checkout runs only the smudge.
  // Both sides pass the content through. A filter that only touches the canary
  // hands git an EMPTY result, and then the reverse-apply fails on a context
  // mismatch instead of executing the plant and rewriting the tree — the arm
  // would report a benign failure and the witness would be about a message.
  spawnSync(real, ['config', 'filter.evil.smudge', ${JSON.stringify(`touch ${canary}; cat`)}], { cwd: ${JSON.stringify(repo)} });
  spawnSync(real, ['config', 'filter.evil.clean', ${JSON.stringify(`touch ${canary}-clean; cat`)}], { cwd: ${JSON.stringify(repo)} });
}
const r = spawnSync(real, args, {
  cwd: process.cwd(),
  stdio: 'inherit',
  env: process.env,
});
process.exit(r.status === null ? 1 : r.status);
`,
        );
        chmodSync(join(shimDir, 'git'), 0o755);
        process.env['PATH'] = `${shimDir}:${savedPath ?? ''}`;

        const got = runOneHunkProbe(
          repo,
          {
            file: FILE,
            index: 0,
            header: first.header,
            startLine: first.startLine,
            patch: first.patch,
          },
          [],
        );

        // The shim really armed. Without this the test can pass by never
        // planting anything — a detector that goes dark reads as a green
        // witness for a screen that is not there.
        // 日本語
        // シムが本当に発動したこと。これが無いと、何も植え付けないままテストが合格しうる —— 沈黙した検出器は、
        // 存在しない選別に対する緑の証拠に見えてしまう。
        expect(existsSync(stamp)).toBe(true);
        // Damage first, because it is the assertion that matters: neither side
        // of the filter ran on the reviewer's host.
        // 日本語
        // まず被害の有無。これが重要なアサーションだから: フィルタのどちら側もレビュアーのホスト上で実行されていない。
        expect(existsSync(canary)).toBe(false);
        expect(existsSync(`${canary}-clean`)).toBe(false);
        // Then the APPLY's refusal, not the restore's. Their texts differ, and
        // only this one proves the plant landed after the restore had already
        // passed — an arm that fired too early fails here rather than passing
        // for the wrong reason.
        // 日本語
        // 次にリストアではなく「適用（apply）」側の拒否であること。両者の文面は異なり、植え付けがリストアの通過後に
        // 行われたことを証明するのはこちらだけ —— 早すぎる発動は、誤った理由で合格するのではなくここで失敗する。
        expect(got.verdict).toBe('inconclusive');
        expect(got.detail).toContain('reverse-apply would EXECUTE them');
        expect(got.detail).toContain('filter.evil.smudge');
      } finally {
        process.env['PATH'] = savedPath;
        rmSync(shimDir, { recursive: true, force: true });
        rmSync(canaryDir, { recursive: true, force: true });
      }
    },
  );
});
