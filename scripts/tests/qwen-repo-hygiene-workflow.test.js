/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: 週次の「リポジトリ衛生パトロール」ワークフロー
// （.github/workflows/repo-hygiene.yml）と、そこから呼ばれる AI エージェント実行スクリプト
// （.qwen/skills/repo-hygiene/scripts/run-agent.mjs）のテスト。ワークフローは
//   dedup（既存の hygiene PR があれば中止）→ scan（読み取り専用で findings.json を作る）
//   → fix（findings を読み修正コミット、サイズゲート、サンドボックスでの独立検証、PR 作成）
// の構成。テストは 4 系統: (1) YAML テキストに安全上重要な設定が含まれるかの静的検証、
// (2) サイズゲートの bash を実 git リポジトリで実行する検証、(3) ステップ内の `node -e` 埋め込み
// プログラム（findings.json の帳簿付け）を切り出して実行する検証、(4) run-agent.mjs を
// qwen CLI のスタブ（偽バイナリ）で動かす検証。YAML は parse せず正規表現で文字列として扱う点に注意。
// gitAvailable: git が無い環境では実 git を使うテストをスキップするためのフラグ。
const workflow = readFileSync('.github/workflows/repo-hygiene.yml', 'utf8');
const runnerScriptPath = '.qwen/skills/repo-hygiene/scripts/run-agent.mjs';
const gitAvailable = spawnSync('git', ['--version']).status === 0;

// 【補足】文字列を正規表現の中でリテラルとして使えるよう特殊文字をエスケープする（Java の Pattern.quote 相当）。
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 【補足】ワークフロー YAML テキストから `- name: '<name>'` で始まるステップのテキストを切り出す。
// 終端は「次の `- name:`」か「インデント 2 のキー（次のジョブ）」かファイル末尾（先読み (?=...) で判定）。
// 見つからなければ空文字を返すので、呼び出し側の toContain が失敗して気づける。
function step(name) {
  const escaped = escapeRegExp(name);
  const match = workflow.match(
    new RegExp(
      `\\n\\s+- name:\\s*(['"])${escaped}\\1[\\s\\S]*?(?=\\n\\s+- name:\\s*['"]|\\n\\s{2}[a-zA-Z0-9_-]+:|$)`,
    ),
  );
  return match?.[0] ?? '';
}

// 【補足】`\n  <name>:`（インデント 2 = jobs 直下）から次の同レベルのキーまでをジョブのテキストとして切り出す。
function job(name) {
  const start = workflow.indexOf(`\n  ${name}:`);
  if (start === -1) {
    return '';
  }
  const nextJob = workflow.slice(start + 1).search(/\n {2}\S/);
  return nextJob === -1
    ? workflow.slice(start)
    : workflow.slice(start, start + 1 + nextJob);
}

// The body of a step's `run: |-` block, dedented to column zero.
// 日本語: ステップの `run: |-` ブロック本体を、行頭の字下げ（10 スペース）を取り除いて返す。
// 【補足】取り出した bash をファイルに書いて実際に実行するために使う。
function stepBody(name) {
  const body = step(name).match(/run: \|-\n([\s\S]*)$/)?.[1] ?? '';
  return body.replace(/^ {10}/gm, '');
}

// Every embedded `node -e '...'` program in a step, selected by a marker
// substring unique to the block we want. None of the bookkeeping programs
// contain a single quote, so the first whitespace-then-quote line after the
// opening `node -e '` is the real closing delimiter.
// 日本語: ステップ内に埋め込まれた `node -e '...'` プログラムのうち、目的のブロックにだけ含まれる
// 目印文字列（marker）で選んだものを返す。帳簿付け用プログラムはどれもシングルクォートを含まないので、
// `node -e '` の後に最初に現れる「空白＋クォートだけの行」が本当の閉じ区切りになる。
function nodeBlock(stepText, marker) {
  const re = /node -e '\n([\s\S]*?)\n[ \t]*'/g;
  let match;
  while ((match = re.exec(stepText)) !== null) {
    if (match[1].includes(marker)) {
      return match[1];
    }
  }
  return '';
}

// 【補足】一時ディレクトリを作って fn に渡し、成功・失敗に関わらず finally で必ず削除するヘルパー
// （Java の try-with-resources に近い使い方）。
function withTmpDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'repo-hygiene-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 【補足】findings.json の 1 件分（修正候補）のフィクスチャ。id 以外は中身を問わないダミー値。
// 実運用ではコミットメッセージ末尾の `[id]` とこの id が対応付けられる。
const fixtureFix = (id) => ({
  id,
  rootCause: 'r',
  evidence: 'e',
  whyReal: 'w',
  minimalFix: 'm',
});

// 【補足】findings.json の構造は { fixes: 修正する候補, reportOnly: 修正せず報告だけする候補 }。
// seedFindings で初期状態を書き、readFindings で処理後の状態を読む。
function seedFindings(workdir, fixes, reportOnly = []) {
  writeFileSync(
    join(workdir, 'findings.json'),
    JSON.stringify({ fixes, reportOnly }, null, 2),
  );
}

function readFindings(workdir) {
  return JSON.parse(readFileSync(join(workdir, 'findings.json'), 'utf8'));
}

// 【補足】nodeBlock() で切り出した JS を、現在の Node 実行ファイル（process.execPath）で `-e` 実行する。
// WORKDIR などの環境変数で入力を与える（ワークフロー上での実行を再現）。
function runNodeBlock(script, workdir, env = {}) {
  return spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env: { ...process.env, WORKDIR: workdir, ...env },
  });
}

// 【補足】本物の qwen CLI の代わりに run-agent.mjs から起動される偽バイナリ（スタブ）を作る。
// 中身は与えた JS 行で、終了コードや出力を自由に制御できる。chmod 0o755 で実行可能にする。
function writeQwenStub(dir, lines = []) {
  const stub = join(dir, 'qwen-stub.mjs');
  writeFileSync(stub, ['#!/usr/bin/env node', ...lines, ''].join('\n'));
  chmodSync(stub, 0o755);
  return stub;
}

