/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Real-filesystem end-to-end coverage for `gh pr create` attribution
 * directory resolution. Nothing in the attribution chain is mocked: a real
 * git repository with a real linked worktree, a real `gh` subprocess (a
 * PATH stub that answers per branch and only reports a PR after a create),
 * the real `findGitRoot` / `fetchCurrentBranchPullRequest` /
 * `fetchCurrentBranchName` / `fetchAttributionRepoKeys` probes, the real
 * shell AST, and the real locked sidecar write.
 *
 * This is the shape of two live incidents (sessions d0911852 / 195215bf):
 * `cd <worktree> && gh pr create` with no `directory` param, launched from a
 * workspace root whose own branch has no PR.
 *
 * 日本語
 * `gh pr create` の帰属（attribution）先ディレクトリ解決を、実ファイルシステムでエンドツーエンドに検証する。
 * 帰属処理の流れの中では何もモックしない: 本物の git リポジトリと本物のリンクされた worktree、本物の `gh`
 * サブプロセス（ブランチごとに応答し、create した後にだけ PR を報告する PATH 上のスタブ）、本物の
 * `findGitRoot` / `fetchCurrentBranchPullRequest` / `fetchCurrentBranchName` / `fetchAttributionRepoKeys`
 * の調査処理、本物のシェル AST、そして本物のロック付きサイドカー書き込みを使う。
 *
 * これは実際に起きた 2 件の障害（セッション d0911852 / 195215bf）と同じ形である:
 * 自身のブランチには PR が無いワークスペースのルートから、`directory` パラメータ無しで
 * `cd <worktree> && gh pr create` を実行したケース。
 *
 * 【補足】このファイルの役割: ShellTool（./shell.ts）は、モデルが実行したコマンドに `gh pr create` が含まれると、
 * 作成された PR を自動的に現在のセッションへ「紐付け（bind）」て、セッションのサイドカーファイル
 * （`<セッション>.pr.json`、../services/session-pr-service.ts の readSessionPrs/writeSessionPrs で読み書き）に記録する。
 * 仕組み:
 *   1. 実行前（pre-run）に、PR を作るディレクトリのブランチで `gh pr view` して既存 PR の有無を記録
 *   2. コマンド実行
 *   3. 実行後（post-run）に再度 `gh pr view` し、新しく現れた PR だけを「このセッションが作った」として紐付け
 * 問題は「どのディレクトリで create が実行されたか」。`cd <worktree> && gh pr create` のように
 * コマンド内で cd していると、起動ディレクトリ（launch directory）ではなく worktree 側を調べないといけない。
 * シェル AST を解析して静的に確定できる cd だけを採用し、確定できない場合は起動ディレクトリに
 * フォールバックして、その旨の通知（notice）をモデルに返す。
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  beforeAll,
  vi,
} from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ShellTool } from './shell.js';
import type { Config } from '../config/config.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { readSessionPrs } from '../services/session-pr-service.js';

const PR_NUMBER = 4242;
const PR_URL = `https://github.com/o/r/pull/${PR_NUMBER}`;
const WORKTREE_BRANCH = 'fix/x';

/**
 * A gh stand-in that models creation: `pr view` reports no PR for a branch
 * until `pr create` ran in it. Without that state the pre-run snapshot
 * would already see the PR and the gate would (correctly) decline it as
 * pre-existing, which would hide the directory bug this file pins.
 *
 * 日本語
 * PR の作成をモデル化した gh の代役: あるブランチで `pr create` が実行されるまでは、そのブランチについて
 * `pr view` は「PR なし」と報告する。この状態管理が無いと、実行前のスナップショットの時点で PR が既に見えてしまい、
 * 判定処理はそれを既存の PR として（正しく）紐付けを見送る。その結果、このファイルが固定したいディレクトリの
 * 不具合が隠れてしまう。
 *
 * 【補足】スクリプトの動作:
 *   - 呼び出しごとに「カレントディレクトリ<TAB>引数」を $GH_STUB_STATE_DIR/calls.log に追記（後で呼び出し回数を確認するため）
 *   - `repo view` → リポジトリ情報 JSON を返す
 *   - `pr create` → 現在ブランチ名（'/' を '_' に置換）のマーカーファイルを作り、PR URL を出力
 *   - `pr view` → マーカーがあれば PR の JSON、無ければ「PR なし」で終了コード 1
 * TS のテンプレートリテラル内なので、bash の `${...}` は `\${...}` とエスケープし、TS 側の値
 * （${PR_URL} など）だけが埋め込まれるようにしている。
 */
