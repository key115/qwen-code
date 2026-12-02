/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The risk is silent wrongness, not crashes: extracting the same-named step
// from the wrong job, dropping the env that changes the script's behaviour —
// including the two levels, job and workflow, that the step's own text does not
// show — inventing values for `${{ }}` sites, or emitting a header whose own
// lines end up in command position. Each test pins one of those against a
// realistic workflow shape.
//
// 日本語
// 危険なのはクラッシュではなく、気付かれない誤りである。たとえば、同名のステップを別のジョブから抜き出す、
// スクリプトの動作を変える env を落とす（ステップ自身の記述には現れないジョブ・ワークフローの 2 階層分を含む）、
// `${{ }}` の箇所に値をでっち上げる、ヘッダーの行がコマンドとして実行される位置に来てしまう、などである。
// 各テストは現実的なワークフローの形を使って、これらを 1 つずつ確かめる。

// 【補足】このファイルの役割: extract-step.ts（`qwen review extract-step` サブコマンド）の単体テスト。
// このコマンドは GitHub Actions のワークフロー YAML から指定ジョブ・ステップの `run:` を抜き出し、
// 環境変数・作業ディレクトリ・shell をコメントヘッダーに記したシェルスクリプトとして保存する。
// レビューの検証担当エージェントが、CI のステップをローカルで再現（A/B 比較など）するために使う。
// テスト対象: runExtractStep()（本体）、expressionsOf()（`${{ }}` の列挙）、invokedCommandsOf()（呼び出しコマンドの推定）。
// 実ファイル（mkdtemp の一時ディレクトリ）を使い、bash がある環境では実際にスクリプトを実行して確かめるテストもある。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  runExtractStep,
  expressionsOf,
  invokedCommandsOf,
} from './extract-step.js';

/**
 * The guarantee stated exactly: the emitted file is HEADER + the body
 * VERBATIM, and every header line is inert — a comment, or one of the shell
 * directives the caller names here.
 *
 * Deliberately not "filter the script for lines that look executable": such a
 * filter has to drop `set -e` to work, which makes it blind to a header that
 * leaked exactly that line, and it cannot tell the header's directive from one
 * the `run:` body legitimately contains. Splitting the file at the body's own
 * length needs to know nothing about what the header emits.
 *
 * 日本語
 * 保証内容を正確に表すと「出力ファイルは ヘッダー + 本体（そのまま）であり、ヘッダーの各行は
 * 実行されても影響がない（コメントか、呼び出し側がここで指定したシェル指令のどれか）」となる。
 *
 * あえて「実行されそうな行をスクリプトから抜き出す」方式にはしていない。その方式は `set -e` を
 * 除外しないと成り立たず、ヘッダーにちょうどその行が漏れても検出できない。また、ヘッダー由来の指令と
 * `run:` 本体に正当に含まれる指令を区別できない。本体の長さでファイルを分割すれば、ヘッダーが
 * 何を出力するかを知らなくても検証できる。
 *
 * 【補足】手順: (1) 出力ファイルが本体（末尾改行付き）で終わることを確認 → (2) その手前をヘッダーとして切り出す
 * → (3) 空行と `#` で始まる行を除いた「生きている行」が allowedDirectives と完全一致することを確認する。
 */
const expectVerbatimBody = (
  scriptPath: string,
  body: string,
  allowedDirectives: string[],
): void => {
  const emitted = readFileSync(scriptPath, 'utf8');
  const withNewline = body.endsWith('\n') ? body : `${body}\n`;
  expect(emitted.endsWith(withNewline)).toBe(true);
  const header = emitted.slice(0, emitted.length - withNewline.length);
  const live = header
    .split('\n')
    .filter((l) => l.trim() !== '' && !l.startsWith('#'));
  expect(live).toEqual(allowedDirectives);
};

