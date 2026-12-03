/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import { scanShellShape } from './shellCommandAnalysis.js';
import {
  ENV_DISABLE_READONLY_SHELL_AUTO_ALLOW,
  checkReadOnlyShellCommand,
} from './shellReadOnlyValidation.js';

// 【補足】このファイルの役割: shellReadOnlyValidation.ts の checkReadOnlyShellCommand() の単体テスト。
// この関数は Bash コマンドが「確実に読み取り専用（ファイルや状態を変更しない）」かを判定し、
// { readonly: true, segments } なら権限ルールが無くても確認ダイアログなしで自動実行できる
// （shellPermissions.ts の checkShellPermission() から呼ばれ、その後 shellPathConstraints.ts で読むパスの範囲も検査される）。
// 判定は「コマンドごとの許可フラグ表（shellReadOnlyCommandConfigs.ts）」に基づくホワイトリスト方式:
//   - 既知のコマンド・既知のフラグだけを許可し、未知のフラグ（--unknown 等）は即 false
//   - 書き込みや外部プログラム実行につながるフラグ（sort -o, sed -i, fd -x, git -c ...）は false
//   - リダイレクト（> file）、コマンド置換、変数展開、バックグラウンド実行 & なども false
// 偽陽性（書き込むのに readonly と判定）はセキュリティ事故に直結するため、許可例と拒否例を対で大量に固定している。
// テスト名の "Phase 0/3/4A..." は機能追加の段階（開発フェーズ）を表す。
// ============================================================================
// Helper
// ============================================================================
// ヘルパー関数

// 【補足】readonly が true（自動許可してよい）/ false（自動許可しない）であることを確認する短縮ヘルパー。
function expectReadOnly(command: string) {
  const result = checkReadOnlyShellCommand(command);
  expect(result.readonly).toBe(true);
}

function expectNotReadOnly(command: string) {
  const result = checkReadOnlyShellCommand(command);
  expect(result.readonly).toBe(false);
}

// ============================================================================
// Tests
// ============================================================================
// テスト本体

