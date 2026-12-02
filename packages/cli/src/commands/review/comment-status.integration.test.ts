/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Real `git`. The pure core is covered by comment-status.test.ts with an
// injected probe; this file covers the probe itself — the memo, the
// missing-commit gate, the cap, and above all the CWD assumption: the probe
// once resolved its pathspec against the CURRENT directory, so running from a
// subdirectory of the worktree returned empty output with exit 0 and every
// thread read as "untouched since the comment". A mocked child_process would
// have passed that bug happily.
// 実際の Git で検証する。
// 純粋な判定は comment-status.test.ts で調査関数を差し替えて確認している。
// ここでは関数自身のキャッシュ、コミット不明時の判定、件数上限、とくに作業ディレクトリの扱いを確かめる。
// 以前は現在のディレクトリから pathspec を解決し、ワークツリー内のサブディレクトリで実行すると終了値 0 の空出力になり、すべてのスレッドが「コメント後の変更なし」と見なされた。
// child_process のモックではこの不具合は分からない。

// 【補足】このファイルの役割: comment-status.ts の makeGitProbe()（コメント投稿時から対象ファイルが変わったかを
// git で調べる関数）を、一時ディレクトリに作った本物の git リポジトリで検証する統合テスト。
// 各テストの流れ: beforeEach で mkdtempSync による空リポジトリを作り → commitFile() で履歴を積み →
// makeGitProbe(repo)(path, sinceSha) の戻り値（changed / touchedBy / touchedByTotal）を確かめる → afterEach で削除。
// 利用者の git 設定（署名やフック）の影響を受けないよう、lib/test-utils.ts の isolateHostGitConfig() で隔離している。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeGitProbe } from './comment-status.js';
import { isolateHostGitConfig } from './lib/test-utils.js';

// 【補足】テスト間で共有する状態。repo は一時リポジトリのパス、savedCwd は chdir したテストの後で元に戻すための
// 作業ディレクトリ、gitIsolation は git 設定隔離の後始末（dispose）用ハンドル。
let repo: string;
let savedCwd: string;
let gitIsolation: ReturnType<typeof isolateHostGitConfig>;

// 【補足】一時リポジトリを cwd にして git を同期実行し、出力の前後空白を除いて返す補助関数。
function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

// 【補足】ファイルを書いてコミットし、そのコミット SHA を返す。`-c user.email=... -c user.name=...` で
// このコマンドだけに作者情報を与え、環境に git の利用者設定が無くても動くようにしている。
function commitFile(path: string, content: string, message: string): string {
  writeFileSync(join(repo, path), content);
  git('add', path);
  git(
    '-c',
    'user.email=t@example.com',
    '-c',
    'user.name=T',
    'commit',
    '-qm',
    message,
  );
  return git('rev-parse', 'HEAD');
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'comment-status-probe-'));
  savedCwd = process.cwd();

  // Isolate the fixture from the user's git environment (shared helper —
  // see isolateHostGitConfig for the incident class): a global
  // `commit.gpgsign=true` fails every commitFile for want of a key, and a
  // global `core.hooksPath` executes host-state hooks on each fixture
  // commit.
  // 共通ヘルパー isolateHostGitConfig により、フィクスチャを利用者の Git 環境から切り離す。
  // グローバルに commit.gpgsign=true があれば鍵がないためすべての commitFile が失敗し、core.hooksPath があればテストのコミットごとにホストのフックが実行されてしまう。
  gitIsolation = isolateHostGitConfig();

  execFileSync('git', ['init', '-q', repo]);
  mkdirSync(join(repo, 'pkg', 'src'), { recursive: true });
});

afterEach(() => {
  process.chdir(savedCwd);
  rmSync(repo, { recursive: true, force: true });
  gitIsolation.dispose();
});