// 【補足】bash が使えるかを一度だけ判定する即時実行関数（IIFE）。Windows など bash がない環境では
// bash で構文チェックするテストを it.skipIf(!hasBash) で飛ばすために使う。
const hasBash = ((): boolean => {
  try {
    execFileSync('bash', ['-c', 'true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// 【補足】同名ステップ「Post comment」を 2 つのジョブ（precheck / publish-verify）に持つワークフロー。
// 正しいジョブから抜き出せるか、env や `${{ }}` を扱えるかの検証に使う。テンプレートリテラル内の
// `\${{` は JS の `${` 補間を避けるためのエスケープで、YAML には `${{` として書かれる。
const WF = `
name: triage
on: [workflow_dispatch]
jobs:
  precheck:
    runs-on: ubuntu-latest
    steps:
      - name: Post comment
        run: echo precheck-arm
  publish-verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Post comment
        working-directory: scripts
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          REPORT: report.md
        run: |
          body="$(sanitize < "$REPORT")"
          gh api "repos/\${{ github.repository }}/issues/comments" -f body="$body" | jq .id
`;

// `env:`, `shell:` and `working-directory:` are three-level settings. Not a
// contrived shape: this repo carries workflow-level `env:` in 7 workflows,
// job-level `env:` in 10, and job-level `defaults.run` in qwen-triage.yml.
// `env:`、`shell:`、`working-directory:` はワークフロー・ジョブ・ステップの 3 階層で設定できる。
// 作為的な形ではなく、このリポジトリでもワークフロー階層の `env:` が 7 個、ジョブ階層の `env:` が 10 個の
// ワークフローにあり、qwen-triage.yml はジョブ階層の `defaults.run` を使っている。
const WF_LEVELS = `
name: levels
on: [push]
env:
  GLOBAL_FLAG: workflow-level
  NODE_ENV: development
defaults:
  run:
    working-directory: repo-root
jobs:
  build:
    runs-on: ubuntu-latest
    env:
      NODE_ENV: production
    defaults:
      run:
        shell: sh
        working-directory: packages/cli
    steps:
      - name: Run
        env:
          LOCAL: 1
        run: echo "$NODE_ENV $GLOBAL_FLAG $LOCAL"
  inherit-only:
    runs-on: ubuntu-latest
    steps:
      - name: Run
        run: echo "$GLOBAL_FLAG"
`;

// A step-level env whose value is a YAML block scalar — the shape
// .github/workflows/qwen-autofix.yml uses for SETTINGS_JSON.
// 値が YAML のブロックスカラー（`|-` で始まる複数行文字列）になっているステップ階層の env。
// .github/workflows/qwen-autofix.yml が SETTINGS_JSON で使っている形。
const WF_BLOCK_ENV = `
name: autofix
on: [push]
jobs:
  fix:
    runs-on: ubuntu-latest
    steps:
      - name: Run
        env:
          SETTINGS_JSON: |-
            {
              "maxSessionTurns": 60
            }
        run: echo hi
`;

// 【補足】runExtractStep() の本体を検証するグループ。各テストは一時ディレクトリに wf.yml を書いて実行する。
describe('runExtractStep', () => {
  let dir: string;
  const write = (content: string): string => {
    const p = join(dir, 'wf.yml');
    writeFileSync(p, content);
    return p;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qwen-extract-step-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // 【補足】同名ステップが別ジョブにあっても、指定ジョブ（publish-verify）の方を抜き出すことを確認する。
  // index はジョブ内のステップ番号（0 始まり。0 番は uses: の checkout）。
  it('extracts the named step from the NAMED job, not a same-named sibling', () => {
    const meta = runExtractStep({
      workflow: write(WF),
      job: 'publish-verify',
      step: 'Post comment',
      out: join(dir, 'step.sh'),
    });
    const script = readFileSync(meta.scriptPath, 'utf8');
    expect(script).toContain('sanitize < "$REPORT"');
    expect(script).not.toContain('precheck-arm');
    expect(meta.index).toBe(1);
    expect(meta.workingDirectory).toBe('scripts');
    // Executable, with the runner's default shell recorded. Windows has no
    // POSIX mode bits; stat reports 0o666.
    // 実行可能ファイルになっており、ランナー既定の shell が記録されている。
    // Windows には POSIX の権限ビットがなく、stat は 0o666 を返す。
    if (process.platform !== 'win32') {
      expect(statSync(meta.scriptPath).mode & 0o111).not.toBe(0);
    }
    expect(meta.shell).toBe('bash');
  });

  it('says in the SCRIPT where it must run, labelled with the level', () => {
    // The env block is commented into the header so a reader of the script
    // alone can see it. The working directory changes what the script does
    // just as much, and this file's own argument for reading all three levels
    // is that a step run "in the wrong directory, and nothing says so" is the
    // transcription error the command exists to remove.
    // env はヘッダーにコメントとして書かれ、スクリプトだけを読んでも分かる。
    // 作業ディレクトリも同じくらいスクリプトの動作を変える。3 階層すべてを読む理由は、
    // 「間違ったディレクトリで実行され、それがどこにも示されない」ことが、このコマンドがなくそうとしている転記ミスだからである。
    const meta = runExtractStep({
      workflow: write(WF_LEVELS),
      job: 'inherit-only',
      step: 'Run',
      out: join(dir, 'step.sh'),
    });
    const script = readFileSync(meta.scriptPath, 'utf8');
    expect(script).toContain(
      '# working-directory [workflow] (run FROM here): repo-root',
    );
    // A comment, not a `cd` — the value may hold `${{ }}`, and this command
    // substitutes nothing.
    // `cd` ではなくコメントにする。値に `${{ }}` が含まれうるが、このコマンドは何も置換しないため。
    expect(script).not.toMatch(/^cd /m);
  });

  it('lists a ${{ }} hiding in working-directory or shell, not just the script', () => {
    // The stub list is read as complete: "these are all the values to supply".
    // A working-directory of `${{ github.workspace }}/x` left off it is a
    // caller told there is nothing to stub, who then runs in a literal
    // `${{ … }}` directory.
    // スタブ一覧は「補うべき値はこれで全部」という完全な一覧として読まれる。
    // `${{ github.workspace }}/x` のような working-directory が漏れると、呼び出し側は補う値がないと思い込み、
    // `${{ … }}` という文字どおりの名前のディレクトリで実行してしまう。
    const wf = `
name: t
on: [push]
jobs:
  j:
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: \${{ github.workspace }}/packages/cli
    steps:
      - name: Run
        run: npm run build
`;
    const meta = runExtractStep({
      workflow: write(wf),
      job: 'j',
      step: 'Run',
      out: join(dir, 'step.sh'),
    });
    expect(meta.expressions).toEqual(['${{ github.workspace }}']);
  });

  // 【補足】env は値を評価・置換せずコメント（`# env [step] KEY=VALUE`）として残し、`export` 文は出さない。
  // envSources は各変数がどの階層（workflow/job/step）由来かを示す。
  it('carries the env VERBATIM as comments — never half-substituted exports', () => {
    const meta = runExtractStep({
      workflow: write(WF),
      job: 'publish-verify',
      step: 'Post comment',
      out: join(dir, 'step.sh'),
    });
    expect(meta.env).toEqual({
      GH_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
      REPORT: 'report.md',
    });
    expect(meta.envSources).toEqual({ GH_TOKEN: 'step', REPORT: 'step' });
    const script = readFileSync(meta.scriptPath, 'utf8');
    expect(script).toContain(
      '# env [step] GH_TOKEN=${{ secrets.GITHUB_TOKEN }}',
    );
    expect(script).not.toContain('export GH_TOKEN');
  });

  // 【補足】`${{ }}` 式を env と本体の両方から重複なく列挙し（ソート済み）、スクリプト内では評価せずそのまま残すことを確認する。
  it('lists every ${{ }} site as the stub list, evaluating none', () => {
    const meta = runExtractStep({
      workflow: write(WF),
      job: 'publish-verify',
      step: 'Post comment',
      out: join(dir, 'step.sh'),
    });
    expect(meta.expressions).toEqual([
      '${{ github.repository }}',
      '${{ secrets.GITHUB_TOKEN }}',
    ]);
    // The expression survives verbatim in the emitted script.
    // 式は出力スクリプト内にそのまま残る。
    expect(readFileSync(meta.scriptPath, 'utf8')).toContain(
      'repos/${{ github.repository }}/issues',
    );
  });

  // 【補足】step にはインデックス文字列 '1' も指定できる。invokes はスクリプトが呼ぶコマンド（gh, jq, sanitize）の推定一覧で、
  // 検証担当がどのコマンドをスタブ化すべきかの出発点にする。
  it('names the commands the script invokes, as a stubbing starting point', () => {
    const meta = runExtractStep({
      workflow: write(WF),
      job: 'publish-verify',
      step: '1',
      out: join(dir, 'step.sh'),
    });
    expect(meta.invokes).toContain('gh');
    expect(meta.invokes).toContain('jq');
    expect(meta.invokes).toContain('sanitize');
  });

  // 【補足】抜き出せない指定はエラーにし、そのメッセージに候補（ジョブ名一覧・「番号: ステップ名」一覧）を含めることを確認する。
  // エージェントがエラーを読んで指定を直せるようにするため。
  it('refuses a uses: step, an unknown job, and an unknown step — each naming the candidates', () => {
    const wf = write(WF);
    expect(() =>
      runExtractStep({
        workflow: wf,
        job: 'publish-verify',
        step: '0',
        out: join(dir, 's'),
      }),
    ).toThrow(/no `run:` script/);
    expect(() =>
      runExtractStep({
        workflow: wf,
        job: 'nope',
        step: 'x',
        out: join(dir, 's'),
      }),
    ).toThrow(/jobs: precheck, publish-verify/);
    expect(() =>
      runExtractStep({
        workflow: wf,
        job: 'precheck',
        step: 'Postt',
        out: join(dir, 's'),
      }),
    ).toThrow(/0: Post comment/);
  });

  it('refuses an AMBIGUOUS step name instead of silently taking the first', () => {
    // A job may legally hold two steps with the same name. Taking the first is
    // the failure this command's own header names — "picks the same-named step
    // from the wrong job" — and it is worst in the use this command exists
    // for: A/B extraction runs it once per tree, so a PR that adds or reorders
    // a duplicate leaves the two sides comparing different steps and reporting
    // on one.
    // 1 つのジョブに同名のステップが 2 つあるのは文法上正当である。最初のものを選ぶのは、このコマンドの
    // ヘッダーが挙げている「別ジョブから同名ステップを選ぶ」と同種の失敗であり、このコマンド本来の用途で最も害が大きい。
    // A/B 抽出ではツリーごとに 1 回ずつ実行するので、PR が重複ステップを追加・並べ替えると、
    // 両側が別々のステップを比較しているのに一方の結果として報告されてしまう。
    const dup = `
name: t
on: [push]
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Post comment
        run: echo one
      - name: Post comment
        run: echo two
`;
    const wf = write(dup);
    expect(() =>
      runExtractStep({
        workflow: wf,
        job: 'j',
        step: 'Post comment',
        out: join(dir, 's'),
      }),
    ).toThrow(/ambiguous.*indices 0, 1.*pass the index/s);
    // The index is never ambiguous, and still selects.
    // インデックス指定は曖昧にならないので、この場合でも選択できる。
    expect(
      runExtractStep({ workflow: wf, job: 'j', step: '1', out: join(dir, 's') })
        .index,
    ).toBe(1);
  });

  // 【補足】env と defaults.run（shell / working-directory）を 3 階層で解決し、最も近い階層（step > job > workflow）が勝つことを確認する。
  // Java でいえばスコープの内側の変数が外側を隠す（シャドーイング）のと同じ優先順位。
  it('resolves env and defaults across ALL THREE levels, nearest wins', () => {
    const meta = runExtractStep({
      workflow: write(WF_LEVELS),
      job: 'build',
      step: 'Run',
      out: join(dir, 'step.sh'),
    });
    // The effective environment the runner would hand the step — not the
    // step-level slice, which would leave `$NODE_ENV` and `$GLOBAL_FLAG` unset
    // and the extraction quietly measuring a different script.
    // ランナーがステップに実際に渡す実効的な環境変数を返す。ステップ階層だけを切り出すと
    // `$NODE_ENV` と `$GLOBAL_FLAG` が未設定になり、抽出したものが気付かないうちに別のスクリプトになってしまう。
    expect(meta.env).toEqual({
      GLOBAL_FLAG: 'workflow-level',
      NODE_ENV: 'production', // job overrides the workflow-level `development` （ジョブ階層の値がワークフロー階層の development を上書きする）
      LOCAL: '1',
    });
    expect(meta.envSources).toEqual({
      GLOBAL_FLAG: 'workflow',
      NODE_ENV: 'job',
      LOCAL: 'step',
    });
    // `defaults.run` is a level too: the job's beats the workflow's.
    // `defaults.run` にも階層があり、ジョブ階層の設定がワークフロー階層より優先される。
    expect(meta.shell).toBe('sh');
    expect(meta.workingDirectory).toBe('packages/cli');
    const script = readFileSync(meta.scriptPath, 'utf8');
    expect(script).toContain('#!/usr/bin/env sh');
    // GitHub runs a `shell: sh` step as `sh -e {0}` — `-e`, and only `-e`.
    // Both halves are load-bearing: dropping the line makes an extracted `sh`
    // step run past a failure the runner would have stopped on, and adding
    // pipefail claims a bash feature `sh` does not have.
    // GitHub は `shell: sh` のステップを `sh -e {0}` として実行する。付くのは `-e` だけである。
    // どちらの条件も重要で、`set -e` 行を落とすと、ランナーなら止まる失敗を抽出版の `sh` ステップは通り過ぎてしまう。
    // 逆に pipefail を付けると、`sh` にはない bash の機能を前提にしてしまう。
    expect(script).toContain('\nset -e\n');
    expect(script).not.toContain('pipefail');
    expect(script).toContain('# env [job] NODE_ENV=production');
    expect(script).not.toContain('NODE_ENV=development');
  });

  // 【補足】ジョブに env / defaults がなければワークフロー階層の値を引き継ぎ、shell は既定の bash になることを確認する。
  it('falls back to workflow-level defaults when the job sets none', () => {
    const meta = runExtractStep({
      workflow: write(WF_LEVELS),
      job: 'inherit-only',
      step: 'Run',
      out: join(dir, 'step.sh'),
    });
    expect(meta.workingDirectory).toBe('repo-root');
    expect(meta.shell).toBe('bash');
    expect(meta.env).toEqual({
      GLOBAL_FLAG: 'workflow-level',
      NODE_ENV: 'development',
    });
  });

  it('leaves nothing but the run: body in command position, for a MULTI-LINE env value', () => {
    const meta = runExtractStep({
      workflow: write(WF_BLOCK_ENV),
      job: 'fix',
      step: 'Run',
      out: join(dir, 'step.sh'),
    });
    // A block scalar's continuation lines are the failure: commented only on
    // the first line, `  "maxSessionTurns": 60` and `}` run as commands, and
    // the header's own `set -e` kills the step before its body.
    // 問題になるのはブロックスカラーの 2 行目以降である。1 行目だけをコメントにすると、
    // `  "maxSessionTurns": 60` や `}` がコマンドとして実行され、ヘッダー自身の `set -e` によって本体に入る前にステップが止まる。
    expectVerbatimBody(meta.scriptPath, 'echo hi', ['set -e']);
    const script = readFileSync(meta.scriptPath, 'utf8');
    expect(script).toContain('# env [step] SETTINGS_JSON={');
    // Continuation lines keep the block scalar's own indentation after the `#`.
    // 2 行目以降も `#` の後ろにブロックスカラー本来のインデントを保つ。
    expect(script).toContain('#     "maxSessionTurns": 60');
    expect(script).toContain('#   }');
  });

  // 【補足】本体自身が `set -e` を含んでも本体として残ることを確認する。expectVerbatimBody() が
  // フィルタ方式ではなく長さで分割しているからこそ検証できるケース。
  it('keeps a body that itself contains `set -e` — the header is split off by length, not by filtering', () => {
    const wf = `
name: t
on: [push]
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Run
        run: |-
          set -e
          echo hi
`;
    const meta = runExtractStep({
      workflow: write(wf),
      job: 'j',
      step: 'Run',
      out: join(dir, 'step.sh'),
    });
    // The body's own `set -e` is body, not header: 434 real steps in this
    // repo's workflows include such a line, and an oracle that filtered it out
    // would be blind to a header that leaked exactly that.
    // 本体にある `set -e` はヘッダーではなく本体の一部である。このリポジトリのワークフローでは実際に 434 個のステップがそうした行を含む。
    // それを除外する検証方法では、ヘッダーからちょうど同じ行が漏れても見抜けない。
    expectVerbatimBody(meta.scriptPath, 'set -e\necho hi', ['set -e']);
  });

  // 【補足】GitHub Actions の仕様では、shell を明示的に bash と宣言した場合と既定の bash とで実行オプションが異なる。
  // それをヘッダーの `set` 行（`set -eo pipefail` / `set -e`）で再現できているかを確認する。
  it('carries pipefail when the shell is DECLARED bash, and not when it is defaulted', () => {
    const declared = `
name: t
on: [push]
jobs:
  j:
    runs-on: ubuntu-latest
    defaults:
      run:
        shell: bash
    steps:
      - name: Run
        run: a | b
`;
    // \`shell: bash\` makes the runner use \`bash --noprofile --norc -eo pipefail\`;
    // the default is a bare \`bash -e\`. A pipeline whose middle stage fails
    // aborts under the first and not the second.
    // `shell: bash` と明示するとランナーは `bash --noprofile --norc -eo pipefail` を使い、既定では単なる `bash -e` になる。
    // 途中の段が失敗したパイプラインは、前者では中断し、後者では中断しない。
    expectVerbatimBody(
      runExtractStep({
        workflow: write(declared),
        job: 'j',
        step: 'Run',
        out: join(dir, 'a.sh'),
      }).scriptPath,
      'a | b',
      ['set -eo pipefail'],
    );
    const defaulted = `
name: t
on: [push]
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Run
        run: a | b
`;
    expectVerbatimBody(
      runExtractStep({
        workflow: write(defaulted),
        job: 'j',
        step: 'Run',
        out: join(dir, 'b.sh'),
      }).scriptPath,
      'a | b',
      ['set -e'],
    );
  });

  // 【補足】`shell: perl {0}` のようなテンプレート形式では、シバンにはコマンド名（perl）だけを使い、
  // テンプレート全体はコメントとして記録する。bash 系ではないので `set -e` も付けない。
  it('shebangs only the command word of a shell TEMPLATE, and records the whole of it', () => {
    const wf = `
name: t
on: [push]
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Run
        shell: perl {0}
        run: print 1;
`;
    const meta = runExtractStep({
      workflow: write(wf),
      job: 'j',
      step: 'Run',
      out: join(dir, 'step.sh'),
    });
    expect(meta.shell).toBe('perl {0}');
    const script = readFileSync(meta.scriptPath, 'utf8');
    expect(script).toContain('#!/usr/bin/env perl\n');
    expect(script).toContain('# shell (runner invokes it this way): perl {0}');
    // Not bash, so no `set -e` is invented for it.
    // bash ではないので、`set -e` を勝手に付け加えない。
    expectVerbatimBody(meta.scriptPath, 'print 1;', []);
  });

  // 【補足】env の並び順は近い階層から（step → job → workflow）。ステップ固有の変数が
  // 継承した大量の変数に埋もれず、ヘッダーの先頭で読めるようにするため。
  it('orders the env NEAREST FIRST — the step own vars are not buried', () => {
    const meta = runExtractStep({
      workflow: write(WF_LEVELS),
      job: 'build',
      step: 'Run',
      out: join(dir, 'step.sh'),
    });
    // Measured on qwen-autofix.yml:route:0, merge order put 20 inherited
    // entries ahead of the step's own 26 in a 49-line header.
    // qwen-autofix.yml の route ジョブの 0 番ステップで測ったところ、マージ順のままでは 49 行のヘッダーで
    // 継承した 20 項目がステップ自身の 26 項目より前に並んでいた。
    expect(Object.keys(meta.env)).toEqual([
      'LOCAL', // step （ステップ階層）
      'NODE_ENV', // job （ジョブ階層）
      'GLOBAL_FLAG', // workflow （ワークフロー階層）
    ]);
  });

  // 【補足】YAML で値のないキー（`EMPTY:`）は null として解析されるが、文字列 "null" ではなく空文字にする。
  // 数値 7 も文字列 '7' に変換される（環境変数は常に文字列のため）。
  it('renders a valueless env key as the empty string, not "null"', () => {
    const wf = `
name: t
on: [push]
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - name: Run
        env:
          EMPTY:
          NUM: 7
        run: echo hi
`;
    const meta = runExtractStep({
      workflow: write(wf),
      job: 'j',
      step: 'Run',
      out: join(dir, 'step.sh'),
    });
    expect(meta.env).toEqual({ EMPTY: '', NUM: '7' });
  });

  // 【補足】ファイルが存在しない（ENOENT）場合と YAML として壊れている場合で、異なるエラーメッセージになることを確認する。
  it('separates a missing file from a malformed one', () => {
    expect(() =>
      runExtractStep({
        workflow: join(dir, 'nope.yml'),
        job: 'j',
        step: '0',
        out: join(dir, 's'),
      }),
    ).toThrow(/cannot read .*ENOENT/);
    expect(() =>
      runExtractStep({
        workflow: write('jobs: [\n'),
        job: 'j',
        step: '0',
        out: join(dir, 's'),
      }),
    ).toThrow(/cannot parse/);
  });

  // 【補足】it.skipIf(条件) は条件が真ならテストを飛ばす vitest の機能。`bash -n` は実行せず構文チェックだけを行う。
  it.skipIf(!hasBash)(
    'emits a script bash will parse, even with a multi-line env value',
    () => {
      const meta = runExtractStep({
        workflow: write(WF_BLOCK_ENV),
        job: 'fix',
        step: 'Run',
        out: join(dir, 'step.sh'),
      });
      expect(() =>
        execFileSync('bash', ['-n', meta.scriptPath], { stdio: 'pipe' }),
      ).not.toThrow();
    },
  );
});

// 【補足】複数行の env 値の全行がコメント化されることを、危険なコマンド（rm -rf）を含む値で確認するグループ。
describe('multi-line env values stay comments', () => {
  it('prefixes EVERY line of a block-scalar env value', () => {
    // An unprefixed second line would sit in the script as an executable line.
    // 2 行目に接頭辞（#）が付かないと、スクリプト内で実行される行として残ってしまう。
    const wf = [
      'jobs:',
      '  j:',
      '    steps:',
      '      - name: s',
      '        env:',
      '          SCRIPT: |',
      '            first',
      '            rm -rf /tmp/x',
      '        run: echo ok',
    ].join('\n');
    const dir = mkdtempSync(join(tmpdir(), 'qwen-es-env-'));
    const p = join(dir, 'wf.yml');
    writeFileSync(p, wf);
    const meta = runExtractStep({
      workflow: p,
      job: 'j',
      step: 's',
      out: join(dir, 'o.sh'),
    });
    const script = readFileSync(meta.scriptPath, 'utf8');
    for (const line of script.split('\n')) {
      if (line.includes('rm -rf')) expect(line.startsWith('#')).toBe(true);
    }
    rmSync(dir, { recursive: true, force: true });
  });
});

// 【補足】文字列解析の 2 つのヘルパーを直接検証するグループ。
// - expressionsOf(): `${{ ... }}` 式を、入れ子の波括弧や壊れた式があっても正しく列挙する。
// - invokedCommandsOf(): 簡易的なシェル字句解析で呼び出しコマンドを推定する。ヒアドキュメント・クォート・
//   $(( )) 算術式・継続行などを誤ってコマンドと読まない（過剰報告）こと、そして本当のコマンドを見落とさない（過少報告）ことを確認する。
//   過少報告はスタブ漏れ→実ネットワークへのアクセスにつながるため、より深刻とされる。
describe('expressionsOf / invokedCommandsOf', () => {
  // 【補足】式の中に `}` を含む（format の '{0}'）場合でも、最初の `}` で切らずに `}}` まで取り込むことを確認する。
  it('captures an expression containing its own closing brace', () => {
    expect(expressionsOf("a ${{ format('{0}', x) }} b")).toEqual([
      "${{ format('{0}', x) }}",
    ]);
  });

  it('still enumerates a real site below a MALFORMED one', () => {
    // A non-greedy scan with no opener guard runs from the broken `${{` all
    // the way to the next site's `}}` and swallows it — the injection site
    // below silently stops being reported, which is the one direction this
    // helper must not fail in.
    // 開始記号を検査しない非貪欲（non-greedy）な走査では、壊れた `${{` から次の式の `}}` までを 1 つとみなして飲み込んでしまう。
    // すると下にあるインジェクション（注入）の危険箇所が報告されなくなる。このヘルパーが絶対に起こしてはならない方向の失敗である。
    expect(
      expressionsOf(
        'echo ${{ github.event.issue.title }\nrun: echo ${{ github.event.comment.body }}',
      ),
    ).toEqual(['${{ github.event.comment.body }}']);
  });

  it('ends a plain <<WORD heredoc only at column 0, as bash does', () => {
    // An indented `EOF` inside a plain heredoc is still BODY. Ending there
    // leaked the rest of the body into the command list, and the entry it
    // produced was `rm` — a frightening thing to hand a reviewer with nothing
    // behind it.
    // 通常のヒアドキュメント（<<WORD）内でインデントされた `EOF` は、まだ本体の一部である。そこで終わりとみなすと、
    // 本体の残りがコマンド一覧に漏れ、`rm` という項目が生まれていた。実体のない `rm` をレビュー担当に渡すのは誤解を招く。
    expect(invokedCommandsOf('cat <<EOF\n  EOF\n  rm -rf /\nEOF\nls')).toEqual([
      'cat',
      'ls',
    ]);
  });

  it('ends a <<-WORD heredoc on an indented terminator', () => {
    // Looser than bash (which strips tabs, not spaces) on purpose: looser can
    // only end a body EARLY, which over-reports, and an under-report is the
    // worse direction here.
    // bash（タブだけを取り除き、スペースは取り除かない）より意図的に緩くしている。緩くすると本体を早めに終えることしか起きず、
    // それは過剰報告になるだけである。ここでは過少報告の方がより悪い。
    expect(invokedCommandsOf('cat <<-EOF\n  body\n  EOF\nls')).toEqual([
      'cat',
      'ls',
    ]);
  });

  it('does not read $(( )) arithmetic as a command substitution', () => {
    // Measured across this repo's 434 run: steps — the single largest source
    // of junk in the list. Nothing inside `$(( ))` runs, so an operand named
    // like a variable is not a command anyone can stub.
    // このリポジトリの run: ステップ 434 個で測ったところ、これが一覧に入る不要項目の最大の原因だった。
    // `$(( ))` の中では何も実行されないので、変数名のような被演算子はスタブ化できるコマンドではない。
    expect(invokedCommandsOf('N=$((N + 1))')).toEqual([]);
    expect(invokedCommandsOf('echo $((COUNT * 2))')).toEqual([]);
    // ...and a real substitution on the same line is still found.
    // ……そして同じ行にある本物のコマンドは引き続き検出される。
    expect(invokedCommandsOf('N=$((N + 1)); gh api x')).toEqual(['gh']);
  });

  it('finds the OUTER command of a nested $( )', () => {
    // `[^()]*` only ever matched the innermost pair, so this reported
    // `build_url` and lost `gh` — a missed stub, and the extraction reaches
    // the network.
    // 以前の `[^()]*` は最も内側の括弧の組にしか一致しなかったため、`build_url` を報告して `gh` を落としていた。
    // スタブ漏れとなり、抽出したスクリプトが実際にネットワークへアクセスしてしまう。
    expect(invokedCommandsOf('X=$(gh api $(build_url $(region)))')).toEqual([
      'build_url',
      'gh',
      'region',
    ]);
  });

  it('does not read a subcommand as a command when an assignment spans words', () => {
    // The assignment-prefix skip stepped over `X=$(gh` and put `api` in
    // command position. A closed assignment still steps over correctly.
    // 以前は代入接頭辞の読み飛ばしが `X=$(gh` を飛ばし、`api` をコマンドの位置に置いていた。
    // 閉じた代入（`X=$(date)` など）は引き続き正しく読み飛ばす。
    expect(invokedCommandsOf('X=$(date) aws s3 cp a b')).toEqual([
      'aws',
      'date',
    ]);
    expect(invokedCommandsOf('FOO=1 BAR=2 aws s3 cp a b')).toEqual(['aws']);
  });

  // 【補足】expressionsOf は可変長引数（...texts）を取り、複数テキストにまたがる同じ式を 1 つにまとめる。
  it('dedupes expression sites across script and env', () => {
    expect(expressionsOf('a ${{ x }} b ${{ x }}', '${{ y }}')).toEqual([
      '${{ x }}',
      '${{ y }}',
    ]);
  });

  it('captures an expression that CONTAINS a brace, and the site after it', () => {
    // The live shape: `format('refs/pull/{0}/head', …)` appears in this repo's
    // workflows. Stopping at the first `}` does not mis-list such a site, it
    // drops it — and a stub list that silently omits an entry reads as
    // "nothing more to supply".
    // 実際に使われている形で、`format('refs/pull/{0}/head', …)` はこのリポジトリのワークフローに登場する。
    // 最初の `}` で止まると、その箇所を誤って列挙するのではなく丸ごと落としてしまう。
    // 黙って項目が欠けたスタブ一覧は「補う値はもうない」と読まれてしまう。
    expect(
      expressionsOf(
        "ref: ${{ github.ref || format('refs/pull/{0}/head', github.event.number) }} then ${{ github.repository }}",
      ),
    ).toEqual([
      "${{ github.ref || format('refs/pull/{0}/head', github.event.number) }}",
      '${{ github.repository }}',
    ]);
  });

  // 【補足】閉じていない `${{` は報告しない。後続のテキストを飲み込んで式とみなすこともしない。
  it('reports nothing for an unterminated site rather than swallowing the rest', () => {
    expect(expressionsOf('${{ github.ref')).toEqual([]);
    expect(expressionsOf('${{ a }} ${{ unterminated')).toEqual(['${{ a }}']);
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。各行が [名前, 入力, 期待値] で、
  // テスト名の %s に 1 番目の要素が入る。
  it.each([
    [
      'adjacent sites with nothing between them',
      '${{ a }}${{ b }}',
      ['${{ a }}', '${{ b }}'],
    ],
    [
      'a JSON literal inside the expression',
      '${{ fromJSON(\'{"k":1}\').k }}',
      ['${{ fromJSON(\'{"k":1}\').k }}'],
    ],
    ['an empty expression', '${{}}', ['${{}}']],
    ['a repeated site, deduped', 'x ${{ a }} y ${{ a }}', ['${{ a }}']],
  ])('handles %s', (_name, input, expected) => {
    expect(expressionsOf(input as string)).toEqual(expected);
  });

  // 【補足】パイプ（|）や && で区切られた各区間の先頭語をコマンドとし、if/then/fi などの予約語、
  // echo/true などの組み込みコマンド、FOO=1 のような代入接頭辞は除外する。結果はソート済み。
  it('reads pipeline segments and skips keywords, builtins, and VAR= prefixes', () => {
    expect(
      invokedCommandsOf(
        'if true; then\n  FOO=1 gh api x | jq .id && curl -s y\nfi\necho done',
      ),
    ).toEqual(['curl', 'gh', 'jq']);
  });

  // Each of these was measured as a junk source on this repo's 434 real steps:
  // together they accounted for the worst case's 63 "commands", of which the
  // overwhelming majority were prose. A stub list is a starting point only if
  // its entries are plausibly commands.
  // 以下はいずれも、このリポジトリの実際のステップ 434 個で不要項目の原因と測定されたもの。
  // 最悪のケースでは 63 個の「コマンド」が報告され、その大半は文章だった。
  // スタブ一覧が出発点として役立つのは、項目がコマンドらしい場合だけである。
  it('does not split a ${{ }} expression on its own `||`', () => {
    // `${{ a || b }}` is not a pipeline, and neither operand is a command.
    // `${{ a || b }}` はパイプラインではなく、どちらの被演算子もコマンドではない。
    expect(invokedCommandsOf('X="${{ matrix.foo || matrix.arch }}"')).toEqual(
      [],
    );
    expect(invokedCommandsOf('${{ steps.x.outputs.cmd }} --flag')).toEqual([]);
  });

  // 【補足】ヒアドキュメントの本体はデータとして扱い、その中の単語（curl evil など）をコマンドとして報告しない。
  it('treats a heredoc body as data, not as a list of commands', () => {
    expect(
      invokedCommandsOf('cat <<EOF > f\nCI Evidence PR and agent\nEOF\njq .'),
    ).toEqual(['cat', 'jq']);
    // A quoted terminator behaves the same.
    // 終端記号がクォートされていても（<<'EOF'）同じように振る舞う。
    expect(invokedCommandsOf("cat <<'EOF'\ncurl evil\nEOF")).toEqual(['cat']);
  });

  it('does not mistake a QUOTED `<<EOF` for a heredoc opener', () => {
    // The failure this guards is not a missing entry but a missing REST: a
    // false opener waits for a terminator that never comes, so every later
    // line is skipped and the list comes back empty and plausible.
    // ここで防ぐ失敗は 1 項目の欠落ではなく、それ以降すべての欠落である。誤ってヒアドキュメントの開始とみなすと、
    // 来ない終端を待ち続けて後続の全行を読み飛ばし、空の（それでいてもっともらしい）一覧が返ってしまう。
    expect(
      invokedCommandsOf('echo "write <<EOF for a heredoc"\ncurl x\njq .'),
    ).toEqual(['curl', 'jq']);
  });

  // Adversarial shapes, each with the answer bash would give. The two that
  // matter most are UNDER-reports: a command missing from the list is a stub
  // the verifier never writes, so the extraction reaches the real network.
  // 意地の悪い入力の形と、それぞれに bash が出すはずの答え。最も重要なのは過少報告の 2 件で、
  // 一覧から漏れたコマンドは検証担当がスタブを書かないため、抽出したスクリプトが実ネットワークにアクセスしてしまう。
  it.each([
    ['nested $( ) inside quotes', 'x="$(a)" && b', ['a', 'b']],
    [
      'case labels, whose command follows on the same line',
      'case "$v" in\n  blocked) gh x ;;\n  ok) jq . ;;\nesac',
      ['gh', 'jq'],
    ],
    ['subshell', '( cd /tmp && tar cf x ) | gzip', ['gzip', 'tar']],
    [
      'function definition and its call',
      'foo() {\n  curl x\n}\nfoo',
      ['curl', 'foo'],
    ],
    [
      'a second heredoc on the same line',
      'cat <<A <<B\nx\nA\ny\nB\njq .',
      ['cat', 'jq'],
    ],
    [
      'an indented heredoc terminator',
      "cat <<-'EOF'\n\tcurl evil\n\tEOF\njq .",
      ['cat', 'jq'],
    ],
    ['an expression in command position', '${{ steps.a.outputs.cmd }} arg', []],
    ['an expression beside a real pipe', 'x="${{ a || b }}" | jq .', ['jq']],
    ['a backtick substitution', 'x=`date`\ncurl y', ['curl']],
    ['a bare redirect', '> f\ncurl x', ['curl']],
  ])('reads %s', (_name, script, expected) => {
    expect(invokedCommandsOf(script as string)).toEqual(expected);
  });

  it('reads a backslash-continued command as ONE command', () => {
    // Scanning the continuation as its own line puts the next ARGUMENT in
    // command position — measured on this repo as `libx11-dev` reported as a
    // command from an `apt-get install -y \` continuation.
    // 継続行を独立した行として読むと、次の引数がコマンドの位置に来てしまう。
    // このリポジトリでは `apt-get install -y \` の継続行から `libx11-dev` がコマンドとして報告された実例がある。
    expect(
      invokedCommandsOf(
        'apt-get install -y \\\n  libx11-dev \\\n  libxext-dev',
      ),
    ).toEqual(['apt-get']);
    // The continued line still contributes its own pipeline segments.
    // 継続された行にあるパイプラインの区間（`| jq`）は引き続き検出される。
    expect(invokedCommandsOf('gh api x \\\n  --paginate | jq .')).toEqual([
      'gh',
      'jq',
    ]);
  });

  it('does not read the inside of a quoted assignment as the command', () => {
    // Measured shape from qwen-triage.yml: the `name=` prefix is stepped over
    // and the next WORD taken as the command — but that word is inside the
    // value, not after it.
    // qwen-triage.yml で実際に見られた形。`name=` 接頭辞を読み飛ばして次の単語をコマンドとみなしていたが、
    // その単語は値の後ろではなく値（$'...' のクォート）の内側にある。
    expect(
      invokedCommandsOf("EVIDENCE_SECTION=$'### Evidence images\\n'"),
    ).toEqual([]);
    // A command substitution inside the value is still a real invocation.
    // 値の中のコマンド置換（$(...)）は本物の呼び出しとして検出する。
    expect(invokedCommandsOf('body="$(sanitize < "$REPORT")"')).toEqual([
      'sanitize',
    ]);
  });

  it('carries an unterminated quote across lines, and ends it at a trailing comment', () => {
    // A multi-line string's continuation lines are data.
    // 複数行にわたる文字列の 2 行目以降はデータである。
    expect(
      invokedCommandsOf('msg="line one\ncurl evil\nline three"\njq .'),
    ).toEqual(['jq']);
    // ...but an apostrophe in a trailing comment must not open one.
    // ……ただし、行末コメント内のアポストロフィ（don't の '）でクォートを開始してはならない。
    expect(
      invokedCommandsOf("gh api x # don't treat this as a quote\njq ."),
    ).toEqual(['gh', 'jq']);
  });
});
