/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: git-branches.ts（ブランチ一覧・checkout・ブランチ作成・push・pull・commit を
// 子プロセスの git で安全に行うヘルパー群）の単体テスト。主な利用者はデーモン／Web Shell の Git 操作 HTTP ルート
// （packages/cli/src/serve/routes/workspace-git-branches.ts）。
// 特徴:
// - モックではなく、一時ディレクトリに作った「本物の git リポジトリ」（＋ bare リポジトリをリモート役に）で検証する。
// - 「別の開発者」役のクローン（cloneOf）からリモートを進め、pull の fast-forward／マージ／衝突などを再現する。
// - gitShim() で PATH 上に偽の `git` を置き、特定の git 呼び出しの直前・直後に別操作を差し込むことで、
//   並行操作の割り込み（race）を決定的に再現する。
// - 自動 stash／強制（force）による未コミット変更の扱い、失敗時にリポジトリを元の状態へ戻すこと、
//   環境変数（GIT_*）経由の挙動差し替えを防ぐことなど、安全性に関わる性質を重点的に確認する。
// debugLogger はモックし、ログ出力内容（警告など）もアサーションに使えるようにしている。

const mockDebugLogger = vi.hoisted(() => ({
  isEnabled: vi.fn(() => true),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

// 【補足】createDebugLogger() が上のモックを返すよう差し替える。vi.mock はファイル先頭に巻き上げられるため、
// 参照する mockDebugLogger は vi.hoisted() で同様に先に初期化しておく必要がある。
vi.mock('./debugLogger.js', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

import {
  fetchGitBranches,
  gitCheckout,
  GitCheckoutFailure,
  gitCommit,
  gitCreateBranch,
  gitEnv,
  gitPull,
  GitPullFailure,
  gitPush,
  isValidCheckoutRef,
  parseDroppedStashSha,
  streamGitRecords,
} from './git-branches.js';
import { getDefaultBranch } from './github-prs.js';

// 【補足】tmpRoots: テスト中に作った一時ディレクトリの一覧（ファイル末尾の afterEach でまとめて削除）。
// Env: 子プロセスへ渡す環境変数の型（Record<K, V> は Java の Map<String, String> 相当のオブジェクト型）。
const tmpRoots: string[] = [];
type Env = Record<string, string | undefined>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

// 【補足】テスト用の作業リポジトリを作る。ブランチ名は master 固定、署名無効・改行変換無効・フックの場所固定など、
// ホストの git 設定に左右されないよう明示的に設定し、a.txt の初回コミットを 1 つ作る。
function makeRepo(): string {
  const dir = tmpDir('qwen-gitbranches-');
  git(dir, 'init', '-q', '-b', 'master');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'tag.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'config', 'core.hooksPath', path.join(dir, '.git', 'hooks'));
  commitFile(dir, 'a.txt', 'one\n', 'init');
  return dir;
}

// 【補足】リモート役の bare リポジトリ（作業ツリーを持たない、push 先専用のリポジトリ）を作る。
function makeBareRemote(): string {
  const remote = tmpDir('qwen-gitremote-');
  git(remote, 'init', '-q', '--bare');
  git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/master');
  return remote;
}

/** Adds a fresh bare remote as `name`; pushes with `push` args if given. （新しい bare リモートを `name` として追加し、`push` 引数があればそれで push する） */
function addRemote(dir: string, name: string, ...push: string[]): string {
  const remote = makeBareRemote();
  git(dir, 'remote', 'add', name, remote);
  if (push.length > 0) git(dir, 'push', '-q', ...push);
  return remote;
}

/** A clone of `remote` standing in for another developer. （別の開発者の役を務める、`remote` のクローン） */
function cloneOf(remote: string): string {
  const clone = tmpDir('qwen-gitclone-');
  git(clone, 'clone', '-q', remote, '.');
  git(clone, 'config', 'user.email', 'other@example.com');
  git(clone, 'config', 'user.name', 'Other');
  git(clone, 'config', 'commit.gpgsign', 'false');
  return clone;
}

/** Commits `file` in a fresh clone of `remote` and pushes; returns its SHA. （`remote` の新しいクローンで `file` をコミットして push し、そのコミット SHA を返す） */
function advanceRemote(
  remote: string,
  file: string,
  content = 'remote\n',
  message = `advance ${file}`,
): string {
  const clone = cloneOf(remote);
  commitFile(clone, file, content, message);
  git(clone, 'push', '-q', 'origin', 'HEAD');
  return headSha(clone);
}

function currentBranch(cwd: string): string {
  return git(cwd, 'symbolic-ref', '--short', 'HEAD').trim();
}

function headSha(cwd: string): string {
  return git(cwd, 'rev-parse', 'HEAD').trim();
}

// 【補足】ブランチの追跡先（upstream、例: origin/master）を返す。`branch@{u}` は git の upstream 指定記法。
function trackingOf(dir: string, branch = currentBranch(dir)): string {
  return git(dir, 'rev-parse', '--abbrev-ref', `${branch}@{u}`).trim();
}

function branchNames(dir: string): string[] {
  return git(dir, 'branch', '--format=%(refname:short)')
    .split('\n')
    .map((s) => s.trim());
}

// 【補足】テスト対象の fetchGitBranches() でブランチ一覧を取り、指定名のローカルブランチ情報を返す。
async function localBranch(dir: string, env?: Env, name = 'master') {
  return (await fetchGitBranches(dir, env)).local.find((b) => b.name === name);
}

// Workspace `dir` tracking a bare remote, plus a second clone standing in
// for another developer. Both repositories pin `pull.rebase` so a diverged
// pull merges instead of depending on whatever the host's git policy is.
// bare リモートを追跡するワークスペース `dir` と、別の開発者役の 2 つ目のクローンを作る。
// 両リポジトリで `pull.rebase` を固定し、分岐した pull がホストの git ポリシーに左右されずマージになるようにする。
function makeUpstream(): { dir: string; clone: string } {
  const dir = makeRepo();
  const remote = addRemote(dir, 'origin');
  git(dir, 'config', 'pull.rebase', 'false');
  git(dir, 'push', '-q', '-u', 'origin', 'HEAD');
  const clone = cloneOf(remote);
  git(clone, 'config', 'core.autocrlf', 'false');
  return { dir, clone };
}

/** makeUpstream plus a remote commit of `file` the workspace has not pulled. （makeUpstream に加え、ワークスペースがまだ pull していない `file` のリモートコミットを作る） */
function upstreamAhead(file = 'remote-only.txt') {
  const repos = makeUpstream();
  remoteCommit(repos.clone, file, 'remote\n');
  return repos;
}

/** Remote and workspace each committed a different a.txt. （リモートとワークスペースがそれぞれ異なる a.txt をコミットした状態＝pull すると衝突する） */
function conflictingUpstream() {
  const repos = upstreamAhead('a.txt');
  commitFile(repos.dir, 'a.txt', 'local commit\n');
  return repos;
}

function commitFile(
  cwd: string,
  file: string,
  content: string,
  message = `edit ${file}`,
): string {
  write(cwd, { [file]: content });
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', message);
  return headSha(cwd);
}

function remoteCommit(clone: string, file: string, content: string): void {
  // The workspace may have pushed since the clone was made.
  // クローン作成後にワークスペースが push している可能性があるので、先に取り込んでおく。
  git(clone, 'pull', '-q', '--ff-only');
  commitFile(clone, file, content);
  git(clone, 'push', '-q', 'origin', 'HEAD');
}

function stashList(cwd: string): string[] {
  return git(cwd, 'stash', 'list')
    .split('\n')
    .filter((line) => line.trim() !== '');
}

/** Writes each file (creating parent directories) in insertion order. （各ファイルを挿入順に書き込む。親ディレクトリも作成する） */
function write(cwd: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), content);
  }
}

function read(cwd: string, file: string): string {
  return fs.readFileSync(path.join(cwd, file), 'utf8');
}

function has(cwd: string, file: string): boolean {
  return fs.existsSync(path.join(cwd, file));
}

// 【補足】.git/hooks/<name> に実行可能なシェルスクリプトのフックを置く（pre-commit 等の挙動確認用）。
function installHook(dir: string, name: string, body: string): void {
  const hook = path.join(dir, '.git', 'hooks', name);
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\n${body}`);
  fs.chmodSync(hook, 0o755);
}

// The code under test honors HOME/XDG config (gitEnv only strips the
// GIT_CONFIG_* overrides), so point both at an empty directory: the host's
// `~/.gitconfig` must not decide how these merges behave.
// テスト対象のコードは HOME/XDG の設定を尊重する（gitEnv が除去するのは GIT_CONFIG_* による上書きだけ）ので、
// 両方を空のディレクトリに向ける: ホストの `~/.gitconfig` がこれらのマージの挙動を決めてはならない。
function hermeticEnv(): Env {
  const home = tmpDir('qwen-githome-');
  return { ...process.env, HOME: home, XDG_CONFIG_HOME: home };
}

// A `git` on PATH that runs the real binary but injects a terminal's actions
// right before or after one invocation (matched against the joined argument
// list): how the concurrent interleavings the flows must survive are
// produced deterministically.
//
// 日本語
// PATH 上に置く `git`。本物の git を実行するが、特定の 1 回の呼び出し（引数を連結した文字列で照合）の直前または直後に
// 「別の端末で行われた操作」を差し込む: 各フローが耐えなければならない並行の割り込みを、決定的に再現する仕組み。
// 【補足】生成されるシェルスクリプトの構造: `case "$*" in <match>) <before>; 本物の git; rc=$?; <after>; exit $rc ;; esac`。
// match は sh の case パターン（* などのワイルドカード可）。一致しなかった呼び出しはそのまま本物の git を exec する。
// 戻り値は PATH の先頭にシムのディレクトリを足した環境変数。テスト対象にこの env を渡すと、シムが使われる。
function gitShim(
  env: Env,
  hooks: ReadonlyArray<{
    match: string;
    before?: string;
    after?: string;
    /** Raw case body run instead of the real git (must exit itself). （本物の git の代わりに実行する case 本体。自分で exit すること） */
    script?: string;
  }>,
): Env {
  const real = execFileSync('sh', ['-c', 'command -v git'], {
    encoding: 'utf8',
    env: process.env,
  }).trim();
  const dir = tmpDir('qwen-gitshim-');
  const cases = hooks
    .map((h) =>
      h.script
        ? `  ${h.match}) ${h.script} ;;`
        : `  ${h.match}) ${h.before ?? ':'}; "$REAL" "$@"; rc=$?; ${h.after ?? ':'}; exit $rc ;;`,
    )
    .join('\n');
  fs.writeFileSync(
    path.join(dir, 'git'),
    `#!/bin/sh\nREAL="${real}"\ncase "$*" in\n${cases}\nesac\nexec "$REAL" "$@"\n`,
  );
  fs.chmodSync(path.join(dir, 'git'), 0o755);
  return { ...env, PATH: `${dir}:${env['PATH'] ?? process.env['PATH']}` };
}

/** A pull that must succeed. （成功しなければならない pull） */
// 【補足】`Parameters<typeof gitPull>[1]` は「gitPull の第 2 引数の型（GitPullOptions）」を関数から取り出すユーティリティ型。
async function pullOk(
  dir: string,
  options: Parameters<typeof gitPull>[1],
  env: Env = hermeticEnv(),
) {
  const result = await gitPull(dir, options, env);
  expect(result.success).toBe(true);
  return result;
}

/** Exactly one stash entry is left, and it contains `text`. （stash がちょうど 1 件残っていて、`text` を含むことを確認） */
function expectSoleStash(dir: string, text: string): void {
  const entries = stashList(dir);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toContain(text);
}

// 【補足】pull が GitPullFailure（失敗コード code 付きの独自例外）で失敗することを確認し、その例外を返すヘルパー。
// `GitPullFailure['code']` はクラスの code プロパティの型（失敗コードのユニオン型）を参照するインデックスアクセス型。
async function pullFails(
  dir: string,
  options: Parameters<typeof gitPull>[1],
  code: GitPullFailure['code'],
  env: Env = hermeticEnv(),
): Promise<GitPullFailure> {
  let caught: unknown;
  try {
    await gitPull(dir, options, env);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(GitPullFailure);
  expect((caught as GitPullFailure).code).toBe(code);
  return caught as GitPullFailure;
}

/** Both dirty-tree modes refuse with `code`; returns the stash refusal. （未コミット変更がある時の 2 つのモード（stash / force）がどちらも `code` で拒否することを確認し、stash 側の拒否を返す） */
async function bothRefused(
  dir: string,
  code: GitPullFailure['code'],
): Promise<GitPullFailure> {
  const failure = await pullFails(dir, { stash: true }, code);
  await pullFails(dir, { force: true }, code);
  return failure;
}

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 【補足】checkout 先として受け付ける ref 名の検証。'-' で始まる文字列は git のオプションとして解釈され、
// '.' は pathspec として作業ツリーを上書きし得るため、コマンドインジェクション／破壊的操作の防止として拒否する。
describe('isValidCheckoutRef', () => {
  it.each([
    'main',
    'feature/foo',
    'release/2.0',
    'v1.2.3',
    'HEAD',
    'abc1234', // short SHA （短縮形の SHA）
    'a'.repeat(40), // full SHA-1 （完全な SHA-1）
  ])('accepts %s', (ref) => {
    expect(isValidCheckoutRef(ref)).toBe(true);
  });

  it.each([
    '',
    '   ',
    '.', // pathspec that would wipe the working tree （作業ツリーを消し去りかねない pathspec）
    '-f',
    '--patch',
    '--force',
    '--output=/tmp/pwned',
    '-b',
    '../etc',
  ])('rejects %s', (ref) => {
    expect(isValidCheckoutRef(ref)).toBe(false);
  });
});

// 【補足】gitEnv() は git 子プロセスへ渡す環境変数を作る関数。周囲（親プロセス）の GIT_* 変数などで
// 「別のリポジトリを操作させる」「任意のプログラム（askpass、ssh、diff、エディタ等）を実行させる」
// 「設定を注入する」ことができてしまうため、それらを除去する。一方でコミット作成者情報や社内 CA 証明書の指定など、
// 正当な運用設定は残す必要がある。R12 は設計上の要件番号【推測】。
describe('gitEnv (R12 env isolation)', () => {
  it('preserves commit identity while scrubbing repository selectors', () => {
    const env = gitEnv({
      GIT_AUTHOR_NAME: 'CI Bot',
      GIT_AUTHOR_EMAIL: 'bot@example.invalid',
      GIT_COMMITTER_NAME: 'CI Bot',
      GIT_COMMITTER_EMAIL: 'bot@example.invalid',
      GIT_SSL_CAINFO: '/operator/ca.pem',
      GIT_SSL_CAPATH: '/operator/certs',
      GIT_DIR: '/elsewhere/.git',
    });
    expect(env).toMatchObject({
      GIT_AUTHOR_NAME: 'CI Bot',
      GIT_AUTHOR_EMAIL: 'bot@example.invalid',
      GIT_COMMITTER_NAME: 'CI Bot',
      GIT_COMMITTER_EMAIL: 'bot@example.invalid',
      GIT_SSL_CAINFO: '/operator/ca.pem',
      GIT_SSL_CAPATH: '/operator/certs',
    });
    expect(env['GIT_DIR']).toBeUndefined();
  });

  // 【補足】hostile は攻撃的・危険な環境変数の一覧。すべて除去され、PATH は保持され、
  // LC_ALL=C（出力を英語ロケールに固定してパースを安定させる）が付与されることを確認する。
  // 小文字の git_askpass 等も含めているのは、Windows のように環境変数名の大小文字を区別しない環境への備え【推測】。
  it('strips repository-shaping variables from the child environment', () => {
    const hostile = {
      GH_REPO: 'evil/repo',
      GIT_DIR: '/elsewhere/.git',
      GIT_CONFIG_GLOBAL: '/tmp/evil.gitconfig',
      GIT_CONFIG_SYSTEM: '/etc/evil-gitconfig',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'url.https://evil.insteadOf',
      GIT_CONFIG_VALUE_0: 'https://github.com/',
      GIT_CONFIG_PARAMETERS: "'foo=bar'",
      GIT_OBJECT_DIRECTORY: '/tmp/objects',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: '/tmp/alt',
      GIT_ASKPASS: '/tmp/askpass',
      SSH_ASKPASS: '/tmp/ssh-askpass',
      GIT_SSH: '/tmp/git-ssh',
      GIT_SSH_COMMAND: '/tmp/git-ssh-command',
      GIT_EXEC_PATH: '/tmp/git-exec',
      GIT_TEMPLATE_DIR: '/tmp/git-template',
      GIT_EXTERNAL_DIFF: '/tmp/git-diff',
      GIT_PROXY_COMMAND: '/tmp/git-proxy',
      PREFIX: '/tmp/prefix',
      GIT_CONFIG: '/tmp/git-config',
      XDG_CONFIG_HOME: '/tmp/evil-xdg',
      GIT_TRACE2: '/tmp/trace',
      GIT_DEFAULT_HASH: 'sha256',
      GIT_SSL_NO_VERIFY: '1',
      GIT_REDIRECT_STDOUT: '/tmp/stdout',
      git_askpass: '/tmp/lowercase-askpass',
      git_config_key_1: 'core.sshCommand',
      git_config_value_1: '/tmp/ssh-command',
      EDITOR: 'vi',
      VISUAL: 'vim',
      GIT_EDITOR: 'vim',
      GIT_SEQUENCE_EDITOR: 'nano',
      PAGER: 'less',
      GIT_PAGER: 'cat',
    };
    const env = gitEnv({
      PATH: '/usr/bin',
      ...hostile,
      GIT_ALLOW_PROTOCOL: 'https:ssh:ext',
    });
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['LC_ALL']).toBe('C');
    for (const key of Object.keys(hostile)) {
      expect(env[key]).toBeUndefined();
    }
    // GIT_ALLOW_PROTOCOL is normalized, not deleted: the helper-executing
    // entries are stripped while a restrictive inherited list keeps its
    // deny-by-default force over config-file policy.
    // GIT_ALLOW_PROTOCOL は削除ではなく正規化される: ヘルパーを実行するエントリ（ext 等）は取り除かれ、
    // 継承した制限的なリストは、設定ファイルのポリシーに優先する「既定で拒否」の効力を保つ。
    // 【補足】ext:: プロトコルは任意コマンドを実行できるため危険。
    expect(env['GIT_ALLOW_PROTOCOL']).toBe('https:ssh');
  });

  it('normalizes an inherited GIT_ALLOW_PROTOCOL instead of deleting it', () => {
    expect(
      gitEnv({ GIT_ALLOW_PROTOCOL: 'https:ssh' })['GIT_ALLOW_PROTOCOL'],
    ).toBe('https:ssh');
    // A helper-only list filters to empty, which stays SET: an empty list
    // is deny-all, while undefined would hand the decision to config.
    // ヘルパー系だけのリストはフィルタ後に空になるが、空のまま「設定済み」として残す: 空リストは全拒否を意味し、
    // undefined（未設定）にすると判断が設定ファイルに委ねられてしまう。
    expect(gitEnv({ GIT_ALLOW_PROTOCOL: 'ext:fd' })['GIT_ALLOW_PROTOCOL']).toBe(
      '',
    );
    expect(gitEnv({})['GIT_ALLOW_PROTOCOL']).toBeUndefined();
  });

  // 【補足】親プロセスの GIT_DIR が無関係な場所を指していても、fetchGitBranches は cwd のリポジトリを操作すること。
  it('keeps repository discovery on the cwd even with a hostile GIT_DIR', async () => {
    const dir = makeRepo();
    git(dir, 'branch', 'feature');
    const saved = process.env['GIT_DIR'];
    process.env['GIT_DIR'] = '/definitely/not/a/repo/.git';
    try {
      const result = await fetchGitBranches(dir);
      expect(result.local.map((b) => b.name)).toContain('feature');
    } finally {
      if (saved === undefined) delete process.env['GIT_DIR'];
      else process.env['GIT_DIR'] = saved;
    }
  });

  // 【補足】XDG_CONFIG_HOME/git/config に置かれた設定が gitEnv() の環境では読まれないこと
  // （git config --get が値を見つけられず例外になる＝読まれていない）。
  it('does not load inherited XDG git configuration', () => {
    const dir = makeRepo();
    const xdg = path.join(dir, 'evil-xdg');
    fs.mkdirSync(path.join(xdg, 'git'), { recursive: true });
    fs.writeFileSync(
      path.join(xdg, 'git', 'config'),
      '[probe]\n  marker = came-from-xdg\n',
    );
    const env = gitEnv({ ...hermeticEnv(), XDG_CONFIG_HOME: xdg });
    expect(() =>
      execFileSync('git', ['config', '--get', 'probe.marker'], {
        cwd: dir,
        env,
      }),
    ).toThrow();
  });
});

