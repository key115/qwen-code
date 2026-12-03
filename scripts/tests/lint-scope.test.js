/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getLintScope } from '../lint-scope.js';

// 【補足】このファイルの役割: PR 向けの「差分だけを lint する」仕組み（インクリメンタル lint）のテスト。
//   - scripts/lint-scope.js の getLintScope(): 基準コミット（LINT_BASE_SHA）と HEAD の差分から、
//     各 lint レーン（eslint / prettier / shellcheck / yamllint / actionlint）で検査すべきファイルを選ぶ。
//     判断できない場合や lint 設定・依存関係が変わった場合は full: true（全ファイル検査）にフォールバックする。
//   - scripts/lint.js: 上の結果を使って各リンターを実際に起動する CLI（CI の lint ジョブから呼ばれる）。
// 前半の describe は一時ディレクトリに本物の git リポジトリを作り、getLintScope() の選択結果を検証する。
// 後半の describe は lint.js を子プロセスとして起動し、各リンターを「呼び出しを記録するだけの偽物」に
// 差し替えて、どんな引数で呼ばれたかを検証する（一部は本物の eslint/prettier も使う）。
// 【補足】選択漏れがあると「lint が緑なのに実はファイルを検査していない」という気付きにくい事故になるため、
// 「迷ったら全体検査」「選択は全体検査の上位集合」という安全側の性質を多数のケースで固定している。
const lintScript = fileURLToPath(new URL('../lint.js', import.meta.url));
// 【補足】テスト用の小さなヘルパー群:
//   - root: テストごとの一時ディレクトリ、repo: その中の git リポジトリ、baseSha: 差分の基準コミット
//   - git(...args): repo で git コマンドを実行し、出力を文字列で返す
//   - put(name, content): ファイルを作成（親ディレクトリも作る）
//   - commit(): すべてステージしてコミットし、そのコミット SHA を返す
//   - scope(): 現在の repo と baseSha で getLintScope() を呼ぶ
let root;
let repo;
let baseSha;
const git = (...args) =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const put = (name, content = 'export const value = 1;\n') => {
  const file = join(repo, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};
const commit = () => {
  git('add', '-A');
  git('commit', '-qm', 'fixture');
  return git('rev-parse', 'HEAD');
};
const scope = () => getLintScope({ cwd: repo, baseSha });

// 【補足】各テストの前に、unchanged.ts だけを含む初期コミットを持つ新しいリポジトリを作り、それを baseSha とする。
// gpg 署名を無効にしているのは、開発者の git 設定で署名が有効だとコミットが失敗・対話待ちになるため。
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'incremental-lint-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  put('unchanged.ts');
  baseSha = commit();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// 【補足】Windows では POSIX 前提（改行入りファイル名や `file` コマンド等）のため実行しない。
describe.skipIf(process.platform === 'win32')(
  'incremental lint selection',
  () => {
    // 【補足】次の場合はいずれも full: true（全体検査）になることを確認する:
    //   1. baseSha が空（環境変数未設定＝ローカル実行などのデフォルト）
    //   2. 存在しない SHA
    //   3. SHA の形式でない文字列。'HEAD; touch injected' はシェルインジェクションの試みで、
    //      execFileSync（シェルを介さない）と SHA 形式チェックにより injected ファイルが作られないことも確かめる
    //   4. 共通の祖先が無い（orphan ブランチ）ためマージベースが求まらない
    it('keeps default full scans and falls back for missing or invalid history', async () => {
      expect((await getLintScope({ cwd: repo, baseSha: '' })).full).toBe(true);
      expect(
        (await getLintScope({ cwd: repo, baseSha: 'f'.repeat(40) })).full,
      ).toBe(true);
      expect(
        (await getLintScope({ cwd: repo, baseSha: 'HEAD; touch injected' }))
          .full,
      ).toBe(true);
      expect(existsSync(join(repo, 'injected'))).toBe(false);
      git('checkout', '--orphan', 'unrelated');
      put('other.ts');
      commit();
      expect((await scope()).full).toBe(true);
    });

    // 【補足】差分は「ターゲットブランチの先端」ではなく「マージベース（分岐点）」から取ることを確認する。
    // ターゲット側だけに入った target-only.ts は PR の変更ではないので選ばれてはいけない。
    it('diffs from the merge base rather than the moving target branch tip', async () => {
      git('checkout', '-qb', 'target');
      put('target-only.ts');
      baseSha = commit();
      git('checkout', '-qb', 'pr', 'HEAD~1');
      put('pr-only.ts');
      commit();
      const result = await scope();
      expect(result.full).toBe(false);
      expect(result.eslint).toEqual(['pr-only.ts']);
      expect(result.prettier).toEqual(['pr-only.ts']);
    });

    it('selects the .mts and .cts files the full lane lints', async () => {
      // `lint:ci` runs `eslint . --ext .ts,.tsx`, and flat-config `--ext` is
      // additive to the config's own `files` scope, which typescript-eslint
      // opens to *.mts/*.cts. Selecting only .ts/.tsx here would report green
      // without ever opening a changed .mts file.
      // `lint:ci` は `eslint . --ext .ts,.tsx` を実行するが、flat config での `--ext` は設定自身の
      // `files` の範囲に「追加」される扱いで、typescript-eslint はその範囲を *.mts/*.cts まで広げている。
      // ここで .ts/.tsx だけを選ぶと、変更された .mts を一度も開かずに成功（緑）を報告してしまう。
      put('changed.mts');
      put('changed.cts');
      commit();
      const result = await scope();
      expect(result.full).toBe(false);
      expect(result.eslint.sort()).toEqual(['changed.cts', 'changed.mts']);
    });

    // 【補足】リネームでは移動先（現存するファイル）だけを lint 対象にし、削除されたファイルは対象外にすること、
    // そしてスペース・改行・`$(...)` を含むファイル名でも正しく扱えること（git diff -z の NUL 区切りで受け取る）、
    // コマンド置換が実行されない（injected が作られない）ことを確認する。
    it('uses existing rename destinations and preserves spaced, newline and shell-special paths', async () => {
      put('old.ts');
      put('deleted.yaml', 'name: removed\n');
      baseSha = commit();
      renameSync(join(repo, 'old.ts'), join(repo, 'renamed file.ts'));
      rmSync(join(repo, 'deleted.yaml'));
      const special =
        process.platform === 'win32'
          ? 'space file.ts'
          : 'line\nbreak $(touch injected).ts';
      put(special);
      commit();
      const result = await scope();
      expect(result.full).toBe(false);
      expect(result.eslint.sort()).toEqual([special, 'renamed file.ts'].sort());
      expect(result.yamllint).toEqual([]);
      expect(existsSync(join(repo, 'injected'))).toBe(false);
    });

    // 【補足】lint の設定・ルール・依存関係・lint スクリプト自体に関わるファイルが変わったら、全ファイルの
    // 結果が変わりうるので全体検査にすることを、各ファイル名で確認する（lint-scope.js の affectsAllFiles()）。
    // 変更だけでなく、ordinary.txt へのリネーム（＝元パスの削除）でも全体検査になることを検証する。
    // リネーム検出を無効にした diff では移動元・移動先の両方が出るので、移動元の名前で判定できる。
    it.each([
      'eslint-rules/no-core-root-barrel-import.js',
      'eslint.legacy-core-barrel-imports.mjs',
      'nested/.gitignore',
      '.prettierignore',
      'nested/.prettierrc.json',
      'packages/core/package.json',
      'pnpm-lock.yaml',
      'tsconfig.json',
      '.shellcheckrc',
      '.yamllint.yml',
      '.github/actionlint.yaml',
      'scripts/lint-scope.js',
    ])(
      'runs full checks when %s changes, is deleted, or is renamed',
      async (name) => {
        put(name, '{}\n');
        const withConfig = commit();
        expect((await scope()).full).toBe(true);
        baseSha = withConfig;
        renameSync(join(repo, name), join(repo, 'ordinary.txt'));
        commit();
        expect((await scope()).full).toBe(true);
      },
    );

    // 【補足】actionlint（GitHub Actions ワークフローの静的検査）はワークフロー間の参照も検査するので、
    // ファイル単位ではなく真偽値で「全ワークフローを検査するか」を決める。ワークフローの削除（呼び出し元が
    // 壊れうる）やローカルアクション（.github/actions/ 配下）の変更でも true になることを確認する。
    it('runs actionlint across workflows after deletions or local action changes', async () => {
      put('.github/workflows/callee.yml', 'name: callee\n');
      baseSha = commit();
      rmSync(join(repo, '.github/workflows/callee.yml'));
      commit();
      expect(await scope()).toMatchObject({
        full: false,
        actionlint: true,
        yamllint: [],
      });
      baseSha = git('rev-parse', 'HEAD');
      put('.github/actions/local/index.js');
      commit();
      expect((await scope()).actionlint).toBe(true);
    });

    it.skipIf(process.platform === 'win32')(
      // 【補足】シバン（#!/bin/sh）付きの拡張子なしスクリプトは shellcheck 対象、.sh でも中身が
      // シェルスクリプトでなければ対象外、terminal-bench 配下は除外、.yaml は yamllint 対象になることを確認する。
      'selects shell and YAML lanes for changed scripts and configuration data',
      async () => {
        put('bin/space script', '#!/bin/sh\necho hello\n');
        put('not-a-script.sh', 'plain text\n');
        put(
          'integration-tests/terminal-bench/task.sh',
          '#!/bin/sh\necho hello\n',
        );
        put('settings.yaml', 'name: test\n');
        commit();
        expect(await scope()).toMatchObject({
          full: false,
          shellcheck: true,
          yamllint: ['settings.yaml'],
          actionlint: false,
        });
      },
    );

    it('selects from commits and trees even when a blob is missing', async () => {
      // The PR lane may leave a blobless checkout behind (Report test growth
      // fetches the merge base with --filter=blob:none). Selection must never
      // need file content: this deletes the changed file's blob object, so any
      // command that reads it would fail instead of narrowing the scope.
      // PR 用レーンは blob（ファイル内容）を持たないチェックアウトを残すことがある（Report test growth が
      // --filter=blob:none でマージベースを取得するため）。選択処理はファイル内容を一切必要としてはいけない:
      // ここでは変更ファイルの blob オブジェクトを削除するので、内容を読むコマンドがあれば
      // 範囲の絞り込みではなく失敗になる。
      // 【補足】git のオブジェクトは .git/objects/<SHA 先頭 2 文字>/<残り> に保存されているので、それを直接消している。
      put('changed.ts');
      commit();
      const blob = git('rev-parse', 'HEAD:changed.ts');
      rmSync(join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
      expect(() => git('show', 'HEAD:changed.ts')).toThrow();
      const result = await scope();
      expect(result.full).toBe(false);
      expect(result.eslint).toEqual(['changed.ts']);
    });

    it('does not extend the shell lane to paths that lane excludes', async () => {
      // The full lane greps terminal-bench out of its candidates, but the
      // escalation arm was evaluated over every changed path, so a PR whose
      // only shell change lived there still staged a whole-repository
      // ShellCheck for a file the lane would never read.
      // 全体検査レーンは terminal-bench を候補から grep で除外しているのに、全体検査への格上げ判定は
      // 変更された全パスで評価されていた。そのため、シェルの変更がそこにしか無い PR でも、
      // レーンが決して読まないファイルのためにリポジトリ全体の ShellCheck が走っていた。
      put(
        'integration-tests/terminal-bench/task.sh',
        '#!/bin/sh\necho hello\n',
      );
      commit();
      expect(await scope()).toMatchObject({ full: false, shellcheck: false });
    });

    // 【補足】`. ./helper` のように source されるヘルパー（拡張子なし）が変更・削除されると、変更されていない
    // 呼び出し側スクリプトの検査結果も変わりうるので、shellcheck を有効にすることを確認する。
    it('rechecks unchanged entry scripts when a sourced helper changes or is deleted', async () => {
      put('entry.sh', '#!/bin/sh\n. ./helper\n');
      put('helper', 'value=old\n');
      baseSha = commit();
      put('helper', 'value=new\n');
      commit();
      expect((await scope()).shellcheck).toBe(true);
      rmSync(join(repo, 'helper'));
      commit();
      expect((await scope()).shellcheck).toBe(true);
    });

    // 【補足】浅いクローン（shallow clone: --depth で履歴を途中までしか持たない）では、git がマージベースを
    // 見つけても、それが本当の分岐点とは限らない（履歴が途切れていて別経路の祖先が見えていない）。
    // 手順:
    //   1. side ブランチと pr ブランチを作り、pr に side をマージする（親が 2 つあるマージコミット）
    //   2. depth=2 でクローンすると、side 側の履歴がマージベースより上で途切れる
    //   3. merge-base 自体は baseSha を返すが、getLintScope は「マージベースより上に浅い境界がある」として全体検査にする
    //   4. depth=3 まで取得し直して境界が解消されれば、インクリメンタル（full: false）に戻る
    it('rejects shallow alternate ancestry even when Git finds a merge base', async () => {
      git('checkout', '-qb', 'side');
      put('side.ts');
      commit();
      git('checkout', '-qb', 'pr', baseSha);
      put('pr.ts');
      const firstParent = commit();
      git('merge', '--no-ff', '-qm', 'merge', 'side');
      const clone = join(root, 'shallow');
      execFileSync('git', [
        'clone',
        '-q',
        '--depth=2',
        pathToFileURL(repo).href,
        clone,
      ]);
      execFileSync('git', ['fetch', '-q', '--depth=2', 'origin', firstParent], {
        cwd: clone,
      });
      expect(
        execFileSync('git', ['merge-base', baseSha, 'HEAD'], {
          cwd: clone,
          encoding: 'utf8',
        }).trim(),
      ).toBe(baseSha);
      const result = await getLintScope({ cwd: clone, baseSha });
      expect(result.full).toBe(true);
      expect(result.reason).toContain('Shallow history above the merge base');
      execFileSync('git', ['fetch', '-q', '--depth=3', 'origin', 'HEAD'], {
        cwd: clone,
      });
      expect((await getLintScope({ cwd: clone, baseSha })).full).toBe(false);
    });

    // 【補足】depth=1 のクローンでは基準コミットにたどり着けないので、全体検査にフォールバックすることを確認する。
    it('falls back when a shallow checkout cannot reach the base', async () => {
      put('change.ts');
      commit();
      const clone = join(root, 'shallow');
      execFileSync('git', [
        'clone',
        '-q',
        '--depth=1',
        pathToFileURL(repo).href,
        clone,
      ]);
      expect((await getLintScope({ cwd: clone, baseSha })).full).toBe(true);
    });
  },
);

describe.skipIf(process.platform === 'win32')(
  'incremental lint subprocesses',
  () => {
    // A PATH the child can actually run on, with the ambient yamllint removed:
    // the mock bin, then a fixture bin mirroring every system executable except
    // `yamllint*`. The installers need the real coreutils and tar, so dropping
    // the system directories outright would fail the child — but leaving them
    // in would let the pool's own yamllint (in both /usr/local/bin and
    // /usr/bin on the ECS images) satisfy `command -v` and hide the installer
    // this case exists to observe. HOME is pinned to a fixture with no
    // `.local/bin`, so the entry the child appends on Linux cannot supply one
    // either.
    //
    // 日本語
    // 子プロセスが実際に動ける PATH を作り、そこから環境にある yamllint だけを取り除く:
    // 先頭にモックの bin、次に `yamllint*` 以外のシステム実行ファイルをすべてミラーしたフィクスチャの bin を置く。
    // インストーラーは本物の coreutils や tar を必要とするので、システムディレクトリを丸ごと外すと子プロセスが
    // 失敗する。しかし残すと、プール（CI ランナー）自身の yamllint（ECS イメージでは /usr/local/bin と /usr/bin の
    // 両方にある）が `command -v` を満たしてしまい、このケースで観察したいインストーラーが呼ばれなくなる。
    // HOME は `.local/bin` を持たないフィクスチャに固定するので、子プロセスが Linux で追加する PATH エントリからも
    // yamllint は見つからない。
    // 【補足】hermetic（外部環境から密閉された）な環境変数を返すヘルパー。シンボリックリンクで
    // システムの実行ファイルを 1 つのディレクトリに集め、yamllint だけを除外する。
    const hermeticEnv = () => {
      const home = join(root, 'home');
      const bin = join(home, 'strict-bin');
      mkdirSync(bin, { recursive: true });
      for (const directory of [
        '/bin',
        '/sbin',
        '/usr/bin',
        '/usr/sbin',
        '/usr/local/bin',
        '/usr/local/sbin',
      ]) {
        if (!existsSync(directory)) continue;
        for (const name of readdirSync(directory)) {
          if (name.startsWith('yamllint')) continue;
          const link = join(bin, name);
          if (existsSync(link)) continue;
          try {
            symlinkSync(join(directory, name), link);
          } catch {
            // A non-symlinkable entry (an existing name, a broken link) is not
            // needed by the child.
            // シンボリックリンクを作れないエントリ（既存の名前、壊れたリンク）は子プロセスには不要。
          }
        }
      }
      for (const [name, command] of [
        ['node', process.execPath],
        ['env', 'command -v env'],
        ['git', 'command -v git'],
      ]) {
        const link = join(bin, name);
        rmSync(link, { force: true });
        symlinkSync(
          command.startsWith('/')
            ? command
            : execFileSync('sh', ['-c', command], { encoding: 'utf8' }).trim(),
          link,
        );
      }
      return {
        HOME: home,
        PATH: [join(repo, 'node_modules', '.bin'), bin].join(':'),
      };
    };

    // 【補足】lint.js を子プロセスとして起動するヘルパー。
    //   - lanes: `--eslint` などのレーン指定（'setup' はリンターのインストール処理）
    //   - fail: 終了コード 7 で失敗させたいリンター名（環境変数 FAIL_LINTER で偽リンターに伝える）
    //   - options.env: 追加の環境変数、omit: 偽物を作らないリンター、extra: 追加で偽物を作るコマンド（pip3 等）
    // repo/node_modules/.bin に、呼ばれた名前と引数を LINT_LOG（JSON Lines 形式）へ追記するだけの偽リンターを置く。
    // 戻り値には spawnSync の結果（status, stdout, stderr）に加えて、記録された呼び出し一覧 calls が入る。
    // 偽 shellcheck は 'note: diagnostic' を出力する（lint.js が sed で note: → warning: に置換するのを確認するため）。
    const run = (lanes, fail = '', script = lintScript, options = {}) => {
      const { env: envOverrides = {}, omit = [], extra = [] } = options;
      const bin = join(repo, 'node_modules', '.bin');
      const log = join(root, 'calls.jsonl');
      mkdirSync(bin, { recursive: true });
      for (const name of [
        'eslint',
        'prettier',
        'shellcheck',
        'yamllint',
        'actionlint',
        'npm',
        ...extra,
      ]) {
        if (omit.includes(name)) continue;
        const file = join(bin, name);
        writeFileSync(
          file,
          `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.appendFileSync(process.env.LINT_LOG, JSON.stringify({name:${JSON.stringify(name)},args:process.argv.slice(2)})+'\\n');\nif (${JSON.stringify(name)} === 'shellcheck') console.log('test.sh:1:1: note: diagnostic');\nprocess.exit(${JSON.stringify(name)} === process.env.FAIL_LINTER ? 7 : 0);\n`,
        );
        chmodSync(file, 0o755);
      }
      const result = spawnSync(
        process.execPath,
        [script, ...lanes.map((lane) => `--${lane}`)],
        {
          cwd: repo,
          encoding: 'utf8',
          env: {
            ...process.env,
            // Pin the environment-derived linter temp directory into the
            // fixture. `setupLinters` starts with rmSync(TEMP_DIR), and
            // getLinterTempDir() keys on RUNNER_TEMP plus GITHUB_RUN_ID, so an
            // unpinned child deletes the ambient runner directory.
            // 環境変数から決まるリンター用一時ディレクトリをフィクスチャ内に固定する。`setupLinters` は
            // 最初に rmSync(TEMP_DIR) を行い、getLinterTempDir() は RUNNER_TEMP と GITHUB_RUN_ID から
            // パスを決めるので、固定しないと子プロセスが実行環境（CI ランナー）の本物のディレクトリを削除してしまう。
            RUNNER_TEMP: repo,
            GITHUB_RUN_ID: '1',
            GITHUB_RUN_ATTEMPT: '1',
            GITHUB_JOB: 'lint-scope-test',
            LINT_BASE_SHA: baseSha,
            LINT_LOG: log,
            FAIL_LINTER: fail,
            ...envOverrides,
          },
        },
      );
      return {
        ...result,
        calls: existsSync(log)
          ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse)
          : [],
      };
    };

    // 【補足】Prettier の実験的 CLI は起動ディレクトリの設定ファイルしか読まないため、lint.js は
    // 「設定ファイルを持つ最も近い祖先ディレクトリ」ごとにファイルをまとめて、そのディレクトリで起動する。
    // args.slice(3) は先頭 3 つのオプション（--experimental-cli --check --ignore-unknown）を除いた対象ファイル。
    it('groups Prettier by the nearest directory that carries a config', () => {
      put('nested/.prettierrc.json', '{"semi":false}\n');
      baseSha = commit();
      put('root-file.ts');
      put('deep/below-file.ts');
      put('nested/close-file.ts');
      commit();
      const result = run(['prettier']);
      expect(result.status, result.stderr).toBe(0);
      const groups = result.calls
        .filter(({ name }) => name === 'prettier')
        .map(({ args }) => args.slice(3).sort());
      // `deep/` carries no config of its own, so it joins the root group; the
      // nested directory must stay separate or its config stops loading.
      // `deep/` は自前の設定を持たないのでルートのグループに入る。nested ディレクトリは別グループのままでないと、
      // その設定が読み込まれなくなる。
      expect(groups).toHaveLength(2);
      expect(groups.flat().sort()).toEqual(
        ['./deep/below-file.ts', './close-file.ts', './root-file.ts'].sort(),
      );
      expect(
        groups.some(
          (targets) => targets.length === 1 && targets[0] === './close-file.ts',
        ),
      ).toBe(true);
    });

    it('groups a package by its own .gitignore', () => {
      // 26 tracked -gitignore files are nested in this repository and no
      // prettier config is, so this arm is the one that actually decides a
      // non-root group. The experimental CLI does not read a nested .gitignore
      // from a cwd above it.
      // このリポジトリには追跡対象の .gitignore が 26 個ネストしており、prettier 設定のネストは無い。
      // つまり実際にルート以外のグループを決めているのはこの分岐。実験的 CLI は、上位の cwd から
      // ネストした .gitignore を読まない。
      put('packages/core/.gitignore', 'dist\n');
      baseSha = commit();
      put('root-file.ts');
      put('packages/core/changed.ts');
      commit();
      const result = run(['prettier']);
      expect(result.status, result.stderr).toBe(0);
      const groups = result.calls
        .filter(({ name }) => name === 'prettier')
        .map(({ args }) => args.slice(3).sort());
      expect(groups).toHaveLength(2);
      expect(groups.flat().sort()).toEqual(
        ['./changed.ts', './root-file.ts'].sort(),
      );
    });

    // 【補足】引数の長さ制限を避けるため 50 ファイルずつに分けて起動する。51 ファイルなら 2 回起動し、
    // 全ファイルが漏れなく検査されることを確認する。
    it('checks every target when a group spans more than one batch', () => {
      const files = Array.from(
        { length: 51 },
        (_, index) => `file-${String(index).padStart(2, '0')}.ts`,
      );
      for (const name of files) put(name);
      commit();
      const result = run(['prettier']);
      expect(result.status, result.stderr).toBe(0);
      const calls = result.calls.filter(({ name }) => name === 'prettier');
      // 51 targets at the root group means two spawns of at most 50; the union
      // must be the whole selection, or a stride/slice edit silently skips
      // files while the lane still exits 0.
      // ルートグループに 51 個の対象があるので、最大 50 個ずつの起動が 2 回になる。その和集合が選択全体に
      // 一致しなければならない。そうでないと、刻み幅や slice を編集したときにレーンは 0 で終了したまま
      // ファイルを黙って飛ばしてしまう。
      expect(calls).toHaveLength(2);
      expect(calls.every(({ args }) => args.length - 3 <= 50)).toBe(true);
      expect(calls.flatMap(({ args }) => args.slice(3)).sort()).toEqual(
        files.map((name) => `./${name}`).sort(),
      );
    });

    // 【補足】先頭が '-' のファイル名（オプションと誤認されうる）、`[x]`（glob 文字）、`$(...)` を含むファイル名を、
    // './' を付けた 1 つの引数としてそのまま渡すこと、各レーン固有のフラグが保たれることを確認する。
    // eslint / yamllint には `--` を付ける（以降をオプションとして解釈させない）が、prettier には付けない
    // （実験的 CLI は `--` 以降を glob としてエスケープするため。lint.js の runChangedFiles() 参照）。
    // actionlint はファイル指定ではなく全ワークフローを対象に起動されることも確認する。
    it('passes whole filenames as arguments and keeps each lane’s flags', () => {
      const special = '-space [x] $(touch injected).ts';
      put(special);
      put('shell script.sh', '#!/bin/sh\necho hello\n');
      put('config space.yml', 'name: test\n');
      put('.github/actions/local/action.yml', 'name: local\n');
      commit();
      const result = run(['eslint', 'prettier', 'yamllint', 'actionlint']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls.find(({ name }) => name === 'eslint').args).toEqual([
        '--ext',
        '.ts,.tsx',
        '--max-warnings',
        '0',
        '--no-warn-ignored',
        '--',
        `./${special}`,
      ]);
      // No directory here carries a Prettier config, so every target belongs
      // to the root group and one spawn checks all of them.
      // ここには Prettier 設定を持つディレクトリが無いので、すべての対象がルートグループに属し、1 回の起動で全部検査する。
      const prettierCalls = result.calls
        .filter(({ name }) => name === 'prettier')
        .map(({ args }) => args);
      expect(prettierCalls).toHaveLength(1);
      expect(prettierCalls[0].slice(0, 3)).toEqual([
        '--experimental-cli',
        '--check',
        '--ignore-unknown',
      ]);
      expect(prettierCalls[0].slice(3).sort()).toEqual(
        [
          `./${special}`,
          './config space.yml',
          './.github/actions/local/action.yml',
        ].sort(),
      );
      expect(result.calls.find(({ name }) => name === 'yamllint').args).toEqual(
        [
          '--format',
          'github',
          '--',
          './.github/actions/local/action.yml',
          './config space.yml',
        ],
      );
      expect(
        result.calls.find(({ name }) => name === 'actionlint').args,
      ).not.toContain('./.github/actions/local/action.yml');
      expect(existsSync(join(repo, 'injected'))).toBe(false);
    });

    it.each(['eslint', 'prettier', 'yamllint', 'actionlint'])(
      // 【補足】各リンターが失敗（偽リンターが終了コード 7）したら lint.js が終了コード 1 で失敗することを確認する。
      'fails when %s reports an error',
      (lane) => {
        put('changed.ts');
        put('changed.sh', '#!/bin/sh\necho hello\n');
        put('.github/workflows/changed.yml', 'name: test\n');
        commit();
        const result = run([lane], lane);
        expect(result.status).toBe(1);
        // No fixture directory carries a Prettier config, so every lane is a
        // single invocation; accumulate-across-groups is covered by
        // 'reports every failing Prettier config group in one run'.
        // Prettier 設定を持つフィクスチャのディレクトリは無いので、どのレーンも 1 回の起動になる。
        // グループをまたいだ失敗の蓄積は 'reports every failing Prettier config group in one run' でカバーしている。
        expect(result.calls.map(({ name }) => name)).toEqual([lane]);
      },
    );

    // 【補足】lint.js と lint-scope.js だけを node_modules の無い隔離ディレクトリにコピーして実行し、
    // yamllint のような Node 依存の無いレーンが、npm install 前でも動くことを確認する
    // （prettier を import するのは prettier レーンを実行する場合だけ、という作りを守るため）。
    it('runs GitHub-only lanes without installed Node dependencies', () => {
      const isolated = join(root, 'isolated');
      mkdirSync(isolated);
      writeFileSync(join(isolated, 'package.json'), '{"type":"module"}');
      copyFileSync(lintScript, join(isolated, 'lint.js'));
      copyFileSync(
        join(dirname(lintScript), 'lint-scope.js'),
        join(isolated, 'lint-scope.js'),
      );
      put('workflow.yml', 'name: test\n');
      commit();
      const result = run(['yamllint'], '', join(isolated, 'lint.js'));
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('Incremental PR lint.');
      expect(result.calls).toEqual([
        {
          name: 'yamllint',
          args: ['--format', 'github', '--', './workflow.yml'],
        },
      ]);
    });

    // 【補足】shellcheck は差分ファイル単位ではなく、既存の「全体用」コマンドをそのまま実行することを確認する。
    // 出力の note: が warning: に置換されていることも確認する。
    it('invokes the existing full shell lane for changed sourced helpers', () => {
      put('entry.sh', '#!/bin/sh\n. ./helper\n');
      put('helper', 'value=old\n');
      baseSha = commit();
      put('helper', 'value=new\n');
      commit();
      const result = run(['shellcheck']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([
        {
          name: 'shellcheck',
          args: [
            '--check-sourced',
            '--enable=all',
            '--exclude=SC2002,SC2129,SC2310',
            '--severity=style',
            '--format=gcc',
            '--color=never',
            'entry.sh',
          ],
        },
      ]);
      expect(result.stdout).toContain('warning: diagnostic');
    });

    // 【補足】削除だけ、または lint 対象外のファイル（PNG 画像）だけの変更なら、どのリンターもインストーラーも
    // 起動しない（calls が空）ことを確認する。
    it('skips every lane and installer for deletion-only or unsupported-file changes', () => {
      git('rm', 'unchanged.ts');
      put('image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      commit();
      const result = run([
        'setup',
        'eslint',
        'prettier',
        'shellcheck',
        'yamllint',
        'actionlint',
      ]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([]);
      expect(result.stdout).toContain('Skipping eslint');
      expect(result.stdout).toContain('Skipping prettier');
      expect(result.stdout).toContain('Skipping shellcheck');
    });

    // 【補足】履歴の問題で全体検査に落ちた場合だけ、GitHub Actions 上で ::warning:: 注釈とステップサマリーへの
    // 1 行を出すことを確認する（最適化が黙って効かなくなるのを気付けるようにするため。lint.js の
    // announceHistoryFallback() 参照）。存在しない SHA（'deadbeef' × 5 = 40 文字）で履歴フォールバックを起こす。
    it('announces a history fallback on a workflow run but not a config one', () => {
      put('changed.ts');
      commit();
      const summary = join(root, 'step-summary.md');
      const never = 'deadbeef'.repeat(5);
      const history = run(['eslint'], '', lintScript, {
        env: {
          LINT_BASE_SHA: never,
          GITHUB_ACTIONS: 'true',
          GITHUB_STEP_SUMMARY: summary,
        },
      });
      expect(history.status, history.stderr).toBe(0);
      expect(history.stdout).toContain(
        '::warning::Incremental selection unavailable',
      );
      expect(readFileSync(summary, 'utf8')).toContain(
        'Incremental lint unavailable: Incremental selection unavailable',
      );

      // A configuration/dependency fallback is routine: no annotation, no
      // summary line, or the signal becomes noise nobody reads.
      // 設定・依存関係の変更によるフォールバックは日常的なもの: 注釈もサマリー行も出さない。
      // 出すと、誰も読まないノイズになってしまう。
      rmSync(summary, { force: true });
      put('eslint.config.js', 'export default [];\n');
      commit();
      const config = run(['eslint'], '', lintScript, {
        env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary },
      });
      expect(config.status, config.stderr).toBe(0);
      expect(config.stdout).not.toContain('::warning::');
      expect(existsSync(summary)).toBe(false);
    });

    // 【補足】setup では、変更ファイルが必要とするリンターだけをインストールすることを確認する。
    // .yml だけの変更なので yamllint だけが必要。yamllint が無い hermetic な環境で実行し、
    // インストーラー（偽の pip3）が正しいバージョン指定で 1 回だけ呼ばれることを確かめる。
    it('installs only the linters a changed file needs', () => {
      put('changed.yml', 'name: test\n');
      commit();
      const env = hermeticEnv();
      expect(() =>
        execFileSync('sh', ['-c', 'command -v yamllint'], {
          env,
          stdio: 'ignore',
        }),
      ).toThrow();
      // The child does not use this PATH verbatim: it applies getLinterPath(),
      // which appends $HOME/.local/bin on Linux — where this repository's own
      // `pip3 install --user yamllint` lands. The fixture home has no such
      // directory, so the net above and the PATH under test still agree.
      // 子プロセスはこの PATH をそのまま使うわけではない: getLinterPath() を適用し、Linux では
      // $HOME/.local/bin を追加する（このリポジトリの `pip3 install --user yamllint` のインストール先）。
      // フィクスチャの HOME にはそのディレクトリが無いので、上の事前確認とテスト対象の PATH は食い違わない。
      expect(existsSync(join(env.HOME, '.local', 'bin'))).toBe(false);
      const result = run(['setup'], '', lintScript, {
        // Hermetic PATH: an ambient yamllint from a developer venv or a runner
        // image would satisfy `command -v` and hide the installer.
        // 密閉された PATH: 開発者の venv やランナーイメージにある yamllint が `command -v` を満たし、
        // インストーラーの呼び出しが隠れてしまうのを防ぐ。
        env,
        omit: ['yamllint'],
        extra: ['pip3'],
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([
        { name: 'pip3', args: ['install', '--user', 'yamllint==1.35.1'] },
      ]);
    });

    it('runs no installer when the diff selects no lane', () => {
      git('rm', 'unchanged.ts');
      put('image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      commit();
      const result = run(['setup'], '', lintScript, {
        env: hermeticEnv(),
        omit: ['eslint', 'prettier', 'shellcheck', 'actionlint', 'yamllint'],
        extra: ['pip3'],
      });
      expect(result.status, result.stderr).toBe(0);
      // setupLinters must skip a lane with nothing to lint *before* checking for
      // its binary; otherwise every PR pays the tarball and pip installs this
      // optimization removed, and no assertion could see it.
      // setupLinters は、リンターのバイナリ有無を確認する「前に」、検査対象の無いレーンを飛ばさなければならない。
      // そうしないと、この最適化で省いたはずの tarball や pip のインストールを毎回の PR で払うことになり、
      // しかもそれを検出できるアサーションが無い。
      expect(result.calls).toEqual([]);
    });

    it('keeps the spawned linter temp dir inside the fixture', () => {
      put('changed.ts');
      commit();
      const result = run(['setup']);
      expect(result.status, result.stderr).toBe(0);
      // The child resolves RUNNER_TEMP/qwen-code-linters/<run>-<attempt>-<job>
      // from the pinned env, so its rmSync/mkdirSync stays in the fixture.
      // 子プロセスは固定した環境変数から RUNNER_TEMP/qwen-code-linters/<run>-<attempt>-<job> を求めるので、
      // その rmSync/mkdirSync はフィクスチャ内にとどまる。
      expect(
        existsSync(join(repo, 'qwen-code-linters', '1-1-lint-scope-test')),
      ).toBe(true);
    });

    it('reports every failing Prettier config group in one run', () => {
      // Two groups, because `nested/` carries its own config. A first-failure
      // exit would report the root group and never check the nested one.
      // `nested/` が自前の設定を持つのでグループは 2 つ。最初の失敗で終了する実装だと、ルートグループを
      // 報告しただけで nested を検査しないことになる。
      // 【補足】ここからのテストは偽物ではなく、リポジトリの node_modules/.bin にある本物の prettier/eslint を PATH に入れて実行する。
      put('package.json', '{"type":"module"}\n');
      put('nested/.prettierrc.json', '{"semi":false}\n');
      baseSha = commit();
      put('root-file.js', 'const  root=1;\n');
      put('nested/nested-file.js', 'const  nested=1;\n');
      commit();
      const result = spawnSync(process.execPath, [lintScript, '--prettier'], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          LINT_BASE_SHA: baseSha,
          PATH: `${fileURLToPath(new URL('../../node_modules/.bin', import.meta.url))}:${process.env.PATH}`,
        },
      });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout).toContain('Checking .');
      expect(result.stdout).toContain('Checking nested');
      expect(result.stdout + result.stderr).toContain('root-file.js');
      expect(result.stdout + result.stderr).toContain('nested-file.js');
    });

    it('resolves a real Prettier target that sits below its config group', () => {
      // The group directory is the nearest config-bearing ancestor, not
      // dirname(file), so a target named by basename alone does not exist from
      // that cwd and Prettier would check nothing.
      // グループのディレクトリは dirname(file) ではなく「設定を持つ最も近い祖先」なので、ファイル名（basename）
      // だけで指定するとその cwd からは存在しないパスになり、Prettier は何も検査しない。
      put('package.json', '{"type":"module"}\n');
      baseSha = commit();
      put('below/deeper/bad.js', 'const  x=1;\n');
      commit();
      const result = spawnSync(process.execPath, [lintScript, '--prettier'], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          LINT_BASE_SHA: baseSha,
          PATH: `${fileURLToPath(new URL('../../node_modules/.bin', import.meta.url))}:${process.env.PATH}`,
        },
      });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout + result.stderr).toContain('below/deeper/bad.js');
    });

    it.each(['eslint', 'prettier'])(
      // 【補足】`-bad [x].js` のように '-' 始まりで glob 文字を含むファイル名でも、本物の eslint/prettier が
      // そのファイルを文字どおり検査してエラーを報告すること、そして --write のような書き換えをしない
      // （ファイル内容が元のまま）ことを確認する。
      'reports real %s errors in a literal filename with glob characters',
      (lane) => {
        put('package.json', '{"type":"module"}\n');
        put(
          'eslint.config.js',
          "export default [{rules: {'no-debugger': 'error'}}];\n",
        );
        baseSha = commit();
        put('-bad [x].js', 'debugger\n');
        commit();
        const result = spawnSync(process.execPath, [lintScript, `--${lane}`], {
          cwd: repo,
          encoding: 'utf8',
          env: {
            ...process.env,
            LINT_BASE_SHA: baseSha,
            PATH: `${fileURLToPath(new URL('../../node_modules/.bin', import.meta.url))}:${process.env.PATH}`,
          },
        });
        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(result.stdout + result.stderr).toContain('-bad [x].js');
        expect(result.stdout + result.stderr).toContain(
          lane === 'eslint' ? 'no-debugger' : 'Code style issues',
        );
        expect(readFileSync(join(repo, '-bad [x].js'), 'utf8')).toBe(
          'debugger\n',
        );
      },
    );

    // 【補足】本物の Prettier 実験的 CLI で、ネストした設定（semi: false）・ルートの .prettierignore・
    // ネストした .gitignore がすべて効くことを確認する。manual.js はセミコロン無しで設定どおり、
    // root-ignored.js と generated.js は無視されるので、整形されていなくても成功（終了コード 0）になる。
    it('honors nested config and ignore files in the actual experimental Prettier CLI', () => {
      put('.prettierignore', 'nested/root-ignored.js\n');
      put('nested/.gitignore', 'generated.js\n');
      put('nested/.prettierrc.json', '{"semi":false}\n');
      baseSha = commit();
      put('nested/manual.js', 'const x = 1\n');
      put('nested/root-ignored.js', 'const x=1\n');
      put('nested/generated.js', 'const x=1\n');
      git('add', '-f', 'nested/generated.js');
      commit();
      const result = spawnSync(process.execPath, [lintScript, '--prettier'], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          LINT_BASE_SHA: baseSha,
          PATH: `${fileURLToPath(new URL('../../node_modules/.bin', import.meta.url))}:${process.env.PATH}`,
        },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(readFileSync(join(repo, 'nested/generated.js'), 'utf8')).toBe(
        'const x=1\n',
      );
    });

    // 【補足】LINT_BASE_SHA が空（インクリメンタルを使わない）なら、従来どおり `npm run lint:ci` で全体検査することを確認する。
    it('preserves the full ESLint command when no opt-in is supplied', () => {
      baseSha = '';
      const result = run(['eslint']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toEqual([{ name: 'npm', args: ['run', 'lint:ci'] }]);
    });
  },
);