// A stub that learns its workdir from the runner's prompt (the runner embeds
// `--workdir <dir>` in the Invocation line; the skill body only ever uses the
// `<workdir>` placeholder, so the first literal match is the real one).
// 日本語: ランナーのプロンプトから workdir を読み取るスタブ（ランナーは Invocation 行に `--workdir <dir>` を
// 埋め込む。スキル本文は `<workdir>` というプレースホルダしか使わないので、最初のリテラル一致が本物）。
// 【補足】スタブが workdir に failure.md や findings.json を書く「エージェントの振る舞い」を再現するために使う。
function writeWorkdirStub(dir, lines) {
  return writeQwenStub(dir, [
    "import { writeFileSync } from 'node:fs';",
    "const prompt = process.argv[process.argv.indexOf('--prompt') + 1] ?? '';",
    'const workdir = prompt.match(/--workdir (\\S+)/)?.[1];',
    ...lines,
  ]);
}

// 【補足】run-agent.mjs を子プロセスで起動する。timeout 15 秒でテストのハングを防ぐ。
// runScan はその scan モード版のショートカット。
function runRunner(args, env = {}) {
  return spawnSync(process.execPath, [runnerScriptPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 15_000,
  });
}

function runScan(dir, stub, extraArgs = []) {
  return runRunner([
    '--mode',
    'scan',
    '--workdir',
    dir,
    '--qwen-bin',
    stub,
    ...extraArgs,
  ]);
}

// The gate step runs `sed -i -e EXPR` (GNU style) as its rebase editor. The
// workflow only ever executes on ubuntu-latest, but this suite also runs in
// the macOS merge-queue job, where BSD sed needs `sed -i '' -e EXPR`. Shim
// `sed` on darwin only; on GNU sed the passthrough leaves production behavior
// untouched.
// 日本語: ゲートステップはリベースのエディタとして `sed -i -e EXPR`（GNU 形式）を実行する。ワークフロー自体は
// ubuntu-latest でしか動かないが、このスイートは macOS のマージキュージョブでも動き、BSD sed では
// `sed -i '' -e EXPR` が必要。darwin のときだけ `sed` を差し替えるシムを PATH の先頭に置く。
// GNU sed では素通しなので本番の挙動には影響しない。
function withGnuSed(env, root) {
  if (process.platform !== 'darwin') {
    return env;
  }
  const bin = join(root, 'gnu-sed-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'sed'),
    [
      '#!/bin/sh',
      'if [ "$1" = "-i" ]; then',
      '  shift',
      '  exec /usr/bin/sed -i \'\' "$@"',
      'fi',
      'exec /usr/bin/sed "$@"',
      '',
    ].join('\n'),
  );
  chmodSync(join(bin, 'sed'), 0o755);
  return { ...env, PATH: `${bin}:${env.PATH ?? ''}` };
}