describe('checkReadOnlyShellCommand', () => {
  afterEach(() => {
    delete process.env[ENV_DISABLE_READONLY_SHELL_AUTO_ALLOW];
  });
  // 【補足】「ロールバック用の環境変数」テストで設定した値が他のテストに漏れないよう、毎回削除する。

  // 【補足】基本的な読み取り専用コマンド（ファイル表示・情報表示・テキスト処理）は readonly と判定されること。
  describe('basic read-only commands', () => {
    it('allows pwd', () => expectReadOnly('pwd'));
    it('allows whoami', () => expectReadOnly('whoami'));
    it('allows ls', () => expectReadOnly('ls'));
    it('allows ls -la', () => expectReadOnly('ls -la'));
    it('allows ls --color=auto', () => expectReadOnly('ls --color=auto'));
    it('allows ls packages', () => expectReadOnly('ls packages'));
    it('allows cat package.json', () => expectReadOnly('cat package.json'));
    it('allows head -n 20 file', () => expectReadOnly('head -n 20 file'));
    it('allows tail -n 100 file', () => expectReadOnly('tail -n 100 file'));
    it('allows wc -l file', () => expectReadOnly('wc -l file'));
    it('allows stat file', () => expectReadOnly('stat file'));
    it('allows file dist/app', () => expectReadOnly('file dist/app'));
    it('allows which node', () => expectReadOnly('which node'));
    it('allows type npm', () => expectReadOnly('type npm'));
    it('allows uname -a', () => expectReadOnly('uname -a'));
    it('allows id', () => expectReadOnly('id'));
    it('allows df -h', () => expectReadOnly('df -h'));
    it('allows du -sh src', () => expectReadOnly('du -sh src'));
    it('allows free -m', () => expectReadOnly('free -m'));
    it('allows basename /path/to/file', () =>
      expectReadOnly('basename /path/to/file'));
    it('allows dirname /path/to/file', () =>
      expectReadOnly('dirname /path/to/file'));
    it('allows realpath ./file', () => expectReadOnly('realpath ./file'));
    it('allows readlink -f ./file', () => expectReadOnly('readlink -f ./file'));
    it('allows sort file', () => expectReadOnly('sort file'));
    it('allows uniq file', () => expectReadOnly('uniq file'));
    it('allows cut -d: -f1 file', () => expectReadOnly('cut -d: -f1 file'));
  });

  // 【補足】git のうち状態を変えないサブコマンド・オプションの組み合わせ（status, log, diff, show, branch --list 等）。
  // 同じ git branch / git tag でも引数次第で書き込みになるため、サブコマンド単位ではなくフラグ単位で判定している。
  describe('git read-only subcommands', () => {
    it('allows git status', () => expectReadOnly('git status'));
    it('allows git status --short', () => expectReadOnly('git status --short'));
    it('allows git status -s', () => expectReadOnly('git status -s'));
    it('allows git log', () => expectReadOnly('git log'));
    it('allows git log --oneline -5', () =>
      expectReadOnly('git log --oneline -n 5'));
    it('allows git log --oneline -n 5', () =>
      expectReadOnly('git log --oneline -n 5'));
    it('allows git log --pretty=format:"%h %s"', () =>
      expectReadOnly('git log --pretty=format:"%h %s"'));
    it('allows git diff', () => expectReadOnly('git diff'));
    it('allows git diff --stat', () => expectReadOnly('git diff --stat'));
    it('allows git diff HEAD~1', () => expectReadOnly('git diff HEAD~1'));
    it('allows git diff --cached', () => expectReadOnly('git diff --cached'));
    it('allows git show HEAD', () => expectReadOnly('git show HEAD'));
    it('allows git show HEAD:file', () => expectReadOnly('git show HEAD:file'));
    it('allows git blame file', () => expectReadOnly('git blame file'));
    it('allows git branch --list', () => expectReadOnly('git branch --list'));
    it('allows git branch --show-current', () =>
      expectReadOnly('git branch --show-current'));
    it('allows git branch -a', () => expectReadOnly('git branch -a'));
    it('allows git branch -r', () => expectReadOnly('git branch -r'));
    it('allows git tag --list', () => expectReadOnly('git tag --list'));
    it('allows git tag -l', () => expectReadOnly('git tag -l'));
    it('allows git remote -v', () => expectReadOnly('git remote -v'));
    it('allows git ls-files', () => expectReadOnly('git ls-files'));
    it('allows git rev-parse --show-toplevel', () =>
      expectReadOnly('git rev-parse --show-toplevel'));
    it('allows git describe --tags', () =>
      expectReadOnly('git describe --tags'));
    it('allows git shortlog -s -n', () => expectReadOnly('git shortlog -s -n'));
    it('allows git stash list', () => expectReadOnly('git stash list'));
    it('allows git rev-list --count HEAD', () =>
      expectReadOnly('git rev-list --count HEAD'));
    it('allows git for-each-ref --format="%(refname)"', () =>
      expectReadOnly('git for-each-ref --format="%(refname)"'));
    it('allows git cat-file -t HEAD', () =>
      expectReadOnly('git cat-file -t HEAD'));
    it('allows git reflog', () => expectReadOnly('git reflog'));
    it('allows git worktree list', () => expectReadOnly('git worktree list'));
    it('allows git merge-base HEAD main', () =>
      expectReadOnly('git merge-base HEAD main'));
  });

  describe('search commands', () => {
    it('allows grep -n foo file', () => expectReadOnly('grep -n foo file'));
    it('allows grep -R "pattern" src', () =>
      expectReadOnly('grep -R "pattern" src'));
    it('allows grep -r --include="*.ts" pattern src', () =>
      expectReadOnly('grep -r --include="*.ts" pattern src'));
    it('allows rg TODO src', () => expectReadOnly('rg TODO src'));
    it('allows rg --files src', () => expectReadOnly('rg --files src'));
    it('allows rg -n pattern file', () => expectReadOnly('rg -n pattern file'));
    it('allows rg --type ts pattern', () =>
      expectReadOnly('rg --type ts pattern'));
    it('allows find . -name "*.ts"', () =>
      expectReadOnly('find . -name "*.ts"'));
    it('allows find . -name "*.ts" -maxdepth 2', () =>
      expectReadOnly('find . -name "*.ts" -maxdepth 2'));
    it('allows find . -type f -name "*.json"', () =>
      expectReadOnly('find . -type f -name "*.json"'));
  });

  // 【補足】複合コマンドは、すべての構成要素が読み取り専用なら全体も読み取り専用。
  describe('compound commands (&&, ;, |)', () => {
    it('allows ls && git log --oneline -n 1', () =>
      expectReadOnly('ls && git log --oneline -n 1'));
    it('allows cat package.json | wc -l', () =>
      expectReadOnly('cat package.json | wc -l'));
    it('allows git status && git log --oneline -n 3', () =>
      expectReadOnly('git status && git log --oneline -n 3'));
    it('allows grep TODO src | wc -l', () =>
      expectReadOnly('grep TODO src | wc -l'));
    it('allows ls; pwd', () => expectReadOnly('ls; pwd'));
    it('allows the original feedback command', () =>
      expectReadOnly(
        'git log --oneline -5 2>/dev/null; echo "---"; git branch --show-current 2>/dev/null',
      ));
    // 【補足】第 2 引数に事前計算済みのスキャン結果（scanShellShape）を渡した場合。正規化（2>/dev/null の除去等）で
    // コマンドが変わったときは、渡された結果を使い回さず再スキャンして正しく判定することを確認する。
    it('rescans the original feedback command after normalization', () => {
      const command =
        'git log --oneline -5 2>/dev/null; echo "---"; git branch --show-current 2>/dev/null';
      const result = checkReadOnlyShellCommand(
        command,
        scanShellShape(command),
      );
      expect(result.readonly).toBe(true);
    });
  });

  // 【補足】2>&1 は標準エラーを標準出力に合流させるだけでファイルを作らないので安全。
  describe('commands with 2>&1 (safe stderr redirect)', () => {
    it('allows git status 2>&1', () => expectReadOnly('git status 2>&1'));
    it('allows ls -la 2>&1', () => expectReadOnly('ls -la 2>&1'));
  });

  // ========================================================================
  // Commands that must NOT be auto-allowed
  // ========================================================================
  // 自動許可してはならないコマンド
  // 【補足】ここから下は「読み取り専用と誤判定すると危険」なケース。ファイル書き込み、削除、権限変更、
  // 任意コード実行（bash -c, python -c, node -e）、git の状態変更、ネットワーク通信（fetch/pull/push）など。

  describe('output redirection (NOT read-only)', () => {
    it('rejects ls > out.txt', () => expectNotReadOnly('ls > out.txt'));
    it('rejects grep foo file > out.txt', () =>
      expectNotReadOnly('grep foo file > out.txt'));
    it('rejects cat > out.txt', () => expectNotReadOnly('cat > out.txt'));
    it('rejects git diff --output=patch.diff', () =>
      expectNotReadOnly('git diff --output=patch.diff'));
  });

  describe('dangerous commands (NOT read-only)', () => {
    it('rejects rm -rf tmp', () => expectNotReadOnly('rm -rf tmp'));
    it('rejects chmod 777 file', () => expectNotReadOnly('chmod 777 file'));
    it('rejects sudo ls', () => expectNotReadOnly('sudo ls'));
    it('rejects bash -c "ls"', () => expectNotReadOnly('bash -c "ls"'));
    it('rejects python -c "print(1)"', () =>
      expectNotReadOnly('python -c "print(1)"'));
    it('rejects node -e "console.log(1)"', () =>
      expectNotReadOnly('node -e "console.log(1)"'));
  });

  describe('git write commands (NOT read-only)', () => {
    it('rejects git reset --hard', () => expectNotReadOnly('git reset --hard'));
    it('rejects git clean -fd', () => expectNotReadOnly('git clean -fd'));
    it('rejects git checkout main', () =>
      expectNotReadOnly('git checkout main'));
    it('rejects git switch main', () => expectNotReadOnly('git switch main'));
    it('rejects git branch new-branch', () =>
      expectNotReadOnly('git branch new-branch'));
    it('rejects git branch -D old-branch', () =>
      expectNotReadOnly('git branch -D old-branch'));
    it('rejects git tag v1.0.0', () => expectNotReadOnly('git tag v1.0.0'));
    it('rejects git fetch', () => expectNotReadOnly('git fetch'));
    it('rejects git pull', () => expectNotReadOnly('git pull'));
    it('rejects git push', () => expectNotReadOnly('git push'));
    it('rejects git commit -m "msg"', () =>
      expectNotReadOnly('git commit -m "msg"'));
    it('rejects git add .', () => expectNotReadOnly('git add .'));
    it('rejects git merge main', () => expectNotReadOnly('git merge main'));
    it('rejects git rebase main', () => expectNotReadOnly('git rebase main'));
    it('rejects git stash', () => expectNotReadOnly('git stash'));
    it('rejects git stash pop', () => expectNotReadOnly('git stash pop'));
  });

  // 【補足】コマンド名が安全でも、シェルの機能によって副作用や不確定さが入り込むケース:
  // コマンド置換（中で何でも実行できる）、変数展開（値が実行時まで不明）、バックグラウンド実行、
  // printf の %n（変数への書き込み変換）、サブシェル、tail -f（終了しない）、find -delete / -exec など。
  describe('shell features that block auto-allow', () => {
    it('rejects command substitution $(rm -rf tmp)', () =>
      expectNotReadOnly('echo $(rm -rf tmp)'));
    it('rejects backtick substitution', () => expectNotReadOnly('echo `date`'));
    it('rejects quoted variable expansion in echo', () =>
      expectNotReadOnly('echo "$HOME"'));
    it('rejects echo output redirection', () =>
      expectNotReadOnly('echo ok > output.txt'));
    it('rejects background echo', () => expectNotReadOnly('echo ok &'));
    it('rejects printf variable-write conversions', () =>
      expectNotReadOnly("printf '%n' 42"));
    it('rejects subshell (cd a && ls)', () =>
      expectNotReadOnly('(cd a && ls)'));
    it('rejects tail -f (follow mode)', () =>
      expectNotReadOnly('tail -f app.log'));
    it('rejects find -delete', () => expectNotReadOnly('find . -delete'));
    it('rejects find -exec', () => expectNotReadOnly('find . -exec rm {} \\;'));
  });

  // 【補足】xargs は任意のコマンドを起動し、tee はファイルに書き込むので自動許可しない。
  describe('xargs and tee (NOT auto-allowed)', () => {
    it('rejects cat files | xargs rm', () =>
      expectNotReadOnly('cat files | xargs rm'));
    it('rejects ls | tee out.txt', () => expectNotReadOnly('ls | tee out.txt'));
  });

  // 【補足】$HOME のような変数展開は実行時まで実際のパスが分からず、パス範囲の検査ができないので自動許可しない。
  describe('variable expansion (NOT auto-allowed)', () => {
    it('rejects commands with $VAR', () => expectNotReadOnly('cat $HOME/file'));
    it('rejects commands with ${VAR}', () =>
      expectNotReadOnly('cat ${HOME}/file'));
  });

  // 【補足】環境変数 ENV_DISABLE_READONLY_SHELL_AUTO_ALLOW（ブランド名付きの名前）を '1' にすると
  // 読み取り専用コマンドの自動許可機能そのものを無効にできる（不具合時の緊急停止スイッチ）。'1' 以外の値では無効にならない。
  describe('rollback environment variable', () => {
    it('disables readonly auto-allow when env var is set', () => {
      process.env[ENV_DISABLE_READONLY_SHELL_AUTO_ALLOW] = '1';
      const result = checkReadOnlyShellCommand('ls -la');
      expect(result.readonly).toBe(false);
      expect(result.reason).toContain('disabled by env var');
    });

    it('does not disable when env var is not "1"', () => {
      process.env[ENV_DISABLE_READONLY_SHELL_AUTO_ALLOW] = '0';
      const result = checkReadOnlyShellCommand('ls -la');
      expect(result.readonly).toBe(true);
    });
  });

  // 【補足】一見読み取り専用でも任意コード実行につながる git の使い方を拒否する:
  //   - `git -c core.fsmonitor=...` / --config-env: 設定経由で外部プログラムを起動できる
  //   - --exec-path: git が使うサブコマンド実行ファイルの場所を差し替えられる
  //   - cat-file --textconv/--filters、tag --verify: 設定されたフィルタや GPG 等の外部プログラムを実行しうる
  //   - reflog expire/delete: 履歴を書き換える
  describe('git security checks', () => {
    it('rejects git with -c flag', () =>
      expectNotReadOnly('git -c core.fsmonitor=evil status'));
    it('rejects git with --exec-path', () =>
      expectNotReadOnly('git --exec-path=/evil status'));
    it('rejects git with --config-env', () =>
      expectNotReadOnly('git --config-env=core.fsmonitor=EVIL status'));
    it('rejects git reflog expire', () =>
      expectNotReadOnly('git reflog expire'));
    it('rejects git reflog delete', () =>
      expectNotReadOnly('git reflog delete'));
    it('rejects git cat-file modes that may execute configured filters', () => {
      expectNotReadOnly('git cat-file --textconv HEAD:file.txt');
      expectNotReadOnly('git cat-file --filters HEAD:file.txt');
    });
    it('rejects git tag verification that may execute configured programs', () =>
      expectNotReadOnly('git tag --verify v1.0.0'));
  });

  // 【補足】回帰テスト: `-5` のような「件数の省略記法」を未知のフラグとして拒否しないこと。
  describe('Phase 0 regression: git numeric shorthand', () => {
    it('allows git log --oneline -5 (numeric shorthand)', () =>
      expectReadOnly('git log --oneline -5'));
    it('allows git log -3', () => expectReadOnly('git log -3'));
    it('allows git log --graph -10', () =>
      expectReadOnly('git log --graph -10'));
    it('allows git rev-list -1 HEAD', () =>
      expectReadOnly('git rev-list -1 HEAD'));
  });

  // 【補足】回帰テスト: sort は読み取り専用だが -o / --output はファイルに書き込むので拒否する。
  describe('Phase 0 regression: sort -o writes to file', () => {
    it('allows sort file (basic read)', () => expectReadOnly('sort file'));
    it('allows sort -r file', () => expectReadOnly('sort -r file'));
    it('allows sort -n -u file', () => expectReadOnly('sort -n -u file'));
    it('allows sort -k2,2 file', () => expectReadOnly('sort -k2,2 file'));
    it('rejects sort -o out.txt input.txt', () =>
      expectNotReadOnly('sort -o out.txt input.txt'));
    it('rejects sort --output=out.txt input.txt', () =>
      expectNotReadOnly('sort --output=out.txt input.txt'));
  });

  // 【補足】回帰テスト: uniq は 2 つ目の位置引数を「出力ファイル」として扱う（上書きされる）ので、その形は拒否する。
  describe('Phase 0 regression: uniq output file', () => {
    it('allows uniq file (single input)', () => expectReadOnly('uniq file'));
    it('allows uniq -c file', () => expectReadOnly('uniq -c file'));
    it('rejects uniq input.txt out.txt (output file)', () =>
      expectNotReadOnly('uniq input.txt out.txt'));
  });

  // 【補足】回帰テスト: tail -f / -F / --follow は終了しないので、エージェントの処理が止まらないよう自動許可しない。
  describe('Phase 0 regression: tail follow modes', () => {
    it('allows tail -n 20 file', () => expectReadOnly('tail -n 20 file'));
    it('allows tail file', () => expectReadOnly('tail file'));
    it('rejects tail -f app.log', () => expectNotReadOnly('tail -f app.log'));
    it('rejects tail -F app.log', () => expectNotReadOnly('tail -F app.log'));
    it('rejects tail --follow app.log', () =>
      expectNotReadOnly('tail --follow app.log'));
  });

  describe('edge cases', () => {
    it('rejects empty command', () => expectNotReadOnly(''));
    it('rejects whitespace-only command', () => expectNotReadOnly('   '));
    it('handles commands with quoted args', () =>
      expectReadOnly('grep "hello world" file'));
    it('handles git log with positional refs', () =>
      expectReadOnly('git log main..feature'));
    it('handles git diff between refs', () =>
      expectReadOnly('git diff main...HEAD'));
  });

  // 【補足】git config は読み取り（--get, --list, キー名だけの参照）と書き込み（値の指定, --add, --unset, --edit）が
  // 同じコマンドで表現されるため、引数の形で区別する。
  describe('Phase 3: git config read operations', () => {
    it('allows git config --get user.name', () =>
      expectReadOnly('git config --get user.name'));
    it('allows git config --get-all user.email', () =>
      expectReadOnly('git config --get-all user.email'));
    it('allows git config --get-regexp "^user"', () =>
      expectReadOnly('git config --get-regexp "^user"'));
    it('allows git config --list', () => expectReadOnly('git config --list'));
    it('allows git config -l', () => expectReadOnly('git config -l'));
    it('allows git config --list --show-origin', () =>
      expectReadOnly('git config --list --show-origin'));
    it('allows git config --list --show-scope', () =>
      expectReadOnly('git config --list --show-scope'));
    it('allows git config --global --list', () =>
      expectReadOnly('git config --global --list'));
    it('allows git config user.name (bare key lookup)', () =>
      expectReadOnly('git config user.name'));
    it('rejects git config user.name "John" (set operation)', () =>
      expectNotReadOnly('git config user.name "John"'));
    it('rejects git config --add user.name "John"', () =>
      expectNotReadOnly('git config --add user.name "John"'));
    it('rejects git config --unset user.name', () =>
      expectNotReadOnly('git config --unset user.name'));
    it('rejects git config --unset-all user.name', () =>
      expectNotReadOnly('git config --unset-all user.name'));
    it('rejects git config --rename-section old new', () =>
      expectNotReadOnly('git config --rename-section old new'));
    it('rejects git config --remove-section section', () =>
      expectNotReadOnly('git config --remove-section section'));
    it('rejects git config --edit', () =>
      expectNotReadOnly('git config --edit'));
    it('rejects git config -e', () => expectNotReadOnly('git config -e'));
  });

  describe('Phase 3: git grep', () => {
    it('allows git grep pattern', () => expectReadOnly('git grep pattern'));
    it('allows git grep -n pattern', () =>
      expectReadOnly('git grep -n pattern'));
    it('allows git grep -i "todo"', () => expectReadOnly('git grep -i "todo"'));
    it('allows git grep --count pattern', () =>
      expectReadOnly('git grep --count pattern'));
    it('allows git grep -e pattern -e other', () =>
      expectReadOnly('git grep -e pattern -e other'));
    it('allows git grep -C 3 pattern', () =>
      expectReadOnly('git grep -C 3 pattern'));
    it('allows git grep --heading -n pattern', () =>
      expectReadOnly('git grep --heading -n pattern'));
    it('allows git grep -l pattern', () =>
      expectReadOnly('git grep -l pattern'));
    it('allows git grep --recurse-submodules pattern', () =>
      expectReadOnly('git grep --recurse-submodules pattern'));
  });

  // 【補足】git remote show はリモートへ問い合わせる。登録済みのリモート名なら許可するが、パスのような引数は拒否する。
  describe('Phase 3: git remote show', () => {
    it('allows git remote show origin', () =>
      expectReadOnly('git remote show origin'));
    it('allows git remote show upstream', () =>
      expectReadOnly('git remote show upstream'));
    it('allows git remote show -n origin', () =>
      expectReadOnly('git remote show -n origin'));
    it('rejects git remote show with path-like arg', () =>
      expectNotReadOnly('git remote show /etc/evil'));
  });

  // 【補足】git branch は一覧表示系フラグのみ許可。削除（-d/-D）・改名（-m/-M）・複製（-c）・ブランチ名だけの指定（作成）は拒否。
  // "callback" は、フラグ表だけでは判定しきれないコマンドに用意された個別の判定関数を指す。
  describe('Phase 3: enhanced git branch callback', () => {
    it('allows git branch --list', () => expectReadOnly('git branch --list'));
    it('allows git branch -a', () => expectReadOnly('git branch -a'));
    it('allows git branch -r', () => expectReadOnly('git branch -r'));
    it('allows git branch -vv', () => expectReadOnly('git branch -vv'));
    it('allows git branch --merged main', () =>
      expectReadOnly('git branch --merged main'));
    it('allows git branch --no-merged main', () =>
      expectReadOnly('git branch --no-merged main'));
    it('allows git branch --contains HEAD', () =>
      expectReadOnly('git branch --contains HEAD'));
    it('rejects git branch -d feature', () =>
      expectNotReadOnly('git branch -d feature'));
    it('rejects git branch -D feature', () =>
      expectNotReadOnly('git branch -D feature'));
    it('rejects git branch -m old new', () =>
      expectNotReadOnly('git branch -m old new'));
    it('rejects git branch -M old new', () =>
      expectNotReadOnly('git branch -M old new'));
    it('rejects git branch -c old new', () =>
      expectNotReadOnly('git branch -c old new'));
    it('rejects git branch new-branch', () =>
      expectNotReadOnly('git branch new-branch'));
  });

  // 【補足】git tag も一覧表示（--list / -l）のみ許可し、作成・削除・署名・強制上書きは拒否する。
  describe('Phase 3: enhanced git tag callback', () => {
    it('allows git tag --list', () => expectReadOnly('git tag --list'));
    it('allows git tag -l', () => expectReadOnly('git tag -l'));
    it('allows git tag -l "v1.*"', () => expectReadOnly('git tag -l "v1.*"'));
    it('allows git tag --list --sort=-creatordate', () =>
      expectReadOnly('git tag --list --sort=-creatordate'));
    it('rejects git tag v1.0.0', () => expectNotReadOnly('git tag v1.0.0'));
    it('rejects git tag -d v1.0.0', () =>
      expectNotReadOnly('git tag -d v1.0.0'));
    it('rejects git tag -a v1.0.0', () =>
      expectNotReadOnly('git tag -a v1.0.0'));
    it('rejects git tag -s v1.0.0', () =>
      expectNotReadOnly('git tag -s v1.0.0'));
    it('rejects git tag -f v1.0.0', () =>
      expectNotReadOnly('git tag -f v1.0.0'));
  });

  describe('Phase 3: git reflog safety', () => {
    it('allows git reflog', () => expectReadOnly('git reflog'));
    it('allows git reflog show', () => expectReadOnly('git reflog show'));
    it('allows git reflog show HEAD', () =>
      expectReadOnly('git reflog show HEAD'));
    it('rejects git reflog expire', () =>
      expectNotReadOnly('git reflog expire'));
    it('rejects git reflog delete', () =>
      expectNotReadOnly('git reflog delete'));
  });

  // 【補足】git diff は --output（ファイルへの書き出し）だけを除外する。-S / -G の検索や --no-index は読み取りなので許可。
  describe('Phase 3: git diff --output excluded', () => {
    it('rejects git diff --output=patch.diff', () =>
      expectNotReadOnly('git diff --output=patch.diff'));
    it('allows git diff -S "pattern"', () =>
      expectReadOnly('git diff -S "pattern"'));
    it('allows git diff -G "regex"', () =>
      expectReadOnly('git diff -G "regex"'));
    it('allows git diff --no-index file1 file2', () =>
      expectReadOnly('git diff --no-index file1 file2'));
  });

  // ==========================================================================
  // Phase 3 收尾: git ls-remote
  // Phase 3 の仕上げ: git ls-remote
  // 【補足】ls-remote は登録済みリモート（origin 等）への問い合わせのみ許可する。URL・user@host・絶対パス・../ を
  // 直接指定すると任意の外部ホストやローカルの別リポジトリにアクセスできてしまうので拒否する。
  // --upload-pack=sh はリモート側で実行するプログラムを指定するオプションで、任意コマンド実行につながる。
  // ==========================================================================
  describe('Phase 3: git ls-remote', () => {
    it('allows git ls-remote', () => expectReadOnly('git ls-remote'));
    it('allows git ls-remote origin', () =>
      expectReadOnly('git ls-remote origin'));
    it('allows git ls-remote --heads origin', () =>
      expectReadOnly('git ls-remote --heads origin'));
    it('allows git ls-remote --tags origin', () =>
      expectReadOnly('git ls-remote --tags origin'));
    it('allows git ls-remote --refs origin', () =>
      expectReadOnly('git ls-remote --refs origin'));
    it('allows git ls-remote --symref origin', () =>
      expectReadOnly('git ls-remote --symref origin'));
    it('allows git ls-remote -q origin', () =>
      expectReadOnly('git ls-remote -q origin'));
    it('allows git ls-remote --sort=version:refname origin', () =>
      expectReadOnly('git ls-remote --sort=version:refname origin'));
    it('allows git ls-remote --sort version:refname origin', () =>
      expectReadOnly('git ls-remote --sort version:refname origin'));
    it('allows git ls-remote --get-url origin', () =>
      expectReadOnly('git ls-remote --get-url origin'));

    it('rejects git ls-remote with HTTPS URL', () =>
      expectNotReadOnly('git ls-remote https://github.com/a/b.git'));
    it('rejects git ls-remote with SSH URL', () =>
      expectNotReadOnly('git ls-remote ssh://github.com/a/b.git'));
    it('rejects git ls-remote with git@ URL', () =>
      expectNotReadOnly('git ls-remote git@github.com:a/b.git'));
    it('rejects git ls-remote with user@host:repo', () =>
      expectNotReadOnly('git ls-remote user@host:repo'));
    it('rejects git ls-remote with absolute path', () =>
      expectNotReadOnly('git ls-remote /etc/repo'));
    it('rejects git ls-remote with path traversal', () =>
      expectNotReadOnly('git ls-remote ../other-repo'));
    it('rejects git ls-remote --sort with HTTPS URL', () =>
      expectNotReadOnly(
        'git ls-remote --sort version:refname https://github.com/a/b.git',
      ));
    it('rejects git ls-remote --upload-pack=sh origin', () =>
      expectNotReadOnly('git ls-remote --upload-pack=sh origin'));
  });

  // ==========================================================================
  // Phase 4B: checksum commands
  // Phase 4B: チェックサムコマンド
  // 【補足】--check / -c は、チェックサムファイルに書かれたパスを読む。読む対象がファイル内容次第（data-dependent）で
  // 事前にパス範囲を検査できないため拒否する。
  // ==========================================================================
  describe('Phase 4B: checksum commands', () => {
    it('allows sha256sum package.json', () =>
      expectReadOnly('sha256sum package.json'));
    it('allows sha1sum README.md', () => expectReadOnly('sha1sum README.md'));
    it('allows md5sum file.txt', () => expectReadOnly('md5sum file.txt'));
    it('allows sha256sum -b package.json', () =>
      expectReadOnly('sha256sum -b package.json'));
    it('allows md5sum --binary file.txt', () =>
      expectReadOnly('md5sum --binary file.txt'));
    it('allows sha256sum (no args, reads stdin)', () =>
      expectReadOnly('sha256sum'));

    it('rejects sha256sum --check because referenced paths are data-dependent', () =>
      expectNotReadOnly('sha256sum --check sums.txt'));
    it('rejects sha256sum -c because referenced paths are data-dependent', () =>
      expectNotReadOnly('sha256sum -c sums.txt'));
    it('rejects sha256sum --unknown file.txt', () =>
      expectNotReadOnly('sha256sum --unknown file.txt'));
  });

  // ==========================================================================
  // Phase 4B: tree command
  // Phase 4B: tree コマンド
  // 【補足】-o / --output はファイル書き込み、--fromfile はファイルからパス一覧を読むので拒否する。
  // ==========================================================================
  describe('Phase 4B: tree command', () => {
    it('allows tree', () => expectReadOnly('tree'));
    it('allows tree .', () => expectReadOnly('tree .'));
    it('allows tree packages/core', () => expectReadOnly('tree packages/core'));
    it('allows tree -L 2 packages', () => expectReadOnly('tree -L 2 packages'));
    it('allows tree -a -d', () => expectReadOnly('tree -a -d'));
    it('allows tree -J', () => expectReadOnly('tree -J'));
    it('allows tree --dirsfirst --noreport', () =>
      expectReadOnly('tree --dirsfirst --noreport'));
    it('allows tree -I node_modules', () =>
      expectReadOnly('tree -I node_modules'));
    it('allows tree -P "*.ts"', () => expectReadOnly('tree -P "*.ts"'));

    it('rejects tree -o out.txt', () => expectNotReadOnly('tree -o out.txt'));
    it('rejects tree --output=out.txt', () =>
      expectNotReadOnly('tree --output=out.txt'));
    it('rejects tree --fromfile', () => expectNotReadOnly('tree --fromfile'));
    it('rejects tree --unknown', () => expectNotReadOnly('tree --unknown'));
  });

  // ==========================================================================
  // Phase 4B: ps/pgrep and system viewing commands
  // Phase 4B: ps/pgrep とシステム情報表示コマンド
  // 【補足】`ps auxe` のように BSD 形式の引数に e が入ると、他プロセスの環境変数（API キー等の秘密情報を含みうる）が
  // 表示されるので拒否する。date -s / hostname <名前> はシステム設定を変更するので拒否する。
  // ==========================================================================
  describe('Phase 4B: ps/pgrep', () => {
    it('allows ps', () => expectReadOnly('ps'));
    it('allows ps -ef', () => expectReadOnly('ps -ef'));
    it('allows ps -u root', () => expectReadOnly('ps -u root'));
    it('allows ps --format pid,comm', () =>
      expectReadOnly('ps --format pid,comm'));
    it('allows ps -H', () => expectReadOnly('ps -H'));
    it('allows pgrep node', () => expectReadOnly('pgrep node'));
    it('allows pgrep -fl node', () => expectReadOnly('pgrep -fl node'));
    it('allows pgrep -u root', () => expectReadOnly('pgrep -u root'));

    it('rejects ps with e in positional (env leak)', () =>
      expectNotReadOnly('ps auxe'));
    it('rejects ps axe (env leak)', () => expectNotReadOnly('ps axe'));
  });

  // 【補足】date / hostname / uptime / df / free / tput / man / info / help / groups / arch / locale / tty などの
  // 情報表示コマンド。それぞれ「表示だけ」の形は許可し、設定変更・ページャー起動（man ls 等）・任意ファイル読み込み・
  // ファイル出力・繰り返し実行・未知のフラグを拒否する。
  // 例: `man -P sh ls` はページャーとして sh を起動できる、`info -f /etc/passwd` は任意ファイルを読む。
  // 【補足】'--where=ls' が拒否されるのは、--where は値を取らないフラグ（フラグ表で 'none'）なのに = で値が付いているため。
  describe('Phase 4B: system viewing commands', () => {
    it('allows date', () => expectReadOnly('date'));
    it('allows date -u', () => expectReadOnly('date -u'));
    it('allows date --iso-8601=seconds', () =>
      expectReadOnly('date --iso-8601=seconds'));
    it('rejects date --set', () => expectNotReadOnly('date --set=now'));
    it('rejects date -s', () => expectNotReadOnly('date -s tomorrow'));

    it('allows hostname', () => expectReadOnly('hostname'));
    it('allows hostname -f', () => expectReadOnly('hostname -f'));
    it('allows hostname --ip-address', () =>
      expectReadOnly('hostname --ip-address'));
    it('rejects hostname with positional (sets hostname)', () =>
      expectNotReadOnly('hostname newname'));

    it('allows uptime', () => expectReadOnly('uptime'));
    it('allows uptime -p', () => expectReadOnly('uptime -p'));
    it('allows uptime --since', () => expectReadOnly('uptime --since'));

    it('allows df structured low-risk flags', () => {
      expectReadOnly('df');
      expectReadOnly('df -h');
      expectReadOnly('df --human-readable');
      expectReadOnly('df -Th');
      expectReadOnly('df --block-size=1M');
    });
    it('rejects df positional paths and unsafe flags', () => {
      expectNotReadOnly('df /etc');
      expectNotReadOnly('df --output=source');
      expectNotReadOnly('df --sync');
      expectNotReadOnly('df --unknown');
    });

    it('allows free structured low-risk flags', () => {
      expectReadOnly('free');
      expectReadOnly('free -h');
      expectReadOnly('free --mega');
      expectReadOnly('free -mt');
    });
    it('rejects free repeated-output and unknown flags', () => {
      expectNotReadOnly('free -s 1');
      expectNotReadOnly('free --seconds 1');
      expectNotReadOnly('free --unknown');
    });

    it('allows tput safe capabilities', () => {
      expectReadOnly('tput cols');
      expectReadOnly('tput lines');
      expectReadOnly('tput colors');
      expectReadOnly('tput sgr0');
    });
    it('rejects tput terminal reset and stdin batch modes', () => {
      expectNotReadOnly('tput init');
      expectNotReadOnly('tput reset');
      expectNotReadOnly('tput -S');
      expectNotReadOnly('tput -T xterm init');
    });

    it('allows man path lookup only', () => {
      expectReadOnly('man -w ls');
      expectReadOnly('man --where ls');
      expectReadOnly('man -w 1 ls');
    });
    it('rejects man render, pager, local-file, and inline flag forms', () => {
      expectNotReadOnly('man ls');
      expectNotReadOnly('man -P sh ls');
      expectNotReadOnly('man -l /etc/passwd');
      expectNotReadOnly('man --where=ls');
    });

    it('allows info metadata-only queries', () => {
      expectReadOnly('info --where coreutils');
      expectReadOnly('info -w ls');
      expectReadOnly('info --version');
    });
    it('rejects info reader, arbitrary file, and output forms', () => {
      expectNotReadOnly('info ls');
      expectNotReadOnly('info -f /etc/passwd');
      expectNotReadOnly('info --output out.txt');
      expectNotReadOnly('info --where=coreutils');
    });

    it('allows help builtin queries', () => {
      expectReadOnly('help');
      expectReadOnly('help cd');
      expectReadOnly('help -d cd');
      expectReadOnly('help -m test');
      expectReadOnly('help -s printf');
    });
    it('rejects help unknown flags and unsafe topics', () => {
      expectNotReadOnly('help --unknown');
      expectNotReadOnly('help ../../x');
      expectNotReadOnly('help a b');
    });

    it('allows P2 small system query commands', () => {
      expectReadOnly('groups');
      expectReadOnly('groups alice');
      expectReadOnly('groups alice bob-dev');
      expectReadOnly('arch');
      expectReadOnly('locale');
      expectReadOnly('locale -a');
      expectReadOnly('locale -ck LC_TIME');
      expectReadOnly('locale LANG');
      expectReadOnly('locale charmap');
      expectReadOnly('tty');
      expectReadOnly('tty -s');
    });
    it('rejects unsafe P2 small system query edges', () => {
      expectNotReadOnly('groups ../../root');
      expectNotReadOnly('groups --unknown');
      expectNotReadOnly('arch -x86_64 uname');
      expectNotReadOnly('arch arm64');
      expectNotReadOnly('locale /etc/passwd');
      expectNotReadOnly('locale foo');
      expectNotReadOnly('locale charmap /etc/passwd');
      expectNotReadOnly('locale --unknown');
      expectNotReadOnly('tty /dev/ttys001');
      expectNotReadOnly('tty --unknown');
    });
  });

  // ==========================================================================
  // Phase 4A: migrated commands (formerly regex, now flag-parsed)
  // Phase 4A: 移行済みコマンド（以前は正規表現で判定、現在はフラグ解析で判定）
  // ==========================================================================
  describe('Phase 4A: migrated commands', () => {
    it('allows ls -la', () => expectReadOnly('ls -la'));
    it('allows ls --color=auto', () => expectReadOnly('ls --color=auto'));
    it('allows cat -n file.txt', () => expectReadOnly('cat -n file.txt'));
    it('allows head -n 20 file.txt', () =>
      expectReadOnly('head -n 20 file.txt'));
    it('allows wc -l file.txt', () => expectReadOnly('wc -l file.txt'));
    it('allows stat file.txt', () => expectReadOnly('stat file.txt'));
    it('allows file document.pdf', () => expectReadOnly('file document.pdf'));
    it('allows du -sh src', () => expectReadOnly('du -sh src'));
    it('allows cut -d: -f1 file.txt', () =>
      expectReadOnly('cut -d: -f1 file.txt'));
    it('allows diff -u a.txt b.txt', () =>
      expectReadOnly('diff -u a.txt b.txt'));
    it('allows realpath ./file', () => expectReadOnly('realpath ./file'));
    it('allows readlink -f link', () => expectReadOnly('readlink -f link'));

    it('rejects ls with unknown flag', () =>
      expectNotReadOnly('ls --exec foo'));
    it('rejects diff with unknown flag', () =>
      expectNotReadOnly('diff --exec a b'));
  });

  // ==========================================================================
  // Phase 4C: fd / fdfind
  // Phase 4C: fd / fdfind（高速なファイル検索ツール。Debian 系では fdfind という名前）
  // 【補足】-x / -X（--exec / --exec-batch）は見つけたファイルごとに任意コマンドを実行するので拒否。
  // -l（--list-details）も許可フラグ表に無いため拒否される（【推測】詳細表示のために内部で ls を起動するため）。
  // ==========================================================================
  describe('Phase 4C: fd / fdfind', () => {
    // Basic usage
    // 基本的な使い方
    it('allows fd with pattern', () => expectReadOnly('fd TODO'));
    it('allows fd with extension filter', () => expectReadOnly('fd -e ts'));
    it('allows fd with type filter', () => expectReadOnly('fd --type f'));
    it('allows fd with hidden files', () =>
      expectReadOnly('fd --hidden pattern'));
    it('allows fd with pattern and path', () =>
      expectReadOnly('fd pattern src'));
    it('allows fd with depth limit', () =>
      expectReadOnly('fd --max-depth 3 pattern'));
    it('allows fd with glob mode', () =>
      expectReadOnly('fd -g "*.ts" packages'));
    it('allows fd with case insensitive', () =>
      expectReadOnly('fd -i pattern'));
    it('allows fd with size filter', () => expectReadOnly('fd --size +1m'));
    it('allows fd with exclude', () =>
      expectReadOnly('fd -E node_modules pattern'));
    it('allows fd with multiple flags', () =>
      expectReadOnly('fd -H -I --type f -e ts pattern src'));
    it('allows fd with search-path flag', () =>
      expectReadOnly('fd --search-path src pattern'));
    it('allows fd with color=never', () =>
      expectReadOnly('fd --color never pattern'));
    it('allows fd with threads', () => expectReadOnly('fd -j 4 pattern'));

    // fdfind alias
    // fdfind という別名
    it('allows fdfind with pattern', () => expectReadOnly('fdfind TODO'));
    it('allows fdfind -e ts', () => expectReadOnly('fdfind -e ts'));
    it('allows fdfind with path', () => expectReadOnly('fdfind pattern src'));

    // Dangerous: exec
    // 危険: コマンド実行
    it('rejects fd -x (exec)', () => expectNotReadOnly('fd -x rm pattern'));
    it('rejects fd --exec', () => expectNotReadOnly('fd --exec rm pattern'));
    it('rejects fd -X (exec-batch)', () =>
      expectNotReadOnly('fd -X rm pattern'));
    it('rejects fd --exec-batch', () =>
      expectNotReadOnly('fd --exec-batch rm pattern'));
    it('rejects fdfind --exec', () =>
      expectNotReadOnly('fdfind --exec rm pattern'));
    it('rejects fd --list-details', () =>
      expectNotReadOnly('fd --list-details pattern'));
    it('rejects fd -l', () => expectNotReadOnly('fd -l pattern'));

    // Unknown flags rejected
    // 未知のフラグは拒否する
    it('rejects fd with unknown flag', () =>
      expectNotReadOnly('fd --unknown-flag pattern'));
  });

  // ==========================================================================
  // Phase 4D: sed read-only subset
  // Phase 4D: sed の読み取り専用サブセット
  // 【補足】sed は標準出力に結果を出すだけなら読み取り専用だが、次の機能は副作用がある:
  //   - -i / --in-place: 元ファイルを書き換える
  //   - スクリプトの w/W コマンド・s///w フラグ: ファイルに書き込む
  //   - e コマンド・s///e フラグ: シェルコマンドを実行する
  //   - r/R コマンド: 任意のファイルを読み込む（パス範囲の検査をすり抜ける）
  // スクリプト文字列を解析して、アドレス（1, 1,3, /foo/）付きや空白なしの形でもこれらを検出する。
  // ==========================================================================
  describe('Phase 4D: sed read-only subset', () => {
    // Safe sed usages
    // 安全な sed の使い方
    it('allows sed with print command', () =>
      expectReadOnly("sed -n '1,20p' file.txt"));
    it('allows sed with substitution', () =>
      expectReadOnly("sed 's/foo/bar/g' file.txt"));
    it('allows sed with extended regex', () =>
      expectReadOnly("sed -E 's/foo/bar/' file.txt"));
    it('allows sed with -r flag', () =>
      expectReadOnly("sed -r 's/foo/bar/' file.txt"));
    it('allows sed with -e expression', () =>
      expectReadOnly("sed -e 's/foo/bar/' -e 's/baz/qux/' file.txt"));
    it('allows sed with -f script file', () =>
      expectReadOnly('sed -f script.sed file.txt'));
    it('allows sed with delete command', () =>
      expectReadOnly("sed '/pattern/d' file.txt"));
    it('allows sed with print specific lines', () =>
      expectReadOnly("sed -n '5,10p' file.txt"));
    it('allows sed with multiple files', () =>
      expectReadOnly("sed 's/foo/bar/' a.txt b.txt"));
    it('allows sed with no files (stdin)', () =>
      expectReadOnly("sed 's/foo/bar/'"));
    it('allows sed -n with address', () =>
      expectReadOnly("sed -n '/start/,/end/p' file.txt"));

    // Dangerous: in-place editing
    // 危険: ファイルのその場編集
    it('rejects sed -i', () =>
      expectNotReadOnly("sed -i 's/foo/bar/' file.txt"));
    it('rejects sed --in-place', () =>
      expectNotReadOnly("sed --in-place 's/foo/bar/' file.txt"));
    it('rejects sed -i with backup suffix', () =>
      expectNotReadOnly("sed -i.bak 's/foo/bar/' file.txt"));
    it('rejects sed --in-place=.bak', () =>
      expectNotReadOnly("sed --in-place=.bak 's/foo/bar/' file.txt"));

    // Dangerous: sed script commands
    // 危険: sed スクリプトのコマンド
    it('rejects sed w command (write to file)', () =>
      expectNotReadOnly("sed 'w out.txt' file.txt"));
    it('rejects sed w command without whitespace before file', () =>
      expectNotReadOnly("sed '1w/tmp/out.txt' file.txt"));
    it('rejects sed e command (execute)', () =>
      expectNotReadOnly("sed 'e' file.txt"));
    it('rejects sed e with command', () =>
      expectNotReadOnly("sed 'e ls' file.txt"));
    it('rejects sed r command (read file)', () =>
      expectNotReadOnly("sed 'r /etc/passwd' file.txt"));
    it('rejects sed r command without whitespace before file', () =>
      expectNotReadOnly("sed '1r/etc/passwd' file.txt"));
    it('rejects sed R command (read line from file)', () =>
      expectNotReadOnly("sed 'R /etc/passwd' file.txt"));
    it('rejects sed W command (write first line)', () =>
      expectNotReadOnly("sed 'W out.txt' file.txt"));
    it('rejects sed substitution w flag without whitespace before file', () =>
      expectNotReadOnly("sed 's/a/b/w/tmp/out.txt' file.txt"));
    it('rejects sed substitution e flag', () =>
      expectNotReadOnly("sed 's/a/echo pwn/e' file.txt"));
    // Address-prefixed substitution with dangerous flags
    // アドレス付きの置換で危険なフラグを使う形
    it('rejects sed with address + s///w', () =>
      expectNotReadOnly("sed '1s/a/b/w/tmp/out.txt' file.txt"));
    it('rejects sed with range address + s///w', () =>
      expectNotReadOnly("sed '1,3s/a/b/w/tmp/out.txt' file.txt"));
    it('rejects sed with regex address + s///w', () =>
      expectNotReadOnly("sed '/foo/s/a/b/w/tmp/out.txt' file.txt"));
    it('rejects sed with address + s///e', () =>
      expectNotReadOnly("sed '1s/a/echo pwn/e' file.txt"));

    // Unknown flags rejected
    // 未知のフラグは拒否する
    it('rejects sed with unknown flag', () =>
      expectNotReadOnly('sed --unknown-flag file.txt'));
  });

  // ==========================================================================
  // Phase 4E: jq read-only subset
  // Phase 4E: jq（JSON 処理ツール）の読み取り専用サブセット
  // 【補足】-f / --rawfile / --slurpfile / -L は任意のファイルを読むため、--run-tests はテスト実行のため拒否する。
  // env / $ENV は環境変数（秘密情報を含みうる）を読み出すため拒否。フィルタ中の $name はシェル展開と区別しにくいので拒否。
  // ==========================================================================
  describe('Phase 4E: jq read-only subset', () => {
    // Safe jq usages
    // 安全な jq の使い方
    it('allows jq . file', () => expectReadOnly('jq . package.json'));
    it('allows jq with filter', () =>
      expectReadOnly("jq '.scripts' package.json"));
    it('allows jq -r', () => expectReadOnly("jq -r '.name' package.json"));
    it('allows jq -c', () => expectReadOnly("jq -c '.[]' data.json"));
    it('allows jq --slurp', () => expectReadOnly("jq -s '.' a.json b.json"));
    it('allows jq --raw-input', () => expectReadOnly("jq -R '.' file.txt"));
    it('allows jq --null-input', () => expectReadOnly("jq -n '{}'"));
    it('allows jq --sort-keys', () => expectReadOnly('jq -S . package.json'));
    it('allows jq --tab', () => expectReadOnly('jq --tab . package.json'));
    it('allows jq --indent', () =>
      expectReadOnly('jq --indent 4 . package.json'));
    it('allows jq --arg', () =>
      expectReadOnly("jq --arg name foo '.key' data.json"));
    it('rejects jq filter with $name (shell expansion risk)', () =>
      expectNotReadOnly("jq --arg name foo '.[$name]' data.json"));
    it('allows jq with compact and exit-status', () =>
      expectReadOnly("jq -ce '.key' data.json"));
    it('allows jq with no file (stdin)', () => expectReadOnly("jq '.'"));

    // Dangerous: file reading flags
    // 危険: ファイルを読み込むフラグ
    it('rejects jq -f (from-file)', () =>
      expectNotReadOnly('jq -f filter.jq data.json'));
    it('rejects jq --from-file', () =>
      expectNotReadOnly('jq --from-file filter.jq data.json'));
    it('rejects jq --rawfile', () =>
      expectNotReadOnly('jq --rawfile var /etc/passwd . data.json'));
    it('rejects jq --slurpfile', () =>
      expectNotReadOnly('jq --slurpfile var /etc/passwd . data.json'));
    it('rejects jq -L (library path)', () =>
      expectNotReadOnly("jq -L /tmp/filters '.' data.json"));
    it('rejects jq --run-tests', () =>
      expectNotReadOnly('jq --run-tests tests.jq'));

    // Dangerous: env access in filter
    // 危険: フィルタ内での環境変数アクセス
    it('rejects jq env filter', () => expectNotReadOnly('jq env'));
    it('rejects jq $ENV filter', () =>
      expectNotReadOnly("jq '$ENV' data.json"));

    // Unknown flags rejected
    // 未知のフラグは拒否する
    it('rejects jq with unknown flag', () =>
      expectNotReadOnly('jq --unknown . data.json'));
  });

  // ========================================================================
  // Special device redirections — full dimension matrix
  // Dimensions: device type × redirect type × command structure
  // 特殊デバイスへのリダイレクト — 全次元の組み合わせ表
  // 次元: デバイス種別 × リダイレクト種別 × コマンド構造
  // 【補足】/dev/null 等への出力はファイルを作らないので readonly のまま。実ファイルへのリダイレクトが
  // 1 つでも混ざれば（順序に関係なく）readonly ではない。
  // ========================================================================

  describe('special device redirections', () => {
    // --- /dev/null × all redirect types × simple command ---
    // --- /dev/null × 全リダイレクト種別 × 単純コマンド ---
    it('allows git log 2>/dev/null (2>, simple)', () =>
      expectReadOnly('git log 2>/dev/null'));
    it('allows git log 1>/dev/null (1>, simple)', () =>
      expectReadOnly('git log 1>/dev/null'));
    it('allows git status >/dev/null (>, simple)', () =>
      expectReadOnly('git status >/dev/null'));
    it('allows git log >>/dev/null (>>, simple)', () =>
      expectReadOnly('git log >>/dev/null'));
    it('allows git log 2>>/dev/null (2>>, simple)', () =>
      expectReadOnly('git log 2>>/dev/null'));
    it('allows git log &>/dev/null (&>, simple)', () =>
      expectReadOnly('git log &>/dev/null'));

    // --- /dev/null × 2> × pipe ---
    // --- /dev/null × 2> × パイプ ---
    it('allows git log 2>/dev/null | head -n 30 (2>, pipe)', () =>
      expectReadOnly('git log 2>/dev/null | head -n 30'));
    it('allows ls -R src 2>/dev/null | head -n 50 (2>, pipe)', () =>
      expectReadOnly('ls -R src 2>/dev/null | head -n 50'));
    it('allows git log 1>/dev/null | head -n 10 (1>, pipe)', () =>
      expectReadOnly('git log 1>/dev/null | head -n 10'));

    // --- /dev/null × 2> × compound (&&) ---
    // --- /dev/null × 2> × 複合コマンド（&&） ---
    it('allows git status && git log 2>/dev/null (2>, compound)', () =>
      expectReadOnly('git status && git log 2>/dev/null'));

    // --- /dev/stdout ---
    // （標準出力デバイス）
    it('allows git log 2>/dev/stdout (simple)', () =>
      expectReadOnly('git log 2>/dev/stdout'));
    it('allows git log 2>/dev/stdout | head -n 5 (pipe)', () =>
      expectReadOnly('git log 2>/dev/stdout | head -n 5'));

    // --- /dev/stderr ---
    // （標準エラー出力デバイス）
    it('allows git log 2>/dev/stderr (simple)', () =>
      expectReadOnly('git log 2>/dev/stderr'));
    it('allows git log 2>/dev/stderr | head -n 5 (pipe)', () =>
      expectReadOnly('git log 2>/dev/stderr | head -n 5'));

    // --- /dev/stdin ---
    // （標準入力デバイス）
    it('allows git log 2>/dev/stdin (simple)', () =>
      expectReadOnly('git log 2>/dev/stdin'));

    // --- /dev/tty ---
    // （制御端末デバイス）
    it('allows git log 2>/dev/tty (simple)', () =>
      expectReadOnly('git log 2>/dev/tty'));

    // --- /dev/fd/N ---
    it('allows git log 2>/dev/fd/0 (simple)', () =>
      expectReadOnly('git log 2>/dev/fd/0'));
    it('allows git log 2>/dev/fd/1 (simple)', () =>
      expectReadOnly('git log 2>/dev/fd/1'));
    it('allows git log 2>/dev/fd/2 (simple)', () =>
      expectReadOnly('git log 2>/dev/fd/2'));

    // --- Windows NUL ---
    // --- Windows の NUL デバイス ---
    it('allows git log 2>NUL (2>, simple)', () =>
      expectReadOnly('git log 2>NUL'));
    it('allows git status >NUL (>, simple)', () =>
      expectReadOnly('git status >NUL'));

    // --- Mixed redirects: real file + special device ---
    // --- 混在リダイレクト: 実ファイル + 特殊デバイス ---
    it('rejects git log > real.txt 2>/dev/null (real first)', () =>
      expectNotReadOnly('git log > real.txt 2>/dev/null'));
    it('rejects git log 2>/dev/null > real.txt (device first)', () =>
      expectNotReadOnly('git log 2>/dev/null > real.txt'));

    // --- Real file redirects (negative controls) ---
    // --- 実ファイルへのリダイレクト（陰性対照） ---
    it('rejects git log > out.txt (>, simple)', () =>
      expectNotReadOnly('git log > out.txt'));
    it('rejects git log >> real.txt (>>, simple)', () =>
      expectNotReadOnly('git log >> real.txt'));
  });
});

// 【補足】sleep は待つだけなので、数値の待ち時間だけを指定した形は読み取り専用。
// 引数なし・--help・infinity（終わらない）・変数・リダイレクト・バックグラウンド・後続コマンドがある形は拒否する。
describe('sleep read-only classification', () => {
  it.each(['sleep 0', 'sleep 0.1', 'sleep .5', 'sleep 1s 2m'])(
    'allows a duration-only wait: %s',
    (command) => {
      expect(checkReadOnlyShellCommand(command).readonly).toBe(true);
    },
  );
  it.each([
    'sleep',
    'sleep --help',
    'sleep infinity',
    'sleep $WAIT',
    'sleep 1 > out',
    'sleep 1 &',
    'sleep 1; touch out',
  ])('rejects non-duration input or side effects: %s', (command) => {
    expect(checkReadOnlyShellCommand(command).readonly).toBe(false);
  });
});