// 【補足】隔離そのものが効いているかを確かめる仕掛け線（tripwire）テスト。一時 HOME の .gitconfig に書いた
// 目印の値が子プロセスの git から読めること、関連する環境変数が設定されていることを検証する。
describe('fixture git-config isolation', () => {
  it('spawned git reads the throwaway global config, not the host user config', () => {
    // Same tripwire as test-efficacy.integration.test.ts: if the
    // beforeEach isolation is ever removed, the sentinel below becomes
    // unreadable through a child git and this goes red on every host —
    // not only on hosts whose real config happens to be hostile.
    // test-efficacy.integration.test.ts と同じ確認方法。
    // beforeEach の分離を外すと子の Git から下の確認値を読めず、実際の設定に問題があるホストだけでなく、どのホストでもテストが失敗する。
    writeFileSync(
      join(gitIsolation.home, '.gitconfig'),
      '[qwen]\n\tisolation = sentinel\n',
    );
    expect(git('config', '--global', 'qwen.isolation')).toBe('sentinel');
    expect(process.env['GIT_CONFIG_NOSYSTEM']).toBe('1');
    expect(process.env['GIT_CONFIG_GLOBAL']).toBe(
      join(gitIsolation.home, '.gitconfig'),
    );
  });
});

// 【補足】makeGitProbe() 本体の検証。戻り値の changed は true / false / 'unknown' の 3 値で、
// 'unknown'（判定不能）を false（変更なし）と取り違えないことが特に重要（ブロッカーの再確認を誤って省くため）。
describe('makeGitProbe (real git)', () => {
  // 【補足】基本ケース: base 以降に a.ts を変更したコミット（fix）が 1 件だけ touchedBy に載る。
  // touchedBy は短縮 SHA なので、完全な SHA が前方一致することで確認している。
  it('reports the touching commits from the repo root', () => {
    const base = commitFile('pkg/src/a.ts', 'v1\n', 'base');
    const fix = commitFile('pkg/src/a.ts', 'v2\n', 'fix');

    const got = makeGitProbe(repo)('pkg/src/a.ts', base);
    expect(got.changed).toBe(true);
    expect(got.touchedByTotal).toBe(1);
    expect(fix.startsWith(got.touchedBy[0])).toBe(true);
  });

  it('scopes git to the worktree via -C regardless of the process CWD', () => {
    // The command runs from the trusted main checkout; the probe must still
    // read the worktree. Driving from an unrelated CWD proves it is `-C
    // <worktree>`, not the ambient directory, that git sees. (Also the
    // regression guard for the old CWD-relative pathspec.)
    // コマンド自体は信頼するメインのチェックアウトから実行するが、調査対象は指定されたワークツリーである。
    // 無関係の作業ディレクトリから起動し、Git が現在地でなく -C <worktree> を使うことを確かめる。
    // 以前の作業ディレクトリ相対の pathspec の退行も検出できる。
    const base = commitFile('pkg/src/a.ts', 'v1\n', 'base');
    commitFile('pkg/src/a.ts', 'v2\n', 'fix');

    process.chdir(tmpdir());
    const got = makeGitProbe(repo)('pkg/src/a.ts', base);
    expect(got.changed).toBe(true);
    expect(got.touchedByTotal).toBe(1);
  });

  // 【補足】touchedBy の件数は上限 10（実装の TOUCHED_BY_CAP）で切り、実際の総数は touchedByTotal に残す。
  // レポート JSON が肥大化してモデルのコンテキストを圧迫しないための上限。
  it('caps touchedBy at 10 while reporting the real total', () => {
    const base = commitFile('pkg/src/a.ts', 'v0\n', 'base');
    for (let i = 1; i <= 12; i++) {
      commitFile('pkg/src/a.ts', `v${i}\n`, `edit ${i}`);
    }

    const got = makeGitProbe(repo)('pkg/src/a.ts', base);
    expect(got.touchedBy).toHaveLength(10);
    expect(got.touchedByTotal).toBe(12);
  });

  // 【補足】リポジトリに存在しない SHA が起点なら、git がエラーになり 'unknown' に縮退することを確認する。
  it('degrades to unknown for a commit absent from the object store', () => {
    commitFile('pkg/src/a.ts', 'v1\n', 'base');
    const got = makeGitProbe(repo)(
      'pkg/src/a.ts',
      'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    );
    expect(got.changed).toBe('unknown');
    expect(got.touchedByTotal).toBe(0);
  });

  it('degrades to unknown for a non-ancestor (force-pushed-away) commit that still resolves', () => {
    // A change lives on an orphaned branch that is a real commit but not an
    // ancestor of HEAD. `sinceSha..HEAD` would be empty and wrongly read as
    // "unchanged"; the ancestry gate must return unknown instead.
    // 変更は HEAD の祖先ではない独立したブランチの実コミットにある。
    // sinceSha..HEAD だけを調べると空になり、変更なしと誤判定するので、祖先関係の検査で不明と返す。
    commitFile('pkg/src/a.ts', 'v1\n', 'base');
    git('checkout', '-q', '-b', 'orphan');
    const orphan = commitFile('pkg/src/a.ts', 'ORPHAN CHANGE\n', 'orphan edit');
    git('checkout', '-q', '-');
    commitFile('pkg/src/b.ts', 'unrelated\n', 'move head forward');

    const got = makeGitProbe(repo)('pkg/src/a.ts', orphan);
    expect(got.changed).toBe('unknown');
  });

  it('takes the comment path literally, not as pathspec magic', () => {
    const base = commitFile('pkg/src/a.ts', 'v1\n', 'base');
    commitFile('pkg/src/a.ts', 'v2\n', 'fix');
    // A DISCRIMINATING pathspec: `:(glob)pkg/**` under magic matches the
    // changed a.ts → changed:true; taken literally it is a file named
    // `:(glob)pkg/**`, which does not exist → changed:false. Asserting false
    // therefore fails if the literal prefix is ever dropped (magic would
    // return true) — unlike `:(exclude)…`, which reads false either way.
    // 判別力のある pathspec を使う。マジック（pathspec magic）として解釈されると `:(glob)pkg/**` は
    // 変更された a.ts に一致して changed: true になるが、文字どおりに解釈されれば `:(glob)pkg/**` という名前の
    // 存在しないファイルを指し changed: false になる。したがって false を期待すれば、リテラル指定の接頭辞が
    // 失われた場合（マジックで true が返る）にテストが失敗する。`:(exclude)…` ではどちらの解釈でも false に
    // なるため、この検証には使えない。
    // 【補足】実装は `:(top,literal)${path}` の形で git log に渡している。コメントのパスは PR のファイル名に
    // 由来する外部データなので、pathspec の特殊構文として解釈させないことが安全上必要【推測】。
    const magic = makeGitProbe(repo)(':(glob)pkg/**', base);
    expect(magic.changed).toBe(false);
    // Control: the same file under its plain path IS seen as changed, proving
    // the false above is the literal-vs-magic distinction, not a dead probe.
    // 対照として同じファイルを通常のパスで指定すれば変更ありとなる。
    // 上の false が調査処理の故障ではなく、リテラルのパスとパターンの違いによるものと確かめる。
    const plain = makeGitProbe(repo)('pkg/src/a.ts', base);
    expect(plain.changed).toBe(true);
  });

  // 【補足】起点以降のコミットが別ファイル（b.ts）しか触っていなければ、changed: false（確定的な「変更なし」）になる。
  it('reports unchanged for a file the range never touched', () => {
    const base = commitFile('pkg/src/a.ts', 'v1\n', 'base');
    commitFile('pkg/src/b.ts', 'other\n', 'unrelated');

    const got = makeGitProbe(repo)('pkg/src/a.ts', base);
    expect(got.changed).toBe(false);
    expect(got.touchedBy).toEqual([]);
  });
});