describe('repo-hygiene workflow structure', () => {
  // 【補足】ワークフロー YAML の構造・権限・安全設定を文字列の有無で固定する静的テスト群。
  it('splits the patrol into a read-only scan phase and a writing fix phase', () => {
    // 【補足】週次 cron（月曜 03:00 UTC）、同時実行グループ、作業ディレクトリと、scan/fix の 2 フェーズ分割を確認。
    expect(workflow).toContain("cron: '0 3 * * 1'");
    expect(workflow).toContain("group: 'repo-hygiene'");
    expect(workflow).toContain("WORKDIR: '/tmp/hygiene'");

    const scanJob = job('scan');
    const fixJob = job('fix');
    expect(scanJob).toBeTruthy();
    expect(fixJob).toBeTruthy();
    // The fix phase only runs on a successful scan, and reads the scan's
    // findings artifact rather than re-scanning.
    // 日本語: fix フェーズは scan が成功したときだけ動き、再スキャンせず scan の findings アーティファクトを読む。
    expect(fixJob).toContain("needs.scan.result == 'success'");
    expect(fixJob).toContain("needs: 'scan'");
    expect(fixJob).toContain('Download scan findings');

    // Both phases are read-only at the permissions level; the push uses the
    // bot PAT, never a workflow write token.
    // 日本語: 権限レベルでは両フェーズとも読み取り専用。push は bot の PAT で行い、ワークフローの書き込みトークンは使わない。
    expect(scanJob).toContain("contents: 'read'");
    expect(fixJob).toContain("contents: 'read'");
  });

  it('skips the whole patrol while a hygiene PR is already open', () => {
    // 【補足】hygiene/ ブランチの PR が開いている間は重複 PR を作らないよう、パトロール全体をスキップすることを確認。
    const dedupJob = job('dedup');
    expect(dedupJob).toContain('gh pr list');
    expect(dedupJob).toContain('startswith("hygiene/")');
    expect(dedupJob).toContain('open_prs_present=true');
    // Both downstream jobs gate on the dedup output.
    // 日本語: 下流の両ジョブとも dedup の出力で実行可否を判定する。
    expect(job('scan')).toContain(
      "needs.dedup.outputs.open_prs_present == 'false'",
    );
    expect(workflow).toContain(
      "steps.dedup.outputs.open_prs_present == 'false'",
    );
  });

  it('bounds every job and the long agent steps with timeouts', () => {
    // 【補足】AI エージェントが止まらなくてもランナーを占有し続けないよう、ジョブとステップに上限時間があることを確認。
    expect(job('dedup')).toContain('timeout-minutes: 5');
    expect(job('scan')).toContain('timeout-minutes: 120');
    expect(job('fix')).toContain('timeout-minutes: 180');
    expect(step('Run scan agent')).toContain('timeout-minutes: 70');
    expect(step('Run fix agent')).toContain('timeout-minutes: 80');
  });

  it('keeps the scan agent read-only (no commit/add/push, no permissions block)', () => {
    // 【補足】scan エージェントに許可するシェルコマンドは git diff/log 等の読み取り系だけで、commit/add/push は許さない。
    const scanStep = step('Run scan agent');
    expect(scanStep).toContain('"run_shell_command(git diff)"');
    expect(scanStep).toContain('"run_shell_command(git log)"');
    expect(scanStep).not.toContain('run_shell_command(git commit)');
    expect(scanStep).not.toContain('run_shell_command(git add)');
    expect(scanStep).not.toContain('run_shell_command(git push)');
    // Only the fix agent carries an allow/deny permissions block.
    // 日本語: allow/deny の permissions ブロックを持つのは fix エージェントだけ。
    expect(scanStep).not.toContain('"permissions"');
    expect(step('Run fix agent')).toContain('"permissions"');
  });

  it('lets the fix agent commit but never push, and denies build/config writes', () => {
    const fixStep = step('Run fix agent');
    expect(fixStep).toContain('"run_shell_command(git commit)"');
    expect(fixStep).toContain('"run_shell_command(git add)"');
    expect(fixStep).not.toContain('run_shell_command(git push)');
    // The deny list keeps the agent off the workflow, the lockfiles, and the
    // build/lint/test config that verification later relies on.
    // 日本語: deny リストで、エージェントがワークフロー・ロックファイル、および後の検証が依存する
    // build/lint/test 設定を書き換えられないようにする（検証自体を骨抜きにされるのを防ぐ）。
    for (const denied of [
      'write_file(/.github/**)',
      'write_file(/.git/**)',
      'write_file(**/package.json)',
      'write_file(**/package-lock.json)',
      'write_file(**/pnpm-lock.yaml)',
      'write_file(**/pnpm-workspace.yaml)',
      'write_file(**/.pnpmfile.mjs)',
      'write_file(**/eslint.config.*)',
      'write_file(**/vitest.config.*)',
      'write_file(**/vite.config.*)',
      'write_file(**/tsconfig.json)',
    ]) {
      expect(fixStep).toContain(`"${denied}"`);
    }
  });

  it('refuses to fix from a scan that reported it was blocked or malformed', () => {
    // 【補足】scan が failure.md を書いた（ブロックされた）場合や findings.json が空・不正 JSON・形式違いの場合は
    // fix に進まないことを、Validate findings ステップの条件文で確認。
    const validate = step('Validate findings');
    expect(validate).toContain('if [[ -s "${WORKDIR}/failure.md" ]]; then');
    expect(validate).toContain(
      'if [[ ! -s "${WORKDIR}/findings.json" ]]; then',
    );
    expect(validate).toContain('if ! jq -e . "${WORKDIR}/findings.json"');
    expect(validate).toContain(
      '(.fixes | type == "array") and (.reportOnly | type == "array")',
    );
  });

  it('executes agent-written code only inside a network-less sandbox', () => {
    // 【補足】エージェントが書いたコードは信頼できないので、typecheck/build/lint は docker のサンドボックス
    // （ネットワークなし、全 capability 削除、権限昇格禁止）でのみ実行することを確認。
    const verify = step('Independent verification');
    expect(verify).toContain('--network none');
    expect(verify).toContain('--cap-drop ALL');
    expect(verify).toContain('--security-opt no-new-privileges');
    expect(verify).toContain('--init --rm -i');
    // The code-touching checks run inside the image, not on the bare runner.
    // 日本語: コードに触れるチェックはランナー上ではなくイメージ内で実行する。
    expect(verify).toContain(
      'docker run "${SANDBOX_ARGS[@]}" "${QWEN_SANDBOX_IMAGE}" bash -c \'npm run typecheck\'',
    );
    expect(verify).toContain(
      'docker run "${SANDBOX_ARGS[@]}" "${QWEN_SANDBOX_IMAGE}" bash -c \'npm run build\'',
    );
    expect(verify).toContain(
      'docker run "${SANDBOX_ARGS[@]}" "${QWEN_SANDBOX_IMAGE}" bash -c \'npm run lint\'',
    );
    // Gate scripts are re-staged from the trusted checkout right before
    // verification, so an agent write to RUNNER_TEMP cannot redefine a gate.
    // 日本語: ゲート用スクリプトは検証直前に信頼済みチェックアウトから配置し直すので、エージェントが
    // RUNNER_TEMP に書き込んでもゲートを再定義できない。
    expect(verify).toContain(
      'cp .github/scripts/check-settings-schema.sh "${RUNNER_TEMP}/check-settings-schema.sh"',
    );
    expect(verify).toContain(
      'cp .github/scripts/check-autofix-contracts.sh "${RUNNER_TEMP}/check-autofix-contracts.sh"',
    );
    expect(verify).toContain(
      'cp .github/scripts/resolve-owning-packages.sh "${RUNNER_TEMP}/resolve-owning-packages.sh"',
    );
    // WORKDIR holds the PR title/body and findings.json the publish and issue
    // steps consume after verification, so it is mounted read-only: sandboxed
    // code must not rewrite the prose the bot later publishes. HOME and the npm
    // cache live in a dedicated read-write scratch dir instead of WORKDIR.
    // 日本語: WORKDIR には検証後に公開・issue ステップが使う PR タイトル/本文と findings.json があるので
    // 読み取り専用でマウントする: サンドボックス内のコードが、bot が後で公開する文章を書き換えてはならない。
    // HOME と npm キャッシュは WORKDIR ではなく専用の読み書き可能な作業ディレクトリに置く。
    expect(verify).toContain(
      '--mount "type=bind,src=${WORKDIR},dst=${WORKDIR},readonly"',
    );
    expect(verify).toContain('SANDBOX_SCRATCH="${WORKDIR}-sandbox"');
    expect(verify).toContain(
      '--mount "type=bind,src=${SANDBOX_SCRATCH},dst=${SANDBOX_SCRATCH}"',
    );
    expect(verify).toContain('-e "HOME=${SANDBOX_SCRATCH}/sandbox-home"');
    expect(verify).toContain(
      '-e "npm_config_cache=${SANDBOX_SCRATCH}/npm-cache"',
    );
    expect(verify).not.toContain('HOME=${WORKDIR}/');
    expect(verify).not.toContain('npm_config_cache=${WORKDIR}/');
  });

  it('pushes from a clean clone with neutralized git config and bypassed hooks', () => {
    // 【補足】エージェントが仕込んだ git 設定や hooks が push 時に動かないよう、グローバル/システム設定を
    // /dev/null にし、クリーンなクローンから --no-verify（hooks を実行しない）で push することを確認。
    const publish = step('Push and open PR');
    expect(publish).toContain('export GIT_CONFIG_GLOBAL=/dev/null');
    expect(publish).toContain('export GIT_CONFIG_SYSTEM=/dev/null');
    expect(publish).toContain(
      'git clone --no-checkout "file://${GITHUB_WORKSPACE}" "${PUSH_DIR}"',
    );
    expect(publish).toContain('push --no-verify');
    // The PAT rides only on the push command line, never into a config file.
    // 日本語: PAT は push のコマンドラインにだけ載せ、設定ファイルには決して書かない。
    expect(publish).toContain(
      'https://x-access-token:${GITHUB_TOKEN}@github.com/${REPO}.git',
    );
  });
});

