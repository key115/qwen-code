/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The point of this command is that a shell bug in a diff is caught by *running*
// the checker, not by asking a model to read the YAML — measured, a model told
// in prose to "run the workflow scripts" reads instead (0/4 executed). So the
// engine is deterministic, and these tests pin it: shellcheck's finding on a
// changed line is reported and blocks; the same finding on an unchanged line is
// disclosed but does not; a linter that is not installed is skipped, not clean.
//
// 日本語
// このコマンドの要点は、diff 中のシェルのバグを、モデルに YAML を読ませるのではなくチェッカーを「実行して」捕まえること。
// 計測では、文章で「ワークフローのスクリプトを実行せよ」と言われたモデルは代わりに読むだけだった（4 回中 0 回実行）。
// だからエンジンは決定論的にしてあり、これらのテストがそれを固定する: 変更行上の shellcheck の指摘は報告されてブロックする。
// 同じ指摘でも未変更行なら開示はするがブロックしない。インストールされていないリンターは「クリーン」ではなく「スキップ」になる。
//
// 【補足】このファイルの役割: script-lint.ts の toolFor() と runScriptLint() を「本物のリンター」で検証するテスト。
// - toolFor() のテストはバイナリ不要で常に実行される（ファイル種別 → リンターの振り分け）。
// - shellcheck / actionlint を使うテストは、そのコマンドがマシンに入っている時だけ実行する
//   （describe.skipIf / it.skipIf。入っていなければスキップ）。バイナリ不要のモック版は script-lint.mock.test.ts。
// - 後半はマージベース（PR の分岐元コミット）の actionlint 設定だけを信頼し、PR 側（head）が仕込んだ
//   「全部無視」設定は使わない、という信頼境界を本物の git リポジトリを作って検証する。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { runScriptLint, toolFor, type ToolRunner } from './script-lint.js';

