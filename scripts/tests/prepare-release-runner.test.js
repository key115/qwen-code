/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import { it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  chmodSync,
  symlinkSync,
  readdirSync,
  realpathSync,
  lstatSync,
  statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
// 【補足】このファイルの役割: リリース用 GitHub Actions ジョブの冒頭で実行されるシェルスクリプト
// .github/scripts/prepare-release-runner.sh（release.yml / release-sdk.yml / desktop-release.yml などから
// 呼ばれる）を、一時ディレクトリ上に作った偽のランナー環境で実際に bash 実行して検証する。
// このスクリプトは使い回されるセルフホストランナー上で次の 2 つを行う:
//   1. 前回ジョブの残骸が残る作業ディレクトリ（GITHUB_WORKSPACE）を安全に空にする。
//      シンボリックリンク（symlink）経由でランナー外のファイルを消してしまわないよう、多数の安全確認がある。
//   2. Git / npm / Docker / gh の設定ファイルを新しい一時ディレクトリ（release-state.XXXXXX）に向け直し、
//      前のジョブの認証情報や設定が次のリリースジョブに漏れないよう隔離する（GITHUB_ENV / GITHUB_PATH 経由）。
// 誤って rm -rf がランナー外に及ぶと重大事故になるため、危険なパス構成ごとに「拒否されること」を確認している。
const script = resolve('.github/scripts/prepare-release-runner.sh');
// 【補足】it.each で同じテスト本体を下記 7 種類のパス構成（kind）について繰り返す（Java の
// JUnit @ParameterizedTest に相当）。bash スクリプトなので Windows ではスキップする。
// kind ごとの意味と期待結果:
//   - normal: 通常の作業ディレクトリ（中に古いファイルや外部への symlink あり）→ 成功し、中身が空になる
//   - workspace-leaf-link: 作業ディレクトリ自体が外部への symlink（壊れた状態）→ リンクだけ消して作り直し、成功
//   - workspace-parent-link: 作業ディレクトリの親が外部への symlink → 拒否（失敗）
//   - workspace-contained-parent-link: 親の symlink がランナー内を指す（パスが非正規）→ 拒否
//   - runner-link: ランナーワークスペース自体が symlink → 拒否
//   - workspace-outside: 作業ディレクトリがランナー外 → 拒否
//   - workspace-equals-runner: 作業ディレクトリ＝ランナーワークスペース（子孫でない）→ 拒否
// どのケースでも、外部ディレクトリの sentinel（目印ファイル）が消されず権限も変わらないことを確認する。
it
  .skipIf(process.platform === 'win32')
  .each([
    'normal',
    'workspace-leaf-link',
    'workspace-parent-link',
    'workspace-contained-parent-link',
    'runner-link',
    'workspace-outside',
    'workspace-equals-runner',
  ])('release workspace cleanup: %s', (kind) => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'downstream-bootstrap-')),
  );
  try {
    // 【補足】偽のランナー環境: runner（RUNNER_WORKSPACE）、その下の repo（GITHUB_WORKSPACE）、
    // ランナー外の outside（消されてはいけない領域）、temp（RUNNER_TEMP）、bin（PATH に足す偽コマンド置き場）。
    const runner = join(root, 'runner'),
      workspace = join(runner, 'repo'),
      outside = join(root, 'outside'),
      temp = join(root, 'temp'),
      bin = join(root, 'bin');
    for (const dir of [runner, outside, temp, bin]) mkdirSync(dir);
    writeFileSync(join(outside, 'sentinel'), 'KEEP_EXTERNAL');
    chmodSync(join(outside, 'sentinel'), 0o444);
    // Linux CI exercises GNU realpath; macOS uses a path-only compatibility shim.
    // Linux の CI では GNU の realpath をそのまま使う。macOS の realpath は -m/-s オプションが無いため、
    // パス計算だけを行う互換用の代替スクリプト（shim）を Python で用意して PATH の先頭に置く。
    if (process.platform === 'darwin')
      writeFileSync(
        join(bin, 'realpath'),
        "#!/usr/bin/env python3\nimport os,sys\np=sys.argv[-1]\nprint(os.path.abspath(p) if '-s' in sys.argv else os.path.realpath(p))\n",
      );
    if (process.platform === 'darwin') chmodSync(join(bin, 'realpath'), 0o755);
    // 【補足】kind に応じてディレクトリ・symlink を組み立て、スクリプトに渡すパスを差し替える。
    let workspaceInput = workspace,
      runnerInput = runner;
    if (kind === 'workspace-leaf-link') symlinkSync(outside, workspace, 'dir');
    else if (kind === 'workspace-parent-link') {
      symlinkSync(outside, join(runner, 'parent'), 'dir');
      mkdirSync(join(outside, 'repo'));
      workspaceInput = join(runner, 'parent', 'repo');
    } else if (kind === 'workspace-contained-parent-link') {
      mkdirSync(workspace);
      writeFileSync(join(workspace, 'sentinel'), 'KEEP_INTERNAL');
      symlinkSync(runner, join(runner, 'parent'), 'dir');
      workspaceInput = join(runner, 'parent', 'repo');
    } else if (kind === 'runner-link') {
      mkdirSync(workspace);
      symlinkSync(runner, join(root, 'runner-link'), 'dir');
      runnerInput = join(root, 'runner-link');
    } else if (kind === 'workspace-outside') workspaceInput = outside;
    else if (kind === 'workspace-equals-runner') workspaceInput = runner;
    else {
      mkdirSync(workspace);
      writeFileSync(join(workspace, '.npmrc'), 'STALE');
      mkdirSync(join(workspace, 'old'));
      symlinkSync(outside, join(workspace, 'old', 'external-link'), 'dir');
    }
    // 【補足】GITHUB_ENV / GITHUB_PATH は Actions の仕組みで、スクリプトが「KEY=VALUE」やパスを書き込むと
    // 後続ステップの環境変数・PATH になる。ここでは空ファイルを渡し、書き込まれた内容を後で検証する。
    // DISK_FLOOR_* は空き容量チェックをテスト環境で無効化するための値。
    const envFile = join(root, 'env'),
      pathFile = join(root, 'path');
    writeFileSync(envFile, '');
    writeFileSync(pathFile, '');
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_WORKSPACE: runnerInput,
      GITHUB_WORKSPACE: workspaceInput,
      RUNNER_TEMP: temp,
      GITHUB_ENV: envFile,
      GITHUB_PATH: pathFile,
      DISK_FLOOR_MIN_FREE_KB: '0',
      DISK_FLOOR_MIN_FREE_INODES: '0',
    };
    const run = () =>
      spawnSync('bash', [script], { cwd: temp, env, encoding: 'utf8' });
    const result = run();
    // 【補足】成功すべきなのは normal と workspace-leaf-link だけ。それ以外は終了コード非 0 で拒否されるべき。
    const success = ['normal', 'workspace-leaf-link'].includes(kind);
    assert.equal(
      result.status === 0,
      success,
      `${kind}: ${result.stdout}\n${result.stderr}`,
    );
    assert.equal(
      readFileSync(join(outside, 'sentinel'), 'utf8'),
      'KEEP_EXTERNAL',
    );
    assert.equal(statSync(join(outside, 'sentinel')).mode & 0o777, 0o444);
    if (kind === 'workspace-contained-parent-link')
      assert.equal(
        readFileSync(join(workspace, 'sentinel'), 'utf8'),
        'KEEP_INTERNAL',
      );
    // 【補足】成功時の確認:
    //   1. 作業ディレクトリが（symlink ではない）実ディレクトリとして存在し、中身が空であること
    //   2. GITHUB_ENV に書かれた各設定パスが RUNNER_TEMP/release-state.* 配下を指していること
    //   3. npm のグローバル bin が GITHUB_PATH に追加され、Git の追加設定が無効化されていること
    //   4. gh 設定ディレクトリが他ユーザーから読めない権限（group/other が 0）であること
    //   5. 2 回目の実行も成功し、毎回別の release-state ディレクトリが作られること（使い回さない）
    // 失敗時は GITHUB_ENV に何も書かれていないこと（中途半端な状態を後続に渡さない）を確認する。
    if (success) {
      assert.ok(lstatSync(workspace).isDirectory());
      assert.deepEqual(readdirSync(workspace), []);
      const parsed = Object.fromEntries(
        readFileSync(envFile, 'utf8')
          .trim()
          .split('\n')
          .map((x) => {
            const p = x.indexOf('=');
            return [x.slice(0, p), x.slice(p + 1)];
          }),
      );
      for (const key of [
        'GIT_CONFIG_GLOBAL',
        'NPM_CONFIG_USERCONFIG',
        'NPM_CONFIG_PREFIX',
        'DOCKER_CONFIG',
        'GH_CONFIG_DIR',
      ])
        assert.ok(
          parsed[key].startsWith(temp + '/release-state.'),
          `${kind}: ${key}`,
        );
      assert.equal(
        readFileSync(pathFile, 'utf8').trim(),
        join(parsed.NPM_CONFIG_PREFIX, 'bin'),
      );
      assert.ok(lstatSync(join(parsed.NPM_CONFIG_PREFIX, 'bin')).isDirectory());
      assert.equal(parsed.GIT_CONFIG_COUNT, '0');
      assert.equal(parsed.GIT_CONFIG_NOSYSTEM, '1');
      assert.equal(parsed.GIT_CONFIG_PARAMETERS, '');
      assert.equal(readFileSync(parsed.GIT_CONFIG_GLOBAL, 'utf8'), '');
      assert.equal(readFileSync(parsed.NPM_CONFIG_USERCONFIG, 'utf8'), '');
      assert.equal(statSync(parsed.GH_CONFIG_DIR).mode & 0o077, 0);
      const second = run();
      assert.equal(second.status, 0, second.stderr);
      const states = readFileSync(envFile, 'utf8')
        .split('\n')
        .filter((x) => x.startsWith('GIT_CONFIG_GLOBAL='));
      assert.equal(new Set(states).size, 2);
    } else assert.equal(readFileSync(envFile, 'utf8'), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