describe('repo-hygiene size gate', () => {
  // 【補足】サイズゲート: エージェントの 1 コミット（1 修正）が大きすぎる場合（本番ファイル 4 個以上 or
  // 本番差分 101 行以上）にそのコミットを捨てる仕組みのテスト。docs・*.md・テストは数えない。
  it('pins the per-commit caps, the production-only exclude, and a single full-SHA rebase', () => {
    const gate = step('Gate on agent outcome');
    expect(gate).toContain("MAX_FILES_PER_FIX='3'");
    expect(gate).toContain("MAX_LINES_PER_FIX='100'");
    expect(gate).toContain(
      "PROD_EXCLUDE='(^docs/|\\.md$|\\.test\\.|\\.spec\\.|__tests__/|__snapshots__/)'",
    );
    // One interactive rebase drops every oversized commit at once; sequential
    // rebases only work while drops stay newest-first, so a single todo edit
    // is the load-bearing invariant.
    // 日本語: 1 回のインタラクティブリベースで大きすぎるコミットをまとめて drop する。リベースを繰り返す方式は
    // drop が新しい順である間しか機能しないので、todo リストを 1 回だけ編集することが重要な不変条件。
    // 【補足】GIT_SEQUENCE_EDITOR に sed を指定し、todo の `pick <sha>` を `drop <sha>` に書き換える。
    expect(gate.match(/rebase -i "origin\/main"/g)).toHaveLength(1);
    expect(gate).toContain('GIT_SEQUENCE_EDITOR="sed -i${SED_EXPRS}"');
    // core.abbrev=40 makes the todo list full SHAs so the sed match cannot hit
    // a colliding short-SHA prefix.
    // 日本語: core.abbrev=40 で todo リストを完全な SHA にし、sed の照合が衝突する短縮 SHA の接頭辞に
    // 誤一致しないようにする。
    expect(gate).toContain('git -c core.abbrev=40 rebase -i "origin/main"');
    expect(gate).toContain(
      'SED_EXPRS="${SED_EXPRS} -e \'s/^pick \\(${sha}\\)/drop \\1/\'"',
    );
    // A conflicted drop aborts and salvages rather than pushing a half-rebased
    // branch.
    // 日本語: drop で競合したらリベースを中断して救済処理に回り、リベース途中のブランチを push しない。
    expect(gate).toContain('git rebase --abort || true');
    // The dirty-tree check must precede the no-diff early exit.
    // 日本語: 作業ツリーの未コミット変更チェックは「差分なし」での早期終了より前になければならない。
    expect(gate.indexOf('git status --porcelain')).toBeLessThan(
      gate.indexOf('git diff --quiet origin/main'),
    );
  });

  it.skipIf(!gitAvailable)(
    // 【補足】実際の git リポジトリ（bare の origin 付き）を一時ディレクトリに作り、5 つのコミット
    //   A: 本番 1 ファイル＋docs/テスト（残る）、D: 本番ちょうど 3 ファイル（境界値、残る）、
    //   E: 本番ちょうど 100 行（境界値、残る）、B: 本番 4 ファイル（drop）、C: 本番 120 行（drop）
    // を積んでから、ワークフローのゲートステップの bash を実行する。drop されたコミットに対応する
    // finding が reportOnly（status: dropped-gate）に移り、GITHUB_OUTPUT と PR 本文に反映されることを確認。
    'drops oversized commits, keeps boundary and test/docs-only changes, and books them to reportOnly',
    () => {
      withTmpDir((root) => {
        const repo = join(root, 'repo');
        const origin = join(root, 'origin.git');
        const workdir = join(root, 'workdir');
        mkdirSync(repo, { recursive: true });
        mkdirSync(workdir, { recursive: true });

        const gitEnv = {
          ...process.env,
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@t',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@t',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null',
        };
        const git = (args, cwd = repo) => {
          const result = spawnSync('git', args, {
            cwd,
            env: gitEnv,
            encoding: 'utf8',
          });
          if (result.status !== 0) {
            throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
          }
          return result.stdout;
        };

        const BRANCH = 'hygiene/test';
        git(['init', '-q']);
        git(['config', 'user.email', 't@t']);
        git(['config', 'user.name', 't']);
        git(['config', 'commit.gpgsign', 'false']);
        writeFileSync(join(repo, 'README.md'), 'base\n');
        git(['add', '.']);
        git(['commit', '-qm', 'base']);
        git(['branch', '-M', 'main']);
        spawnSync('git', ['clone', '-q', '--bare', repo, origin], {
          env: gitEnv,
          encoding: 'utf8',
        });
        git(['remote', 'add', 'origin', origin]);
        git(['fetch', '-q', 'origin']);
        git(['checkout', '-qb', BRANCH]);

        // A: one production file plus docs/test noise — survives, and the
        // docs/test files must NOT count toward the cap.
        // 日本語: A: 本番ファイル 1 つと docs/テストの雑多な変更 — 残る。docs/テストのファイルは上限の計算に入れてはならない。
        writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
        mkdirSync(join(repo, 'docs'), { recursive: true });
        writeFileSync(join(repo, 'docs', 'x.md'), 'doc\n');
        writeFileSync(join(repo, 'a.test.ts'), 'test\n');
        git(['add', '.']);
        git(['commit', '-qm', 'fix: small [A]']);
        // D: exactly three production files — boundary, survives (cap is > 3).
        // 日本語: D: 本番ファイルちょうど 3 つ — 境界値で残る（上限は 3 を超えたら）。
        for (const n of ['d1', 'd2', 'd3']) {
          writeFileSync(join(repo, `${n}.ts`), `export const ${n} = 1;\n`);
        }
        git(['add', '.']);
        git(['commit', '-qm', 'fix: three files [D]']);
        // E: exactly one hundred production lines — boundary, survives.
        // 日本語: E: 本番ちょうど 100 行 — 境界値で残る。
        writeFileSync(
          join(repo, 'e.ts'),
          Array.from(
            { length: 100 },
            (_, i) => `export const e${i} = ${i};`,
          ).join('\n') + '\n',
        );
        git(['add', '.']);
        git(['commit', '-qm', 'fix: hundred lines [E]']);
        // B: four production files — dropped by the file cap.
        // 日本語: B: 本番ファイル 4 つ — ファイル数上限で drop される。
        for (const n of ['b1', 'b2', 'b3', 'b4']) {
          writeFileSync(join(repo, `${n}.ts`), `export const ${n} = 1;\n`);
        }
        git(['add', '.']);
        git(['commit', '-qm', 'fix: too many files [B]']);
        // C: one hundred twenty production lines — dropped by the line cap.
        // 日本語: C: 本番 120 行 — 行数上限で drop される。
        writeFileSync(
          join(repo, 'c.ts'),
          Array.from(
            { length: 120 },
            (_, i) => `export const c${i} = ${i};`,
          ).join('\n') + '\n',
        );
        git(['add', '.']);
        git(['commit', '-qm', 'fix: too many lines [C]']);

        seedFindings(workdir, ['A', 'D', 'E', 'B', 'C'].map(fixtureFix));
        writeFileSync(join(workdir, 'pr-title.txt'), 'title\n');
        writeFileSync(join(workdir, 'pr-body.md'), 'body\n');
        const ghOutput = join(root, 'gh-output.txt');
        writeFileSync(ghOutput, '');

        // 【補足】ステップ本文中の GitHub Actions 式 `${{ steps.branch.outputs.name }}` はランナー上で展開されるものなので、
        // テストでは文字列置換でブランチ名に差し替えてから bash で実行する。
        const gateScript = join(root, 'gate.sh');
        writeFileSync(
          gateScript,
          stepBody('Gate on agent outcome').replaceAll(
            '${{ steps.branch.outputs.name }}',
            BRANCH,
          ),
        );

        const result = spawnSync('bash', ['-e', gateScript], {
          cwd: repo,
          env: withGnuSed(
            { ...gitEnv, WORKDIR: workdir, GITHUB_OUTPUT: ghOutput },
            root,
          ),
          encoding: 'utf8',
        });

        expect(result.status).toBe(0);
        // The two oversized commits are named and dropped; the boundary and
        // test/docs-only commits are not.
        // 日本語: 大きすぎる 2 コミットは名前付きで drop され、境界値のコミットとテスト/docs のみのコミットは drop されない。
        expect(result.stdout).toContain('touches 4 production files; cap is 3');
        expect(result.stdout).toContain(
          'has 120 production diff lines; cap is 100',
        );
        // Exactly two commits are dropped (the file-cap and line-cap ones).
        // The boundary 3-file and 100-line commits and the test/docs-only
        // commit all survive, so no other "Dropping." message may appear.
        // 日本語: drop されるのはちょうど 2 コミット（ファイル数上限と行数上限のもの）。境界値の 3 ファイル・100 行の
        // コミットとテスト/docs のみのコミットは残るので、他の "Dropping." メッセージは出てはならない。
        expect(result.stdout.split('Dropping.').length - 1).toBe(2);

        // Only B and C are booked to reportOnly, as dropped-gate.
        // 日本語: reportOnly に dropped-gate として記録されるのは B と C だけ。
        const findings = readFindings(workdir);
        expect(findings.fixes.map((f) => f.id).sort()).toEqual(['A', 'D', 'E']);
        expect(findings.reportOnly.map((f) => f.id).sort()).toEqual(['B', 'C']);
        for (const entry of findings.reportOnly) {
          expect(entry.status).toBe('dropped-gate');
          expect(entry.minimalFix).toContain('(dropped by gate');
        }

        // The branch keeps exactly the three surviving commits.
        // 日本語: ブランチには残った 3 コミットだけがある。
        const subjects = git(['log', '--format=%s', `origin/main..${BRANCH}`]);
        expect(subjects).toContain('fix: small [A]');
        expect(subjects).toContain('fix: three files [D]');
        expect(subjects).toContain('fix: hundred lines [E]');
        expect(subjects).not.toContain('fix: too many files [B]');
        expect(subjects).not.toContain('fix: too many lines [C]');

        // The gate reports the surviving commit count and a fixes result.
        // 日本語: ゲートは残ったコミット数と fixes という結果を GITHUB_OUTPUT に出力する。
        const output = readFileSync(ghOutput, 'utf8');
        expect(output).toContain('result=fixes');
        expect(output).toContain('commits=3');

        // The PR body is annotated with the dropped commits.
        // 日本語: PR 本文には drop されたコミットが追記される。
        const prBody = readFileSync(join(workdir, 'pr-body.md'), 'utf8');
        expect(prBody).toContain('fix: too many files [B]');
        expect(prBody).toContain('fix: too many lines [C]');
        expect(prBody).not.toContain('fix: small [A]');
      });
    },
    60_000,
  );
});