// 【補足】fetchGitBranches(): ブランチ一覧（ローカル・リモート・タグ・最近使ったブランチ）と、各ブランチの
// upstream（追跡先）や ahead/behind（先行・遅延コミット数）を返す。Web Shell のブランチ選択 UI に表示される。
describe('fetchGitBranches upstream tracking', () => {
  it('marks a branch whose upstream ref was deleted and pruned as gone', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin', '-u', 'origin', 'master');
    git(dir, 'checkout', '-q', '-b', 'feat');
    git(dir, 'push', '-q', '-u', 'origin', 'feat');

    const tracked = await localBranch(dir, undefined, 'feat');
    expect(tracked?.upstream).toBe('origin/feat');
    expect(tracked?.upstreamGone).toBeUndefined();

    git(dir, 'push', '-q', 'origin', '--delete', 'feat');
    git(dir, 'fetch', '-q', '--prune', 'origin');

    const gone = await localBranch(dir, undefined, 'feat');
    // The configured upstream is still reported so the UI can name it, but
    // the flag says its ref no longer exists.
    // 設定上の upstream は UI が名前を出せるよう引き続き報告されるが、フラグ（upstreamGone）が
    // その ref はもう存在しないことを示す。
    expect(gone?.upstream).toBe('origin/feat');
    expect(gone?.upstreamGone).toBe(true);
    expect(gone?.ahead).toBe(0);
    expect(gone?.behind).toBe(0);
    const master = await localBranch(dir);
    expect(master?.upstreamGone).toBeUndefined();
  });
});

// 【補足】push 側の追跡情報（pushTarget / pushAhead / pushBehind / pushGone）のテスト。
// 「upstream から pull し、別の remote（自分のフォーク）へ push する」三角ワークフロー（triangular workflow）では、
// pull 先と push 先が異なるので、git の `@{push}`（push 先）を別に求める必要がある。
describe('fetchGitBranches push-side tracking', () => {
  it('reports the push target and its counts in a triangular workflow', async () => {
    const dir = makeRepo();
    const upstreamRemote = addRemote(dir, 'upstream');
    addRemote(dir, 'origin');
    git(dir, 'push', '-q', '-u', 'upstream', 'master');
    git(dir, 'config', 'branch.master.pushRemote', 'origin');
    git(dir, 'push', '-q', 'origin', 'master');
    // Local gains one commit (ahead of origin), upstream gains one via a
    // second clone (local behind upstream) — the fork-workflow shape.
    // ローカルは 1 コミット進み（origin より先行）、upstream は 2 つ目のクローン経由で 1 コミット進む
    // （ローカルは upstream より遅れる）――フォークを使ったワークフローの形。
    commitFile(dir, 'local.txt', 'x\n', 'local');
    advanceRemote(upstreamRemote, 'up.txt', 'y\n', 'up');
    git(dir, 'fetch', '-q', 'upstream');

    const env = hermeticEnv();
    // Under the default `push.default=simple`, git refuses to resolve
    // `@{push}` in a triangular repo even though a plain `git push`
    // succeeds — the listing names no push destination.
    // 既定の `push.default=simple` では、素の `git push` は成功するにもかかわらず、三角構成のリポジトリでは
    // git が `@{push}` の解決を拒否する――そのため一覧は push 先を示さない。
    const simpleHead = await localBranch(dir, env);
    expect(simpleHead?.upstream).toBe('upstream/master');
    expect(simpleHead?.behind).toBe(1);
    expect(simpleHead?.pushTarget).toBeUndefined();

    // With a resolvable push.default the push-side counts come through.
    // 解決可能な push.default にすれば、push 側の件数が得られる。
    git(dir, 'config', 'push.default', 'current');
    const head = await localBranch(dir, env);
    expect(head?.pushTarget).toBe('origin/master');
    expect(head?.pushAhead).toBe(1);
    expect(head?.pushBehind).toBe(0);
    expect(head?.pushGone).toBeUndefined();
  });

  it('marks a resolvable push destination whose ref is missing as pushGone', async () => {
    const dir = makeRepo();
    addRemote(dir, 'upstream');
    addRemote(dir, 'origin');
    git(dir, 'push', '-q', '-u', 'upstream', 'master');
    git(dir, 'config', 'branch.master.pushRemote', 'origin');
    git(dir, 'config', 'push.default', 'current');
    // Never pushed to origin: the push destination resolves by config but
    // its ref does not exist — `git push` would create it.
    // origin には一度も push していない: push 先は設定から解決できるがその ref は存在しない――`git push` で作られることになる。
    const head = await localBranch(dir, hermeticEnv());
    expect(head?.pushTarget).toBe('origin/master');
    expect(head?.pushGone).toBe(true);
    expect(head?.pushAhead).toBeUndefined();
    expect(head?.pushBehind).toBeUndefined();
  });

  it('reports the upstream itself as push target in the plain clone shape', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin', '-u', 'origin', 'master');
    const head = await localBranch(dir, hermeticEnv());
    expect(head?.pushTarget).toBe('origin/master');
    expect(head?.pushAhead).toBe(0);
    expect(head?.pushBehind).toBe(0);
  });

  it('reports a nonzero pushBehind when the push remote has advanced', async () => {
    const dir = makeRepo();
    const remote = addRemote(dir, 'origin', '-u', 'origin', 'master');
    advanceRemote(remote, 'r.txt', 'r\n', 'remote moves');
    git(dir, 'fetch', '-q', 'origin');

    const head = await localBranch(dir, hermeticEnv());
    expect(head?.pushTarget).toBe('origin/master');
    expect(head?.pushBehind).toBe(1);
    expect(head?.pushAhead).toBe(0);
  });

  it('reports no push destination when git declines to name one', async () => {
    // A live upstream git cannot turn into an `@{push}` answer: the bare `git
    // push` is refused or routed somewhere the listing cannot name, so the
    // push row stays silent and upstream counts never stand in for it.
    // upstream が生きていても、git が `@{push}` を答えられないことがある: 素の `git push` が拒否されるか、一覧では
    // 名前を示せない場所へ送られるため、push 行は何も表示せず、upstream の件数が代わりに使われることも決してない。
    // 【補足】以下 3 パターン（名前不一致 + simple、push.default=nothing、Gerrit 形式の refspec）を確認する。
    const env = hermeticEnv();

    // The tracking upstream's name does not match the branch and
    // `push.default` is the default `simple`.
    // 追跡 upstream の名前がブランチ名と一致せず、`push.default` が既定の `simple` の場合。
    const mismatch = makeRepo();
    addRemote(mismatch, 'origin', 'origin', 'master:bar');
    git(mismatch, 'fetch', '-q', 'origin');
    git(mismatch, 'branch', '--set-upstream-to=origin/bar', 'master');
    commitFile(mismatch, 'b.txt', 'two\n');
    const headM = await localBranch(mismatch, env);
    expect(headM?.upstream).toBe('origin/bar');
    expect(headM?.ahead).toBe(1);
    expect(headM?.pushTarget).toBeUndefined();
    expect(headM?.pushAhead).toBeUndefined();
    expect(headM?.pushBehind).toBeUndefined();

    // `push.default=nothing`: the upstream matches, git still names nothing.
    // `push.default=nothing`: upstream は一致しているが、それでも git は何も示さない。
    const nothing = makeRepo();
    addRemote(nothing, 'origin', '-u', 'origin', 'master');
    commitFile(nothing, 'c.txt', 'three\n');
    git(nothing, 'config', 'push.default', 'nothing');
    const headN = await localBranch(nothing, env);
    expect(headN?.upstream).toBe('origin/master');
    expect(headN?.ahead).toBe(1);
    expect(headN?.pushTarget).toBeUndefined();
    expect(headN?.pushAhead).toBeUndefined();

    // A `remote.<name>.push` refspec (Gerrit): `%(push)` cannot express
    // `refs/for/*` as a branch at all.
    // `remote.<name>.push` の refspec（Gerrit 方式）: `%(push)` は `refs/for/*` をそもそもブランチとして表現できない。
    const gerrit = makeRepo();
    addRemote(gerrit, 'origin', '-u', 'origin', 'master');
    git(gerrit, 'config', 'remote.origin.push', 'refs/heads/*:refs/for/*');
    const headG = await localBranch(gerrit, env);
    expect(headG?.upstream).toBe('origin/master');
    expect(headG?.pushTarget).toBeUndefined();
  });

  it('reports neither upstream nor push destination for a pushed but untracked branch', async () => {
    // Pushing without `-u` leaves the remote ref in place while git still
    // resolves no upstream, so `%(push)` comes back empty too. This is the
    // shape the web-shell push row renders as "Sets upstream on push"
    // (hasUpstream === false && !pushKnown); every other pushTarget-undefined
    // case above carries a live upstream, so nothing else pins it.
    // `-u` 無しで push すると、リモートの ref はあるが git は upstream を解決しないので、`%(push)` も空になる。
    // これは Web Shell の push 行が "Sets upstream on push" と表示する形（hasUpstream === false && !pushKnown）。
    // 上の pushTarget が undefined になる他のケースはすべて生きた upstream を持つので、この形を固定するテストは他に無い。
    const dir = makeRepo();
    addRemote(dir, 'origin', 'origin', 'master');

    const head = await localBranch(dir, hermeticEnv());
    // Pin the branch first: without this the undefined assertions below would
    // also pass if the listing failed to find `master` at all.
    // まずブランチ自体を固定する: これが無いと、一覧が `master` をまったく見つけられなかった場合にも、
    // 下の undefined のアサーションが通ってしまう。
    expect(head?.name).toBe('master');
    expect(head?.isHead).toBe(true);
    expect(head?.upstream).toBeUndefined();
    expect(head?.upstreamGone).toBeUndefined();
    expect(head?.pushTarget).toBeUndefined();
    expect(head?.pushAhead).toBeUndefined();
    expect(head?.pushBehind).toBeUndefined();
    expect(head?.pushGone).toBeUndefined();
    expect(head?.ahead).toBe(0);
    expect(head?.behind).toBe(0);
  });
});

// 【補足】reflog（HEAD の移動履歴）から「最近チェックアウトしたブランチ」を求める機能。現在のブランチは含めない。
describe('fetchGitBranches recent branches', () => {
  it('lists recently checked-out branches from the reflog', async () => {
    const dir = makeRepo();
    git(dir, 'checkout', '-q', '-b', 'feature-a');
    git(dir, 'checkout', '-q', '-b', 'feature-b');
    git(dir, 'checkout', '-q', 'master');

    const result = await fetchGitBranches(dir);

    expect(result.recent).toContain('feature-b');
    expect(result.recent).toContain('feature-a');
    expect(result.recent).not.toContain('master');
  });
});

// 【補足】gitCheckout(dir, ref, options?, env?): ブランチ・タグ・SHA への切り替え。戻り値は
// { branch, detached }（detached はタグや SHA を指して HEAD がブランチから外れた状態）。
// ref の検証（オプション注入・pathspec 誤解釈の防止）も含めて確認する。
describe('gitCheckout', () => {
  it('switches to an existing branch', async () => {
    const dir = makeRepo();
    git(dir, 'branch', 'feature');

    const result = await gitCheckout(dir, 'feature');

    expect(result).toEqual({ branch: 'feature', detached: false });
    expect(currentBranch(dir)).toBe('feature');
  });

  it('checks out a tag into a detached HEAD', async () => {
    const dir = makeRepo();
    git(dir, 'tag', 'v1.0');

    const result = await gitCheckout(dir, 'v1.0');

    expect(result.detached).toBe(true);
  });

  it('checks out the tag, not a same-named branch, via refs/tags/', async () => {
    const dir = makeRepo();
    // Tag the initial commit, then advance the branch and create a same-named branch.
    // 最初のコミットにタグを付け、ブランチを進めてから、同名のブランチを作る。
    git(dir, 'tag', 'release');
    const tagCommit = headSha(dir);
    commitFile(dir, 'b.txt', 'two\n', 'second');
    git(dir, 'branch', 'release'); // refs/heads/release now differs from refs/tags/release （これで refs/heads/release と refs/tags/release が別のコミットを指す）

    const result = await gitCheckout(dir, 'refs/tags/release');

    expect(result.detached).toBe(true);
    expect(headSha(dir)).toBe(tagCommit);
  });

  it('rejects a pathspec ref that would discard working-tree changes', async () => {
    const dir = makeRepo();
    write(dir, { 'a.txt': 'local edit\n' });

    await expect(gitCheckout(dir, '.')).rejects.toThrow(/invalid checkout ref/);
    // The uncommitted edit must survive the rejected checkout.
    // 拒否された checkout の後も、未コミットの編集が残っていなければならない。
    expect(read(dir, 'a.txt')).toBe('local edit\n');
  });

  it.each(['-f', '--force', '--patch', '--output=/tmp/pwned'])(
    'rejects option injection via %s',
    async (ref) => {
      const dir = makeRepo();
      await expect(gitCheckout(dir, ref)).rejects.toThrow(
        /invalid checkout ref/,
      );
    },
  );

  it('does not revert a dirty file when ref names a tracked path', async () => {
    const dir = makeRepo();
    // 'a.txt' is a tracked file AND a valid ref name (passes
    // isValidCheckoutRef). Without the -- terminator, git checkout
    // would interpret it as a pathspec and revert the working tree.
    // 'a.txt' は追跡ファイルであり、同時に有効な ref 名でもある（isValidCheckoutRef を通る）。
    // `--` 終端が無いと、git checkout はそれを pathspec と解釈し、作業ツリーを元に戻してしまう。
    write(dir, { 'a.txt': 'LOCAL EDIT\n' });

    await expect(gitCheckout(dir, 'a.txt')).rejects.toThrow();
    expect(read(dir, 'a.txt')).toBe('LOCAL EDIT\n');
  });
});

/** master with a dirty a.txt; feature carries a conflicting a.txt. （master では a.txt が未コミット変更あり、feature には衝突する a.txt がある状態） */
function dirtyCheckoutFixture(): string {
  const dir = makeRepo();
  git(dir, 'checkout', '-q', '-b', 'feature');
  commitFile(dir, 'a.txt', 'feature\n');
  git(dir, 'checkout', '-q', 'master');
  write(dir, { 'a.txt': 'local edit\n' });
  return dir;
}