// 【補足】モジュール読み込み時に 1 回だけ `--version` を実行し、各リンターがインストール済みかを判定する
// （即時実行関数式 IIFE: `(() => { ... })()`）。結果は skipIf の条件に使う。
const hasShellcheck = (() => {
  try {
    execFileSync('shellcheck', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const hasActionlint = (() => {
  try {
    execFileSync('actionlint', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

let dir: string;
// Extra temp dirs a test makes for itself (a symlink worktree, say). Tracked and
// torn down in `afterEach` so a failing `expect` — which throws before an inline
// `rmSync` — cannot leak one; the hook runs regardless.
// （訳）テストが自分用に作る追加の一時ディレクトリ（シンボリックリンク用のワークツリーなど）。記録しておき
// `afterEach` で削除するので、失敗した `expect`（インラインの `rmSync` より前に例外を投げる）でも残らない。フックは必ず走る。
let extraDirs: string[];
/** mkdtemp a dir that `afterEach` will always clean, even if the test throws. （テストが例外を投げても `afterEach` が必ず削除する一時ディレクトリを作る。） */
function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  extraDirs.push(d);
  return d;
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'script-lint-'));
  extraDirs = [];
});
afterEach(() => {
  for (const d of [dir, ...extraDirs]) {
    rmSync(d, { recursive: true, force: true });
  }
});

/** Write the worktree file and a plan pointing at it with the given hunk ranges. （ワークツリーにファイルを書き、指定した hunk 範囲（＝変更行の範囲）でそれを指す plan.json を書き出す。） */
function setup(
  path: string,
  content: string,
  hunks: Array<{ newStart: number; newEnd: number }>,
): { plan: string; worktree: string } {
  const abs = join(dir, path);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
  const planPath = join(dir, 'plan.json');
  writeFileSync(
    planPath,
    JSON.stringify({ files: [{ path, kind: 'source', hunks }] }),
  );
  return { plan: planPath, worktree: dir };
}

// 【補足】toolFor(パス, 1 行目) がファイル種別から適切なリンター（または null = 対象外）を選ぶことを検証する。
// GitHub 固有かどうかではなく「ファイルの種類」で決まる。拡張子の無いスクリプトは shebang（`#!` 行）で判定する。
describe('toolFor — dispatch by file type, not by GitHub', () => {
  it.each([
    ['.github/workflows/ci.yml', '', 'actionlint'],
    // The long `.yaml` workflow spelling — GitHub accepts both.
    // （訳）長い `.yaml` 表記のワークフロー — GitHub はどちらも受け付ける。
    ['.github/workflows/ci.yaml', '', 'actionlint'],
    // The directory alone must not route: a non-YAML file under
    // .github/workflows/ is not a workflow (pins the suffix conjunct).
    // （訳）ディレクトリだけで振り分けてはいけない: .github/workflows/ 配下でも YAML でないファイルはワークフローではない
    // （拡張子条件との AND を固定する）。
    ['.github/workflows/README.md', '', null],
    // A stemless `.yml` dotfile in a NESTED workflows/ directory is
    // deliberately unrouted — the pathTool comment names the divergence.
    // （訳）入れ子の workflows/ ディレクトリにある、名前部分の無い `.yml` ドットファイルは意図的に振り分けない —
    // pathTool のコメントにこの差異が書かれている。
    ['.github/workflows/nested/.yml', '', null],
    ['deploy.sh', '', 'shellcheck'],
    ['scripts/build.bash', '', 'shellcheck'],
    ['Dockerfile', '', 'hadolint'],
    ['docker/api.Dockerfile', '', 'hadolint'],
    // Extensionless script, decided by its shebang — a git hook, a CI helper.
    // （訳）拡張子の無いスクリプトは shebang で判定する — git フックや CI の補助スクリプトなど。
    ['.husky/pre-commit', '#!/usr/bin/env bash', 'shellcheck'],
    ['hooks/prepush', '#!/bin/sh', 'shellcheck'],
    // 【補足】`as const` で配列全体を読み取り専用のリテラル型にし、各行を [string, string, LintTool | null] の
    // タプルとして推論させる（付けないと string[] に広がってしまう）。
  ] as const)('%s -> %s', (path, firstLine, tool) => {
    expect(toolFor(path, firstLine)).toBe(tool);
  });

  it('leaves non-executable files alone', () => {
    // 【補足】TypeScript / Markdown / ワークフロー以外の YAML はどのリンターの対象でもない（null）。
    expect(toolFor('src/index.ts', 'export const x = 1;')).toBeNull();
    expect(toolFor('README.md', '# Title')).toBeNull();
    expect(toolFor('config.yml', 'key: value')).toBeNull(); // yaml, but not a workflow （YAML だがワークフローではない）
  });
});

// 【補足】本物の shellcheck を使い、「変更行の指摘はブロック」「未変更行の指摘は開示のみ」「正しく引用すれば
// 指摘なし」の 3 点を検証する。shellcheck が無い環境ではグループごとスキップされる。
describe.skipIf(!hasShellcheck)(
  'runScriptLint — shellcheck on a changed line',
  () => {
    // A shell script with an SC2086 (unquoted `$X` word-splits) on line 3.
    // （訳）3 行目に SC2086（引用符なしの `$X` が単語分割される）を含むシェルスクリプト。
    const SCRIPT = [
      '#!/usr/bin/env bash',
      'set -e',
      'rm $TARGET',
      'echo finished',
      '',
    ].join('\n');

    it('reports the finding on a changed line and blocks (ok=false)', () => {
      // 【補足】変更行（3 行目）上の SC2086 は inDiff=true となり、レポート全体が ok=false（ブロック）になる。
      const { plan, worktree } = setup('clean.sh', SCRIPT, [
        { newStart: 3, newEnd: 3 }, // the `rm $TARGET` line is in the diff （`rm $TARGET` の行が diff に含まれる）
      ]);
      const r = runScriptLint({ plan, worktree });
      expect(r.checked).toHaveLength(1);
      expect(r.checked[0].tool).toBe('shellcheck');
      const sc2086 = r.checked[0].findings.find((f) => f.code === 'SC2086');
      expect(sc2086).toBeDefined();
      expect(sc2086!.line).toBe(3);
      expect(sc2086!.inDiff).toBe(true);
      expect(r.ok).toBe(false);
    });

    it('discloses the same finding on an unchanged line but does NOT block', () => {
      // The buggy line is line 3, but the diff only touched line 4.
      // （訳）バグのある行は 3 行目だが、diff が触ったのは 4 行目だけ。
      const { plan, worktree } = setup('clean.sh', SCRIPT, [
        { newStart: 4, newEnd: 4 },
      ]);
      const r = runScriptLint({ plan, worktree });
      const sc2086 = r.checked[0].findings.find((f) => f.code === 'SC2086');
      expect(sc2086).toBeDefined();
      expect(sc2086!.inDiff).toBe(false); // pre-existing — not this PR's fault （既存の問題で、この PR の責任ではない）
      expect(r.ok).toBe(true);
    });

    it('is clean on a well-quoted script', () => {
      // 【補足】`"$TARGET"` と正しく引用すれば変更行上の指摘は無く、ok=true（誤検知しないことの確認）。
      const good = ['#!/usr/bin/env bash', 'set -e', 'rm "$TARGET"', ''].join(
        '\n',
      );
      const { plan, worktree } = setup('ok.sh', good, [
        { newStart: 3, newEnd: 3 },
      ]);
      const r = runScriptLint({ plan, worktree });
      expect(r.checked[0].findings.filter((f) => f.inDiff)).toEqual([]);
      expect(r.ok).toBe(true);
    });
  },
);

describe.skipIf(!hasActionlint)(
  'runScriptLint — actionlint workflow-level checks (real binary)',
  () => {
    // The #15974 regression: `runner` context in `jobs.<id>.env` makes GitHub
    // refuse to load the workflow AT ALL (zero jobs ever run). actionlint
    // catches this at the YAML/expression level — no embedded-shell source
    // mapping involved — so the old whole-file deferral let a workflow that
    // cannot execute sail through as "disclosed, not blocking". The check now
    // runs and gates; only the embedded `run:` shell stays deferred.
    //
    // 日本語
    // #15974 の回帰: `jobs.<id>.env` で `runner` コンテキストを使うと、GitHub はワークフローを「まったく」読み込まない
    // （ジョブが 1 つも走らない）。actionlint はこれを YAML/式（expression）のレベルで捕まえる — 埋め込みシェルの
    // ソース対応付けは関係ない。それなのに以前の「ファイル丸ごと見送り」のせいで、実行できないワークフローが
    // 「開示のみ・ブロックしない」として素通りしていた。今はチェックが実行されてゲートに効き、見送るのは埋め込みの
    // `run:` シェルだけ。
    const UNLOADABLE = [
      'name: CI',
      'on: pull_request',
      'jobs:',
      '  lint:',
      '    runs-on: ubuntu-latest',
      '    env:',
      '      HOME: ${{ runner.temp }}/home',
      '    steps:',
      '      - run: echo hi',
      '',
    ].join('\n');

    it('blocks on a workflow GitHub cannot load (runner context in jobs.env)', () => {
      const { plan, worktree } = setup('.github/workflows/ci.yml', UNLOADABLE, [
        { newStart: 7, newEnd: 7 }, // the `HOME: ${{ runner.temp }}` line （`HOME: ${{ runner.temp }}` の行）
      ]);
      const r = runScriptLint({ plan, worktree });
      expect(r.checked).toHaveLength(1);
      expect(r.checked[0].tool).toBe('actionlint');
      const expr = r.checked[0].findings.find((f) => f.code === 'expression');
      expect(expr).toBeDefined();
      expect(expr!.line).toBe(7);
      expect(expr!.level).toBe('error');
      expect(expr!.message).toContain('runner');
      expect(expr!.inDiff).toBe(true);
      expect(r.ok).toBe(false);
      // The embedded shell portion is STILL deferred — the file appears in
      // both channels: checked (workflow-level) and deferred (shell portion).
      // （訳）埋め込みシェル部分は「依然として」見送り — ファイルは両方の区分に現れる:
      // checked（ワークフロー単位）と deferred（シェル部分）。
      expect(r.deferred).toHaveLength(1);
      expect(r.deferred[0].tool).toBe('actionlint');
      expect(r.deferred[0].reason).toContain('ran workflow-level checks');
      expect(r.deferred[0].reason).not.toContain('not linted');
      expect(r.deferred[0].reasonZh).toBe(
        'actionlint 已运行 workflow 级检查；内嵌 run: shell 延迟处理（源映射尚未支持）',
      );
    });

    it('a PR-added ignore-all config cannot hide the unloadable workflow (real git repo)', () => {
      // The PR #16001 review's Critical, end to end: actionlint auto-loads
      // .github/actionlint.yaml from the reviewed repository, and this
      // ignore-all rule turns the expression finding into an empty report —
      // the gate would read the broken workflow as clean. The private neutral
      // config must override the auto-discovery. A real git repo because
      // actionlint's config discovery is project-rooted.
      //
      // 日本語
      // PR #16001 レビューの Critical 指摘をエンドツーエンドで再現: actionlint はレビュー対象リポジトリの
      // .github/actionlint.yaml を自動で読み込み、この「全部無視」ルールが expression の指摘を空のレポートに変えてしまう —
      // するとゲートは壊れたワークフローをクリーンと読む。専用の中立設定がこの自動検出を上書きしなければならない。
      // 本物の git リポジトリを使うのは、actionlint の設定検出がプロジェクトのルート基準だから。
      execFileSync('git', ['init', '-q', dir]);
      const { plan, worktree } = setup('.github/workflows/ci.yml', UNLOADABLE, [
        { newStart: 7, newEnd: 7 },
      ]);
      writeFileSync(
        join(worktree, '.github', 'actionlint.yaml'),
        'paths:\n  "**":\n    ignore:\n      - ".*"\n',
      );
      const r = runScriptLint({ plan, worktree });
      expect(r.errored).toEqual([]);
      const expr = r.checked[0]?.findings.find((f) => f.code === 'expression');
      expect(expr).toBeDefined();
      expect(expr!.line).toBe(7);
      expect(expr!.inDiff).toBe(true);
      expect(r.ok).toBe(false);
    });

    it('custom self-hosted runner labels stay clean (the trusted exception)', () => {
      // The ECS fleets this repo routes to carry labels actionlint cannot
      // know; the trusted -ignore (the same one scripts/lint.js runs) keeps
      // them from becoming false blockers. The expression check still runs.
      // （訳）このリポジトリが振り分ける ECS 群は actionlint が知り得ないラベルを持つ。信頼済みの -ignore
      // （scripts/lint.js と同じもの）がそれらを偽のブロッカーにさせない。expression のチェックは引き続き実行される。
      const labelled = [
        'name: CI',
        'on: push',
        'jobs:',
        '  a:',
        '    runs-on: [self-hosted, ecs-qwen-custom]',
        '    steps:',
        '      - run: echo ok',
        '',
      ].join('\n');
      const { plan, worktree } = setup('.github/workflows/ci.yml', labelled, [
        { newStart: 1, newEnd: 7 },
      ]);
      const r = runScriptLint({ plan, worktree });
      expect(r.checked[0].findings).toEqual([]);
      expect(r.ok).toBe(true);
    });

    it('a clean workflow passes, with the shell deferral still disclosed', () => {
      // 【補足】問題の無いワークフローは指摘ゼロで ok=true だが、埋め込みシェルの見送り（deferred）は開示され続ける。
      const clean = [
        'name: CI',
        'on: push',
        'jobs:',
        '  a:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: echo ok',
        '',
      ].join('\n');
      const { plan, worktree } = setup('.github/workflows/ci.yml', clean, [
        { newStart: 1, newEnd: 7 },
      ]);
      const r = runScriptLint({ plan, worktree });
      expect(r.checked).toHaveLength(1);
      expect(r.checked[0].findings).toEqual([]);
      expect(r.ok).toBe(true);
      // The disclosure survives a clean run: the shell portion was never
      // linted (integrations disabled), findings or not.
      // （訳）クリーンな実行でも開示は残る: 指摘の有無にかかわらず、シェル部分は（連携を無効化しているので）一度もリントされていない。
      expect(r.deferred).toHaveLength(1);
    });
  },
);

// 【補足】リンターを適用できない・適用対象が無い場合の振る舞い（縮退と対象範囲）を検証する。
// 対象外だからといって黙って消すと、空のレポートが「問題なし」に見えてしまう点が肝。
describe('runScriptLint — graceful degradation and scoping', () => {
  it('records a symlinked script as skipped, never dropped (empty ≠ clean)', () => {
    // A `hook.sh` that is a symlink is lint-owed by name but not a regular file;
    // it must not vanish from the report, or an empty report reads as a clean pass.
    // （訳）シンボリックリンクである `hook.sh` は、名前上はリント対象だが通常ファイルではない。レポートから消えては
    // いけない — 消えると空のレポートがクリーンな合格に見える。
    // 【補足】通常ファイルに限るのは、リンク先経由でワークツリー外を読ませる攻撃や FIFO による停止を防ぐため。
    const dirLocal = tmpDir('script-lint-sym-'); // cleaned in afterEach, leak-proof （afterEach で削除されるので漏れない）
    writeFileSync(join(dirLocal, 'real.txt'), 'data\n');
    symlinkSync(join(dirLocal, 'real.txt'), join(dirLocal, 'hook.sh'));
    const planPath = join(dirLocal, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({ files: [{ path: 'hook.sh', kind: 'source' }] }),
    );
    const r = runScriptLint({ plan: planPath, worktree: dirLocal });
    expect(r.checked).toEqual([]);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].tool).toBe('shellcheck');
    expect(r.skipped[0].reason).toContain('not a regular file');
    // The body renders this under "Not reviewed:" — a "not linted" tail here
    // posted the phrase twice in one sentence (the deferred reason's pin
    // above guards its own copy; this guards the skipped one).
    // （訳）本文はこれを「Not reviewed:」の下に表示する — ここに「not linted」を付けると 1 文に同じ言い回しが 2 回
    // 入っていた（上の deferred の理由の検証はその文言を守り、こちらは skipped の文言を守る）。
    expect(r.skipped[0].reason).not.toContain('not linted');
  });

  it('checks nothing when no executable file changed', () => {
    // 【補足】TypeScript ファイルだけの変更ならリンター対象は無く、ok=true と「実行可能スクリプトなし」の注記になる。
    const { plan, worktree } = setup('src/a.ts', 'const x = 1;\n', [
      { newStart: 1, newEnd: 1 },
    ]);
    const r = runScriptLint({ plan, worktree });
    expect(r.checked).toEqual([]);
    expect(r.skipped).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.note).toContain('No executable scripts');
  });
});

describe('runScriptLint — the actionlint config trust boundary is the merge base', () => {
  // PR #16001 review, round 3: the private {} config blocked PR-added
  // suppressions but also dropped the repo's maintainer-merged compatibility
  // exceptions (ECS runner labels, concurrency.queue, $/ action refs),
  // turning correct release-workflow changes into bogus [lint] Criticals.
  // The boundary is the BASE tree's config — trusted, and unreachable by the
  // PR — never the head's.
  //
  // 日本語
  // PR #16001 のレビュー、ラウンド 3: 専用の {} 設定は PR が追加する抑止は防いだが、リポジトリのメンテナーがマージ済みの
  // 互換性例外（ECS ランナーのラベル、concurrency.queue、`$/` のアクション参照）まで捨ててしまい、正しいリリース用
  // ワークフローの変更を偽の [lint] Critical に変えていた。境界はベースツリーの設定（信頼でき、PR からは手が届かない）で
  // あり、head の設定では決してない。
  // 【補足】以下の定数:
  // - BASE_CONFIG: ベース側の正当な設定（独自ランナーラベルを許可）。
  // - HEAD_CONFIG: PR 側が仕込む攻撃用設定（全パスで全指摘を無視）。
  // - WORKFLOW: 独自ラベル（許可されるべき）と runner コンテキストの誤用（ブロックされるべき）を両方含むワークフロー。
  const BASE_CONFIG =
    "self-hosted-runner:\n  labels:\n    - 'ecs-qwen-custom'\n";
  const HEAD_CONFIG = 'paths:\n  "**":\n    ignore:\n      - ".*"\n';
  const WORKFLOW = [
    'name: CI',
    'on: push',
    'jobs:',
    '  a:',
    '    runs-on: [self-hosted, ecs-qwen-custom]',
    '    env:',
    '      X: ${{ runner.temp }}',
    '    steps:',
    '      - run: echo hi',
    '',
  ].join('\n');
  // The PATH-SCOPED exception shape (round 4, F1): a `paths:` ignore matches
  // only when actionlint runs with the worktree as its cwd — a global key
  // like the labels above passes even when every path-scoped entry is inert,
  // which is exactly how the cwd bug hid behind the round-3 test.
  //
  // 日本語
  // パス単位（PATH-SCOPED）の例外の形（ラウンド 4、F1）: `paths:` の ignore は、actionlint がワークツリーを cwd として
  // 実行されたときにだけ一致する。上のラベルのようなグローバルなキーは、パス単位のエントリがすべて無効でも通ってしまう —
  // まさにそうやって cwd のバグがラウンド 3 のテストの陰に隠れていた。
  // 【補足】QUEUE_WORKFLOW は正当な `concurrency.queue` の変更（例外で抑止されるべき）、QUEUE_ATTACK_WORKFLOW は
  // それに加えて runner コンテキストの誤用（抑止されてはならない）を含む攻撃版。
  const BASE_CONFIG_WITH_PATHS =
    'paths:\n  .github/workflows/ci.yml:\n    ignore:\n' +
    '      - \'unexpected key "queue" for "concurrency" section\'\n';
  const QUEUE_WORKFLOW = [
    'name: CI',
    'on: push',
    'concurrency:',
    '  group: x',
    '  queue: max',
    'jobs:',
    '  a:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: echo hi',
    '',
  ].join('\n');
  const QUEUE_ATTACK_WORKFLOW = [
    'name: CI',
    'on: push',
    'concurrency:',
    '  group: x',
    '  queue: max',
    'jobs:',
    '  a:',
    '    runs-on: ubuntu-latest',
    '    env:',
    '      X: ${{ runner.temp }}',
    '    steps:',
    '      - run: echo hi',
    '',
  ].join('\n');

  /**
   * A two-commit repo: base declares the trusted config, head plants ignore-all.
   *
   * 日本語
   * 2 コミットのリポジトリ: base コミットが信頼済み設定を宣言し、head コミットが「全部無視」設定を仕込む。
   * 【補足】手順: (1) git init → (2) base 用の設定と空のワークフローをコミットし、その SHA（baseSha）を記録 →
   * (3) 設定を HEAD_CONFIG に、ワークフローを検証対象に差し替えてコミット。baseSha を plan の mergeBaseSha に
   * 渡すと、runScriptLint は `git show <baseSha>:.github/actionlint.yaml` でベース側の設定を読む。
   */
  function twoCommitRepo(
    workflow: string = WORKFLOW,
    baseConfig: string = BASE_CONFIG,
  ): { worktree: string; baseSha: string } {
    const wt = tmpDir('script-lint-basecfg-');
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', wt, ...args], { stdio: 'ignore' });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    mkdirSync(join(wt, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(wt, '.github', 'actionlint.yaml'), baseConfig);
    writeFileSync(
      join(wt, '.github', 'workflows', 'ci.yml'),
      'name: CI\non: push\njobs: {}\n',
    );
    git('add', '.');
    git('commit', '-qm', 'base');
    const baseSha = execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    writeFileSync(join(wt, '.github', 'actionlint.yaml'), HEAD_CONFIG);
    writeFileSync(join(wt, '.github', 'workflows', 'ci.yml'), workflow);
    git('add', '.');
    git('commit', '-qm', 'head');
    return { worktree: wt, baseSha };
  }

  // 【補足】ワークフロー 1 ファイル（1〜10 行目が変更範囲）の plan.json を書く。extra で mergeBaseSha などを足せる。
  function planFor(
    worktree: string,
    extra: Record<string, unknown> = {},
  ): string {
    const planPath = join(worktree, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        files: [
          {
            path: '.github/workflows/ci.yml',
            kind: 'source',
            hunks: [{ newStart: 1, newEnd: 10 }],
          },
        ],
        ...extra,
      }),
    );
    return planPath;
  }

  // 【補足】以下 3 つはバイナリ不要のテスト。実行器（runner）を差し替え、第 3 引数で渡される設定内容を
  // seen 配列に記録して、「ベース設定が渡る / mergeBaseSha が無ければ undefined / 不正な SHA なら undefined」を確認する。
  it('hands the runner the BASE config, never the head-planted one', () => {
    const { worktree, baseSha } = twoCommitRepo();
    const plan = planFor(worktree, { mergeBaseSha: baseSha });
    const seen: Array<string | undefined> = [];
    const runner: ToolRunner = (tool, _abs, baseConfig) => {
      if (tool === 'actionlint') seen.push(baseConfig);
      return { kind: 'ok', stdout: '[]' };
    };
    runScriptLint({ plan, worktree }, runner);
    expect(seen).toEqual([BASE_CONFIG]);
  });

  it('no merge base in the plan degrades to the empty config', () => {
    const { worktree } = twoCommitRepo();
    const plan = planFor(worktree);
    const seen: Array<string | undefined> = [];
    const runner: ToolRunner = (tool, _abs, baseConfig) => {
      if (tool === 'actionlint') seen.push(baseConfig);
      return { kind: 'ok', stdout: '[]' };
    };
    runScriptLint({ plan, worktree }, runner);
    expect(seen).toEqual([undefined]);
  });

  it('a non-hex merge base never reaches git (option-injection fence)', () => {
    // 【補足】`--output=/tmp/pwned` のような値が git の引数に入るとオプションとして解釈される（引数インジェクション）。
    // 16 進数の SHA でなければ git を呼ばずに「ベース設定なし」として扱う。git 呼び出し自体の有無は
    // script-lint.mock.test.ts の M15 テストで直接検証している。
    const { worktree } = twoCommitRepo();
    const plan = planFor(worktree, { mergeBaseSha: '--output=/tmp/pwned' });
    const seen: Array<string | undefined> = [];
    const runner: ToolRunner = (tool, _abs, baseConfig) => {
      if (tool === 'actionlint') seen.push(baseConfig);
      return { kind: 'ok', stdout: '[]' };
    };
    runScriptLint({ plan, worktree }, runner);
    expect(seen).toEqual([undefined]);
  });

  it.skipIf(!hasActionlint)(
    'real binary: base compatibility honored, head ignore-all still blocked',
    () => {
      // Both directions in one run: the custom label the BASE config declares
      // produces no runner-label finding (the exception survives), while the
      // invalid expression the HEAD ignore-all tries to hide is still reported.
      // （訳）1 回の実行で両方向を確認: ベース設定が宣言する独自ラベルは runner-label の指摘を出さず（例外が生きている）、
      // 一方で head の「全部無視」が隠そうとする不正な式は依然として報告される。
      const { worktree, baseSha } = twoCommitRepo();
      const plan = planFor(worktree, { mergeBaseSha: baseSha });
      const r = runScriptLint({ plan, worktree });
      expect(r.errored).toEqual([]);
      const kinds = r.checked[0].findings.map((f) => f.code);
      expect(kinds).toContain('expression');
      expect(kinds).not.toContain('runner-label');
      expect(r.ok).toBe(false);
    },
  );

  it.skipIf(!hasActionlint)(
    'real binary: a PATH-SCOPED base exception applies (benign queue edit is clean)',
    () => {
      // F1's benign cell: the base config's `paths:` ignore for the queue
      // schema lag must suppress the finding on a legitimate queue edit.
      // actionlint resolves `paths:` against its cwd, so this passes only
      // when the linter runs INSIDE the worktree — the round-3 labels-only
      // fixture could not see the difference.
      //
      // 日本語
      // F1 の正常系のケース: queue のスキーマ遅れに対するベース設定の `paths:` ignore は、正当な queue の変更に対する指摘を
      // 抑止しなければならない。actionlint は `paths:` を cwd 基準で解決するので、これはリンターがワークツリーの「内側で」
      // 実行される場合にだけ通る — ラウンド 3 のラベルだけのフィクスチャではこの違いを見分けられなかった。
      const { worktree, baseSha } = twoCommitRepo(
        QUEUE_WORKFLOW,
        BASE_CONFIG_WITH_PATHS,
      );
      const plan = planFor(worktree, { mergeBaseSha: baseSha });
      const r = runScriptLint({ plan, worktree });
      expect(r.errored).toEqual([]);
      expect(r.checked[0].findings).toEqual([]);
      expect(r.ok).toBe(true);
    },
  );

  it.skipIf(!hasActionlint)(
    'real binary: path-scoped exception + head ignore-all (attack keeps exactly the expression)',
    () => {
      // F1's attack cell: the queue schema-lag finding is suppressed by the
      // BASE path-scoped exception, the unloadable expression is NOT
      // suppressed by the HEAD ignore-all — exactly one finding survives.
      // （訳）F1 の攻撃側のケース: queue のスキーマ遅れの指摘はベースのパス単位例外で抑止され、読み込めなくなる式の指摘は
      // head の「全部無視」では抑止されない — ちょうど 1 件の指摘だけが残る。
      const { worktree, baseSha } = twoCommitRepo(
        QUEUE_ATTACK_WORKFLOW,
        BASE_CONFIG_WITH_PATHS,
      );
      const plan = planFor(worktree, { mergeBaseSha: baseSha });
      const r = runScriptLint({ plan, worktree });
      expect(r.errored).toEqual([]);
      expect(r.checked[0].findings.map((f) => f.code)).toEqual(['expression']);
      expect(r.ok).toBe(false);
    },
  );
});