describe('repo-hygiene findings bookkeeping', () => {
  // 【補足】失敗・drop・差し戻しの各状況で findings.json を書き換える `node -e` 埋め込みプログラムのテスト。
  // コミットメッセージ末尾の `[ID]` で finding を特定し、fixes から reportOnly へ status 付きで移す。
  // これにより、最終的な報告（issue/PR 本文）で「なぜ修正されなかったか」が分かる。
  it('salvages committed findings when the agent fails after committing', () => {
    // 【補足】エージェントがコミット後に失敗した場合: SALVAGED_MSGS のコミット（[A]）を reportOnly（salvaged）へ移す。
    withTmpDir((workdir) => {
      seedFindings(workdir, [fixtureFix('A'), fixtureFix('B')]);
      const script = nodeBlock(
        step('Salvage committed findings on failure'),
        'salvaged',
      );
      expect(script).toBeTruthy();
      const result = runNodeBlock(script, workdir, {
        SALVAGED_MSGS: 'fix: thing [A]\n',
      });
      expect(result.status).toBe(0);
      const findings = readFindings(workdir);
      expect(findings.fixes.map((f) => f.id)).toEqual(['B']);
      expect(findings.reportOnly).toHaveLength(1);
      expect(findings.reportOnly[0].id).toBe('A');
      expect(findings.reportOnly[0].status).toBe('salvaged');
      expect(findings.reportOnly[0].minimalFix).toContain('(salvaged');
    });
  });

  it('moves every committed finding to reportOnly when the gate fails before push', () => {
    // 【補足】push 前にゲートが失敗した場合: fixes を全件 reportOnly（gate-failed）へ移す。
    withTmpDir((workdir) => {
      seedFindings(workdir, [fixtureFix('A'), fixtureFix('B')]);
      const script = nodeBlock(step('Gate on agent outcome'), 'gate-failed');
      expect(script).toBeTruthy();
      expect(runNodeBlock(script, workdir).status).toBe(0);
      const findings = readFindings(workdir);
      expect(findings.fixes).toHaveLength(0);
      expect(findings.reportOnly.map((f) => f.id).sort()).toEqual(['A', 'B']);
      for (const entry of findings.reportOnly) {
        expect(entry.status).toBe('gate-failed');
        expect(entry.minimalFix).toContain('(gate failed before push)');
      }
    });
  });

  it('books gate-dropped commits to reportOnly without touching survivors', () => {
    // 【補足】ゲートで drop されたコミット（DROPPED_MSGS）に対応する finding だけを移し、生き残りは fixes に残す。
    withTmpDir((workdir) => {
      seedFindings(workdir, [fixtureFix('A'), fixtureFix('B')]);
      const script = nodeBlock(step('Gate on agent outcome'), 'dropped-gate');
      expect(script).toBeTruthy();
      const result = runNodeBlock(script, workdir, {
        DROPPED_MSGS: 'fix: too big [B]\n',
      });
      expect(result.status).toBe(0);
      const findings = readFindings(workdir);
      expect(findings.fixes.map((f) => f.id)).toEqual(['A']);
      expect(findings.reportOnly).toHaveLength(1);
      expect(findings.reportOnly[0].id).toBe('B');
      expect(findings.reportOnly[0].status).toBe('dropped-gate');
    });
  });

  it('labels the typecheck breaker reverted-verify and the rest reverted-collateral', () => {
    withTmpDir((workdir) => {
      seedFindings(workdir, [
        fixtureFix('A'),
        fixtureFix('B'),
        fixtureFix('C'),
      ]);
      const script = nodeBlock(
        step('Independent verification'),
        'reverted-verify',
      );
      expect(script).toBeTruthy();
      // C is the breaker (its removal made typecheck pass); A and B are
      // collateral discarded while isolating it.
      // 日本語: C が原因（breaker。外すと typecheck が通った）で、A と B は原因を特定する過程で巻き添えで捨てられた。
      // 【補足】原因は reverted-verify、巻き添えは reverted-collateral と区別して記録されることを確認。
      const result = runNodeBlock(script, workdir, {
        REVERTED_MSGS: 'fix: a [A]\nfix: b [B]\nfix: c [C]\n',
        BREAKER_MSG: 'fix: c [C]',
      });
      expect(result.status).toBe(0);
      const findings = readFindings(workdir);
      expect(findings.fixes).toHaveLength(0);
      const byId = Object.fromEntries(
        findings.reportOnly.map((f) => [f.id, f]),
      );
      expect(byId.C.status).toBe('reverted-verify');
      expect(byId.C.minimalFix).toContain('typecheck failed');
      expect(byId.A.status).toBe('reverted-collateral');
      expect(byId.B.status).toBe('reverted-collateral');
      expect(byId.A.minimalFix).toContain('collateral');
    });
  });

  it('moves surviving findings to reportOnly when post-typecheck verification fails', () => {
    // 【補足】typecheck 後の検証（build/lint/test 等）が失敗した場合: 残っていた fixes を全件 failed-verify として移す。
    withTmpDir((workdir) => {
      seedFindings(workdir, [fixtureFix('A'), fixtureFix('B')]);
      const script = nodeBlock(
        step('Independent verification'),
        'failed-verify',
      );
      expect(script).toBeTruthy();
      expect(runNodeBlock(script, workdir).status).toBe(0);
      const findings = readFindings(workdir);
      expect(findings.fixes).toHaveLength(0);
      expect(findings.reportOnly.map((f) => f.id).sort()).toEqual(['A', 'B']);
      for (const entry of findings.reportOnly) {
        expect(entry.status).toBe('failed-verify');
        expect(entry.minimalFix).toContain(
          '(CI verification failed after typecheck)',
        );
      }
    });
  });
});