// 【補足】gitCheckout が GitCheckoutFailure（失敗コード付きの独自例外）で失敗することを確認し、その例外を返す。
async function checkoutFails(
  dir: string,
  ref: string,
  options: Parameters<typeof gitCheckout>[2],
  code: GitCheckoutFailure['code'],
  env: Env = hermeticEnv(),
): Promise<GitCheckoutFailure> {
  let caught: unknown;
  try {
    await gitCheckout(dir, ref, options, env);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(GitCheckoutFailure);
  expect((caught as GitCheckoutFailure).code).toBe(code);
  return caught as GitCheckoutFailure;
}

// 【補足】未コミット変更がある状態で checkout する場合の 3 つの方針を検証する:
// - オプション無し: git 同様に拒否し、変更を保持する
// - stash: 変更を自動で stash → checkout → stash を戻す（戻せなければ stash を残して報告）
// - force: 変更を破棄して checkout する
describe('gitCheckout with a dirty working tree', () => {
  it('plain checkout still refuses and keeps the changes', async () => {
    const dir = dirtyCheckoutFixture();

    await expect(
      gitCheckout(dir, 'feature', undefined, hermeticEnv()),
    ).rejects.toThrow(/overwritten/);
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(currentBranch(dir)).toBe('master');
    expect(stashList(dir)).toHaveLength(0);
  });

  it('rejects stash and force together', async () => {
    const dir = makeRepo();
    await expect(
      gitCheckout(dir, 'master', { stash: true, force: true }),
    ).rejects.toThrow(/mutually exclusive/);
  });

  // 【補足】stash 方式の成功ケース。checkout 先へ持ち込めない変更は stash に「残したまま」その SHA を返す
  // （利用者が後で自分で戻せるように）。stash の件名にはリクエストごとの乱数（nonce）が付くことも確認する。
  it('stash checkout keeps the entry and reports its SHA', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'untracked\n' });

    const result = await gitCheckout(
      dir,
      'feature',
      { stash: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('feature');
    expect(result.detached).toBe(false);
    expect(result.stashSha).toMatch(/^[0-9a-f]{40}$/);
    expect(currentBranch(dir)).toBe('feature');
    expect(read(dir, 'a.txt')).toBe('feature\n');
    expect(has(dir, 'new.txt')).toBe(false);
    expectSoleStash(dir, 'qwen-code: auto-stash before checkout');
    // The subject carries the documented label plus a per-request nonce
    // (git prepends "On <branch>: "); the nonce is what keeps a
    // concurrent request's entry from being adopted.
    // 件名（subject）には文書化されたラベルとリクエストごとの nonce が入る（git が先頭に "On <branch>: " を付ける）。
    // この nonce によって、並行する別リクエストの stash エントリを自分のものと取り違えずに済む。
    const subject1 = git(dir, 'stash', 'list', '--format=%s').trim();
    expect(subject1).toMatch(
      /qwen-code: auto-stash before checkout [0-9a-f]{8}$/,
    );
    // The entry holds both the tracked edit and the untracked file.
    // エントリには追跡ファイルの編集と未追跡ファイルの両方が入っている。
    // 【補足】`<sha>^3` は stash コミットの 3 番目の親＝未追跡ファイルを保存したコミット。
    expect(git(dir, 'stash', 'show', '-p', result.stashSha!)).toContain(
      'local edit',
    );
    expect(git(dir, 'show', `${result.stashSha!}^3:new.txt`)).toBe(
      'untracked\n',
    );
    // A second request's nonce must DIFFER from the first's. Compare the
    // SUFFIX, not the full subject — git's "On <branch>:" prefix differs
    // across branches and would mask a constant nonce. Entry 1 sits in
    // the second capture's pre-push SHA snapshot, so the snapshot — not
    // the nonce — excludes it here; the nonce guards the concurrent
    // window pinned by the adoption case below.
    // 2 回目のリクエストの nonce は 1 回目と「異ならなければならない」。件名全体ではなく末尾（SUFFIX）を比較する――
    // git の "On <branch>:" という接頭辞はブランチごとに異なるので、nonce が定数でも違って見えてしまうため。
    // エントリ 1 は 2 回目の捕捉で取る push 前の SHA スナップショットに含まれるので、ここで除外しているのは
    // nonce ではなくスナップショットの方。nonce が守るのは、下の「取り違え（adoption）」ケースが固定する並行の時間窓である。
    write(dir, { 'a.txt': 'local edit 2\n' });
    const second = await gitCheckout(
      dir,
      'master',
      { stash: true },
      hermeticEnv(),
    );
    const subject2 = git(dir, 'stash', 'list', '--format=%s')
      .split('\n')[0]!
      .trim();
    expect(subject2).toMatch(
      /qwen-code: auto-stash before checkout [0-9a-f]{8}$/,
    );
    expect(subject2.slice(-8)).not.toBe(subject1.slice(-8));
    // Identity, not just distinctness: not.toBe also passes on undefined.
    // 「異なる」だけでなく「同一であること」も確認する: not.toBe は undefined でも通ってしまうため。
    expect(second.stashSha).toBe(git(dir, 'rev-parse', 'refs/stash').trim());
  });

  it('stash checkout on a clean tree keeps no entry', async () => {
    const dir = makeRepo();
    git(dir, 'branch', 'feature');

    const result = await gitCheckout(
      dir,
      'feature',
      { stash: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('feature');
    expect(result.stashSha).toBeUndefined();
    expect(stashList(dir)).toHaveLength(0);
  });

  // 【補足】stash 後の checkout が失敗したら、stash を戻して元の状態（ブランチ・編集内容・stash 0 件）に復元すること。
  it('a failed stash checkout restores the changes', async () => {
    const dir = dirtyCheckoutFixture();

    const failure = await checkoutFails(
      dir,
      'missing-branch',
      { stash: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('your local changes were restored');
    expect(failure.message).not.toContain('could not be restored');
    expect(failure.stashSha).toBeUndefined();
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(currentBranch(dir)).toBe('master');
    expect(stashList(dir)).toHaveLength(0);
  });

  it.skipIf(process.platform === 'win32')(
    'reports the kept entry when a failed checkout cannot restore the stash',
    async () => {
      const dir = dirtyCheckoutFixture();
      write(dir, { 'new.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        // After the doomed checkout, a file appears at a path the stash
        // holds untracked, so `stash apply` refuses to overwrite it.
        // 失敗が確定した checkout の後、stash が未追跡として保持しているパスにファイルが現れるので、
        // `stash apply` はそれを上書きすることを拒否する。
        // 【補足】→ 復元できない場合は stash を残し、その SHA をメッセージと stashSha で利用者に伝えることを確認する。
        { match: '"checkout missing-branch"*', after: 'echo clash > new.txt' },
      ]);

      const failure = await checkoutFails(
        dir,
        'missing-branch',
        { stash: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('could not be restored automatically');
      const entries = stashList(dir);
      expect(entries).toHaveLength(1);
      const sha = git(dir, 'rev-parse', 'refs/stash').trim();
      expect(failure.message).toContain(sha);
      expect(failure.stashSha).toBe(sha);
      expect(currentBranch(dir)).toBe('master');
    },
  );

  it('stash checkout keeps the entry when a post-checkout hook refuses after the switch', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'feature',
      { stash: true },
      'checkout_failed',
    );

    // The switch completed: the entry must NOT be applied onto the new
    // branch (a clean apply would drop the only record of the changes);
    // it stays on the stack and rides back as stashSha.
    // 切り替え自体は完了している: エントリを新しいブランチ上に適用してはならず（きれいに適用できてしまうと、
    // 変更の唯一の記録が drop されてしまう）、スタックに残したまま stashSha として返す。
    // 【補足】post-checkout フックは切り替え後に走るため、フックの失敗＝「切り替え済みだが失敗扱い」という状態になる。
    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('feature');
    expect(read(dir, 'a.txt')).toBe('feature\n');
    expect(has(dir, 'new.txt')).toBe(false);
    const entries = stashList(dir);
    expect(entries).toHaveLength(1);
    expect(failure.stashSha).toBe(git(dir, 'rev-parse', 'refs/stash').trim());
    // The message itself names the entry (ahead of the git detail, which
    // the route's length cap could otherwise truncate away).
    // メッセージ自体がエントリを名指しする（git の詳細より前に置く。そうしないと HTTP ルート側の長さ上限で切り捨てられ得る）。
    expect(failure.message).toContain(failure.stashSha!);
  });

  it('stash checkout leaves ignored files on disk and out of the entry', async () => {
    const dir = makeRepo();
    commitFile(dir, '.gitignore', 'ign.txt\n');
    git(dir, 'checkout', '-q', '-b', 'feature');
    commitFile(dir, 'a.txt', 'feature\n');
    git(dir, 'checkout', '-q', 'master');
    write(dir, {
      'a.txt': 'local edit\n',
      'new.txt': 'untracked\n',
      'ign.txt': 'ignored\n',
    });

    const result = await gitCheckout(
      dir,
      'feature',
      { stash: true },
      hermeticEnv(),
    );

    // --include-untracked, never --all: the ignored file stays in the
    // working tree and is absent from the entry's untracked parent.
    // --include-untracked を使い、--all は決して使わない: 無視ファイル（ignored）は作業ツリーに残り、
    // エントリの未追跡ファイル用の親コミットにも含まれない。
    // 【補足】ビルド成果物や .env など無視ファイルを勝手に stash に移さないため。
    expect(read(dir, 'ign.txt')).toBe('ignored\n');
    expect(() => git(dir, 'show', `${result.stashSha!}^3:ign.txt`)).toThrow();
    expect(git(dir, 'show', `${result.stashSha!}^3:new.txt`)).toBe(
      'untracked\n',
    );
  });

  it.skipIf(process.platform === 'win32')(
    'stash checkout reports the kept entry when the drop fails',
    async () => {
      const dir = dirtyCheckoutFixture();
      const env = gitShim(hermeticEnv(), [
        {
          match: '"stash drop"*',
          script: 'echo "error: cannot lock ref refs/stash" >&2; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'missing-branch',
        { stash: true },
        'checkout_failed',
        env,
      );

      // The apply succeeded but the drop failed: the entry survives, so
      // the failure must carry its SHA, not render as a dismissible error.
      // apply は成功したが drop が失敗した: エントリは残っているので、失敗はその SHA を運ばなければならず、
      // 読み流せる（閉じて済む）エラーとして表示されてはならない。
      // 【補足】gitShim の script で `git stash drop` だけを失敗させている。
      expect(failure.message).toContain('your local changes were restored');
      expect(failure.message).toContain('could not be dropped');
      expect(stashList(dir)).toHaveLength(1);
      expect(failure.stashSha).toBe(git(dir, 'rev-parse', 'refs/stash').trim());
      expect(read(dir, 'a.txt')).toBe('local edit\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'stash capture does not adopt a concurrent request entry',
    async () => {
      const dir = dirtyCheckoutFixture();
      const env = gitShim(hermeticEnv(), [
        // A concurrent request stashes the tree immediately before our
        // push, making our own push a no-op. Its subject carries the
        // production shape (label + a nonce), so the capture must reject
        // it by nonce mismatch, not by a shape production never emits.
        // 並行する別リクエストが、こちらの push の直前に作業ツリーを stash するので、こちらの push は何もしない（no-op）。
        // その件名は本番と同じ形（ラベル + nonce）なので、捕捉処理は「本番が決して出さない形」ではなく
        // nonce の不一致によってそれを拒否しなければならない。
        {
          match: '"stash push"*',
          before:
            '"$REAL" stash push --include-untracked -m "qwen-code: auto-stash before checkout 0123abcd"',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'missing-branch',
        { stash: true },
        'checkout_failed',
        env,
      );

      // Our push created nothing; the foreign entry must survive untouched
      // and must not be reported as ours.
      // こちらの push は何も作らなかった。他者のエントリは手を付けずに残し、自分のものとして報告してはならない。
      expect(failure.stashSha).toBeUndefined();
      expect(failure.message).not.toContain('restored');
      const entries = stashList(dir);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toContain('qwen-code: auto-stash before checkout');
      // Positive half: the flow went THROUGH the no-op push to the
      // checkout (a capture-time refusal would name neither the pathspec
      // nor leave the tree clean) — git's own refusal is reported.
      // 肯定側の確認: フローは no-op の push を「通過して」checkout まで進んだ（捕捉時点で拒否していたなら、
      // pathspec 名も出ず、作業ツリーもクリーンにならない）――git 自身の拒否理由が報告されている。
      expect(failure.message).toContain('missing-branch');
      expect(read(dir, 'a.txt')).toBe('one\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'stash capture does not adopt a label-only foreign entry',
    async () => {
      const dir = dirtyCheckoutFixture();
      const env = gitShim(hermeticEnv(), [
        // A terminal or an older client stashes with the documented label
        // but no nonce, immediately before our push (making ours a no-op).
        // The capture's subject carries this request's nonce, so the
        // label-only entry must not satisfy endsWith.
        // 端末や古いクライアントが、文書化されたラベルだけで nonce の無い件名で、こちらの push の直前に stash する
        // （こちらの push は no-op になる）。捕捉処理が探す件名にはこのリクエストの nonce が付くので、
        // ラベルだけのエントリは endsWith（末尾一致）を満たしてはならない。
        {
          match: '"stash push"*',
          before:
            '"$REAL" stash push --include-untracked -m "qwen-code: auto-stash before checkout"',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'missing-branch',
        { stash: true },
        'checkout_failed',
        env,
      );

      expect(failure.stashSha).toBeUndefined();
      expect(failure.message).not.toContain('restored');
      const entries = stashList(dir);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toContain('qwen-code: auto-stash before checkout');
      expect(failure.message).toContain('missing-branch');
      expect(read(dir, 'a.txt')).toBe('one\n');
    },
  );

  // 【補足】checkout 先ではファイル `d` が追跡されているのに、手元には未追跡のディレクトリ `d/` がある（衝突する）ケース。
  // 未追跡ファイルも stash に入れることで切り替えを完了できることを確認する。
  it('stash checkout captures a blocking untracked directory and completes the switch', async () => {
    const dir = makeRepo();
    git(dir, 'checkout', '-q', '-b', 'blocker');
    commitFile(dir, 'd', 'tracked\n');
    git(dir, 'checkout', '-q', 'master');
    write(dir, { 'd/blocker.txt': 'local\n' });

    const result = await gitCheckout(
      dir,
      'blocker',
      { stash: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('blocker');
    expect(result.stashSha).toMatch(/^[0-9a-f]{40}$/);
    expect(read(dir, 'd')).toBe('tracked\n');
    expect(
      git(
        dir,
        'stash',
        'show',
        '--include-untracked',
        '--name-only',
        result.stashSha!,
      ),
    ).toContain('d/blocker.txt');
  });

  it('stash checkout restores the entry when the ignore rule itself is uncommitted', async () => {
    const dir = makeRepo();
    commitFile(dir, '.gitignore', '*.tmp\n');
    git(dir, 'checkout', '-q', '-b', 'blocker');
    commitFile(dir, 'd', 'tracked\n');
    git(dir, 'checkout', '-q', 'master');
    // The rule ignoring build.log is an uncommitted edit: the stash takes
    // it away, so at checkout time the residue is plain untracked and the
    // switch is refused — nothing is discarded.
    // build.log を無視するルール自体が未コミットの編集: stash がそのルールを持ち去るので、checkout 時点で残っているものは
    // ただの未追跡ファイルになり、切り替えは拒否される――何も破棄されない。
    write(dir, {
      '.gitignore': '*.tmp\nd/build.log\n',
      'd/blocker.txt': 'local\n',
      'd/build.log': 'BUILDOUTPUT\n',
    });

    const failure = await checkoutFails(
      dir,
      'blocker',
      { stash: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('your local changes were restored');
    expect(failure.message).toContain('would lose untracked');
    expect(failure.stashSha).toBeUndefined();
    expect(currentBranch(dir)).toBe('master');
    expect(read(dir, 'd/build.log')).toBe('BUILDOUTPUT\n');
    expect(read(dir, 'd/blocker.txt')).toBe('local\n');
    expect(read(dir, '.gitignore')).toBe('*.tmp\nd/build.log\n');
    expect(stashList(dir)).toHaveLength(0);
  });

  // 【補足】`git add -N`（intent-to-add: 内容なしで追跡予定として登録）のエントリは git stash が扱えない。
  // その場合は checkout を試みずに、型付きの失敗（checkout_failed）として理由を返すこと。
  it('stash checkout types the refusal when git cannot stash an intent-to-add entry', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'new\n' });
    git(dir, 'add', '-N', 'new.txt');

    const failure = await checkoutFails(
      dir,
      'feature',
      { stash: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('cannot stash the local changes');
    expect(failure.message).toContain('checkout was not attempted');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'new.txt')).toBe('new\n');
    expect(currentBranch(dir)).toBe('master');
    expect(stashList(dir)).toHaveLength(0);
  });

  it('a failed stash checkout with nothing stashed reports git’s reason', async () => {
    const dir = makeRepo();

    const failure = await checkoutFails(
      dir,
      'missing-branch',
      { stash: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('checkout failed');
    expect(failure.message).not.toContain('restored');
  });

  // 【補足】force 方式: 追跡ファイルの変更と未追跡ファイルは破棄するが、無視ファイルは残す。
  it('force checkout discards tracked and untracked, keeps ignored', async () => {
    const dir = makeRepo();
    // The ignore rule lives on BOTH branches: the post-switch clean reads
    // the target branch's ignore rules.
    // ignore ルールは両方のブランチに置く: 切り替え後のクリーン処理（git clean）は切り替え先ブランチの ignore ルールを読むため。
    commitFile(dir, '.gitignore', 'ign.txt\n');
    git(dir, 'checkout', '-q', '-b', 'feature');
    commitFile(dir, 'a.txt', 'feature\n');
    git(dir, 'checkout', '-q', 'master');
    write(dir, {
      'a.txt': 'local edit\n',
      'new.txt': 'untracked\n',
      'nested/new.txt': 'untracked dir\n',
      'ign.txt': 'ignored\n',
    });

    const result = await gitCheckout(
      dir,
      'feature',
      { force: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('feature');
    expect(result.stashSha).toBeUndefined();
    expect(read(dir, 'a.txt')).toBe('feature\n');
    expect(has(dir, 'new.txt')).toBe(false);
    expect(has(dir, 'nested')).toBe(false);
    expect(read(dir, 'ign.txt')).toBe('ignored\n');
    expect(stashList(dir)).toHaveLength(0);
  });

  // 【補足】force は変更を破棄する破壊的操作なので、「git が実際に切り替えられる」と事前に確認できない限り
  // 何も破棄しない、という原則を以降のケースで確かめる（存在しないブランチ、曖昧な名前、他ワークツリーが使用中など）。
  it('force checkout refuses an unresolvable target without discarding', async () => {
    const dir = dirtyCheckoutFixture();

    const failure = await checkoutFails(
      dir,
      'missing-branch',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('cannot discard and switch');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(currentBranch(dir)).toBe('master');
  });

  // 【補足】DWIM（Do What I Mean）: ローカルに無いブランチ名を指定すると、git は同名のリモート追跡ブランチから
  // 自動でローカルブランチを作る。2 つの remote が同名を持つと曖昧なので git は拒否する→破棄もしてはならない。
  it('force checkout refuses an ambiguous DWIM name without discarding', async () => {
    const dir = dirtyCheckoutFixture();
    addRemote(dir, 'origin');
    addRemote(dir, 'upstream');
    git(dir, 'update-ref', 'refs/remotes/origin/shared', headSha(dir));
    git(dir, 'update-ref', 'refs/remotes/upstream/shared', headSha(dir));

    await checkoutFails(dir, 'shared', { force: true }, 'checkout_failed');

    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(currentBranch(dir)).toBe('master');
  });

  it('force checkout accepts a bare name exactly one remote carries', async () => {
    const dir = dirtyCheckoutFixture();
    addRemote(dir, 'origin');
    git(dir, 'update-ref', 'refs/remotes/origin/solo', headSha(dir));

    const result = await gitCheckout(
      dir,
      'solo',
      { force: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('solo');
    expect(currentBranch(dir)).toBe('solo');
    expect(read(dir, 'a.txt')).toBe('one\n');
  });

  it('force checkout accepts a slash DWIM name one remote carries', async () => {
    const dir = dirtyCheckoutFixture();
    addRemote(dir, 'origin');
    git(dir, 'update-ref', 'refs/remotes/origin/topic/sub', headSha(dir));

    const result = await gitCheckout(
      dir,
      'topic/sub',
      { force: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('topic/sub');
    expect(currentBranch(dir)).toBe('topic/sub');
  });

  it('force checkout of a remote-tracking ref creates the local branch', async () => {
    const dir = dirtyCheckoutFixture();
    addRemote(dir, 'origin');
    git(dir, 'update-ref', 'refs/remotes/origin/topic', headSha(dir));

    const result = await gitCheckout(
      dir,
      'origin/topic',
      { force: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('topic');
    expect(result.detached).toBe(false);
    expect(currentBranch(dir)).toBe('topic');
    expect(read(dir, 'a.txt')).toBe('one\n');
  });

  it('force checkout refuses a DWIM name git cannot resolve, without discarding', async () => {
    const dir = dirtyCheckoutFixture();
    // The tracking ref exists but no remote named origin is configured, so
    // git's own DWIM refuses the bare name. The discard must not run for a
    // switch git will not perform.
    // 追跡 ref は存在するが origin という名前の remote が設定されていないので、git 自身の DWIM は素の名前を拒否する。
    // git が実行しない切り替えのために、破棄処理を走らせてはならない。
    git(dir, 'update-ref', 'refs/remotes/origin/solo', headSha(dir));
    write(dir, { 'new.txt': 'untracked\n' });

    const failure = await checkoutFails(
      dir,
      'solo',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('cannot discard and switch');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'new.txt')).toBe('untracked\n');
    expect(currentBranch(dir)).toBe('master');
  });

  it('force checkout refuses when checkout.guess disables DWIM, without discarding', async () => {
    const dir = dirtyCheckoutFixture();
    addRemote(dir, 'origin');
    git(dir, 'update-ref', 'refs/remotes/origin/solo', headSha(dir));
    git(dir, 'config', 'checkout.guess', 'false');

    await checkoutFails(dir, 'solo', { force: true }, 'checkout_failed');

    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(currentBranch(dir)).toBe('master');
  });

  it('force checkout refuses a branch occupied by another worktree, without discarding', async () => {
    const dir = dirtyCheckoutFixture();
    const worktree = tmpDir('qwen-gitcheckout-wt-');
    git(dir, 'worktree', 'add', '-q', worktree, 'feature');
    write(dir, { 'new.txt': 'untracked\n' });

    const failure = await checkoutFails(
      dir,
      'feature',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('cannot discard and switch');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'new.txt')).toBe('untracked\n');
    expect(currentBranch(dir)).toBe('master');
  });

  // 【補足】サブディレクトリからの force は未対応（force_unsupported）。git clean の対象範囲が cwd 配下に限られる等、
  // 期待どおりに破棄できないため事前に拒否していると思われる【推測】。
  it('force checkout refuses from a subdirectory of the repository', async () => {
    const dir = dirtyCheckoutFixture();
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub);

    await checkoutFails(sub, 'feature', { force: true }, 'force_unsupported');

    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(currentBranch(dir)).toBe('master');
  });

  it('force checkout of a tag detaches HEAD', async () => {
    const dir = dirtyCheckoutFixture();
    git(dir, 'tag', 'v1.0');

    const result = await gitCheckout(
      dir,
      'v1.0',
      { force: true },
      hermeticEnv(),
    );

    expect(result.detached).toBe(true);
    expect(read(dir, 'a.txt')).toBe('one\n');
  });

  it('force checkout refuses a skip-worktree conflict without discarding', async () => {
    const dir = dirtyCheckoutFixture();
    // A skip-worktree edit blocks even a forced checkout; git refuses
    // before touching the tree, so the local edit must survive.
    // skip-worktree（作業ツリーの変更を無視する指定）の編集は強制 checkout でもブロックする。git はツリーに触れる前に
    // 拒否するので、ローカルの編集は残っていなければならない。
    git(dir, 'update-index', '--skip-worktree', 'a.txt');

    const failure = await checkoutFails(
      dir,
      'feature',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('cannot discard and switch');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(currentBranch(dir)).toBe('master');
  });

  it('force checkout reports the completed switch when a post-checkout hook refuses', async () => {
    const dir = dirtyCheckoutFixture();
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'feature',
      { force: true },
      'checkout_failed',
    );

    // The hook refused after HEAD moved: the message must say the switch
    // completed, not claim nothing happened.
    // HEAD が移動した後でフックが拒否した: メッセージは「切り替えは完了した」と伝えるべきで、「何も起きなかった」と主張してはならない。
    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('feature');
    expect(read(dir, 'a.txt')).toBe('feature\n');
  });

  it('force checkout reports the completed switch when the target is at the current commit', async () => {
    const dir = dirtyCheckoutFixture();
    git(dir, 'branch', 'same-commit');
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'same-commit',
      { force: true },
      'checkout_failed',
    );

    // The branch pointer moved even though the commit did not: the switch
    // completed, the discard happened, and the residue was cleaned.
    // コミットは変わらなくてもブランチの指す先（HEAD）は移動した: 切り替えは完了し、破棄も行われ、残骸もクリーンされた。
    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('same-commit');
    expect(read(dir, 'a.txt')).toBe('one\n');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it('force checkout of the current branch reports the completed discard when a hook refuses', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'master',
      { force: true },
      'checkout_failed',
    );

    // HEAD identity is unchanged (same branch, same commit), but the
    // forced checkout discarded the edit: the dirty->clean transition
    // witnesses the completed discard, and the residue clean still runs.
    // HEAD の識別（同じブランチ・同じコミット）は変わらないが、強制 checkout は編集を破棄した:
    // dirty→clean への変化が破棄の完了を示す証拠となり、残骸のクリーンも引き続き実行される。
    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('master');
    expect(read(dir, 'a.txt')).toBe('one\n');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'force checkout does not claim a completed switch when a concurrent actor moved HEAD',
    async () => {
      const dir = dirtyCheckoutFixture();
      git(dir, 'branch', 'side');
      write(dir, { 'new.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        // A terminal switches to a same-commit branch right before our
        // doomed checkout; the tree stays dirty, so the identity change
        // alone must not be read as this call's completed switch. The
        // pattern must match the argv the force flow actually issues.
        // 失敗が確定した checkout の直前に、端末が同じコミットを指す別ブランチへ切り替える。作業ツリーは dirty のままなので、
        // HEAD の識別が変わったことだけを「この呼び出しの切り替え完了」と読んではならない。
        // パターンは force フローが実際に発行する引数列に一致させる必要がある。
        {
          match: '"checkout -f missing-branch"*',
          before: '"$REAL" checkout side --',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'missing-branch',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      // Pin that the shim fired: the actor's branch is checked out.
      // シムが発火したことを固定する: 割り込んだ側（actor）のブランチがチェックアウトされている。
      expect(currentBranch(dir)).toBe('side');
      expect(read(dir, 'a.txt')).toBe('local edit\n');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout refuses a merge parked while the completion probes run',
    async () => {
      const dir = makeRepo();
      git(dir, 'checkout', '-q', '-b', 'other');
      commitFile(dir, 'a.txt', 'other\n');
      git(dir, 'checkout', '-q', 'master');
      commitFile(dir, 'a.txt', 'master2\n');
      git(dir, 'branch', 'feature');
      const env = gitShim(hermeticEnv(), [
        // Park a conflicting merge during the identity probe, i.e.
        // AFTER the flow started but BEFORE the destructive command.
        // 識別確認（identity probe）の最中に、衝突するマージを途中状態で残す。つまりフロー開始「後」かつ
        // 破壊的コマンドの「前」。
        // 【補足】→ 破壊的コマンドの直前にも「進行中の操作（マージ等）が無いか」を再確認していることを検証する
        // （operation_in_progress で拒否し、MERGE_HEAD は残ったまま＝マージ状態を壊していない）。
        { match: '"rev-parse HEAD"', before: '"$REAL" merge other' },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { force: true },
        'operation_in_progress',
        env,
      );

      expect(failure.message).toContain('merge');
      expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(true);
    },
  );

  // 【補足】切り替え後の未追跡ファイル削除（git clean -fd）が失敗した場合は、「切り替えは済んだが削除に失敗した」
  // と区別できるメッセージで返すこと。
  it.skipIf(process.platform === 'win32')(
    'force checkout types the failure when the residue clean fails after the switch',
    async () => {
      const dir = dirtyCheckoutFixture();
      const env = gitShim(hermeticEnv(), [
        {
          match: '"clean -fd"*',
          script: 'echo "error: clean failed" >&2; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain(
        'switched, but removing untracked files failed',
      );
      expect(currentBranch(dir)).toBe('feature');
      expect(read(dir, 'a.txt')).toBe('feature\n');
    },
  );

  it('force checkout removes a file ignored only on the source branch', async () => {
    const dir = makeRepo();
    git(dir, 'checkout', '-q', '-b', 'feature');
    commitFile(dir, 'a.txt', 'feature\n');
    git(dir, 'checkout', '-q', 'master');
    // The ignore rule exists only on master: after the switch the file is
    // untracked residue under the target branch's rules, and is removed.
    // ignore ルールは master にしか無い: 切り替え後、そのファイルは切り替え先ブランチのルール上では未追跡の残骸なので、削除される。
    commitFile(dir, '.gitignore', 'ign.txt\n');
    write(dir, { 'a.txt': 'local edit\n', 'ign.txt': 'ignored\n' });

    const result = await gitCheckout(
      dir,
      'feature',
      { force: true },
      hermeticEnv(),
    );

    expect(result.branch).toBe('feature');
    expect(has(dir, 'ign.txt')).toBe(false);
  });

  // 【補足】マージが途中で止まっている（MERGE_HEAD がある）間は、stash も force もどちらも拒否すること
  // （進行中の操作を壊さないため）。
  it('both resolutions refuse while a merge is parked', async () => {
    const dir = makeRepo();
    git(dir, 'checkout', '-q', '-b', 'other');
    commitFile(dir, 'a.txt', 'other\n');
    git(dir, 'checkout', '-q', 'master');
    commitFile(dir, 'a.txt', 'master\n');
    expect(() => git(dir, 'merge', 'other')).toThrow();
    expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(true);

    const stashFailure = await checkoutFails(
      dir,
      'other',
      { stash: true },
      'operation_in_progress',
    );
    const forceFailure = await checkoutFails(
      dir,
      'other',
      { force: true },
      'operation_in_progress',
    );

    expect(stashFailure.message).toContain('cannot checkout');
    expect(forceFailure.message).toContain('cannot checkout');
    // The parked merge is untouched.
    // 途中で止まったマージには手が付けられていない。
    expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(true);
    expect(stashList(dir)).toHaveLength(0);
  });

  // 【補足】ここから先の多くのケースは「force checkout の git コマンドが失敗扱いで終わったとき、実際には切り替え／破棄が
  // 完了していたのか」を実装がどう判定するかを検証する。完了していれば残骸（未追跡ファイル）を掃除し、
  // "switched, but the checkout reported a failure" と報告する。完了していなければ何も消さず
  // "cannot discard and switch" と報告する。判定に使う「証拠（witness）」は主に次の 3 つ:
  //   1. HEAD の識別（ブランチ名・コミット）が切り替え先へ変わったか（rev-parse HEAD による事前・事後の確認）
  //   2. 追跡ファイルが dirty → clean に変わったか（status による確認）
  //   3. 追跡ファイルの差分（git diff HEAD）が変化したか
  // 並行して別の操作者（端末など）が HEAD を動かした場合や、確認用の git 呼び出し自体が失敗した場合に、
  // 誤って「完了した」と判断して未追跡ファイルを消してしまわない（保守的に倒す）ことが重要。
  it.skipIf(process.platform === 'win32')(
    'force checkout keeps untracked residue when a concurrent actor moved HEAD elsewhere',
    async () => {
      const dir = makeRepo();
      git(dir, 'branch', 'side');
      // Untracked-only dirt: both status probes read empty, so the
      // dirty->clean witness is unavailable and the identity change alone
      // must not certify a switch git refused.
      // 未追跡ファイルだけの dirty: 2 回の status 確認はどちらも空を読むので dirty→clean の証拠は使えず、
      // HEAD の識別の変化だけで、git が拒否した切り替えを「完了」と認定してはならない。
      write(dir, { 'build/out.js': 'residue\n' });
      const env = gitShim(hermeticEnv(), [
        {
          match: '"checkout -f missing-branch"*',
          before: '"$REAL" checkout side --',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'missing-branch',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('side');
      expect(read(dir, 'build/out.js')).toBe('residue\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout does not claim a completed switch when the before-probe failed',
    async () => {
      const dir = makeRepo();
      write(dir, { 'build/out.js': 'residue\n' });
      const counter = path.join(tmpDir('qwen-probe-count-'), 'n');
      const env = gitShim(hermeticEnv(), [
        // Fail only the FIRST `rev-parse HEAD` (the before-probe). HEAD
        // never moves and the target is unresolvable, so the attribution
        // gate refuses: a failed before-probe with an unmoved HEAD
        // certifies nothing. (The identity-trust gate itself is pinned by
        // the after-identity and actor-landing cases.)
        // 最初の `rev-parse HEAD`（事前確認）だけを失敗させる。HEAD は一度も動かず、切り替え先は解決できないので、
        // 帰属判定（この呼び出しが切り替えたと言えるか）のゲートは拒否する: 事前確認が失敗し HEAD も動いていなければ、
        // 何も証明されない。（識別を信頼してよいかのゲート自体は、事後識別のケースと actor が着地するケースで固定している。）
        // 【補足】シムはカウンタファイルで呼び出し回数を数え、1 回目だけ exit 1 にしている。
        {
          match: '"rev-parse HEAD"',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 1 ]; then echo "probe failure" >&2; exit 1; fi; exec "$REAL" "$@"`,
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'missing-branch',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('master');
      expect(read(dir, 'build/out.js')).toBe('residue\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout keeps residue when a failed probe meets an actor landing on the target',
    async () => {
      const dir = makeRepo();
      git(dir, 'branch', 'feature');
      write(dir, { 'build/out.js': 'residue\n' });
      const counter = path.join(tmpDir('qwen-probe-count-'), 'n');
      const env = gitShim(hermeticEnv(), [
        {
          match: '"rev-parse HEAD"',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 1 ]; then echo "probe failure" >&2; exit 1; fi; exec "$REAL" "$@"`,
        },
        // Our checkout refuses, but an actor lands on the exact target
        // during the window: with the before-probe failed, the identity
        // evidence is untrustworthy and the untracked-only tree offers no
        // dirty->clean witness, so the residue must survive.
        // こちらの checkout は拒否されるが、その間に別の操作者がちょうど切り替え先に着地する: 事前確認が失敗しているので
        // 識別の証拠は信頼できず、未追跡ファイルだけのツリーには dirty→clean の証拠も無いので、残骸は残らなければならない。
        {
          match: '"checkout -f feature"*',
          script: '"$REAL" checkout feature --; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('feature');
      expect(read(dir, 'build/out.js')).toBe('residue\n');
    },
  );

  it('force checkout reports the completed switch when a refusing hook rewrites a tracked file', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'untracked\n' });
    // The hook leaves dirt `checkout -f` never resets: the switch DID
    // complete and DID discard, so the clean-tree requirement must not
    // demote it to a pre-touch refusal.
    // フックは `checkout -f` では決してリセットされない dirty を残す: 切り替えは「実際に」完了し「実際に」破棄も行ったので、
    // 「クリーンなツリーであること」という条件のせいで、それを「何も触る前の拒否」に格下げしてはならない。
    installHook(dir, 'post-checkout', 'echo hook-edit > a.txt\nexit 1');

    const failure = await checkoutFails(
      dir,
      'feature',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('feature');
    expect(read(dir, 'a.txt')).toBe('hook-edit\n');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it('force checkout reports the completed switch for untracked-only dirt when a hook refuses', async () => {
    const dir = makeRepo();
    git(dir, 'branch', 'feature');
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'feature',
      { force: true },
      'checkout_failed',
    );

    // wasDirty is false (untracked dirt is invisible to the status
    // probes): the identity change is the only completion witness here.
    // wasDirty は false（未追跡の dirty は status 確認から見えない）: ここでは識別の変化だけが完了の証拠になる。
    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('feature');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it('force checkout of a tag reports the completed switch when a hook refuses', async () => {
    const dir = dirtyCheckoutFixture();
    git(dir, 'tag', 'v1.0');
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'v1.0',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(read(dir, 'a.txt')).toBe('one\n');
    expect(has(dir, 'new.txt')).toBe(false);
    expect(headSha(dir)).toBe(git(dir, 'rev-parse', 'v1.0^{commit}').trim());
  });

  it.skipIf(process.platform === 'win32')(
    'force checkout of a tag does not certify a detached HEAD at a different commit',
    async () => {
      const dir = dirtyCheckoutFixture();
      git(dir, 'tag', 'v1.0');
      // A second commit the tag does NOT point at: an actor detaches HEAD
      // there while our forced tag checkout fails. The detached arm's
      // commit EQUALITY must refuse the attribution.
      // タグが指して「いない」2 つ目のコミット: こちらの強制タグ checkout が失敗する間に、別の操作者がそこで HEAD を
      // detached にする。detached 側の判定はコミットの「一致」を要求するので、帰属を拒否しなければならない。
      const other = commitFile(dir, 'a.txt', 'other-commit\n');
      write(dir, { 'new.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        {
          match: '"checkout -f v1.0"*',
          script: `"$REAL" checkout ${other} --; exit 1`,
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'v1.0',
        { force: true },
        'checkout_failed',
        env,
      );

      // Premise: HEAD really is detached at the other commit. The SHA
      // alone would also hold on a drifted HEAD still on master (which
      // advanced to that commit), and the case would pass on the
      // fall-through path without reaching the equality arm.
      // 前提確認: HEAD は本当にその別コミットで detached になっている。SHA だけだと、（そのコミットまで進んだ）master 上に
      // HEAD が残ったままずれた場合でも成り立ってしまい、このケースは一致判定に到達しないまま素通りの経路で通ってしまう。
      expect(git(dir, 'rev-parse', 'HEAD').trim()).toBe(other);
      expect(() => currentBranch(dir)).toThrow();
      expect(failure.message).toContain('cannot discard and switch');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
    },
  );

  it('force checkout of HEAD reports the completed discard when a hook refuses', async () => {
    const dir = dirtyCheckoutFixture();
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'HEAD',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('master');
    expect(read(dir, 'a.txt')).toBe('one\n');
  });

  it.skipIf(process.platform === 'win32')(
    'force checkout of HEAD keeps everything when a concurrent actor moved HEAD',
    async () => {
      const dir = dirtyCheckoutFixture();
      // Same commit as HEAD: the actor's plain checkout succeeds, so the
      // shim fires and the identity change is real and trusted.
      // HEAD と同じコミット: 別の操作者の通常の checkout は成功するので、シムが発火し、識別の変化は本物で信頼できる。
      git(dir, 'branch', 'side');
      write(dir, { 'new.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        {
          match: '"checkout -f HEAD"*',
          script: '"$REAL" checkout side --; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'HEAD',
        { force: true },
        'checkout_failed',
        env,
      );

      // `checkout HEAD` discards in place: HEAD must not have moved at
      // all, so the actor's move is not this call's completed discard.
      // `checkout HEAD` はその場で破棄する: HEAD はまったく動いていないはずなので、別の操作者による移動は、
      // この呼び出しによる破棄の完了ではない。
      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('side');
      expect(read(dir, 'a.txt')).toBe('local edit\n');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
    },
  );

  it('force checkout of the current branch reports the completed discard when a refusing hook re-dirties a tracked file', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'untracked\n' });
    // The in-place discard completes, but the hook turns the dirty->clean
    // witness off: the tracked-diff change must still witness the reset.
    // その場での破棄は完了するが、フックが dirty→clean の証拠を消してしまう: それでも追跡ファイルの差分の変化が
    // リセットの証拠にならなければならない。
    installHook(dir, 'post-checkout', 'echo hook-edit > a.txt\nexit 1');

    const failure = await checkoutFails(
      dir,
      'master',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('master');
    expect(read(dir, 'a.txt')).toBe('hook-edit\n');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it('force checkout of HEAD reports the completed discard when a refusing hook re-dirties a tracked file', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'echo hook-edit > a.txt\nexit 1');

    const failure = await checkoutFails(
      dir,
      'HEAD',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('master');
    expect(read(dir, 'a.txt')).toBe('hook-edit\n');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'force checkout does not trust a failed tracked-diff probe',
    async () => {
      const dir = dirtyCheckoutFixture();
      write(dir, { 'new.txt': 'untracked\n' });
      installHook(dir, 'post-checkout', 'echo hook-edit > a.txt\nexit 1');
      const counter = path.join(tmpDir('qwen-diff-probe-'), 'n');
      const env = gitShim(hermeticEnv(), [
        // Only the BEFORE diff probe fails: a null before-snapshot must
        // not compare unequal to the real after-patch and certify the
        // discard. The hook turned the clean-tree witness off, so the
        // completed in-place discard stays conservatively refused.
        // 事前の diff 確認だけを失敗させる: null の事前スナップショットを本物の事後パッチと比べて「異なる」と判定し、
        // 破棄を認定してはならない。フックがクリーンなツリーという証拠も消しているので、完了済みのその場破棄であっても
        // 保守的に「拒否」として扱われたままになる。
        {
          match: '"diff HEAD"*',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 1 ]; then echo "error: diff probe failure" >&2; exit 1; fi; exec "$REAL" "$@"`,
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'master',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('master');
      expect(read(dir, 'a.txt')).toBe('hook-edit\n');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout reports the completed in-place discard via the clean-tree witness when the diff probes fail',
    async () => {
      const dir = dirtyCheckoutFixture();
      write(dir, { 'new.txt': 'untracked\n' });
      installHook(dir, 'post-checkout', 'exit 1');
      const env = gitShim(hermeticEnv(), [
        // Both diff probes fail, but the hook leaves the tree clean: the
        // dirty->clean witness must still carry the completed discard.
        // 2 回の diff 確認はどちらも失敗するが、フックはツリーをクリーンなまま残す: dirty→clean の証拠だけで
        // 破棄の完了を示せなければならない。
        {
          match: '"diff HEAD"*',
          script: 'echo "error: diff probe failure" >&2; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'master',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain(
        'switched, but the checkout reported a failure',
      );
      expect(currentBranch(dir)).toBe('master');
      expect(read(dir, 'a.txt')).toBe('one\n');
      expect(has(dir, 'new.txt')).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout of the current branch keeps everything when git refuses before touching',
    async () => {
      const dir = dirtyCheckoutFixture();
      write(dir, { 'new.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        // A pre-touch refusal leaves the tracked diff byte-identical: the
        // dirty tree alone must not certify a completed discard.
        // 何かに触る前の拒否では、追跡ファイルの差分はバイト単位で同一のまま: dirty なツリーであるというだけで
        // 破棄の完了を認定してはならない。
        {
          match: '"checkout -f master"*',
          script: 'echo "error: simulated pre-touch refusal" >&2; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'master',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('master');
      expect(read(dir, 'a.txt')).toBe('local edit\n');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
    },
  );

  it('force checkout of a remote-tracking ref reports the completed switch when a hook refuses', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin', '-u', 'origin', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'side');
    commitFile(dir, 'a.txt', 'side\n');
    git(dir, 'push', '-q', '-u', 'origin', 'side');
    git(dir, 'checkout', '-q', 'master');
    write(dir, { 'a.txt': 'local edit\n', 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'origin/side',
      { force: true },
      'checkout_failed',
    );

    // The remap lands on the local branch (here the existing one): the
    // attribution must follow it, not look for a branch literally named
    // origin/side.
    // 読み替え（remap）の結果はローカルブランチ（ここでは既存のもの）に着地する: 帰属判定はそれに従うべきで、
    // 文字どおり origin/side という名前のブランチを探してはならない。
    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(currentBranch(dir)).toBe('side');
    expect(read(dir, 'a.txt')).toBe('side\n');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it('force checkout of a full ref reports the completed switch when a hook refuses', async () => {
    const dir = dirtyCheckoutFixture();
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'refs/heads/feature',
      { force: true },
      'checkout_failed',
    );

    // git detaches HEAD for a full ref: the commit comparison attributes
    // the completed switch.
    // 完全な ref 名（refs/heads/...）を指定すると git は HEAD を detached にする: コミットの比較によって、
    // 完了した切り替えがこの呼び出しのものと判定される。
    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(read(dir, 'a.txt')).toBe('feature\n');
    expect(has(dir, 'new.txt')).toBe(false);
    expect(headSha(dir)).toBe(
      git(dir, 'rev-parse', 'refs/heads/feature').trim(),
    );
  });

  it('force checkout onto a remote row whose local branch exists discards the dirty tree', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin', '-u', 'origin', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'side');
    commitFile(dir, 'a.txt', 'side\n');
    git(dir, 'push', '-q', '-u', 'origin', 'side');
    git(dir, 'checkout', '-q', 'master');
    write(dir, { 'a.txt': 'local edit\n' });

    const result = await gitCheckout(
      dir,
      'origin/side',
      { force: true },
      hermeticEnv(),
    );

    // The hasLocal arm of the remote remap must carry -f too.
    // リモート行の読み替えで「ローカルブランチが既にある」分岐（hasLocal）にも -f を付けなければならない。
    // 【補足】UI のリモートブランチ行（origin/side）をクリックすると、対応するローカルブランチ side への切り替えに読み替えられる。
    expect(result.branch).toBe('side');
    expect(result.detached).toBe(false);
    expect(read(dir, 'a.txt')).toBe('side\n');
  });

  it.skipIf(process.platform === 'win32')(
    'a merge parked after the auto-stash names the kept entry in the refusal',
    async () => {
      const dir = makeRepo();
      git(dir, 'checkout', '-q', '-b', 'other');
      commitFile(dir, 'a.txt', 'other\n');
      git(dir, 'checkout', '-q', 'master');
      commitFile(dir, 'a.txt', 'master2\n');
      write(dir, { 'a.txt': 'local edit\n' });
      const env = gitShim(hermeticEnv(), [
        // Park a conflicting merge during the identity probe AFTER the
        // stash push succeeded: the refusal must name the kept entry.
        // stash push が成功した「後」、識別確認の最中に衝突するマージを途中状態で残す: 拒否メッセージは残したエントリを名指ししなければならない。
        { match: '"rev-parse HEAD"', before: '"$REAL" merge other' },
      ]);

      const failure = await checkoutFails(
        dir,
        'other',
        { stash: true },
        'operation_in_progress',
        env,
      );

      const entrySha = git(dir, 'rev-parse', 'refs/stash').trim();
      expect(failure.stashSha).toBe(entrySha);
      expect(failure.message).toContain(
        `your local changes are kept in stash entry ${entrySha}`,
      );
      expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(true);
      expect(stashList(dir)).toHaveLength(1);
      // The parked merge is untouched (its conflict markers stay in the
      // tree); the user's edit lives in the named entry only.
      // 途中のマージには手が付けられていない（衝突マーカーはツリーに残る）。ユーザーの編集は名指しされたエントリの中にだけある。
      expect(read(dir, 'a.txt')).toContain('<<<<<<< HEAD');
      expect(git(dir, 'stash', 'show', '-p', entrySha)).toContain('local edit');
    },
  );

  it('a stash checkout on a clean tree reports the completed switch without naming an entry', async () => {
    const dir = makeRepo();
    git(dir, 'branch', 'feature');
    installHook(dir, 'post-checkout', 'exit 1');

    const failure = await checkoutFails(
      dir,
      'feature',
      { stash: true },
      'checkout_failed',
    );

    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(failure.message).not.toContain('stash entry');
    expect(failure.stashSha).toBeUndefined();
    expect(currentBranch(dir)).toBe('feature');
    expect(stashList(dir)).toHaveLength(0);
  });

  it('force checkout binds tracking before discarding when the remote ref is stale', async () => {
    const dir = makeRepo();
    git(dir, 'checkout', '-q', '-b', 'tmp');
    commitFile(dir, 'a.txt', 'feature\n');
    commitFile(dir, 'only-feature.txt', 'only-feature\n');
    const sha = headSha(dir);
    git(dir, 'checkout', '-q', 'master');
    git(dir, 'branch', '-D', 'tmp');
    // A remote-tracking ref with no configured remote: a clickable row
    // whose tracking bind git cannot set up. The bind must fail before
    // anything is discarded — not after the tree was rewritten.
    // 設定された remote が無いリモート追跡 ref: クリック可能な行だが、git はその追跡設定（bind）を作れない。
    // 追跡設定の失敗は、何かを破棄する「前」に起きなければならない――ツリーを書き換えた「後」ではなく。
    git(dir, 'update-ref', 'refs/remotes/origin/solo', sha);
    write(dir, { 'a.txt': 'local edit\n', 'new.txt': 'untracked\n' });

    const failure = await checkoutFails(
      dir,
      'origin/solo',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain('cannot discard and switch');
    expect(currentBranch(dir)).toBe('master');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'new.txt')).toBe('untracked\n');
    expect(has(dir, 'only-feature.txt')).toBe(false);
    expect(branchNames(dir)).not.toContain('solo');
  });

  it('force checkout witnesses the in-place discard through a multi-MB tracked diff', async () => {
    const dir = makeRepo();
    // ~11 MiB per side: the patch exceeds execFile's 10 MiB maxBuffer, so
    // a buffered probe would go dark exactly where the witness is needed.
    // 片側あたり約 11 MiB: パッチが execFile の maxBuffer（10 MiB）を超えるので、出力を丸ごとバッファする確認処理だと、
    // まさに証拠が必要な場面で何も見えなくなってしまう。
    // 【補足】→ 実装は差分をストリームで読み（ハッシュ化するなど）、巨大な差分でも比較できることを確認する。
    const lines = 11 * 1024;
    fs.writeFileSync(
      path.join(dir, 'big.txt'),
      ('x'.repeat(1023) + '\n').repeat(lines),
    );
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'big base');
    fs.writeFileSync(
      path.join(dir, 'big.txt'),
      ('y' + 'x'.repeat(1022) + '\n').repeat(lines),
    );
    write(dir, { 'new.txt': 'untracked\n' });
    installHook(dir, 'post-checkout', 'echo hook-edit > a.txt\nexit 1');

    const failure = await checkoutFails(
      dir,
      'master',
      { force: true },
      'checkout_failed',
    );

    expect(failure.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(read(dir, 'a.txt')).toBe('hook-edit\n');
    expect(has(dir, 'new.txt')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'force checkout does not trust a failed after-status probe',
    async () => {
      const dir = dirtyCheckoutFixture();
      write(dir, { 'new.txt': 'untracked\n' });
      installHook(dir, 'post-checkout', 'exit 1');
      const counter = path.join(tmpDir('qwen-status-probe-'), 'n');
      const env = gitShim(hermeticEnv(), [
        // Only the SECOND status probe (nowClean) fails; the diff probes
        // fail too, so the clean-tree sentinel is the only thing standing
        // between a refused switch and a certified completion.
        // 2 回目の status 確認（nowClean）だけを失敗させる。diff 確認も失敗させるので、「拒否された切り替え」と
        // 「認定された完了」を隔てるのは、クリーンなツリーかどうかの番兵（sentinel）だけになる。
        {
          match: '"status --porcelain --untracked-files=no"*',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 2 ]; then echo "error: status probe failure" >&2; exit 1; fi; exec "$REAL" "$@"`,
        },
        {
          match: '"diff HEAD"*',
          script: 'echo "error: diff probe failure" >&2; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'master',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('master');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout does not trust a failed after-diff probe',
    async () => {
      const dir = dirtyCheckoutFixture();
      write(dir, { 'new.txt': 'untracked\n' });
      installHook(dir, 'post-checkout', 'echo hook-edit > a.txt\nexit 1');
      const counter = path.join(tmpDir('qwen-diff-probe-'), 'n');
      const env = gitShim(hermeticEnv(), [
        // Only the SECOND diff probe fails: a null after-snapshot must
        // not compare unequal to the real before-hash.
        // 2 回目の diff 確認だけを失敗させる: null の事後スナップショットを本物の事前ハッシュと比べて「異なる」と判定してはならない。
        {
          match: '"diff HEAD"*',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 2 ]; then echo "error: diff probe failure" >&2; exit 1; fi; exec "$REAL" "$@"`,
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'master',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(read(dir, 'a.txt')).toBe('hook-edit\n');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout does not trust a failed after-identity probe',
    async () => {
      const dir = makeRepo();
      git(dir, 'branch', 'feature');
      write(dir, { 'build/out.js': 'residue\n' });
      installHook(dir, 'post-checkout', 'exit 1');
      const counter = path.join(tmpDir('qwen-identity-probe-'), 'n');
      const env = gitShim(hermeticEnv(), [
        // Only the SECOND rev-parse HEAD fails: the after-identity is
        // untrusted, and the untracked-only tree offers no dirty->clean
        // witness, so the completed switch stays conservatively refused.
        // 2 回目の rev-parse HEAD だけを失敗させる: 事後の識別は信頼できず、未追跡ファイルだけのツリーには dirty→clean の
        // 証拠も無いので、実際には完了した切り替えでも保守的に「拒否」として扱われたままになる。
        {
          match: '"rev-parse HEAD"',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 2 ]; then echo "error: identity probe failure" >&2; exit 1; fi; exec "$REAL" "$@"`,
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(currentBranch(dir)).toBe('feature');
      expect(read(dir, 'build/out.js')).toBe('residue\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout keeps the hook refusal as the reported failure when the completed-arm clean fails',
    async () => {
      const dir = dirtyCheckoutFixture();
      installHook(dir, 'post-checkout', 'exit 1');
      const env = gitShim(hermeticEnv(), [
        {
          match: '"clean -fd"*',
          script: 'echo "error: clean failed" >&2; exit 1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { force: true },
        'checkout_failed',
        env,
      );

      // The completed arm's residue clean is best-effort: its failure is
      // swallowed so the hook refusal stays the reported failure.
      // 完了側の分岐で行う残骸のクリーンはベストエフォート: その失敗は握りつぶされ、報告される失敗はフックの拒否のままになる。
      expect(failure.message).toContain(
        'switched, but the checkout reported a failure',
      );
      expect(failure.message).not.toContain('removing untracked files failed');
      expect(currentBranch(dir)).toBe('feature');
    },
  );

  it('force checkout leaves a skip-worktree edit untouched on an in-place discard', async () => {
    const dir = makeRepo();
    write(dir, { 'a.txt': 'local edit\n' });
    git(dir, 'update-index', '--skip-worktree', 'a.txt');

    const result = await gitCheckout(
      dir,
      'master',
      { force: true },
      hermeticEnv(),
    );

    // git's own -f honors skip-worktree in place: the flow reports git's
    // success and does not override the protection (disclosed contract).
    // git 自身の -f はその場の skip-worktree を尊重する: フローは git の成功をそのまま報告し、保護を上書きしない（明示された仕様）。
    expect(result.branch).toBe('master');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
  });

  it.skipIf(process.platform === 'win32')(
    'a merge parked after a no-op push refuses without naming an entry',
    async () => {
      const dir = makeRepo();
      git(dir, 'checkout', '-q', '-b', 'other');
      commitFile(dir, 'a.txt', 'other\n');
      git(dir, 'checkout', '-q', 'master');
      commitFile(dir, 'a.txt', 'master2\n');
      git(dir, 'branch', 'feature');
      const env = gitShim(hermeticEnv(), [
        // Clean tree: the push is a no-op (stashed undefined). Park the
        // merge during the identity probe so the POST-push guard refuses.
        // クリーンなツリー: push は no-op（stash されたものは undefined）。識別確認の最中にマージを途中状態で残し、
        // push「後」のガードが拒否するようにする。
        { match: '"rev-parse HEAD"', before: '"$REAL" merge other' },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { stash: true },
        'operation_in_progress',
        env,
      );

      expect(failure.stashSha).toBeUndefined();
      expect(failure.message).not.toContain('stash entry');
      expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(true);
      expect(stashList(dir)).toHaveLength(0);
    },
  );

  it('stash checkout from a subdirectory switches the whole repository and keeps the entry', async () => {
    const dir = dirtyCheckoutFixture();
    const sub = path.join(dir, 'sub');
    fs.mkdirSync(sub);
    write(dir, { 'new.txt': 'untracked\n' });

    const result = await gitCheckout(
      sub,
      'feature',
      { stash: true },
      hermeticEnv(),
    );

    // Parity with the pull flow: nothing is destroyed, the entry is kept
    // and named, so the subdirectory stash is not refused.
    // pull フローと同じ扱い: 何も破壊されず、エントリは残されて名指しされるので、サブディレクトリからの stash は拒否されない。
    // 【補足】一方 force はサブディレクトリから拒否される（上の force_unsupported のケース）。
    expect(result.branch).toBe('feature');
    expect(result.stashSha).toMatch(/^[0-9a-f]{40}$/);
    expect(currentBranch(dir)).toBe('feature');
    expect(read(dir, 'a.txt')).toBe('feature\n');
    expectSoleStash(dir, 'qwen-code: auto-stash before checkout');
  });

  it.skipIf(process.platform === 'win32')(
    'stash capture fails closed when the listing shows multiple candidates',
    async () => {
      const dir = dirtyCheckoutFixture();
      const env = gitShim(hermeticEnv(), [
        // Duplicate the listing's first row so the post-push capture sees
        // two entries matching the nonce subject: a nonce collision is
        // not a recovery this flow can reason about.
        // 一覧の最初の行を重複させ、push 後の捕捉処理が nonce 付きの件名に一致するエントリを 2 つ見るようにする:
        // nonce の衝突は、このフローが筋道立てて回復できる状況ではない。
        // 【補足】→ 一意に特定できなければ安全側（fail closed）に倒し、何も apply/drop せずに失敗として返す。
        {
          match: '"stash list"*',
          script: '"$REAL" "$@"; "$REAL" "$@" | head -1',
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { stash: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain(
        'cannot identify the auto-stash entry uniquely',
      );
      expect(failure.stashSha).toBeUndefined();
      // The changes are in the entry; nothing was restored or dropped.
      // 変更はエントリの中にある。何も復元されず、何も drop されていない。
      expect(read(dir, 'a.txt')).toBe('one\n');
      expect(currentBranch(dir)).toBe('master');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'force checkout times out a hung tracked-diff probe and keeps the residue',
    async () => {
      const dir = dirtyCheckoutFixture();
      write(dir, { 'new.txt': 'untracked\n' });
      installHook(dir, 'post-checkout', 'echo hook-edit > a.txt\nexit 1');
      const scratch = tmpDir('qwen-diff-hang-');
      const counter = path.join(scratch, 'n');
      const pidfile = path.join(scratch, 'hung.pid');
      const env = gitShim(hermeticEnv(), [
        // The BEFORE diff probe hangs forever; the 30s timeout must turn
        // it into a null the witness refuses to trust. The after-probe
        // answers normally. The hung child records its pid so the case
        // can pin that the timeout kills the whole process group, not
        // just the wrapper (which would orphan the sleep for 999s).
        //
        // 日本語
        // 事前の diff 確認が永遠に固まる。30 秒のタイムアウトがそれを null に変え、証拠判定はそれを信頼しない。
        // 事後の確認は通常どおり答える。固まった子プロセスは自分の pid を記録するので、このケースでは、タイムアウトが
        // ラッパー（シム）だけでなくプロセスグループ全体を kill することを固定できる（ラッパーだけだと sleep が
        // 999 秒間孤児プロセスとして残ってしまう）。
        // 【補足】末尾の 45_000 はこのテスト自体のタイムアウト（30 秒の待ちを含むため長め）。
        {
          match: '"diff HEAD"*',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 1 ]; then sleep 999 & echo $! > "${pidfile}"; wait; fi; exec "$REAL" "$@"`,
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'master',
        { force: true },
        'checkout_failed',
        env,
      );

      expect(failure.message).toContain('cannot discard and switch');
      expect(read(dir, 'a.txt')).toBe('hook-edit\n');
      expect(read(dir, 'new.txt')).toBe('untracked\n');
      // The shim's hung child must be dead, not orphaned: poll briefly
      // for reaping (the kill lands at settle, before the call resolves).
      // シムの固まった子プロセスは孤児ではなく終了していなければならない: 回収されるまで少しの間ポーリングする
      // （kill は確定時、呼び出しが resolve する前に行われる）。
      // 【補足】process.kill(pid, 0) はシグナルを送らずにプロセスの存在だけを確かめる慣用句（無ければ例外）。
      const hungPid = Number(fs.readFileSync(pidfile, 'utf8').trim());
      const pidGone = (pid: number) => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      };
      for (let i = 0; i < 40 && !pidGone(hungPid); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(pidGone(hungPid)).toBe(true);
    },
    45_000,
  );

  it.skipIf(process.platform === 'win32')(
    'a raw guard probe failure after the push still names the kept entry',
    async () => {
      const dir = dirtyCheckoutFixture();
      const counter = path.join(tmpDir('qwen-guard-probe-'), 'n');
      const env = gitShim(hermeticEnv(), [
        // The guard's gitPaths probe runs once per guard: fail only the
        // THIRD call (the post-push guard), so the push succeeds and the
        // guard itself fails untyped.
        // ガードの gitPaths 確認はガード 1 回につき 1 度実行される: 3 回目の呼び出し（push 後のガード）だけを失敗させるので、
        // push は成功し、ガード自体が型なし（想定外）のエラーで失敗する。
        // 【補足】その場合でも、stash に残した変更のエントリ SHA を必ずユーザーに伝えることを確認する。
        {
          match: '"rev-parse --git-path"*',
          script: `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"; if [ "$n" = 3 ]; then echo "error: guard probe failure" >&2; exit 1; fi; exec "$REAL" "$@"`,
        },
      ]);

      const failure = await checkoutFails(
        dir,
        'feature',
        { stash: true },
        'checkout_failed',
        env,
      );

      const entrySha = git(dir, 'rev-parse', 'refs/stash').trim();
      expect(failure.stashSha).toBe(entrySha);
      expect(failure.message).toContain(
        `your local changes are kept in stash entry ${entrySha}`,
      );
      expect(stashList(dir)).toHaveLength(1);
    },
  );
});

// 【補足】gitCreateBranch(dir, name, startPoint?, env?): 新しいブランチを作って切り替える（git checkout -b 相当）。
// ブランチ名・開始点の検証（オプション注入の防止）と、`--` 終端の固定を確認する。
describe('gitCreateBranch', () => {
  it('creates a branch from a valid start point', async () => {
    const dir = makeRepo();

    const result = await gitCreateBranch(dir, 'topic', 'HEAD');

    expect(result).toEqual({ branch: 'topic', detached: false });
    expect(currentBranch(dir)).toBe('topic');
  });

  it.each(['-f', '--orphan', '.'])(
    'rejects an invalid start point %s',
    async (startPoint) => {
      const dir = makeRepo();
      await expect(gitCreateBranch(dir, 'topic', startPoint)).rejects.toThrow(
        /invalid start point/,
      );
    },
  );

  it.each(['-f', '--orphan', ''])(
    'rejects an invalid branch name %s',
    async (name) => {
      const dir = makeRepo();
      await expect(gitCreateBranch(dir, name)).rejects.toThrow(
        /invalid branch name/,
      );
    },
  );

  it('treats a tracked filename as a ref, not a pathspec (-- terminator)', async () => {
    const dir = makeRepo();
    // Without the trailing `--`, `git checkout -b a.txt` could read it as a
    // pathspec. `-b` already forces a commit-ish, so this is defense-in-depth
    // that locks the terminator in against a refactor dropping it.
    // 末尾の `--` が無いと、`git checkout -b a.txt` はそれを pathspec と読み得る。`-b` が既にコミット指定を強制するので
    // これは多層防御（defense-in-depth）であり、リファクタリングで終端が落とされないよう固定するためのもの。
    const result = await gitCreateBranch(dir, 'a.txt');
    expect(result.branch).toBe('a.txt');
    expect(currentBranch(dir)).toBe('a.txt');
  });
});

// 【補足】ブランチ作成後に post-checkout フックが失敗した場合のロールバック。HEAD は元のブランチへ戻し、
// 作りかけのブランチは削除する。ただしフックがそのブランチにコミットを作っていた場合は、削除するとそのコミットが
// 失われるのでブランチを残し、警告ログ（keeping branch "topic"）を出す。
// FAILING_HOOK は単に失敗するフック、COMMITTING_HOOK はコミットを作ってから失敗するフック。
describe('gitCreateBranch rollback (R12)', () => {
  const FAILING_HOOK = 'exit 1\n';
  const COMMITTING_HOOK =
    'echo hook-change >> file.txt\ngit add file.txt\ngit commit --no-verify -qm "hook-created commit"\nexit 1\n';
  const keeping = () => expect.stringContaining('keeping branch "topic"');

  beforeEach(() => {
    mockDebugLogger.warn.mockClear();
  });

  /** `create` fails; HEAD is restored, and `topic` is kept iff the hook committed to it. （`create` が失敗し、HEAD が元に戻り、フックがコミットした場合に限り `topic` が残ることを確認する） */
  async function expectRollback(
    dir: string,
    create: () => Promise<unknown>,
    kept: boolean,
  ): Promise<void> {
    const before = currentBranch(dir);
    await expect(create()).rejects.toThrow();
    expect(currentBranch(dir)).toBe(before);
    if (kept) {
      expect(branchNames(dir)).toContain('topic');
      // The hook-created commit is still reachable from the branch.
      // フックが作ったコミットに、ブランチから引き続き到達できる。
      expect(git(dir, 'log', '--oneline', 'topic')).toContain(
        'hook-created commit',
      );
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(keeping());
    } else {
      expect(branchNames(dir)).not.toContain('topic');
      expect(mockDebugLogger.warn).not.toHaveBeenCalledWith(keeping());
    }
  }

  it('rolls back a branch created before a failing post-checkout hook', async () => {
    const dir = makeRepo();
    installHook(dir, 'post-checkout', FAILING_HOOK);
    // HEAD is restored and the half-created branch is removed.
    // HEAD は元に戻り、作りかけのブランチは削除される。
    await expectRollback(dir, () => gitCreateBranch(dir, 'topic'), false);
  });

  it('rolls back a branch created from an annotated tag before a failing post-checkout hook', async () => {
    const dir = makeRepo();
    git(dir, 'tag', '-a', 'v1.0', '-m', 'annotated start');
    commitFile(dir, 'b.txt', 'two\n', 'second');
    expect(git(dir, 'cat-file', '-t', 'v1.0').trim()).toBe('tag');
    installHook(dir, 'post-checkout', FAILING_HOOK);
    const create = () => gitCreateBranch(dir, 'topic', 'v1.0');
    await expectRollback(dir, create, false);
  });

  it('keeps a branch that a failing post-checkout hook committed to', async () => {
    const dir = makeRepo();
    installHook(dir, 'post-checkout', COMMITTING_HOOK);
    // HEAD is restored, but the branch is kept because the hook created a
    // commit on it — force-deleting would discard that commit.
    // HEAD は元に戻るが、フックがブランチ上にコミットを作ったのでブランチは残す――強制削除するとそのコミットが失われる。
    await expectRollback(dir, () => gitCreateBranch(dir, 'topic'), true);
  });

  it('keeps hook commits when an empty start point defaults to HEAD', async () => {
    const dir = makeRepo();
    installHook(dir, 'post-checkout', COMMITTING_HOOK);
    await expectRollback(dir, () => gitCreateBranch(dir, 'topic', ''), true);
  });

  // 【補足】開始コミットの解決（rev-parse --verify）が失敗して「フックがコミットしたか」を判定できないときも、
  // 安全側に倒してブランチを残すこと。
  it.skipIf(process.platform === 'win32')(
    'keeps hook commits when resolving the start commit fails',
    async () => {
      const dir = makeRepo();
      installHook(dir, 'post-checkout', COMMITTING_HOOK);
      const env = gitShim(hermeticEnv(), [
        { match: '"rev-parse --verify "*', script: 'exit 128' },
      ]);
      const create = () => gitCreateBranch(dir, 'topic', undefined, env);
      await expectRollback(dir, create, true);
    },
  );
});

/** Commits b.txt ("second"), pushes with setUpstream and returns the upstream. （b.txt を "second" としてコミットし、setUpstream 付きで push して、設定された upstream を返す） */
async function pushSettingUpstream(dir: string): Promise<string> {
  commitFile(dir, 'b.txt', 'two\n', 'second');
  await gitPush(dir, { setUpstream: true }, hermeticEnv());
  return trackingOf(dir);
}

// 【補足】gitPush(dir, options, env): push 先 remote の決定、upstream 設定（setUpstream）、
// 強制 push（--force-with-lease: リモートが想定外に進んでいたら上書きしない安全な強制 push）を検証する。
describe('gitPush', () => {
  // 【補足】リモートと通信する push では、呼び出し側が意図して設定した GIT_SSH_COMMAND（認証用の ssh 設定等）を残すこと。
  // gitEnv は通常これを除去するが、push のような通信操作では gitRemoteEnv()（git-branches.ts）で通信用の変数を戻す。
  // 偽の ssh コマンドが出すメッセージがエラーに含まれる＝そのコマンドが使われたことを確認している。
  it.skipIf(process.platform === 'win32')(
    'preserves the caller SSH command for remote pushes',
    async () => {
      const dir = makeRepo();
      git(dir, 'remote', 'add', 'origin', 'ssh://example.invalid/repo');
      await expect(
        gitPush(
          dir,
          { setUpstream: true },
          {
            ...hermeticEnv(),
            GIT_SSH_COMMAND: "sh -c 'echo qwen-transport-probe >&2; exit 1'",
          },
        ),
      ).rejects.toThrow(/qwen-transport-probe/);
    },
  );

  it('throws a clear error when setUpstream is used in detached HEAD', async () => {
    const dir = makeRepo();
    git(dir, 'tag', 'v1.0');
    git(dir, 'checkout', '-q', 'v1.0');

    await expect(
      gitPush(dir, { setUpstream: true }, hermeticEnv()),
    ).rejects.toThrow(/detached HEAD/);
  });

  it('preserves an existing upstream instead of rewriting it', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin');
    const remoteB = addRemote(dir, 'upstream', 'upstream', 'HEAD');
    // Set tracking to upstream, not origin.
    // 追跡先を origin ではなく upstream に設定する。
    const branch = currentBranch(dir);
    git(dir, 'branch', '--set-upstream-to', `upstream/${branch}`, branch);

    // Pushes a new commit ("second"); tracking must still point at
    // upstream, not origin, and the commit must have landed there.
    // 新しいコミット（"second"）を push する。追跡先は origin ではなく upstream のままでなければならず、
    // コミットもそこに届いていなければならない。
    expect(await pushSettingUpstream(dir)).toBe(`upstream/${branch}`);
    expect(git(remoteB, 'log', '--oneline', '-1')).toContain('second');
  });

  it('resolves the sole configured remote when no upstream exists', async () => {
    const dir = makeRepo();
    addRemote(dir, 'myfork');
    expect(await pushSettingUpstream(dir)).toBe('myfork/master');
  });

  it('uses --force-with-lease when force is requested', async () => {
    const dir = makeRepo();
    const remote = addRemote(dir, 'origin', '--set-upstream', 'origin', 'HEAD');

    // Amend the commit so local and remote diverge, requiring a force push.
    // コミットを amend（修正）してローカルとリモートを分岐させ、強制 push が必要な状態にする。
    write(dir, { 'a.txt': 'amended\n' });
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '--amend', '-m', 'amended');

    await gitPush(dir, { force: true }, hermeticEnv());

    expect(git(remote, 'log', '--oneline', '-1')).toContain('amended');
  });
});

// 【補足】push 先 remote の優先順位: branch.<name>.pushRemote > remote.pushDefault > upstream の remote >
// 唯一の remote / origin。git 自身の push 先決定ルールに合わせている。
describe('gitPush push-remote precedence (R12)', () => {
  it('honors remote.pushDefault over the sole/origin remote', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin');
    addRemote(dir, 'fork');
    git(dir, 'config', 'remote.pushDefault', 'fork');
    expect(await pushSettingUpstream(dir)).toBe('fork/master');
  });

  it('honors branch.<name>.pushRemote over branch.<name>.remote', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin');
    addRemote(dir, 'fork');
    const branch = currentBranch(dir);
    // Pull remote is origin but there is no upstream tracking (@{u} fails),
    // and the push remote is explicitly the fork.
    // pull 用の remote は origin だが upstream の追跡は無く（@{u} は失敗する）、push 用の remote は明示的に fork。
    git(dir, 'config', `branch.${branch}.remote`, 'origin');
    git(dir, 'config', `branch.${branch}.pushRemote`, 'fork');
    expect(await pushSettingUpstream(dir)).toBe(`fork/${branch}`);
  });
});

// 【補足】gitCommit(dir, message, options?, env?): コミットを作り { sha, subject } を返す。
// all: true なら未追跡ファイルも含めてすべてステージする。変更が無ければ例外。
describe('gitCommit', () => {
  // 【補足】git config に user.name/email が無いリポジトリでも、運用者が環境変数（GIT_AUTHOR_* 等）で渡した作成者情報で
  // コミットできること（gitEnv がこれらを除去しないこと）を確認する。
  it('uses identity supplied by the operator environment', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-gitidentity-'));
    tmpRoots.push(dir);
    const env = {
      ...hermeticEnv(),
      GIT_AUTHOR_NAME: 'CI Bot',
      GIT_AUTHOR_EMAIL: 'bot@example.invalid',
      GIT_COMMITTER_NAME: 'CI Bot',
      GIT_COMMITTER_EMAIL: 'bot@example.invalid',
    };
    execFileSync('git', ['init', '-q'], { cwd: dir, env });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: dir, env });

    await gitCommit(dir, 'first commit', undefined, env);

    expect(
      execFileSync('git', ['log', '-1', '--format=%ae'], {
        cwd: dir,
        env,
        encoding: 'utf8',
      }).trim(),
    ).toBe('bot@example.invalid');
  });

  it('commits staged changes and returns sha and subject', async () => {
    const dir = makeRepo();
    write(dir, { 'a.txt': 'two\n' });
    git(dir, 'add', '.');

    const result = await gitCommit(dir, 'update a.txt');

    expect(result.sha).toMatch(/^[0-9a-f]{7,40}$/);
    expect(result.subject).toBe('update a.txt');
  });

  it('stages untracked files when all is true', async () => {
    const dir = makeRepo();
    write(dir, { 'new.txt': 'brand new\n' });

    const result = await gitCommit(dir, 'add new file', { all: true });

    expect(result.subject).toBe('add new file');
    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
  });

  it('throws on a clean working tree', async () => {
    const dir = makeRepo();

    await expect(gitCommit(dir, 'noop', { all: true })).rejects.toThrow();
  });
});

// 【補足】gitPull(dir, options?, env?): fetch のみ（fetchOnly）、マージ、リベース（rebase）での取り込みを検証する。
describe('gitPull', () => {
  /** A repo pushed to origin (`git push -q ...push`), then a divergent commit
   * on the remote via a second clone.
   * 日本語
   * origin へ push 済み（`git push -q ...push`）のリポジトリを作り、その後 2 つ目のクローン経由でリモートに
   * 分岐するコミットを積む。 */
  function behindOrigin(...push: string[]): string {
    const dir = makeRepo();
    const remote = addRemote(dir, 'origin', ...push);
    advanceRemote(remote, 'remote-only.txt', 'remote\n', 'remote commit');
    return dir;
  }

  it('fetch-only does not merge a divergent remote commit', async () => {
    const dir = behindOrigin('origin', 'HEAD');
    const headBefore = headSha(dir);

    const result = await gitPull(dir, { fetchOnly: true });

    expect(result.success).toBe(true);
    // HEAD must not have advanced — fetch-only must not merge.
    // HEAD は進んでいてはならない――fetch のみの場合はマージしてはならない。
    expect(headSha(dir)).toBe(headBefore);
    // But the remote ref must have been fetched.
    // ただしリモートの ref は取得されていなければならない。
    const fetched = git(dir, 'rev-parse', `origin/${currentBranch(dir)}`);
    expect(fetched.trim()).not.toBe(headBefore);
  });

  it('merge pull integrates a remote commit', async () => {
    const dir = behindOrigin('-u', 'origin', 'HEAD');
    const headBefore = headSha(dir);

    const result = await gitPull(dir);

    expect(result.success).toBe(true);
    expect(headSha(dir)).not.toBe(headBefore);
    expect(has(dir, 'remote-only.txt')).toBe(true);
  });

  it('rebase pull integrates a remote commit', async () => {
    const dir = behindOrigin('-u', 'origin', 'HEAD');
    // Create a local commit so rebase has something to replay.
    // リベースで再適用する対象があるよう、ローカルコミットを作る。
    commitFile(dir, 'local-only.txt', 'local\n', 'local commit');

    const result = await gitPull(dir, { rebase: true });

    expect(result.success).toBe(true);
    expect(has(dir, 'remote-only.txt')).toBe(true);
    expect(has(dir, 'local-only.txt')).toBe(true);
  });
});

// 【補足】未コミット変更がある状態での pull。checkout と同様に、オプション無しなら git 同様に拒否、
// stash: true なら自動 stash → pull → 戻す、force: true なら変更を破棄して pull する。
// 失敗した場合は元の状態（HEAD・作業ツリー・stash）に戻すか、戻せなければ stash を残してその SHA を伝える。
describe('gitPull with a dirty working tree', () => {
  it('a plain pull on a dirty tree is still refused by git, unchanged', async () => {
    const { dir } = upstreamAhead('a.txt');
    write(dir, { 'a.txt': 'local\n' });

    await expect(gitPull(dir, undefined, hermeticEnv())).rejects.toThrow(
      /would be overwritten/,
    );
    expect(read(dir, 'a.txt')).toBe('local\n');
    expect(stashList(dir)).toEqual([]);
  });

  // 【補足】stash 方式の基本形: 自動 stash → pull → stash を戻して drop。編集・未追跡ファイルが復元され、stash は 0 件に戻る。
  it('stash pull updates a dirty tree and restores tracked edits and untracked files', async () => {
    const { dir } = upstreamAhead();
    write(dir, { 'a.txt': 'local edit\n', 'b.txt': 'untracked\n' });
    const headBefore = headSha(dir);

    const result = await pullOk(dir, { stash: true });

    expect(result.stashRestoreConflict).toBeUndefined();
    expect(headSha(dir)).not.toBe(headBefore);
    expect(read(dir, 'remote-only.txt')).toBe('remote\n');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'b.txt')).toBe('untracked\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('stash pull with nothing to stash is a plain pull', async () => {
    const { dir } = upstreamAhead();

    await pullOk(dir, { stash: true });

    expect(read(dir, 'remote-only.txt')).toBe('remote\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('stash pull with rebase replays the local commit and restores the edits', async () => {
    const { dir } = upstreamAhead();
    commitFile(dir, 'local-only.txt', 'local\n');
    write(dir, { 'a.txt': 'local edit\n' });

    await pullOk(dir, { stash: true, rebase: true });

    expect(read(dir, 'remote-only.txt')).toBe('remote\n');
    expect(read(dir, 'local-only.txt')).toBe('local\n');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    // Linear history: the local commit was replayed, not merged.
    // 履歴は一直線: ローカルコミットはマージではなく再適用（replay）された。
    expect(git(dir, 'rev-list', '--merges', 'HEAD').trim()).toBe('');
    expect(stashList(dir)).toEqual([]);
  });

  // 【補足】pull 自体は成功したが、stash を戻すときに衝突した場合。stashRestoreConflict: true と stash の SHA を返し、
  // エントリは残す（ユーザーが手で解決できるように）。
  it('stash pull reports a conflicting restore and keeps the stash entry', async () => {
    const { dir } = upstreamAhead('a.txt');
    write(dir, { 'a.txt': 'local\n' });
    const headBefore = headSha(dir);

    const result = await pullOk(dir, { stash: true });

    expect(result.stashRestoreConflict).toBe(true);
    expect(headSha(dir)).not.toBe(headBefore);
    expectSoleStash(dir, 'qwen-code: auto-stash before pull');
    const sha = git(dir, 'rev-parse', 'refs/stash').trim();
    expect(result.stashSha).toBe(sha);
    expect(result.output).toContain(sha);
    // The entry still carries the local edit.
    // エントリには依然としてローカルの編集が入っている。
    expect(git(dir, 'stash', 'show', '-p', sha)).toContain('+local');
  });

  // 【補足】pull（マージ）が衝突で失敗したら、マージを中止して pull 前の HEAD・編集・未追跡ファイルに戻し、stash も片付ける。
  it('stash pull restores the pre-pull state when the update fails', async () => {
    const { dir } = conflictingUpstream();
    commitFile(dir, 'd.txt', 'd\n');
    const headBefore = headSha(dir);
    write(dir, { 'd.txt': 'dirty d\n', 'c.txt': 'untracked\n' });

    const failure = await pullFails(dir, { stash: true }, 'pull_failed');

    expect(failure.message).toContain('your local changes were restored');
    expect(failure.message).toContain('CONFLICT');
    expect(headSha(dir)).toBe(headBefore);
    expect(has(dir, '.git/MERGE_HEAD')).toBe(false);
    expect(read(dir, 'a.txt')).toBe('local commit\n');
    expect(read(dir, 'd.txt')).toBe('dirty d\n');
    expect(read(dir, 'c.txt')).toBe('untracked\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('stash pull aborts the rebase it started when the replay conflicts', async () => {
    const { dir } = conflictingUpstream();
    const headBefore = headSha(dir);
    write(dir, { 'c.txt': 'untracked\n' });

    await pullFails(dir, { stash: true, rebase: true }, 'pull_failed');

    expect(headSha(dir)).toBe(headBefore);
    expect(has(dir, '.git/rebase-merge')).toBe(false);
    expect(has(dir, '.git/rebase-apply')).toBe(false);
    expect(read(dir, 'a.txt')).toBe('local commit\n');
    expect(read(dir, 'c.txt')).toBe('untracked\n');
    expect(stashList(dir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'stash pull restores its own entry when another stash was pushed meanwhile',
    async () => {
      const { dir } = upstreamAhead();
      write(dir, { 'a.txt': 'local edit\n' });
      // A post-merge hook stands in for a terminal pushing to the shared
      // refs/stash while the pull runs.
      // post-merge フックが、pull 実行中に共有の refs/stash へ push する「端末」の代役を務める。
      installHook(
        dir,
        'post-merge',
        'echo foreign > foreign.txt\ngit stash push -u -q -m foreign-entry\n',
      );

      const result = await pullOk(dir, { stash: true });

      expect(result.stashRestoreConflict).toBeUndefined();
      expect(read(dir, 'a.txt')).toBe('local edit\n');
      // Only the foreign entry remains; ours was applied and dropped by
      // identity even though it was no longer on top.
      // 残るのは他者のエントリだけ。自分のエントリはもうスタックの先頭ではなかったが、識別（SHA）によって特定され、
      // apply と drop が行われた。
      // 【補足】stash@{0} のような位置指定に頼ると、他者のエントリを誤って戻したり消したりしてしまう。
      expectSoleStash(dir, 'foreign-entry');
      expect(has(dir, 'foreign.txt')).toBe(false);
    },
  );

  it('stash pull fails with the missing-upstream message before stashing', async () => {
    const dir = makeRepo();
    write(dir, { 'a.txt': 'local edit\n' });

    await expect(gitPull(dir, { stash: true }, hermeticEnv())).rejects.toThrow(
      /no upstream/i,
    );
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(stashList(dir)).toEqual([]);
  });

  // 【補足】force 方式: 追跡ファイルの変更と未追跡ファイルを破棄して upstream に合わせる。無視ファイル（build/）は残す。
  it('force pull discards local changes, keeps ignored files, and updates', async () => {
    const { dir, clone } = makeUpstream();
    commitFile(dir, '.gitignore', 'build/\n');
    git(dir, 'push', '-q', 'origin', 'HEAD');
    remoteCommit(clone, 'remote-only.txt', 'remote\n');
    write(dir, {
      'a.txt': 'local edit\n',
      'b.txt': 'untracked\n',
      'build/out.txt': 'artifact\n',
    });

    await pullOk(dir, { force: true });

    expect(read(dir, 'remote-only.txt')).toBe('remote\n');
    expect(read(dir, 'a.txt')).toBe('one\n');
    expect(has(dir, 'b.txt')).toBe(false);
    expect(read(dir, 'build/out.txt')).toBe('artifact\n');
    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
  });

  // 【補足】ローカルに未 push のコミットがある（分岐している）場合、force で破棄するとそのコミットまで失うので、
  // 何かを破棄する前に 'diverged' で拒否する。
  it('force pull refuses a diverged branch before discarding anything', async () => {
    const { dir } = upstreamAhead();
    commitFile(dir, 'local-only.txt', 'local\n');
    const headBefore = headSha(dir);
    write(dir, { 'a.txt': 'local edit\n', 'b.txt': 'untracked\n' });

    await pullFails(dir, { force: true }, 'diverged');

    expect(headSha(dir)).toBe(headBefore);
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'b.txt')).toBe('untracked\n');
  });

  it('force pull from a repository subdirectory refuses without discarding', async () => {
    const { dir, clone } = makeUpstream();
    commitFile(dir, 'packages/app/index.txt', 'app\n');
    git(dir, 'push', '-q', 'origin', 'HEAD');
    remoteCommit(clone, 'remote-only.txt', 'remote\n');
    write(dir, {
      'a.txt': 'outside edit\n',
      'packages/app/index.txt': 'inside edit\n',
    });

    await pullFails(
      path.join(dir, 'packages', 'app'),
      { force: true },
      'force_unsupported',
    );

    expect(read(dir, 'a.txt')).toBe('outside edit\n');
    expect(read(dir, 'packages/app/index.txt')).toBe('inside edit\n');
  });

  it('rejects combining stash and force', async () => {
    const dir = makeRepo();
    await expect(gitPull(dir, { stash: true, force: true })).rejects.toThrow(
      /mutually exclusive/,
    );
  });

  // 【補足】矛盾するオプションの組み合わせは、黙って片方を無視するのではなく明示的にエラーにする。
  it('rejects combining fetchOnly with stash or force instead of dropping them', async () => {
    const dir = makeRepo();
    await expect(
      gitPull(dir, { fetchOnly: true, stash: true }),
    ).rejects.toThrow(/cannot be combined/);
    await expect(
      gitPull(dir, { fetchOnly: true, force: true }),
    ).rejects.toThrow(/cannot be combined/);
  });

  it('types the refusal on a detached HEAD without touching anything', async () => {
    const { dir } = upstreamAhead();
    git(dir, 'checkout', '-q', '--detach', 'HEAD');
    write(dir, { 'a.txt': 'local edit\n' });
    const headBefore = headSha(dir);

    const stash = await bothRefused(dir, 'pull_failed');

    expect(stash.message).toContain('HEAD is detached');
    expect(headSha(dir)).toBe(headBefore);
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('refuses stash and force pulls while a merge is in progress, keeping it', async () => {
    const { dir } = conflictingUpstream();
    git(dir, 'fetch', '-q');
    expect(() => git(dir, 'merge', '--no-edit', '@{upstream}')).toThrow();
    // Resolve the conflict but leave the merge uncommitted: this staged
    // resolution lives only in MERGE_HEAD, which a stash or reset would drop.
    // 衝突を解決するがマージはコミットしないまま残す: このステージ済みの解決はマージ途中の状態（MERGE_HEAD）の中にしか無く、
    // stash や reset をすると失われてしまう。
    write(dir, { 'a.txt': 'resolved\n' });
    git(dir, 'add', 'a.txt');
    const mergeHead = git(dir, 'rev-parse', 'MERGE_HEAD').trim();

    await bothRefused(dir, 'operation_in_progress');

    // The refusal carries the PULL action word ("cannot update"; the
    // checkout flows say "cannot checkout"). It comes from stashPull's
    // own pre-push guard, which fires before pushAutoStash's
    // parameterised guard is reached.
    // 拒否メッセージには pull 用の動作語（"cannot update"。checkout のフローでは "cannot checkout"）が入る。
    // これは stashPull 自身の push 前ガードから出るもので、pushAutoStash のパラメータ化されたガードに到達する前に発火する。
    const pullFailure = await pullFails(
      dir,
      { stash: true },
      'operation_in_progress',
    );
    expect(pullFailure.message).toContain('cannot update');
    expect(git(dir, 'rev-parse', 'MERGE_HEAD').trim()).toBe(mergeHead);
    expect(read(dir, 'a.txt')).toBe('resolved\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('refuses a stash pull while a rebase is stopped, keeping the edits', async () => {
    const { dir } = conflictingUpstream();
    git(dir, 'fetch', '-q');
    expect(() => git(dir, 'rebase', '@{upstream}')).toThrow();
    write(dir, { 'b.txt': 'untracked\n' });

    const failure = await pullFails(
      dir,
      { stash: true },
      'operation_in_progress',
    );

    expect(failure.message).toContain('rebase');
    expect(has(dir, '.git/rebase-merge')).toBe(true);
    expect(read(dir, 'b.txt')).toBe('untracked\n');
    expect(stashList(dir)).toEqual([]);
  });
});

// 【補足】ユーザーが別の端末で同時に git 操作（stash push、merge、fetch 等）をしても、pull フローが
// 他者の stash エントリを取り違えたり、他者の操作を壊したりしないことを、gitShim で割り込みを再現して検証する。
describe('gitPull dirty-tree flows against a concurrent terminal', () => {
  const unix = process.platform !== 'win32';
  /** A terminal stashes its own file just before our drop, shifting the
   * stack; our restored edit must stay in the tree.
   * 日本語
   * こちらが drop する直前に、端末が自分のファイルを stash してスタックをずらす。復元済みのこちらの編集は
   * ツリーに残っていなければならない。 */
  const DROP_SHIFT = {
    match: '"stash drop"*',
    before:
      'echo shift > shift.txt; "$REAL" stash push -u -q -m foreign-shift -- shift.txt',
  };

  // 【補足】`git stash drop` の出力 "Dropped refs/stash@{1} (<sha>)" から SHA を取り出すパーサーの単体テスト。
  // drop したのが本当に自分のエントリだったかを SHA で確かめるのに使われる。
  it('parses the SHA git reports for a dropped entry', () => {
    expect(
      parseDroppedStashSha(
        'Dropped refs/stash@{1} (2ea0b3d3f5c1a4c8e0b2d6f7a9c1e3b5d7f9a1c3)\n',
      ),
    ).toBe('2ea0b3d3f5c1a4c8e0b2d6f7a9c1e3b5d7f9a1c3');
    expect(parseDroppedStashSha('')).toBeUndefined();
  });

  it.skipIf(!unix)(
    'captures its own entry by provenance when a terminal pushes right after it',
    async () => {
      const { dir } = upstreamAhead();
      write(dir, { 'a.txt': 'local edit\n' });
      const env = gitShim(hermeticEnv(), [
        {
          match: '"stash push"*',
          after:
            'echo foreign > foreign.txt; "$REAL" stash push -u -q -m foreign-terminal',
        },
      ]);

      const result = await pullOk(dir, { stash: true }, env);

      expect(result.stashRestoreConflict).toBeUndefined();
      expect(read(dir, 'a.txt')).toBe('local edit\n');
      expect(has(dir, 'foreign.txt')).toBe(false);
      expectSoleStash(dir, 'foreign-terminal');
    },
  );

  it.skipIf(!unix)(
    'keeps the other entry when the stash shifts between slot lookup and drop',
    async () => {
      const { dir } = upstreamAhead();
      write(dir, { 'a.txt': 'local edit\n' });
      const env = gitShim(hermeticEnv(), [DROP_SHIFT]);

      const result = await pullOk(dir, { stash: true }, env);

      expect(result.output).toContain('was kept');
      // Structured, so the client renders the notice sticky.
      // 構造化されたフラグなので、クライアントはこの通知を消えない（sticky な）表示にする。
      expect(result.stashKept).toBe(true);
      // 【注意: 実装との差異】下のアサーションは refs/stash が存在する限り「result.stashSha が自分自身と等しい」
      // という比較になり、実質的に何も検証していない（常に成功する）。
      expect(result.stashSha).toBe(
        git(dir, 'rev-parse', 'refs/stash^{commit}').trim() === ''
          ? undefined
          : result.stashSha,
      );
      expect(read(dir, 'a.txt')).toBe('local edit\n');
      const entries = stashList(dir);
      expect(entries).toHaveLength(2);
      expect(entries.join('\n')).toContain('foreign-shift');
      expect(entries.join('\n')).toContain('qwen-code: auto-stash before pull');
    },
  );

  it.skipIf(!unix)(
    'leaves a merge a terminal parked mid-pull alone and reports the entry as kept',
    async () => {
      const { dir, clone } = makeUpstream();
      git(dir, 'branch', 'topic');
      git(dir, 'checkout', '-q', 'topic');
      commitFile(dir, 'a.txt', 'topic\n');
      const topicSha = headSha(dir);
      git(dir, 'checkout', '-q', 'master');
      commitFile(dir, 'a.txt', 'main side\n');
      git(dir, 'push', '-q', 'origin', 'HEAD');
      remoteCommit(clone, 'remote-only.txt', 'remote\n');
      write(dir, { 'b.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        // The terminal starts a conflicting merge after the stash and before
        // the pull runs; the pull then fails on "not concluded your merge".
        // stash の後、pull の実行前に、端末が衝突するマージを開始する。pull はその後 "not concluded your merge"
        // （マージが完了していない）で失敗する。
        // 【補足】→ 他者が始めたマージを中止（abort）せずに残し、自分の stash は残して SHA を伝えることを確認する。
        { match: 'pull*', before: '"$REAL" merge topic >/dev/null 2>&1' },
      ]);

      const failure = await pullFails(dir, { stash: true }, 'pull_failed', env);

      expect(failure.message).toContain('kept in stash entry');
      expect(git(dir, 'rev-parse', 'MERGE_HEAD').trim()).toBe(topicSha);
      expect(stashList(dir)).toHaveLength(1);
    },
  );

  it.skipIf(!unix)(
    'force pull integrates the validated tip even when the remote moves after the check',
    async () => {
      const { dir, clone } = upstreamAhead();
      const validated = git(clone, 'rev-parse', 'HEAD').trim();
      write(dir, { 'a.txt': 'local edit\n' });
      const env = gitShim(hermeticEnv(), [
        {
          match: '"merge-base --is-ancestor"*',
          // A teammate rewrites the branch AND the workspace fetches it
          // (a terminal, or a fetchOnly request) before the discard runs.
          // チームメイトがブランチを書き換え、さらにワークスペースがそれを fetch する（端末、または fetchOnly のリクエストで）――
          // これが破棄の実行前に起きる。
          // 【補足】merge-base --is-ancestor は「分岐していないか」の事前確認。確認した時点のコミット（validated）に
          // 合わせることで、確認後に書き換えられた未検証の履歴へ強制的にリセットしてしまう事故を防ぐ。
          after: `cd "${clone}" && "$REAL" checkout -q --orphan rewritten && "$REAL" commit -q -m rewritten && "$REAL" push -q -f origin HEAD:master && cd "${dir}" && "$REAL" fetch -q --prune`,
        },
      ]);

      await pullOk(dir, { force: true }, env);

      // The interleaving really happened: the remote branch is rewritten…
      // 割り込みは実際に起きた: リモートのブランチは書き換えられている……
      expect(git(clone, 'rev-parse', 'HEAD').trim()).not.toBe(validated);
      expect(git(dir, 'rev-parse', 'origin/master').trim()).not.toBe(validated);
      // …and the update still landed on the commit the check validated.
      // ……それでも更新は、事前確認で検証したコミットに着地した。
      expect(headSha(dir)).toBe(validated);
      expect(read(dir, 'remote-only.txt')).toBe('remote\n');
      expect(git(dir, 'status', '--porcelain').trim()).toBe('');
    },
  );

  it('force pull refuses when the upstream branch was deleted on the remote', async () => {
    const { dir, clone } = makeUpstream();
    git(dir, 'checkout', '-q', '-b', 'feature');
    commitFile(dir, 'feature.txt', 'f\n');
    git(dir, 'push', '-q', '-u', 'origin', 'feature');
    git(clone, 'push', '-q', 'origin', '--delete', 'feature');
    const headBefore = headSha(dir);
    write(dir, { 'a.txt': 'local edit\n', 'b.txt': 'untracked\n' });

    const failure = await pullFails(dir, { force: true }, 'pull_failed');

    expect(failure.message).toContain('no longer exists');
    expect(headSha(dir)).toBe(headBefore);
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'b.txt')).toBe('untracked\n');
  });

  it('stash pull with nothing to stash still aborts and types a conflicting update', async () => {
    const { dir } = conflictingUpstream();
    const headBefore = headSha(dir);

    const failure = await pullFails(dir, { stash: true }, 'pull_failed');

    expect(failure.message).toContain('CONFLICT');
    expect(headSha(dir)).toBe(headBefore);
    expect(has(dir, '.git/MERGE_HEAD')).toBe(false);
    expect(read(dir, 'a.txt')).toBe('local commit\n');
  });

  // 【補足】skip-worktree で git status から隠れた編集は stash に入らないため、pull がそのファイルを上書きできず失敗する。
  // その場合も型付きの失敗（pull_failed）として返し、隠れた編集を失わないこと。
  it('stash pull types the refusal when edits hidden by skip-worktree block the update', async () => {
    const { dir } = upstreamAhead('a.txt');
    write(dir, { 'a.txt': 'hidden edit\n' });
    git(dir, 'update-index', '--skip-worktree', 'a.txt');

    const failure = await pullFails(dir, { stash: true }, 'pull_failed');

    expect(failure.message).toContain('update failed');
    expect(read(dir, 'a.txt')).toBe('hidden edit\n');
    expect(stashList(dir)).toEqual([]);
  });

  it('stash pull types the refusal when git cannot stash an intent-to-add entry', async () => {
    const { dir } = upstreamAhead();
    write(dir, { 'a.txt': 'local edit\n', 'new.txt': 'new\n' });
    git(dir, 'add', '-N', 'new.txt');
    const headBefore = headSha(dir);

    const failure = await pullFails(dir, { stash: true }, 'pull_failed');

    expect(failure.message).toContain('cannot stash the local changes');
    expect(headSha(dir)).toBe(headBefore);
    expect(read(dir, 'a.txt')).toBe('local edit\n');
    expect(read(dir, 'new.txt')).toBe('new\n');
    expect(stashList(dir)).toEqual([]);
  });

  it.skipIf(!unix)(
    'reports the kept entry when a failed update cannot restore the stash',
    async () => {
      const { dir } = conflictingUpstream();
      write(dir, { 'c.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        // After the pull's merge is aborted, an untracked file appears at a
        // path the stash holds, so `stash apply` refuses to overwrite it.
        // pull のマージが中止された後、stash が保持するパスに未追跡ファイルが現れるので、`stash apply` はそれを上書きすることを拒否する。
        { match: '"merge --abort"*', after: 'echo clash > c.txt' },
      ]);

      const failure = await pullFails(dir, { stash: true }, 'pull_failed', env);

      expect(failure.message).toContain('could not be restored automatically');
      const entries = stashList(dir);
      expect(entries).toHaveLength(1);
      const sha = git(dir, 'rev-parse', 'refs/stash').trim();
      expect(failure.message).toContain(sha);
      expect(has(dir, '.git/MERGE_HEAD')).toBe(false);
    },
  );

  // 【補足】マージ以外の「進行中の操作」（cherry-pick、am、revert、rebase）でも同様に拒否し、その状態を保つことを
  // 以降のケースで確認する。CHERRY_PICK_HEAD / REVERT_HEAD / .git/rebase-apply などが進行中を示す目印ファイル。
  it('refuses stash and force pulls while a cherry-pick is parked, keeping it', async () => {
    const { dir } = makeUpstream();
    git(dir, 'branch', 'topic');
    git(dir, 'checkout', '-q', 'topic');
    commitFile(dir, 'a.txt', 'topic\n');
    git(dir, 'checkout', '-q', 'master');
    commitFile(dir, 'a.txt', 'main side\n');
    expect(() => git(dir, 'cherry-pick', 'topic')).toThrow();
    write(dir, { 'a.txt': 'resolved\n' });
    git(dir, 'add', 'a.txt');
    const pickHead = git(dir, 'rev-parse', 'CHERRY_PICK_HEAD').trim();

    const failure = await bothRefused(dir, 'operation_in_progress');

    expect(failure.message).toContain('cherry-pick');
    expect(git(dir, 'rev-parse', 'CHERRY_PICK_HEAD').trim()).toBe(pickHead);
    expect(read(dir, 'a.txt')).toBe('resolved\n');
  });

  it.skipIf(!unix)(
    'leaves a same-tip merge a terminal parked before the pull alone',
    async () => {
      const { dir } = conflictingUpstream();
      write(dir, { 'b.txt': 'untracked\n' });
      // The terminal merges the very tip the pull is about to integrate,
      // resolves the conflict and stages it; git then refuses the pull with
      // exit 128 before touching the tree.
      // 端末が、pull がこれから取り込もうとしているまさにその先端（tip）をマージし、衝突を解決してステージする。
      // すると git はツリーに触れる前に終了コード 128 で pull を拒否する。
      const env = gitShim(hermeticEnv(), [
        {
          match: 'pull*',
          before:
            '"$REAL" merge @{upstream} >/dev/null 2>&1; printf "resolved\\n" > a.txt; "$REAL" add a.txt',
        },
      ]);

      const failure = await pullFails(dir, { stash: true }, 'pull_failed', env);

      // So recovery leaves the terminal's merge and staged resolution exactly
      // as they were, and puts the untracked file back beside them.
      // そのため回復処理は、端末のマージとステージ済みの解決をそのままの状態で残し、未追跡ファイルをその横に戻す。
      expect(failure.message).toContain('merge');
      expect(has(dir, '.git/MERGE_HEAD')).toBe(true);
      expect(read(dir, 'a.txt')).toBe('resolved\n');
      expect(git(dir, 'diff', '--cached', '--name-only').trim()).toBe('a.txt');
      expect(read(dir, 'b.txt')).toBe('untracked\n');
      expect(stashList(dir)).toEqual([]);
    },
  );

  // 【補足】stash push 直後の `stash list` を失敗させ（mark ファイルで push 後かどうかを判定）、自分のエントリを
  // 特定できない状況を作る。その場合は pull を試みずに失敗とし、エントリのラベルをメッセージで伝える。
  it.skipIf(!unix)(
    'types the failure and names the entry when the auto-stash cannot be re-listed',
    async () => {
      const { dir } = upstreamAhead();
      write(dir, { 'a.txt': 'local edit\n' });
      const mark = path.join(dir, '.git', 'pushed.mark');
      const env = gitShim(hermeticEnv(), [
        { match: '"stash push"*', after: `: > "${mark}"` },
        {
          match: '"stash list"*',
          script: `if [ -f "${mark}" ]; then exit 128; fi; exec "$REAL" "$@"`,
        },
      ]);
      const headBefore = headSha(dir);

      const failure = await pullFails(dir, { stash: true }, 'pull_failed', env);

      expect(failure.message).toContain('qwen-code: auto-stash before pull');
      expect(failure.message).toContain('was not attempted');
      expect(stashList(dir)).toHaveLength(1);
      // The update was never attempted: HEAD must not have advanced to the
      // reachable upstream commit.
      // 更新は一度も試みられていない: HEAD は、到達可能な upstream のコミットへ進んでいてはならない。
      expect(headSha(dir)).toBe(headBefore);
    },
  );

  // 【補足】pull 失敗後の回復処理中に `stash list` が失敗しても、型付きの失敗として返し、変更の復元と SHA の提示を行う。
  it.skipIf(!unix)(
    'still types a failed update when the recovery listing fails',
    async () => {
      const { dir } = conflictingUpstream();
      write(dir, { 'c.txt': 'untracked\n' });
      const mark = path.join(dir, '.git', 'pulled.mark');
      const env = gitShim(hermeticEnv(), [
        { match: 'pull*', after: `: > "${mark}"` },
        {
          match: '"stash list"*',
          script: `if [ -f "${mark}" ]; then exit 128; fi; exec "$REAL" "$@"`,
        },
      ]);

      const failure = await pullFails(dir, { stash: true }, 'pull_failed', env);

      const sha = git(dir, 'rev-parse', 'refs/stash').trim();
      expect(failure.message).toContain('your local changes were restored');
      expect(failure.message).toContain(sha);
      expect(read(dir, 'c.txt')).toBe('untracked\n');
      expect(has(dir, '.git/MERGE_HEAD')).toBe(false);
    },
  );

  it.skipIf(!unix)(
    'names the displaced entry when storing it back fails after a drop shift',
    async () => {
      const { dir } = upstreamAhead();
      write(dir, { 'a.txt': 'local edit\n' });
      const env = gitShim(hermeticEnv(), [
        DROP_SHIFT,
        { match: '"stash store"*', script: 'exit 1' },
      ]);

      const result = await pullOk(dir, { stash: true }, env);

      expect(read(dir, 'a.txt')).toBe('local edit\n');
      // Ours survived; the foreign entry is gone from the stack but named
      // by SHA, with the command that brings it back.
      // 自分のエントリは残った。他者のエントリはスタックから消えたが、SHA と、それを元に戻すコマンド（git stash store <sha>）で名指しされる。
      // 【補足】DROP_SHIFT でスタックがずれた結果、他者のエントリを一時的に外して戻す（stash store）処理が失敗したケース。
      expectSoleStash(dir, 'qwen-code: auto-stash before pull');
      expect(result.stashKept).toBe(true);
      const match = /git stash store ([0-9a-f]{40})/.exec(result.output);
      expect(match).not.toBeNull();
      expect(git(dir, 'cat-file', '-t', match![1]!).trim()).toBe('commit');
    },
  );

  it.skipIf(!unix)(
    'carries the drop diagnostic when a failed update restores but cannot drop',
    async () => {
      const { dir } = conflictingUpstream();
      write(dir, { 'c.txt': 'untracked\n' });
      const env = gitShim(hermeticEnv(), [
        {
          match: '"stash drop"*',
          script: 'echo "error: cannot lock ref refs/stash" >&2; exit 1',
        },
      ]);

      const failure = await pullFails(dir, { stash: true }, 'pull_failed', env);

      const sha = git(dir, 'rev-parse', 'refs/stash').trim();
      expect(failure.message).toContain('could not be dropped');
      expect(failure.message).toContain(sha);
      expect(read(dir, 'c.txt')).toBe('untracked\n');
    },
  );

  // 【補足】.git/index.lock が残っている（別の git プロセスが実行中、または異常終了の残骸）と stash できない。
  // その場合はロックに関するヒント付きのメッセージで拒否する。
  it('types the refusal with a lock hint when the index is wedged', async () => {
    const { dir } = upstreamAhead();
    write(dir, { 'a.txt': 'local edit\n', '.git/index.lock': '' });

    const failure = await pullFails(dir, { stash: true }, 'pull_failed');

    expect(failure.message).toContain('cannot stash the local changes');
    expect(failure.message.toLowerCase()).toContain('lock');
    expect(read(dir, 'a.txt')).toBe('local edit\n');
  });

  it('pulls again once a pruned upstream branch is recreated on the remote', async () => {
    const { dir, clone } = makeUpstream();
    git(dir, 'checkout', '-q', '-b', 'feature');
    commitFile(dir, 'feature.txt', 'f\n');
    git(dir, 'push', '-q', '-u', 'origin', 'feature');
    // The teammate has the branch before it is deleted on the remote.
    // リモートで削除される前に、チームメイトはそのブランチを持っている。
    git(clone, 'fetch', '-q', 'origin', 'feature');
    git(clone, 'push', '-q', 'origin', '--delete', 'feature');
    git(dir, 'fetch', '-q', '--prune');
    expect(() => git(dir, 'rev-parse', '@{upstream}')).toThrow();
    // A teammate recreates the branch with a new commit on top of ours.
    // チームメイトが、こちらのコミットの上に新しいコミットを積んでブランチを作り直す。
    git(clone, 'checkout', '-q', '-b', 'feature', 'FETCH_HEAD');
    commitFile(clone, 'more.txt', 'more\n');
    git(clone, 'push', '-q', 'origin', 'feature');
    write(dir, { 'a.txt': 'local edit\n' });

    await pullOk(dir, { stash: true });
    expect(read(dir, 'more.txt')).toBe('more\n');
    expect(read(dir, 'a.txt')).toBe('local edit\n');

    // And the force path heals the same way.
    // force の経路も同じように回復する。
    git(clone, 'push', '-q', 'origin', '--delete', 'feature');
    git(dir, 'fetch', '-q', '--prune');
    commitFile(clone, 'even-more.txt', 'x\n');
    git(clone, 'push', '-q', 'origin', 'feature');
    write(dir, { 'a.txt': 'discard me\n' });
    await pullOk(dir, { force: true });
    expect(read(dir, 'even-more.txt')).toBe('x\n');
    expect(read(dir, 'a.txt')).toBe('one\n');
  });

  it.skipIf(!unix)(
    'aborts and restores when the pull is killed mid-integration',
    async () => {
      const { dir } = conflictingUpstream();
      const headBefore = headSha(dir);
      write(dir, { 'c.txt': 'untracked\n' });
      // The pull writes its conflicted MERGE_HEAD and then dies the way a
      // timeout kill arrives: by signal, with no numeric exit code.
      // pull は衝突した MERGE_HEAD を書き込んでから、タイムアウトによる kill と同じ形で死ぬ: シグナルによる終了で、数値の終了コードは無い。
      // 【補足】→ 終了コードが null でも失敗として扱い、マージを中止して元の状態に戻すことを確認する。
      const env = gitShim(hermeticEnv(), [
        {
          match: 'pull*',
          script:
            '"$REAL" fetch -q; "$REAL" merge @{upstream} >/dev/null 2>&1; kill -TERM $$',
        },
      ]);

      const failure = await pullFails(dir, { stash: true }, 'pull_failed', env);

      expect(failure.message).toContain('your local changes were restored');
      expect(has(dir, '.git/MERGE_HEAD')).toBe(false);
      expect(headSha(dir)).toBe(headBefore);
      expect(read(dir, 'a.txt')).toBe('local commit\n');
      expect(read(dir, 'c.txt')).toBe('untracked\n');
      expect(stashList(dir)).toEqual([]);
    },
  );

  it('types the force failure when a skip-worktree file blocks the validated update', async () => {
    const { dir } = upstreamAhead('a.txt');
    write(dir, { 'a.txt': 'hidden edit\n' });
    git(dir, 'update-index', '--skip-worktree', 'a.txt');
    write(dir, { 'b.txt': 'untracked\n' });
    const headBefore = headSha(dir);

    const failure = await pullFails(dir, { force: true }, 'pull_failed');

    // Typed, so the route cannot re-classify it as dirty_working_tree and
    // loop the panel on a discard that can never succeed.
    // 型付きの失敗にするので、HTTP ルートがそれを dirty_working_tree（未コミット変更あり）と再分類して、
    // 決して成功しない破棄を UI パネルに繰り返し促すことにはならない。
    expect(failure.message).toContain('discard applied, but the update failed');
    expect(headSha(dir)).toBe(headBefore);
    expect(read(dir, 'a.txt')).toBe('hidden edit\n');
  });

  it('refuses stash and force pulls while a git am is stopped, keeping it', async () => {
    const { dir } = makeUpstream();
    git(dir, 'checkout', '-q', '-b', 'series');
    commitFile(dir, 'a.txt', 'series 1\n');
    commitFile(dir, 'a.txt', 'series 2\n');
    const patches = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-patches-'));
    tmpRoots.push(patches);
    git(dir, 'format-patch', '-q', '-2', '-o', patches);
    git(dir, 'checkout', '-q', 'master');
    // The first patch applies; the second conflicts with this edit.
    // 1 つ目のパッチは適用でき、2 つ目はこの編集と衝突する（git am を途中で止めた状態を作る）。
    commitFile(dir, 'a.txt', 'series 1\n');
    commitFile(dir, 'a.txt', 'main side\n');
    const [first, second] = fs.readdirSync(patches).sort();
    expect(() =>
      git(dir, 'am', path.join(patches, first!), path.join(patches, second!)),
    ).toThrow();
    expect(has(dir, '.git/rebase-apply')).toBe(true);

    const failure = await bothRefused(dir, 'operation_in_progress');

    expect(failure.message).toContain('am');
    expect(has(dir, '.git/rebase-apply')).toBe(true);
  });

  it('refuses a stash pull while a revert is parked, keeping it', async () => {
    const { dir } = makeUpstream();
    commitFile(dir, 'a.txt', 'A\n');
    const a = headSha(dir);
    commitFile(dir, 'a.txt', 'B\n');
    expect(() => git(dir, 'revert', '--no-edit', a)).toThrow();

    const failure = await pullFails(
      dir,
      { stash: true },
      'operation_in_progress',
    );

    expect(failure.message).toContain('revert');
    expect(git(dir, 'rev-parse', 'REVERT_HEAD').trim()).toBe(a);
  });
});

// 【補足】gitCommit の all: true は内部で `git add -A` を行う。コミットが失敗（pre-commit フックの拒否など）したときに、
// ユーザーが意図的にステージしていた内容（インデックス）が「全部ステージ済み」に変わったままにならないよう、
// 事前にインデックスのスナップショット（write-tree）を取り、失敗時に復元する。R10 #1 はレビュー指摘番号と思われる【推測】。
describe('gitCommit index rollback (R10 #1)', () => {
  it('restores the original index when the commit fails after add -A', async () => {
    const dir = makeRepo();
    installHook(dir, 'pre-commit', 'echo "lint failed" >&2\nexit 1\n');
    // Stage a deliberate subset and leave another file untracked.
    // 意図的に一部だけをステージし、別のファイルは未追跡のまま残す。
    write(dir, { 'a.txt': 'staged edit\n' });
    git(dir, 'add', 'a.txt');
    write(dir, { 'scratch.txt': 'never staged\n' });

    expect(git(dir, 'diff', '--cached', '--name-only').trim()).toBe('a.txt');

    await expect(gitCommit(dir, 'feat: x', { all: true })).rejects.toThrow();

    // The failed commit must not leave the whole tree staged: the index
    // returns to exactly what the user had staged beforehand.
    // 失敗したコミットが、ツリー全体をステージ済みのまま残してはならない: インデックスは、ユーザーが事前にステージしていた
    // 状態そのものに戻る。
    expect(git(dir, 'diff', '--cached', '--name-only').trim()).toBe('a.txt');
  });

  it('refuses add -A when unmerged entries prevent rollback', async () => {
    const dir = makeRepo();
    const remote = addRemote(dir, 'origin', 'origin', 'HEAD');
    // Conflicting changes on the remote and locally, then attempt a merge.
    // リモートとローカルで衝突する変更を作り、マージを試みる。
    advanceRemote(remote, 'a.txt', 'remote change\n', 'remote edit');
    commitFile(dir, 'a.txt', 'local change\n', 'local edit');
    git(dir, 'fetch', '-q', 'origin');
    expect(() => git(dir, 'merge', 'origin/' + currentBranch(dir))).toThrow();

    // The index now has unmerged entries; gitCommit with all:true must
    // refuse rather than destroy the conflict state.
    // インデックスには未マージのエントリがある。all:true の gitCommit は、衝突状態を壊すのではなく拒否しなければならない。
    await expect(gitCommit(dir, 'fix: resolve', { all: true })).rejects.toThrow(
      /unresolved merge conflicts/,
    );

    // Unmerged state is preserved.
    // 未マージの状態は保たれている。
    expect(git(dir, 'ls-files', '--unmerged').trim()).not.toBe('');
  });

  it('refuses add -A when write-tree fails for a non-unmerged reason', async () => {
    const dir = makeRepo();
    write(dir, { 'b.txt': 'two\n' });
    // Wedge the index lock so write-tree fails but ls-files --unmerged is
    // empty — the code must throw instead of silently continuing without
    // an index snapshot.
    // インデックスのロックを詰まらせて、ls-files --unmerged は空なのに write-tree は失敗する状態にする――
    // コードはインデックスのスナップショット無しで黙って続行せず、例外を投げなければならない。
    write(dir, { '.git/index.lock': '' });

    await expect(gitCommit(dir, 'feat: x', { all: true })).rejects.toThrow(
      /failed to snapshot index/,
    );
  });
});

// 【補足】`origin/xxx` のようなリモート追跡 ref を checkout したときの読み替え規則:
// ローカルに同名ブランチが無ければ、その remote ref を追跡するローカルブランチを作る。あればローカルブランチへ切り替える。
// リモート由来のブランチ名が '-f' のようなオプション形なら拒否する（悪意あるリモート対策）。
describe('gitCheckout remote-tracking refs (R10 #4)', () => {
  it('tracks the exact remote ref when no local branch exists (multi-remote)', async () => {
    const dir = makeRepo();
    const branch = currentBranch(dir);
    addRemote(dir, 'origin', 'origin', 'HEAD');
    const remoteB = addRemote(dir, 'upstream', 'upstream', 'HEAD');
    // Advance upstream only, then fetch so upstream/<branch> differs.
    // upstream だけを進めてから fetch し、upstream/<branch> が他と異なるようにする。
    const upstreamHead = advanceRemote(remoteB, 'upstream-only.txt');
    git(dir, 'fetch', '-q', 'upstream');
    // Remove the local branch so checkout must create one.
    // ローカルブランチを削除し、checkout がブランチを作らざるを得ないようにする。
    git(dir, 'checkout', '-q', '--detach');
    git(dir, 'branch', '-D', branch);

    const result = await gitCheckout(dir, `upstream/${branch}`);

    expect(result).toEqual({ branch, detached: false });
    expect(currentBranch(dir)).toBe(branch);
    expect(headSha(dir)).toBe(upstreamHead);
    expect(trackingOf(dir, branch)).toBe(`upstream/${branch}`);
  });

  it('rejects a remote-tracking ref whose local name is an option (e.g. origin/-f)', async () => {
    const dir = makeRepo();
    addRemote(dir, 'origin', 'origin', 'HEAD');
    // Create refs directly — git branch rejects '-f' as a name, but a
    // malicious remote could still carry refs/heads/-f.
    // ref を直接作る――git branch は '-f' という名前を拒否するが、悪意あるリモートは refs/heads/-f を持ち込み得る。
    git(dir, 'update-ref', 'refs/heads/-f', 'HEAD');
    git(dir, 'update-ref', 'refs/remotes/origin/-f', 'HEAD');

    await expect(gitCheckout(dir, 'origin/-f')).rejects.toThrow(
      'invalid local branch name derived from remote ref',
    );
  });

  it('checks out the existing local branch rather than the remote commit', async () => {
    const dir = makeRepo();
    const branch = currentBranch(dir);
    const remote = addRemote(dir, 'origin', 'origin', 'HEAD');
    // Advance the remote so origin/<branch> differs from the local branch.
    // リモートを進め、origin/<branch> がローカルブランチと異なるようにする。
    advanceRemote(remote, 'remote-only.txt');
    git(dir, 'fetch', '-q', 'origin');
    const localHead = headSha(dir);
    const remoteHead = git(dir, 'rev-parse', `origin/${branch}`).trim();
    expect(remoteHead).not.toBe(localHead);

    const result = await gitCheckout(dir, `origin/${branch}`);

    // A local branch of that name exists: check it out (staying on the local
    // commit) rather than detaching HEAD on the remote-tracking ref.
    // その名前のローカルブランチが存在する: リモート追跡 ref で HEAD を detached にするのではなく、
    // ローカルブランチをチェックアウトする（ローカルのコミットにとどまる）。
    expect(result).toEqual({ branch, detached: false });
    expect(headSha(dir)).toBe(localHead);
  });
});

// 【補足】github-prs.ts の getDefaultBranch(): origin/HEAD（リモートの既定ブランチ）を "origin/main" のような
// 完全な形で返す。"main" だけだとローカルブランチと解釈され、`origin/main..HEAD` のようなログ範囲がずれるため。
describe('getDefaultBranch (R10 #3)', () => {
  it('returns the fully-qualified remote ref so log ranges stay correct', async () => {
    const dir = makeRepo();
    const branch = currentBranch(dir);
    addRemote(dir, 'origin', 'origin', 'HEAD');
    git(dir, 'fetch', '-q', 'origin');
    git(dir, 'remote', 'set-head', 'origin', branch);

    expect(await getDefaultBranch(dir)).toBe(`origin/${branch}`);
  });

  it('returns null when origin/HEAD is not set', async () => {
    const dir = makeRepo();
    expect(await getDefaultBranch(dir)).toBeNull();
  });
});

// 【補足】streamGitRecords(dir, args, onRecord, env?, options?): git の出力を区切り文字（-z なら NUL、それ以外は改行）
// ごとのレコードに分け、Buffer（バイト列）のまま 1 件ずつコールバックへ渡す。コールバックが true を返すと読み取りを
// 打ち切る。戻り値の Promise は「途中で止めたか（true）／最後まで読んだか（false）」で resolve する。
// 大量の出力をメモリに溜めずに処理するためのストリーム API（execFile の maxBuffer 制限を避ける）。
describe('streamGitRecords', () => {
  it('hands over each record as it arrives, and stops when told to', async () => {
    const dir = makeRepo();
    write(dir, { 'b.txt': 'x\n', 'c.txt': 'x\n', 'd.txt': 'x\n' });
    git(dir, 'add', '.');
    const seen: string[] = [];
    const stopped = await streamGitRecords(dir, ['ls-files', '-z'], (r) => {
      seen.push(r.toString('utf8'));
      return r.toString('utf8') === 'b.txt';
    });
    // Stopped on the second record, and nothing after it reached the reader.
    // 2 件目のレコードで停止し、それ以降は読み手（コールバック）に届いていない。
    expect([stopped, seen]).toEqual([true, ['a.txt', 'b.txt']]);

    const all: string[] = [];
    const reachedEnd = await streamGitRecords(dir, ['ls-files', '-z'], (r) => {
      all.push(r.toString('utf8'));
      return false;
    });
    expect([reachedEnd, all]).toEqual([
      false,
      ['a.txt', 'b.txt', 'c.txt', 'd.txt'],
    ]);
  });

  it('keeps a path the bytes it is', async () => {
    const dir = makeRepo();
    const blob = git(dir, 'rev-parse', 'HEAD:a.txt').trim();
    // git writes paths as bytes, and `-z` does not quote them. Decoding the
    // stream before splitting it would replace this byte and hand the
    // reader a path that names some other file.
    // git はパスをバイト列として書き出し、`-z` 指定時は引用符で囲まない。分割前にストリームを文字列へデコードすると
    // このバイト（0xFF、UTF-8 として不正）が置換文字に変わり、別のファイルを指すパスを読み手に渡してしまう。
    const odd = Buffer.from('sub\xff.txt', 'latin1');
    execFileSync('git', ['update-index', '--index-info'], {
      cwd: dir,
      input: Buffer.concat([
        Buffer.from(`100644 ${blob} 0\t`),
        odd,
        Buffer.from('\n'),
      ]),
    });
    const records: Buffer[] = [];
    await streamGitRecords(dir, ['ls-files', '-z'], (r) => {
      records.push(Buffer.from(r));
      return false;
    });
    expect(records.some((r) => r.equals(odd))).toBe(true);
  });

  it('counts the last record, which no separator follows', async () => {
    const dir = makeRepo();
    const records: string[] = [];
    await streamGitRecords(dir, ['rev-parse', 'HEAD'], (r) => {
      records.push(r.toString('utf8').trim());
      return false;
    });
    expect(records).toEqual([git(dir, 'rev-parse', 'HEAD').trim()]);
  });

  it('rejects when the reader throws, on any record, the last one included', async () => {
    const dir = makeRepo();
    // The last record is only seen once git has closed; a throw there has
    // to become this promise's rejection, not an uncaught one from inside
    // an event listener.
    // 最後のレコードは git が終了した後にしか見えない。そこでの throw は、イベントリスナーの中から漏れる
    // 捕捉されない例外ではなく、この Promise の reject にならなければならない。
    await expect(
      streamGitRecords(dir, ['rev-parse', 'HEAD'], () => {
        throw new Error('reader broke');
      }),
    ).rejects.toThrow('reader broke');
    await expect(
      streamGitRecords(dir, ['ls-files', '-z'], () => {
        throw new Error('reader broke early');
      }),
    ).rejects.toThrow('reader broke early');
  });

  it('rejects when git fails, rather than answering "nothing found"', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-norepo-'));
    tmpRoots.push(outside);
    await expect(
      streamGitRecords(
        outside,
        ['ls-files', '-z'],
        () => false,
        // Without a repository of its own, git would otherwise walk up to
        // whatever repository holds the temporary directory.
        // 自身のリポジトリが無いと、git は一時ディレクトリを含むどこかのリポジトリまで上方向に辿ってしまう
        // （GIT_CEILING_DIRECTORIES でそれより上への探索を止める）。
        { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(outside) },
      ),
    ).rejects.toThrow(/not a git repository/i);
  });

  it('names the subcommand when git fails without a word', async () => {
    const dir = makeRepo();
    write(dir, { 'a.txt': 'changed\n' });
    // `diff --quiet` exits 1 on a change and says nothing, and the `-c`
    // pair in front is how every call here begins.
    // `diff --quiet` は変更があると何も出力せず終了コード 1 で終わる。先頭の `-c` の組は、ここでのすべての呼び出しの始まり方
    // （エラーメッセージにはその後のサブコマンド名 "diff" が出ること）。
    await expect(
      streamGitRecords(
        dir,
        ['-c', 'core.fsmonitor=false', 'diff', '--quiet'],
        () => false,
      ),
    ).rejects.toThrow('git diff exited with 1');
  });

  // A shell-script stand-in for git on PATH; POSIX only.
  // PATH 上に置く、git の代役のシェルスクリプト。POSIX 専用。
  it.skipIf(process.platform === 'win32')(
    'says which signal stopped git when nothing else is said',
    async () => {
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-fakegit-'));
      tmpRoots.push(bin);
      write(bin, { git: '#!/bin/sh\nkill -TERM $$\n' });
      fs.chmodSync(path.join(bin, 'git'), 0o755);
      await expect(
        streamGitRecords(bin, ['ls-files', '-z'], () => false, {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}`,
        }),
      ).rejects.toThrow('git ls-files exited with SIGTERM');
    },
  );

  it('gives up on git that never finishes', async () => {
    const dir = makeRepo();
    // `cat-file --batch` waits on its input, which nothing ever sends.
    // `cat-file --batch` は標準入力を待ち続けるが、何も送られてこない（→ timeoutMs で打ち切られることを確認）。
    await expect(
      streamGitRecords(dir, ['cat-file', '--batch'], () => false, undefined, {
        timeoutMs: 300,
      }),
    ).rejects.toThrow(/timed out/);
  });
});