const GH_STUB = `#!/usr/bin/env bash
set -u
state_dir="\${GH_STUB_STATE_DIR:?}"
printf '%s\t%s\n' "$PWD" "$*" >> "$state_dir/calls.log"
branch=$(git branch --show-current 2>/dev/null || echo detached)
marker="$state_dir/$(printf '%s' "$branch" | tr '/' '_')"
if [ "\${1:-}" = "repo" ] && [ "\${2:-}" = "view" ]; then
  printf '%s' '{"url":"https://github.com/o/r","parent":null}'
  exit 0
fi
if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "create" ]; then
  : > "$marker"
  printf '%s\\n' '${PR_URL}'
  exit 0
fi
if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "view" ]; then
  if [ -f "$marker" ]; then
    printf '{"number":${PR_NUMBER},"url":"${PR_URL}","state":"OPEN","headRefName":"%s"}' "$branch"
    exit 0
  fi
  printf 'no pull requests found for branch "%s"\\n' "$branch" >&2
  exit 1
fi
printf 'gh stub: unsupported arguments: %s\\n' "$*" >&2
exit 1
`;

// 【補足】テスト用リポジトリを組み立てるための git 実行ヘルパー。システム全体の gitconfig を無視し
// （GIT_CONFIG_NOSYSTEM）、作者・コミッター情報を固定して、開発者の環境に左右されないようにする。
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