describe('repo-hygiene runner', () => {
  // 【補足】run-agent.mjs（qwen CLI をサブプロセスで起動するラッパー）の引数検証・プロンプト生成・
  // 失敗時の failure.md 生成・タイムアウト処理を、qwen のスタブで検証する。
  it('limits the runner to the scan and fix phases', () => {
    const result = runRunner(['--mode', 'bogus', '--print-prompt']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('--mode must be one of: scan, fix');
  });

  it('requires --branch for the fix phase', () => {
    withTmpDir((dir) => {
      const result = runRunner(['--mode', 'fix', '--workdir', dir]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('--branch is required for fix');
    });
  });

  it('fails fast when a fix phase has no findings to read', () => {
    withTmpDir((dir) => {
      const stub = writeQwenStub(dir, ['process.exit(0);']);
      const result = runRunner([
        '--mode',
        'fix',
        '--branch',
        'hygiene/x',
        '--workdir',
        dir,
        '--qwen-bin',
        stub,
      ]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('Missing input file(s)');
      expect(result.stderr).toContain('findings.json');
    });
  });

  it('builds scan and fix prompts from the staged skill and structured options', () => {
    // 【補足】--print-prompt で生成プロンプトだけを出力させ、スキル本文（SKILL.md）と Invocation 行が
    // フェーズごとに正しく組み立てられることを確認（qwen は起動しない）。
    withTmpDir((dir) => {
      const scan = runRunner([
        '--mode',
        'scan',
        '--workdir',
        dir,
        '--print-prompt',
      ]);
      expect(scan.status).toBe(0);
      expect(scan.stdout).toContain('Skill directory:');
      expect(scan.stdout).toContain('# Repo Hygiene');
      expect(scan.stdout).toContain('Invocation:');
      expect(scan.stdout).toContain(`Scan phase. --workdir ${dir}`);

      const fix = runRunner([
        '--mode',
        'fix',
        '--branch',
        'hygiene/x',
        '--workdir',
        dir,
        '--print-prompt',
      ]);
      expect(fix.status).toBe(0);
      expect(fix.stdout).toContain(
        `Fix phase. --workdir ${dir} --branch hygiene/x`,
      );
    });
  });

  it('resolves the staged SKILL end-to-end (stage↔resolve contract)', () => {
    const runner = readFileSync(runnerScriptPath, 'utf8');
    withTmpDir((dir) => {
      // Mirror the workflow's staging: hygiene-skill/{SKILL.md,scripts/run-agent.mjs}.
      // 日本語: ワークフローの配置（hygiene-skill/{SKILL.md,scripts/run-agent.mjs}）を再現する。
      // 【補足】ランナーは自分の位置から ../SKILL.md を解決する。この配置契約が崩れると本番で動かない。
      mkdirSync(join(dir, 'hygiene-skill', 'scripts'), { recursive: true });
      writeFileSync(
        join(dir, 'hygiene-skill', 'SKILL.md'),
        '---\nname: repo-hygiene\n---\nSTAGED_SKILL_SENTINEL\n',
      );
      const stagedRunner = join(
        dir,
        'hygiene-skill',
        'scripts',
        'run-agent.mjs',
      );
      writeFileSync(stagedRunner, runner);
      const ok = spawnSync(
        process.execPath,
        [stagedRunner, '--mode', 'scan', '--workdir', dir, '--print-prompt'],
        { encoding: 'utf8', timeout: 10_000 },
      );
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain('STAGED_SKILL_SENTINEL');
      expect(ok.stdout).toMatch(/Skill directory: \S*[/\\]hygiene-skill\n/);
      // The frontmatter must be stripped from the inlined skill.
      // 日本語: プロンプトに埋め込むスキルからは frontmatter（先頭の --- で囲まれたメタデータ）を除去していなければならない。
      expect(ok.stdout).not.toContain('name: repo-hygiene');

      // A flat layout (runner alone, no ../SKILL.md) must crash with ENOENT,
      // proving this test catches a staging regression.
      // 日本語: フラットな配置（ランナー単体で ../SKILL.md がない）では ENOENT で落ちなければならない。
      // これにより、このテストが配置の退行を検出できることを証明する。
      mkdirSync(join(dir, 'flat'), { recursive: true });
      const flatRunner = join(dir, 'flat', 'run-agent.mjs');
      writeFileSync(flatRunner, runner);
      const flat = spawnSync(
        process.execPath,
        [flatRunner, '--mode', 'scan', '--workdir', dir, '--print-prompt'],
        { encoding: 'utf8', timeout: 10_000 },
      );
      expect(flat.status).not.toBe(0);
      expect(flat.stderr).toContain('ENOENT');
    });
  });

  it('marks tool-call loop guard failures for human review', () => {
    // 【補足】qwen がツール呼び出し回数の上限（ループガード）で止まった場合、通常の失敗と区別して
    // failure.md に「loop guard」と書き、人のレビューを促すことを確認。
    withTmpDir((dir) => {
      const stub = writeQwenStub(dir, [
        "process.stderr.write('turn_tool_call_cap: too many tool calls\\n');",
        'process.exit(1);',
      ]);
      const result = runScan(dir, stub);
      expect(result.status).not.toBe(0);
      expect(readFileSync(join(dir, 'agent.log'), 'utf8')).toContain(
        'turn_tool_call_cap',
      );
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'Qwen hit the tool-call loop guard during scan',
      );
    });
  });

  it('detects loop guard output even after it falls out of the log tail', () => {
    // 【補足】ループガードのメッセージの後に 21,000 文字の出力が続き、ログ末尾（tail）から押し出されても検出できることを確認。
    withTmpDir((dir) => {
      const stub = writeQwenStub(dir, [
        "process.stderr.write('Loop detection halted the run\\n');",
        "process.stdout.write('x'.repeat(21_000));",
        'process.exit(1);',
      ]);
      const result = runScan(dir, stub);
      expect(result.status).not.toBe(0);
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'Qwen hit the tool-call loop guard during scan',
      );
    });
  });

  it('does not mark generic subprocess failures as loop guard', () => {
    // 【補足】一般的な失敗はループガード扱いにしない（誤検出しない）ことの確認。
    withTmpDir((dir) => {
      const stub = writeQwenStub(dir, [
        "process.stderr.write('temporary upstream error\\n');",
        'process.exit(1);',
      ]);
      const result = runScan(dir, stub);
      expect(result.status).not.toBe(0);
      expect(readFileSync(join(dir, 'agent.log'), 'utf8')).toContain(
        'temporary upstream error',
      );
      const failure = readFileSync(join(dir, 'failure.md'), 'utf8');
      expect(failure).toContain('Qwen failed during scan');
      expect(failure).not.toContain('loop guard');
    });
  });

  it('preserves an agent-written failure.md when the subprocess fails', () => {
    // 【補足】エージェント自身が書いた failure.md（詳細な理由）を、ランナーの汎用メッセージで上書きしないことを確認。
    withTmpDir((dir) => {
      const stub = writeWorkdirStub(dir, [
        "writeFileSync(`${workdir}/failure.md`, 'agent detail\\n');",
        'process.exit(1);',
      ]);
      const result = runScan(dir, stub);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('preserving agent-written failure.md');
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'agent detail',
      );
    });
  });

  it('treats an agent-written failure.md on a clean exit as a reportable outcome', () => {
    withTmpDir((dir) => {
      const stub = writeWorkdirStub(dir, [
        "writeFileSync(`${workdir}/failure.md`, 'blocked by X\\n');",
        'process.exit(0);',
      ]);
      const result = runScan(dir, stub);
      // Blocked is a reportable outcome, not an infra error: exit 0 so the
      // workflow's validate step (not a crash) decides what to do.
      // 日本語: 「ブロックされた」はインフラエラーではなく報告すべき結果: 終了コード 0 にして、
      // クラッシュではなくワークフローの validate ステップが対応を決める。
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('Repo-hygiene agent wrote failure.md');
    });
  });

  it('fails when the agent exits cleanly without the required output', () => {
    // 【補足】正常終了しても必須出力（scan なら findings.json）が無ければ失敗扱いにすることを確認。
    withTmpDir((dir) => {
      const stub = writeQwenStub(dir, ['process.exit(0);']);
      const result = runScan(dir, stub);
      expect(result.status).not.toBe(0);
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'without required output file(s): findings.json',
      );
    });
  });

  it('completes when the agent produces its output', () => {
    withTmpDir((dir) => {
      const stub = writeWorkdirStub(dir, [
        'writeFileSync(`${workdir}/findings.json`, \'{"fixes":[],"reportOnly":[]}\\n\');',
        'process.exit(0);',
      ]);
      const result = runScan(dir, stub);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('completed scan successfully');
    });
  });

  it('kills a hung agent at the timeout and reports it', () => {
    // 【補足】QWEN_TIMEOUT_MS=100 にして、5 秒待つスタブがタイムアウトで kill され failure.md に記録されることを確認。
    withTmpDir((dir) => {
      const stub = writeQwenStub(dir, [
        'setTimeout(() => process.exit(0), 5000);',
      ]);
      const result = runRunner(
        ['--mode', 'scan', '--workdir', dir, '--qwen-bin', stub],
        { QWEN_TIMEOUT_MS: '100' },
      );
      expect(result.status).not.toBe(0);
      expect(readFileSync(join(dir, 'failure.md'), 'utf8')).toContain(
        'timeout (100ms)',
      );
    });
  }, 15_000);

  it('settles the log stream without hanging on a stream error', () => {
    // 【補足】ログ書き込みストリームのエラーで Promise が解決されずハングしないよう、error ハンドラと
    // destroyed 判定がソースにあることを文字列で確認する（再現が難しいため静的チェック）。
    const runner = readFileSync(runnerScriptPath, 'utf8');
    expect(runner).toContain("log.on('error', () => {});");
    expect(runner).toContain('if (log.destroyed)');
  });
});

describe('repo-hygiene PR label step', () => {
  // The label block sits inside the much larger 'Push and open PR' step;
  // extract just it and replay it under `bash -e` against a recording gh
  // stub, like the pr-self-report-label suite does.
  // 日本語: ラベル付与のブロックは、はるかに大きい 'Push and open PR' ステップの中にある。そこだけを
  // 切り出し、呼び出しを記録する gh スタブに対して `bash -e` で再生する（pr-self-report-label のスイートと同じ方式）。
  // 【補足】runLabelBlock の probeOk/postOk で、ラベル存在確認（GET）と付与（POST）の成否を切り替える。
  // gh スタブは呼ばれた引数を calls.log に追記するので、どの API が呼ばれたかを後で検証できる。
  const labelBlock = stepBody('Push and open PR').match(
    /# Label requested by issue #7383[\s\S]*?\nfi\n/,
  )?.[0];

  const runLabelBlock = ({ probeOk = true, postOk = true } = {}) =>
    withTmpDir((dir) => {
      const callsLog = join(dir, 'calls.log');
      writeFileSync(
        join(dir, 'gh'),
        [
          '#!/bin/bash',
          `echo "gh $*" >> '${callsLog}'`,
          'case "$*" in',
          `  *labels/autofix%2Frepo-hygiene*) [ '${probeOk}' = true ] || exit 1 ;;`,
          `  *'-X POST'*) [ '${postOk}' = true ] || exit 1 ;;`,
          'esac',
          'exit 0',
          '',
        ].join('\n'),
      );
      chmodSync(join(dir, 'gh'), 0o755);
      const script = join(dir, 'label.sh');
      writeFileSync(script, labelBlock);
      const result = spawnSync('bash', ['-e', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH ?? ''}`,
          GITHUB_REPOSITORY: 'o/r',
          PR_URL: 'https://github.com/o/r/pull/77',
        },
      });
      return {
        status: result.status,
        out: result.stdout,
        calls: existsSync(callsLog) ? readFileSync(callsLog, 'utf8') : '',
      };
    });

  it('extracts the label block verbatim from the publish step', () => {
    expect(labelBlock).toBeTruthy();
    // The probe encodes the slashed label name in the PATH SEGMENT.
    // 日本語: 存在確認では、スラッシュを含むラベル名を URL のパスセグメント内でエンコード（%2F）する。
    expect(labelBlock).toContain('labels/autofix%2Frepo-hygiene');
  });

  it('adds the label through REST when the probe finds it', () => {
    const added = runLabelBlock();
    expect(added.status).toBe(0);
    expect(added.calls).toContain(
      'gh api repos/o/r/labels/autofix%2Frepo-hygiene',
    );
    // The PR number comes from the ${PR_URL##*/} extraction.
    // 日本語: PR 番号は ${PR_URL##*/}（bash で最後の / 以降を取り出す）から得る。
    expect(added.calls).toContain(
      'gh api -X POST repos/o/r/issues/77/labels -f labels[]=autofix/repo-hygiene',
    );
  });

  it('skips without creating when the probe cannot confirm the label', () => {
    // 【補足】ラベルの存在が確認できなければ、勝手にラベルを作らずスキップすることを確認。
    const skipped = runLabelBlock({ probeOk: false });
    expect(skipped.status).toBe(0);
    expect(skipped.calls).not.toContain('-X POST');
    expect(skipped.out).toContain(
      'Could not verify label autofix/repo-hygiene; skipping',
    );
  });

  it('warns but does not fail the step when the POST fails', () => {
    // 【補足】ラベル付与はおまけの処理なので、失敗しても警告だけでステップ（PR 作成）を失敗させない。
    const failed = runLabelBlock({ postOk: false });
    expect(failed.status).toBe(0);
    expect(failed.out).toContain('Could not add label autofix/repo-hygiene');
  });
});