// The gh stand-in is a bash script and the fixture drives a real POSIX shell,
// so this suite cannot run on the Windows workspace lane (same guard as the
// executable-entry case in autofix-pr.test.ts).
// gh の代役は bash スクリプトで、テスト環境は本物の POSIX シェルを動かすため、このスイートは Windows の
// ワークスペース向けレーンでは実行できない（autofix-pr.test.ts の実行可能エントリのケースと同じガード）。
describe.skipIf(process.platform === 'win32')(
  'gh pr create attribution directory (real filesystem)',
  () => {
    let tmp: string;
    let repo: string;
    let worktree: string;
    let sidecar: string;
    let stubBin: string;
    let originalPath: string | undefined;
    let originalStubState: string | undefined;

    // The polling helpers below give up at 10s; keep every test's budget above
    // that on ALL lanes (the package default is 15s, 60s on ecs-qwen) so a
    // missed completion edge surfaces as the helper's diagnostic, not a bare
    // vitest timeout or a vacuous pass.
    // 下のポーリング用ヘルパーは 10 秒で諦める。すべてのレーンで各テストの持ち時間をそれより長くしておく
    // （パッケージの既定は 15 秒、ecs-qwen では 60 秒）。そうすれば完了の取りこぼしは、素の vitest タイムアウトや
    // 中身の無い合格ではなく、ヘルパーの診断メッセージとして表に出る。
    beforeAll(() => {
      vi.setConfig({ testTimeout: 30_000 });
    });

    // 【補足】各テストの準備:
    //   1. 一時ディレクトリを作り（macOS の /var → /private/var のようなシンボリックリンクを realpath で解決）、
    //      gh スタブを bin/ に置いて PATH の先頭に追加 → ShellTool が起動する `gh` はスタブになる
    //   2. repo/ に main ブランチのリポジトリを作り、初回コミット
    //   3. repo/.qwen/worktrees/fix に fix/x ブランチの worktree を作り、1 コミット追加
    //   4. PR を記録するサイドカーファイルのパスを決める（まだファイルは作らない）
    // 元の環境変数は afterEach で復元する（process.env はプロセス全体で共有されるため）。
    beforeEach(() => {
      tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-bind-')));
      repo = path.join(tmp, 'repo');
      fs.mkdirSync(repo);
      stubBin = path.join(tmp, 'bin');
      fs.mkdirSync(stubBin);
      const stateDir = path.join(tmp, 'gh-state');
      fs.mkdirSync(stateDir);
      fs.writeFileSync(path.join(stubBin, 'gh'), GH_STUB, { mode: 0o755 });

      originalPath = process.env['PATH'];
      originalStubState = process.env['GH_STUB_STATE_DIR'];
      process.env['PATH'] = `${stubBin}${path.delimiter}${originalPath ?? ''}`;
      process.env['GH_STUB_STATE_DIR'] = stateDir;

      git(repo, 'init', '--initial-branch=main', '.');
      git(repo, 'config', 'user.name', 'Test');
      git(repo, 'config', 'user.email', 'test@example.com');
      // A developer's global `commit.gpgsign = true` would otherwise fail every
      // fixture commit (no usable key), while CI without a global config stays
      // green. Repo-local config also covers the linked worktree via commondir.
      // こうしないと、開発者のグローバル設定 `commit.gpgsign = true` によって（使える鍵が無いため）
      // テスト用のコミットがすべて失敗する。一方グローバル設定の無い CI では成功してしまう。
      // リポジトリローカルの設定は commondir を通じてリンクされた worktree にも適用される。
      git(repo, 'config', 'commit.gpgsign', 'false');
      git(repo, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
      fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
      git(repo, 'add', 'README.md');
      git(repo, 'commit', '-m', 'base');
      // The launch directory's own branch deliberately has no PR.
      // 起動ディレクトリ自身のブランチ（main）には、意図的に PR を作っていない。
      worktree = path.join(repo, '.qwen', 'worktrees', 'fix');
      git(repo, 'worktree', 'add', worktree, '-b', WORKTREE_BRANCH);
      fs.writeFileSync(path.join(worktree, 'change.txt'), 'change\n');
      git(worktree, 'add', 'change.txt');
      git(worktree, 'commit', '-m', 'change');

      sidecar = path.join(tmp, 'chats', 'real-session.pr.json');
      fs.mkdirSync(path.dirname(sidecar), { recursive: true });
    });

    afterEach(() => {
      if (originalPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = originalPath;
      if (originalStubState === undefined)
        delete process.env['GH_STUB_STATE_DIR'];
      else process.env['GH_STUB_STATE_DIR'] = originalStubState;
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    /** A config whose target dir is the repo root, as a daemon session has. （デーモンのセッションと同様に、対象ディレクトリがリポジトリのルートである Config） */
    // 【補足】getSessionService().getPrSessionPathForArchiveState() がサイドカーのパスを返し、
    // PR 紐付けの書き込み先になる。emitSessionPrBound は紐付け通知のイベントで、ここでは何もしない。
    const config = (): Config =>
      ({
        getCoreTools: () => [],
        getPermissionsAllow: () => [],
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => [],
        getDebugMode: () => false,
        isRecordArtifactEnabled: () => false,
        getTargetDir: () => repo,
        getSessionId: () => 'real-session',
        getWorkspaceContext: () => createMockWorkspaceContext(repo),
        storage: {
          getUserSkillsDirs: () => [],
          getProjectTempDir: () => tmp,
          getProjectDir: () => tmp,
        },
        getTruncateToolOutputThreshold: () => 0,
        getTruncateToolOutputLines: () => 0,
        isTruncateToolOutputThresholdExplicit: () => false,
        getPermissionManager: () => undefined,
        getFileReadCacheDisabled: () => true,
        getModel: () => 'test-model',
        isInteractive: () => false,
        getGitCoAuthor: () => ({
          commit: false,
          pr: false,
          name: 'Test',
          email: 'test@example.com',
        }),
        getShouldUseNodePtyShell: () => false,
        getShellDefaultTimeoutMs: () => undefined,
        getShellHeartbeatIntervalMs: () => undefined,
        getBackgroundShellRegistry: () => undefined,
        getSessionService: () => ({
          getPrSessionPathForArchiveState: () => sidecar,
          getSessionLocation: async () => 'active',
          emitSessionPrBound: () => {},
        }),
      }) as unknown as Config;

    /**
     * Runs a real foreground command. The binding hook is fire-and-forget, so
     * this returns before the bind lands; callers that assert a binding poll
     * the sidecar via `waitForSidecar`.
     *
     * 日本語
     * 本物のフォアグラウンドコマンドを実行する。紐付けのフック処理は投げっぱなし（fire-and-forget: 完了を
     * 待たない非同期処理）なので、この関数は紐付けが反映される前に返る。紐付けを検証する側は
     * `waitForSidecar` でサイドカーをポーリングする。
     */
    const run = async (command: string, directory?: string) => {
      const tool = new ShellTool(config());
      const invocation = tool.build({
        command,
        is_background: false,
        ...(directory ? { directory } : {}),
      });
      return invocation.execute(new AbortController().signal);
    };

    /**
     * Wait until the binding hook has actually queried gh (pre-run AND
     * post-run `pr view` legs are logged) before a negative assertion. The
     * hook is fire-and-forget, so without this edge a "nothing bound" check
     * could pass simply because the write has not landed yet.
     *
     * 日本語
     * 「何も紐付けられていない」という否定の検証をする前に、紐付けフックが実際に gh へ問い合わせ終えるまで
     * （実行前と実行後の両方の `pr view` がログに記録されるまで）待つ。フックは投げっぱなしなので、
     * この待ちが無いと、単にまだ書き込みが反映されていないだけで「何も紐付けられていない」検証が通ってしまう。
     * 【補足】calls.log の中で "\tpr view" を含む行が 2 行以上になったら完了とみなす。
     */
    const waitForAttributionLegs = async (timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      const logPath = path.join(tmp, 'gh-state', 'calls.log');
      for (;;) {
        const raw = fs.existsSync(logPath)
          ? fs.readFileSync(logPath, 'utf8')
          : '';
        const views = raw
          .split('\n')
          .filter((line) => line.includes('\tpr view')).length;
        if (views >= 2) return;
        // Give up LOUDLY: a silent return would let a negative assertion pass
        // while the binding hook is still in flight (a false green).
        // 諦めるときは「目立つように」失敗させる: 黙って return すると、紐付けフックがまだ処理中なのに
        // 否定の検証が通ってしまう（偽の成功: false green）。
        if (Date.now() > deadline) {
          throw new Error(
            `attribution legs did not both run within ${timeoutMs}ms; gh calls so far:\n${raw}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };

    // 【補足】サイドカーに 1 件以上の PR が書かれるまで 50ms 間隔でポーリングし、その一覧を返す。
    const waitForSidecar = async (timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        // null means "no sidecar yet" (or an empty list, which the reader
        // rejects by shape) — keep polling until the bind lands.
        // null は「サイドカーがまだ無い」（または空リスト。読み込み側が形の検証で拒否する）を意味する —
        // 紐付けが反映されるまでポーリングを続ける。
        const prs = (await readSessionPrs(sidecar)) ?? [];
        if (prs.length > 0) return prs;
        if (Date.now() > deadline) {
          throw new Error(
            `no PR bound within ${timeoutMs}ms; sidecar=${sidecar}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };

    // 【補足】障害の基本形: `cd <worktree> && gh pr create` を directory 無しで実行しても、
    // worktree ブランチの PR（source: 'create'）が紐付けられること。パイプ（| tail）が付いていても解析できる。
    it('binds the worktree PR when the command cds into the worktree itself', async () => {
      const result = await run(
        `cd ${worktree} && gh pr create --fill 2>&1 | tail -5`,
      );
      expect(result.error).toBeUndefined();

      const prs = await waitForSidecar();
      expect(prs.map((pr) => pr.number)).toEqual([PR_NUMBER]);
      expect(prs[0]).toMatchObject({ url: PR_URL, source: 'create' });
    });

    // 【補足】絶対パスへの cd → 間に別コマンドやリダイレクト → 相対パスへの cd、と連鎖しても、
    // 最終的な実行ディレクトリ（repo/.qwen/worktrees/fix）を正しく追跡できること。
    it('binds through a chained cd with intervening commands and a redirect', async () => {
      const body = path.join(tmp, 'body.md');
      await run(
        `cd ${repo} && printf 'body\\n' > ${body} && wc -l ${body} && cd .qwen/worktrees/fix && gh pr create --title "fix(managed-agent): dedupe" --body-file ${body} 2>&1 | tail -5`,
      );

      const prs = await waitForSidecar();
      expect(prs.map((pr) => pr.number)).toEqual([PR_NUMBER]);
    });

    // 【補足】従来からの経路: ShellTool の directory パラメータで worktree を直接指定した場合も紐付けられる。
    it('still binds when the directory param names the worktree directly', async () => {
      await run('gh pr create --fill', worktree);
      const prs = await waitForSidecar();
      expect(prs.map((pr) => pr.number)).toEqual([PR_NUMBER]);
    });

    it.each(['--repo github.com/o/r', "--repo='o/r'", '--repo O/R'])(
      'binds a same-repo create spelled %s',
      async (repoArg) => {
        // gh --repo accepts [HOST/]OWNER/REPO and compares identity
        // case-insensitively; a host-qualified, quoted-equals or upper-case
        // spelling of the worktree's OWN repo must not be mistaken for a
        // different repository and re-pointed to the launch branch.
        // gh の --repo は [HOST/]OWNER/REPO を受け付け、大文字小文字を区別せずに同一性を比較する。
        // ホスト付き・引用符付きの = 形式・大文字の綴りで worktree 自身のリポジトリを指定した場合でも、
        // 別のリポジトリと誤認して起動ブランチへ向け直してはならない。
        const result = await run(
          `cd '${worktree}' && gh pr create ${repoArg} --fill`,
        );
        expect(result.error).toBeUndefined();
        const prs = await waitForSidecar();
        expect(prs.map((pr) => pr.number)).toEqual([PR_NUMBER]);
      },
    );

    it('binds a single-quoted worktree path containing a space', async () => {
      // A space is the ordinary reason to quote a path at all, and
      // tree-sitter spells single quotes as `raw_string` rather than
      // `string`. Rejecting that node left this spelling unbound while the
      // double-quoted one worked.
      // パスを引用符で囲む普通の理由はスペースである。tree-sitter（シェル構文の解析器）は単一引用符を
      // `string` ではなく `raw_string` ノードとして表す。そのノードを拒否していたため、二重引用符の綴りは
      // 動くのに、この綴りは紐付けされないままだった。
      const spaced = path.join(repo, '.qwen', 'worktrees', 'with space');
      git(repo, 'worktree', 'add', spaced, '-b', 'fix/spaced');
      const result = await run(`cd '${spaced}' && gh pr create --fill`);
      expect(result.error).toBeUndefined();

      const prs = await waitForSidecar();
      expect(prs.map((pr) => pr.number)).toEqual([PR_NUMBER]);
    });

    it('binds when a quoted argument merely mentions gh pr create', async () => {
      // The gate splits on separators without tracking quotes, so the
      // printf's text carries a segment that starts `gh pr create`. Taking
      // it for the create stopped the walk before the real one.
      // 判定処理は引用符を追跡せずに区切り文字で分割するので、printf の文字列から `gh pr create` で始まる
      // 断片ができてしまう。それを create だと思い込むと、本物の create に到達する前に走査が止まっていた。
      const result = await run(
        `printf 'example; gh pr create' >/dev/null; cd '${worktree}' && gh pr create --fill`,
      );
      expect(result.error).toBeUndefined();

      const prs = await waitForSidecar();
      expect(prs.map((pr) => pr.number)).toEqual([PR_NUMBER]);
    });

    it('does not bind a worktree the create never ran in', async () => {
      // The cd is skipped, so the create runs on the launch branch, which
      // has no PR. Carrying the skipped directory would query the worktree
      // before and after and bind nothing — the parent commit bound this.
      // cd は実行されない（`false &&` のため）ので、create は PR の無い起動ブランチ上で走る。
      // 実行されなかったディレクトリを引き継ぐと、worktree を前後で問い合わせて何も紐付けない —
      // 親コミットではこのケースを紐付けていた。
      // 【補足】`;` の後ろの gh pr create は cd の成否にかかわらず起動ディレクトリで実行される。
      const result = await run(
        `false && cd '${worktree}'; gh pr create --fill`,
      );
      expect(result.error).toBeUndefined();

      // The launch branch created its own PR; the worktree never ran one.
      // 起動ブランチ（main）が自分の PR を作った。worktree では一度も create が走っていない
      // （worktree ブランチのマーカーファイルが無いことで確認する）。
      const prs = await waitForSidecar();
      expect(prs.map((pr) => pr.number)).toEqual([PR_NUMBER]);
      expect(
        fs.existsSync(
          path.join(tmp, 'gh-state', WORKTREE_BRANCH.replace(/\//g, '_')),
        ),
      ).toBe(false);
    });

    it('does not bind a worktree skipped by an OR-list', async () => {
      // `true || cd w` succeeds through `true`, so the cd never runs and the
      // outer `&&` creates on the launch branch. Carrying the right-hand cd
      // out of the OR-list would query the worktree and bind nothing.
      // `true || cd w` は `true` で成功するので cd は実行されず、外側の `&&` によって起動ブランチ上で create される。
      // OR リストの右側の cd を外へ持ち出すと、worktree を問い合わせて何も紐付けない結果になる。
      const result = await run(
        `true || cd '${worktree}' && gh pr create --fill`,
      );
      expect(result.error).toBeUndefined();

      const prs = await waitForSidecar();
      expect(prs.map((pr) => pr.number)).toEqual([PR_NUMBER]);
      expect(
        fs.existsSync(
          path.join(tmp, 'gh-state', WORKTREE_BRANCH.replace(/\//g, '_')),
        ),
      ).toBe(false);
    });

    it('binds through a comment between the cd and the create', async () => {
      // The comment sits between `&&` and the command in the AST. Consuming
      // the pending operator there made a proven chain look unproven.
      // AST 上ではコメントが `&&` とコマンドの間に挟まる。そこで保留中の演算子を消費してしまうと、
      // 確定しているはずの連鎖が「確定できない」ように見えていた。
      const result = await run(
        `cd '${worktree}' && # create the PR below\ngh pr create --fill`,
      );
      expect(result.error).toBeUndefined();

      const prs = await waitForSidecar();
      expect(prs.map((pr) => pr.number)).toEqual([PR_NUMBER]);
    });

    it('falls back visibly when the worktree does not exist at the pre-run snapshot', async () => {
      // R1-2: before spawn the future worktree path resolves upward to the
      // launch repo, while post-run gh runs on the new worktree branch. Those
      // disagree, so binding declines; the run must not hide that behind a
      // `resolved` result with no notice.
      // R1-2: プロセス起動前の時点では、これから作られる worktree のパスは（まだ存在しないので）上位へたどって
      // 起動元のリポジトリに解決される。一方、実行後の gh は新しい worktree ブランチ上で動く。両者が食い違うので
      // 紐付けは見送られる。そのとき、通知も無く `resolved`（解決済み）という結果の陰にそれを隠してはならない。
      // 【補足】そのため llmContent にフォールバック通知が含まれ、かつサイドカーは空であることを確認する。
      const created = path.join(
        repo,
        '.qwen',
        'worktrees',
        'created-during-run',
      );
      const result = await run(
        `git worktree add '${created}' -b fix/created-during-run && cd '${created}' && gh pr create --fill`,
      );
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain(
        'PR auto-binding fell back to the launch directory',
      );

      await waitForAttributionLegs();
      expect((await readSessionPrs(sidecar)) ?? []).toEqual([]);
    });

    it('falls back with a notice when the cd target is an expansion', async () => {
      // The create really runs and really creates the worktree's PR; only the
      // attribution is unprovable, because the resolver refuses to guess what
      // $WORKTREE_PATH expands to. That is the miss the notice must surface.
      // create は実際に実行され、実際に worktree の PR を作る。証明できないのは帰属先だけで、それはリゾルバが
      // $WORKTREE_PATH の展開結果を推測しないためである。この取りこぼしこそ、通知で表に出さなければならない。
      const original = process.env['WORKTREE_PATH'];
      process.env['WORKTREE_PATH'] = worktree;
      try {
        const result = await run('cd "$WORKTREE_PATH" && gh pr create --fill');
        expect(result.error).toBeUndefined();
        expect(result.llmContent).toContain(
          'PR auto-binding fell back to the launch directory',
        );
        // The PR exists on the worktree branch, but nothing bound it. The stub
        // names its marker by the branch with separators flattened.
        // PR は worktree ブランチ上に存在するが、何も紐付けていない。スタブはブランチ名の区切り文字を
        // 平坦化（'/' → '_'）した名前でマーカーを作る。
        expect(
          fs.existsSync(
            path.join(tmp, 'gh-state', WORKTREE_BRANCH.replace(/\//g, '_')),
          ),
        ).toBe(true);
        // Wait for the hook's gh legs to be logged before asserting nothing
        // bound. Reading immediately would pass merely because the write has
        // not landed yet — the very oracle this case exists to pin.
        // 「何も紐付いていない」と検証する前に、フックの gh 呼び出しがログに残るのを待つ。すぐに読むと、
        // 単に書き込みがまだ反映されていないだけで通ってしまう — それはまさにこのケースが固定したい判定基準そのものである。
        await waitForAttributionLegs();
        expect((await readSessionPrs(sidecar)) ?? []).toEqual([]);
      } finally {
        if (original === undefined) delete process.env['WORKTREE_PATH'];
        else process.env['WORKTREE_PATH'] = original;
      }
    });

    it('keeps the git fixture working when a global git config enables signing', () => {
      // R1-8: `GIT_CONFIG_NOSYSTEM` only screens /etc/gitconfig. A developer's
      // `~/.gitconfig` with `commit.gpgsign = true` used to fail every fixture
      // commit while CI without a global config stayed green. Reproduce that
      // hostile HOME and assert the repo-local remedy makes commits succeed.
      // R1-8: `GIT_CONFIG_NOSYSTEM` が遮断するのは /etc/gitconfig だけである。開発者の `~/.gitconfig` に
      // `commit.gpgsign = true` があると、以前はテスト用コミットがすべて失敗していた（グローバル設定の無い CI は
      // 成功のまま）。その意地悪な HOME を再現し、リポジトリローカルの対策でコミットが成功することを確認する。
      // 【補足】これはテスト環境（フィクスチャ）自体の健全性を確かめるテストで、ShellTool の挙動は検証していない。
      const hostileHome = path.join(tmp, 'hostile-home');
      fs.mkdirSync(hostileHome, { recursive: true });
      fs.writeFileSync(
        path.join(hostileHome, '.gitconfig'),
        '[commit]\n\tgpgsign = true\n',
      );
      const original = process.env['HOME'];
      process.env['HOME'] = hostileHome;
      try {
        const r = path.join(tmp, 'signing-repo');
        fs.mkdirSync(r);
        git(r, 'init', '--initial-branch=main', '.');
        git(r, 'config', 'user.name', 'Test');
        git(r, 'config', 'user.email', 'test@example.com');
        git(r, 'config', 'commit.gpgsign', 'false');
        fs.writeFileSync(path.join(r, 'f'), 'x\n');
        git(r, 'add', 'f');
        git(r, 'commit', '-m', 'base');
        expect(git(r, 'rev-parse', 'HEAD')).toMatch(/^[0-9a-f]{40}$/);
      } finally {
        if (original === undefined) delete process.env['HOME'];
        else process.env['HOME'] = original;
      }
    });
  },
);
