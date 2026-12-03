/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: worktreeCleanup.ts の cleanupStaleAgentWorktrees()（古い使い捨て
// agent worktree の自動掃除）と、その判定に使う gitWorktreeService.ts の worktreeHasWork()
// （「この worktree に残すべき作業があるか」の判定）を、本物の git リポジトリを一時ディレクトリに
// 作って検証するテスト。本番では packages/core/src/config/config.ts が起動時にこの掃除を呼ぶ。
// 中心となる観点は次の 2 つ:
//   1. 消してはいけないもの（git-ignored の秘密ファイル、未追跡ファイル、追跡済みファイルの編集など）
//      を「作業あり」として残すこと（データ消失の防止）。
//   2. 消してよいもの（node_modules などのビルド出力、シンボリックリンク、セッションマーカーだけ）
//      しか無い worktree は確実に削除すること（ディスクに worktree が溜まり続けるのを防止）。
// git status の出力形式（`??` = 未追跡、`!!` = 無視、` M` = 変更）の違いを意図的に作り分けている。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  GitWorktreeService,
  worktreeHasWork,
  writeWorktreeSessionMarker,
} from './gitWorktreeService.js';
import {
  cleanupStaleAgentWorktrees,
  STALE_WORKTREE_CUTOFF_MS,
  __test__,
} from './worktreeCleanup.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

const { isEphemeralSlug } = __test__;

// 【補足】掃除処理（タグ 'WORKTREE_CLEANUP'）が出すデバッグログを捕まえるためのスパイ。
// vi.hoisted() は vi.mock() のファクトリより先に評価されるよう巻き上げられるため、
// 下の vi.mock() からこの変数を参照できる（通常の const だと未初期化で参照エラーになる）。
const cleanupLogger = vi.hoisted(() => ({
  isEnabled: () => true,
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

// The shared predicate logs under its own tag, so capturing the waiver
// breadcrumbs it writes needs a second spy.
// 共通の判定関数（worktreeHasWork）は自分専用のタグでログを出すため、
// それが書く「免除（waiver）」の記録ログを捕まえるには 2 つ目のスパイが必要。
const worktreeServiceLogger = vi.hoisted(() => ({
  isEnabled: () => true,
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

// Intercept the sweep's tag and the predicate's; every other module in this
// file's import graph (storage, telemetry) keeps the real logger.
// 掃除処理のタグと判定関数のタグだけを差し替える。このファイルが import する他のモジュール
// （storage、telemetry など）は本物のロガーをそのまま使う。
// 【補足】importOriginal() で本物のモジュールを取り出し、createDebugLogger だけを
// タグで分岐するラッパーに置き換えている（部分モック）。
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => {
      if (tag === 'WORKTREE_CLEANUP') return cleanupLogger;
      if (tag === 'GIT_WORKTREE_SERVICE') return worktreeServiceLogger;
      return actual.createDebugLogger(tag);
    },
  };
});

// 【補足】isEphemeralSlug: worktree 名（slug）が「AgentTool が自動生成する使い捨て名
// `agent-<16進7桁>`」に一致するかを判定する。一致しない名前は掃除対象から外れるので、
// ユーザーが付けた名前を誤って掃除しないことがここでの主眼。
describe('isEphemeralSlug', () => {
  it('matches the agent-<7hex> pattern', () => {
    expect(isEphemeralSlug('agent-aabbccd')).toBe(true);
    expect(isEphemeralSlug('agent-0000000')).toBe(true);
    expect(isEphemeralSlug('agent-abcdef0')).toBe(true);
  });

  it('rejects non-matching shapes', () => {
    expect(isEphemeralSlug('agent-')).toBe(false);
    expect(isEphemeralSlug('agent-toolong0')).toBe(false);
    expect(isEphemeralSlug('agent-abcdefg')).toBe(false); // g is not hex （g は 16 進数ではない）
    expect(isEphemeralSlug('AGENT-aabbccd')).toBe(false); // uppercase （大文字は不一致）
    expect(isEphemeralSlug('my-feature')).toBe(false);
    expect(isEphemeralSlug('')).toBe(false);
  });

  it('does not sweep user-named worktrees that share the prefix', () => {
    expect(isEphemeralSlug('agent-feature')).toBe(false);
    expect(isEphemeralSlug('agentic')).toBe(false);
    expect(isEphemeralSlug('my-agent-aabbccd')).toBe(false);
  });
});

/**
 * Acceptance coverage for #12758 against the real sweep: a stale agent
 * worktree whose only content is git-ignored must survive, while one
 * holding only disposable build output (or only the daemon's session
 * marker) must stay reaping. Real git fixture — the defect lives in the
 * exact `git status` argv the sweep runs, which a mocked status cannot
 * see.
 *
 * 日本語
 * #12758 の受け入れテストを本物の掃除処理に対して行う: 中身が git-ignored のファイルだけの
 * 古い agent worktree は残らなければならず、一方で使い捨てのビルド出力だけ（あるいはデーモンの
 * セッションマーカーだけ）を持つものは引き続き削除されなければならない。git はモックせず本物の
 * リポジトリを使う ── 不具合は掃除処理が実行する `git status` の引数（argv）そのものにあり、
 * モックした status ではそれが見えないため。
 */
describe('cleanupStaleAgentWorktrees', () => {
  // 【補足】本物の git コマンドを何度も起動するため、タイムアウトを 30 秒に延ばしている。
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

  // Repo sits one level down so the worktrees dir and any siblings stay
  // inside a per-test parent that afterEach can remove wholesale.
  // リポジトリを 1 階層下（<一時dir>/repo）に置くことで、worktree 置き場や兄弟ディレクトリも
  // テストごとの親ディレクトリ内に収まり、afterEach でまとめて削除できる。
  let repoParent: string;
  let repoRoot: string;

  // 【補足】各テストの前に、main ブランチと .gitignore（secret.env と node_modules/ を無視）を
  // 1 コミットだけ持つ最小の git リポジトリを作る。user 設定・GPG 署名無効化は、CI 環境の
  // グローバル設定に左右されずにコミットできるようにするため。
  beforeEach(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-cleanup-'));
    // realpath so path comparisons line up with GitWorktreeService on
    // platforms where the temp dir is a symlink (macOS /var).
    // 一時ディレクトリがシンボリックリンクになっている環境（macOS の /var）でも
    // GitWorktreeService とのパス比較が一致するよう、realpath で実体パスに解決しておく。
    repoParent = await fs.realpath(dir);
    repoRoot = path.join(repoParent, 'repo');
    await fs.mkdir(repoRoot);
    execFileSync('git', ['init', '-q'], { cwd: repoRoot });
    // Name the initial branch without `git init -b` (git < 2.28 lacks it).
    // 初期ブランチ名を `git init -b` を使わずに main にする（git 2.28 未満には -b が無いため）。
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], {
      cwd: repoRoot,
    });
    execFileSync('git', ['config', 'user.email', 't@e.com'], {
      cwd: repoRoot,
    });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repoRoot });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], {
      cwd: repoRoot,
    });
    await fs.writeFile(
      path.join(repoRoot, '.gitignore'),
      'secret.env\nnode_modules/\n',
    );
    execFileSync('git', ['add', '.'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-q', '-m', 'init', '--no-verify'], {
      cwd: repoRoot,
    });
  });

  afterEach(async () => {
    await fs.rm(repoParent, { recursive: true, force: true });
  });

  // 【補足】本番の作成経路（GitWorktreeService.createUserWorktree）で worktree を作り、
  // そのパスを返すヘルパー。`result.worktree!` の `!` は「null/undefined ではない」と
  // TypeScript に断言する非 null アサーション（直前の expect で成功を確認済み）。
  async function createAgentWorktree(slug: string): Promise<string> {
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree(slug, 'main');
    expect(result.success).toBe(true);
    return result.worktree!.path;
  }

  // The sweep reads the worktree dir's mtime; writing files inside it
  // refreshes that mtime, so age the directory only after all writes.
  // 掃除処理は worktree ディレクトリの mtime（最終更新時刻）を見る。中にファイルを書くと
  // mtime が更新されてしまうので、ディレクトリを「古く見せる」のは全ての書き込みの後に行うこと。
  // 【補足】utimes で mtime を「しきい値 STALE_WORKTREE_CUTOFF_MS（30 日）＋1 日」前に設定し、
  // 掃除対象の年齢条件を満たした状態を作る。
  async function agePastCutoff(worktreePath: string): Promise<void> {
    const aged = new Date(
      Date.now() - STALE_WORKTREE_CUTOFF_MS - 24 * 60 * 60 * 1000,
    );
    await fs.utimes(worktreePath, aged, aged);
  }

  // Add a bare (slashless) ignore rule to the fixture repo and commit it, so
  // a worktree created afterwards branches off a `main` that carries the same
  // rules the probe will see. The shared `.gitignore` stays untouched for the
  // cases that depend on `node_modules/` being directory-only.
  // テスト用リポジトリに、スラッシュ無しの（bare な）無視ルールを追加してコミットする。こうすると
  // その後に作る worktree は、判定処理（probe）が見るのと同じルールを持つ `main` から分岐する。
  // 共通の `.gitignore` 本体（beforeEach で作るもの）は、`node_modules/` がディレクトリ限定で
  // あることに依存するテストのために、このヘルパーを呼ばない限り変更されない。
  async function addIgnoreRule(rule: string): Promise<void> {
    await fs.appendFile(path.join(repoRoot, '.gitignore'), `${rule}\n`);
    execFileSync('git', ['add', '.gitignore'], { cwd: repoRoot });
    execFileSync(
      'git',
      ['commit', '-q', '-m', `ignore ${rule}`, '--no-verify'],
      {
        cwd: repoRoot,
      },
    );
  }

  // 【補足】#12758 の本題: git-ignored な秘密ファイル（secret.env）しか無い worktree も
  // 「作業あり」として残すこと。【推測】以前は判定に使う `git status` の引数が無視ファイルを
  // 出力しない形だったため、空とみなされて秘密ファイルごと削除されていた。
  it('preserves a stale worktree whose only content is git-ignored (#12758)', async () => {
    const wtPath = await createAgentWorktree('agent-aabbccd');
    await fs.writeFile(path.join(wtPath, 'secret.env'), 'AWS_KEY=x\n');
    await agePastCutoff(wtPath);

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(0);
    await expect(
      fs.access(path.join(wtPath, 'secret.env')),
    ).resolves.toBeUndefined();
  });

  it('preserves a user-named `agent-<7hex>` worktree holding only untracked files (#12735)', async () => {
    const wtPath = await createAgentWorktree('agent-aabbccd');
    // Pin the untracked mode against ambient config. `normal` is git's
    // default, so without this a later refactor that drops the explicit
    // `--untracked-files=normal` from the probe would keep every test green
    // while a user's `status.showUntrackedFiles=no` (in `~/.gitconfig`, or in
    // the repo's `.git/config`, which every linked worktree shares) hides the
    // sentinel and #12735 returns silently.
    // 未追跡ファイルの表示モードを、利用者環境の設定に左右されないよう固定できているかを確かめる。
    // `normal` は git の既定値なので、この設定が無いと、後のリファクタで判定処理から明示的な
    // `--untracked-files=normal` が消えても全テストは緑のままになる。一方で利用者が
    // `status.showUntrackedFiles=no` を（`~/.gitconfig` か、全リンク worktree が共有する
    // リポジトリの `.git/config` に）設定していると目印ファイルが隠れ、#12735 が黙って再発する。
    // 【補足】そこで、わざと `no` を設定した状態でも未追跡ファイルが検出されることを確認している。
    execFileSync('git', ['config', 'status.showUntrackedFiles', 'no'], {
      cwd: repoRoot,
    });
    await fs.writeFile(path.join(wtPath, 'sentinel.txt'), 'user work\n');
    await agePastCutoff(wtPath);

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(0);
    await expect(
      fs.access(path.join(wtPath, 'sentinel.txt')),
    ).resolves.toBeUndefined();
  });

  it('logs a debug breadcrumb naming the entry it deliberately kept', async () => {
    const wtPath = await createAgentWorktree('agent-aabbccd');
    await fs.writeFile(path.join(wtPath, 'sentinel.txt'), 'user work\n');
    await agePastCutoff(wtPath);
    cleanupLogger.debug.mockClear();

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(0);
    // The caller logs "nothing to remove" when the sweep returns 0, so a
    // preserved entry that leaves no line of its own cannot be told apart
    // from one the sweep never saw.
    // 掃除が 0 件を返すと呼び出し側は「削除対象なし」とログに出すだけなので、残した worktree
    // について掃除側が自分でログを残さないと、「意図的に残した」のか「そもそも見ていない」のかが
    // 区別できない。そのため 'keeping <名前>' というデバッグログを確認する。
    expect(cleanupLogger.debug).toHaveBeenCalledWith(
      expect.stringContaining('keeping agent-aabbccd'),
    );
  });

  // 【補足】ここから下の「still reaps / still sweeps」系は逆方向の検証: 保護を強めすぎて
  // 本来消すべき worktree まで残ってしまう（ディスクに溜まり続ける）退行を防ぐ。
  // 最も基本の形: 変更もコミットも無い、しきい値を過ぎた worktree は削除される（戻り値 1）。
  it('still sweeps a clean, commit-free ephemeral worktree past the cutoff', async () => {
    const wtPath = await createAgentWorktree('agent-1234567');
    await agePastCutoff(wtPath);

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(1);
    await expect(fs.access(wtPath)).rejects.toThrow();
  });

  // 【補足】node_modules/ のような再生成可能なビルド出力（disposable output）だけなら
  // 「作業なし」として免除され、削除される。
  it('still reaps a stale worktree holding only disposable build output', async () => {
    const wtPath = await createAgentWorktree('agent-aabbccd');
    await fs.mkdir(path.join(wtPath, 'node_modules', 'x'), {
      recursive: true,
    });
    await fs.writeFile(path.join(wtPath, 'node_modules', 'x', 'i.js'), '//\n');
    await agePastCutoff(wtPath);

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(1);
    await expect(fs.access(wtPath)).rejects.toThrow();
  });

  // 【補足】デーモンが worktree とセッションの対応付けのために書く `.qwen-session` マーカー
  // だけしか無い場合も、ユーザーの作業ではないので削除される。
  it('still reaps a stale worktree holding only a session marker', async () => {
    const wtPath = await createAgentWorktree('agent-aabbccd');
    await writeWorktreeSessionMarker(wtPath, 'session-1');
    await agePastCutoff(wtPath);
    worktreeServiceLogger.debug.mockClear();

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(1);
    // `writeWorktreeSessionMarker` writes the `info/exclude` rule, so this
    // fixture pins the *ignored* disjunct of the marker arm.
    // `writeWorktreeSessionMarker` は `info/exclude` に除外ルールも書くので、このケースは
    // マーカー免除条件のうち「無視（ignored, `!!`）として現れる」側の分岐を固定する。
    expect(worktreeServiceLogger.debug).toHaveBeenCalledWith(
      expect.stringContaining('waiving !! .qwen-session (session-marker)'),
    );
  });

  it('still reaps a stale worktree whose session marker was never git-excluded', async () => {
    // `addWorktreeSessionMarkerExclude` is best-effort and swallows every
    // error, so a checkout can carry the daemon's own marker with no exclude
    // rule and git then lists it as `?? .qwen-session`. Write the file
    // directly: `writeWorktreeSessionMarker` always writes the rule and so
    // can only ever render `!!`. Without this case, dropping the
    // `status === '??'` disjunct keeps the whole suite green while every
    // such aged checkout is preserved forever — the pile-up the sweep exists
    // to prevent. The shared `.gitignore` deliberately has no marker rule.
    // `addWorktreeSessionMarkerExclude` はベストエフォートで全エラーを握りつぶすため、除外ルール
    // 無しでデーモンのマーカーだけを持つチェックアウトがあり得る。その場合 git はそれを
    // `?? .qwen-session`（未追跡）と表示する。ここではファイルを直接書く:
    // `writeWorktreeSessionMarker` は必ずルールも書くので `!!` の形しか作れないため。
    // このケースが無いと、`status === '??'` の条件を消しても全テストが緑のまま、そのような古い
    // チェックアウトがすべて永久に残る ── まさに掃除処理が防ぐべき溜まり込みが起きる。
    // 共通の `.gitignore` にはあえてマーカーのルールを入れていない。
    const wtPath = await createAgentWorktree('agent-aabbccd');
    await fs.writeFile(path.join(wtPath, '.qwen-session'), 'session-1', 'utf8');
    await agePastCutoff(wtPath);
    worktreeServiceLogger.debug.mockClear();

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(1);
    await expect(fs.access(wtPath)).rejects.toThrow();
    expect(worktreeServiceLogger.debug).toHaveBeenCalledWith(
      expect.stringContaining('waiving ?? .qwen-session (session-marker)'),
    );
  });

  it('preserves a stale worktree whose only content is an edit to a tracked .qwen-session', async () => {
    // The marker exemption is for the daemon's own file, which git lists as
    // ignored (its `info/exclude` rule) or untracked (a fixture without one).
    // A repository that *tracks* `.qwen-session` renders an edit to it as
    // ` M .qwen-session`: a real uncommitted edit, and the name match alone
    // would waive it and authorize a force-remove plus branch delete over it.
    // (A marker merely *staged* after that best-effort exclude write failed
    // has no HEAD version, so git renders `A ` — which this gate likewise
    // leaves counting as work.)
    // マーカーの免除は「デーモン自身のファイル」に対するもので、git 上は無視（`info/exclude` の
    // ルールによる）か未追跡（ルールの無いケース）として現れる。リポジトリが `.qwen-session` を
    // *追跡* している場合、その編集は ` M .qwen-session` と表示される: これは本物の未コミット編集で、
    // ファイル名の一致だけで免除すると、それを上書きする強制削除とブランチ削除を許してしまう。
    // （除外ルールの書き込みに失敗した後で単に *ステージ* されただけのマーカーは HEAD に版が無いので
    // `A ` と表示され、この判定ではやはり作業として数えられる。）
    await fs.writeFile(path.join(repoRoot, '.qwen-session'), 'committed\n');
    // -f so a global excludesFile matching the marker cannot fail the add;
    // ignore rules never apply to a tracked path, so the ` M` shape holds.
    // -f を付けるのは、グローバルの excludesFile がマーカー名に一致していても add が失敗しない
    // ようにするため。無視ルールは追跡済みパスには効かないので ` M` の形は保たれる。
    execFileSync('git', ['add', '-f', '.qwen-session'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-q', '-m', 'marker', '--no-verify'], {
      cwd: repoRoot,
    });
    const wtPath = await createAgentWorktree('agent-aabbccd');
    await fs.writeFile(path.join(wtPath, '.qwen-session'), 'edited\n');
    await agePastCutoff(wtPath);

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(0);
    await expect(
      fs.readFile(path.join(wtPath, '.qwen-session'), 'utf8'),
    ).resolves.toBe('edited\n');
  });

  it('still reaps a stale worktree whose node_modules is a symlink (worktree.symlinkDirectories)', async () => {
    const target = path.join(repoRoot, 'node_modules', 'x');
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'i.js'), '//\n');
    const wtPath = await createAgentWorktree('agent-aabbccd');
    // The fixture's `node_modules/` ignore rule is directory-only, so git
    // lists the link as `?? node_modules` — the shape the fix exempts.
    // テスト用の `node_modules/` 無視ルールはディレクトリ限定（末尾 `/`）なので、シンボリックリンクは
    // 無視されず `?? node_modules` と表示される ── 修正で免除対象にした形がこれ。
    // 【補足】worktree.symlinkDirectories 設定は、node_modules などを元リポジトリへの
    // シンボリックリンクで共有して再インストールを省く機能。リンクはユーザーの作業ではない。
    // Windows ではディレクトリのシンボリックリンクに権限が要るため 'junction' を使う。
    await fs.symlink(
      path.join(repoRoot, 'node_modules'),
      path.join(wtPath, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await agePastCutoff(wtPath);
    worktreeServiceLogger.debug.mockClear();

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(1);
    // Reaping unlinks the symlink; the shared target must survive.
    // 削除はシンボリックリンク自体を外すだけで、共有されているリンク先は残っていなければならない。
    await expect(fs.access(path.join(target, 'i.js'))).resolves.toBeUndefined();
    // The waiver authorized an irreversible removal plus a branch delete and
    // destroyed the checkout that was its only evidence, so it has to name
    // the entry and the reason while they can still be read.
    // 免除は取り消せない削除とブランチ削除を許可し、しかも唯一の証拠であるチェックアウトを
    // 消してしまう。だから読めるうちに、免除したエントリと理由をログに残す必要がある。
    expect(worktreeServiceLogger.debug).toHaveBeenCalledWith(
      expect.stringContaining('waiving ?? node_modules (symlink)'),
    );
  });

  it('still reaps a stale worktree holding only a workspace package install', async () => {
    const wtPath = await createAgentWorktree('agent-aabbccd');
    // The fixture's `node_modules/` rule matches at any depth, so git
    // reports `!! packages/app/node_modules/` — a monorepo install.
    // テスト用の `node_modules/` ルールはどの階層にも一致するので、git は
    // `!! packages/app/node_modules/` と報告する ── モノレポの各パッケージにあるインストール結果。
    await fs.mkdir(path.join(wtPath, 'packages', 'app', 'node_modules', 'x'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(wtPath, 'packages', 'app', 'node_modules', 'x', 'i.js'),
      '//\n',
    );
    await agePastCutoff(wtPath);

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(1);
    await expect(fs.access(wtPath)).rejects.toThrow();
  });

  it('still reaps a stale worktree whose only content is one ignored file under a disposable root', async () => {
    // A file-level rule makes git list the entry with no trailing slash
    // (`!! dist/archive.zip`), so only the first-segment branch of
    // isDisposableIgnoredEntry can waive it — the nested branch requires
    // `endsWith('/')`. Every other disposable fixture yields a collapsed
    // `!! <name>/`, which the nested branch matches on its own, so without
    // this case deleting the first-segment branch leaves the suite green
    // while aged root `dist`/`coverage` checkouts stop being reapable. The
    // rule must be committed *before* the worktree exists: the worktree
    // branch has to carry it, or git reports `?? dist/` instead.
    // ファイル単位のルールだと git は末尾スラッシュ無しでエントリを表示する（`!! dist/archive.zip`）。
    // そのため isDisposableIgnoredEntry のうち「先頭セグメント（dist）で判定する分岐」しかこれを
    // 免除できない ── 入れ子用の分岐は `endsWith('/')` を要求するため。他の使い捨て出力のテストは
    // すべて `!! <名前>/` に畳まれた形になり入れ子用分岐だけで一致してしまうので、このケースが
    // 無いと先頭セグメント分岐を消しても全テストが緑のまま、ルート直下の `dist`/`coverage` を持つ
    // 古いチェックアウトが削除できなくなる。ルールは worktree を作る *前* にコミットしておくこと:
    // worktree のブランチがそのルールを持っていないと、git は代わりに `?? dist/` と報告する。
    await addIgnoreRule('*.zip');
    const wtPath = await createAgentWorktree('agent-aabbccd');
    await fs.mkdir(path.join(wtPath, 'dist'), { recursive: true });
    await fs.writeFile(path.join(wtPath, 'dist', 'archive.zip'), 'zip\n');
    await agePastCutoff(wtPath);
    worktreeServiceLogger.debug.mockClear();

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(1);
    await expect(fs.access(wtPath)).rejects.toThrow();
    expect(worktreeServiceLogger.debug).toHaveBeenCalledWith(
      expect.stringContaining(
        'waiving !! dist/archive.zip (disposable-output)',
      ),
    );
  });

  it('preserves a stale worktree holding a nested ignored directory outside the disposable set', async () => {
    const wtPath = await createAgentWorktree('agent-aabbccd');
    // `secret.env` matches at any depth; whether git collapses this to
    // `!! packages/app/` or lists the file, it is not disposable output.
    // `secret.env` はどの階層にも一致する。git が `!! packages/app/` に畳んでもファイルを
    // 個別に列挙しても、それは使い捨て出力ではない（＝作業ありとして残すべき）。
    await fs.mkdir(path.join(wtPath, 'packages', 'app'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(wtPath, 'packages', 'app', 'secret.env'),
      'AWS_KEY=x\n',
    );
    await agePastCutoff(wtPath);

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(0);
    await expect(
      fs.access(path.join(wtPath, 'packages', 'app', 'secret.env')),
    ).resolves.toBeUndefined();
  });

  it('preserves a stale worktree holding ignored work beside disposable output', async () => {
    // git emits ignored and untracked entries in traversal order, so the
    // realistic mixed checkout waives *first*: `!! node_modules/` and only
    // then `!! packages/app/secret.env`. A predicate that returned "no work"
    // on the first waiver instead of continuing the scan reads this checkout
    // as empty and destroys the secret, and every single-entry fixture above
    // stays green under that refactor.
    // git は無視・未追跡エントリを走査順に出力するので、現実的な混在チェックアウトでは免除対象が
    // *先に* 来る: まず `!! node_modules/`、その後で `!! packages/app/secret.env`。最初の免除で
    // 走査を続けずに「作業なし」を返してしまう判定関数は、このチェックアウトを空と読んで秘密を
    // 消してしまう。しかも上の単一エントリのテストはそのリファクタでも全部緑のまま。
    // 【補足】つまり「全エントリが免除対象のときだけ作業なし」というループの完走を検証している。
    const wtPath = await createAgentWorktree('agent-aabbccd');
    await fs.mkdir(path.join(wtPath, 'node_modules', 'x'), { recursive: true });
    await fs.writeFile(path.join(wtPath, 'node_modules', 'x', 'i.js'), '//\n');
    await fs.mkdir(path.join(wtPath, 'packages', 'app'), { recursive: true });
    await fs.writeFile(
      path.join(wtPath, 'packages', 'app', 'secret.env'),
      'AWS_KEY=x\n',
    );
    await agePastCutoff(wtPath);

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(0);
    await expect(
      fs.readFile(path.join(wtPath, 'packages', 'app', 'secret.env'), 'utf8'),
    ).resolves.toBe('AWS_KEY=x\n');
  });

  it('still reaps a stale worktree whose only content is an ignored .turbo symlink', async () => {
    // A bare (slashless) rule matches a symlink, so git reports `!! .turbo`:
    // the ignored arm of the exemption, with a name DISPOSABLE_IGNORED_ROOTS
    // does not cover. The shared fixture's `node_modules/` rule is
    // directory-only and yields `?? node_modules` instead, so without this
    // case narrowing the guard to `status === '??'` — or restricting the
    // exemption to disposable names — leaves the whole suite green.
    // スラッシュ無しのルールはシンボリックリンクにも一致するので、git は `!! .turbo` と報告する:
    // これは免除の「無視（ignored）」側の分岐で、しかも名前は DISPOSABLE_IGNORED_ROOTS に
    // 含まれない。共通フィクスチャの `node_modules/` ルールはディレクトリ限定なので代わりに
    // `?? node_modules` になる。よってこのケースが無いと、条件を `status === '??'` に狭めても、
    // 免除を使い捨て名に限定しても、全テストが緑のままになってしまう。
    await addIgnoreRule('.turbo');
    const cacheTarget = path.join(repoParent, 'turbo-cache');
    await fs.mkdir(cacheTarget);
    await fs.writeFile(path.join(cacheTarget, 't.json'), '{}\n');
    const wtPath = await createAgentWorktree('agent-aabbccd');
    await fs.symlink(
      cacheTarget,
      path.join(wtPath, '.turbo'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await agePastCutoff(wtPath);
    worktreeServiceLogger.debug.mockClear();

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(1);
    await expect(
      fs.access(path.join(cacheTarget, 't.json')),
    ).resolves.toBeUndefined();
    expect(worktreeServiceLogger.debug).toHaveBeenCalledWith(
      expect.stringContaining('waiving !! .turbo (symlink)'),
    );
  });

  it('preserves a stale worktree whose only content is a nested ignored file named coverage', async () => {
    // A slashless rule matches at any depth and git lists an ignored FILE
    // individually with no trailing slash (`!! packages/app/coverage`), so a
    // basename match alone must not class it as regenerable output —
    // `go test -coverprofile=coverage` writes exactly this. It has to be
    // nested: the root-level branch of isDisposableIgnoredEntry already
    // exempts `coverage` with or without a slash.
    // スラッシュ無しのルールはどの階層にも一致し、git は無視された「ファイル」を末尾スラッシュ無しで
    // 個別に列挙する（`!! packages/app/coverage`）。だから末尾名（basename）の一致だけで再生成可能な
    // 出力とみなしてはいけない ── `go test -coverprofile=coverage` はまさにこのファイルを書く
    // （計測結果というユーザーの成果物）。入れ子にしてあるのは、isDisposableIgnoredEntry の
    // ルート直下用の分岐が、スラッシュの有無にかかわらず `coverage` を既に免除してしまうため。
    await addIgnoreRule('coverage');
    const wtPath = await createAgentWorktree('agent-aabbccd');
    await fs.mkdir(path.join(wtPath, 'packages', 'app'), { recursive: true });
    await fs.writeFile(
      path.join(wtPath, 'packages', 'app', 'coverage'),
      'mode: set\n',
    );
    await agePastCutoff(wtPath);

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(0);
    await expect(
      fs.access(path.join(wtPath, 'packages', 'app', 'coverage')),
    ).resolves.toBeUndefined();
  });

  it('still reaps a stale worktree whose nested symlinkDirectories parent holds only links', async () => {
    // `symlinkConfiguredDirectories` accepts nested values and has to mkdir
    // the untracked parent (`git worktree add` does not create it), and
    // nothing writes an exclude rule for linked paths — so git collapses the
    // whole subtree to a single `?? tools/` that never names the link.
    // `symlinkConfiguredDirectories` は入れ子の値（例: tools/cache）も受け付け、未追跡の親
    // ディレクトリを自分で mkdir する必要がある（`git worktree add` は作らない）。リンクしたパスに
    // 除外ルールを書く処理も無いので、git はサブツリー全体を `?? tools/` 1 行に畳み、リンク自体の
    // 名前は出てこない。【補足】そのため判定側は畳まれたディレクトリの中身を自分で調べ、
    // 「子が全部シンボリックリンク」なら免除する必要がある。
    const cacheTarget = path.join(repoParent, 'tools-cache');
    await fs.mkdir(cacheTarget);
    await fs.writeFile(path.join(cacheTarget, 'f.txt'), 'x\n');
    const wtPath = await createAgentWorktree('agent-aabbccd');
    await fs.mkdir(path.join(wtPath, 'tools'));
    await fs.symlink(
      cacheTarget,
      path.join(wtPath, 'tools', 'cache'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await agePastCutoff(wtPath);

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(1);
    await expect(
      fs.access(path.join(cacheTarget, 'f.txt')),
    ).resolves.toBeUndefined();
  });

  it('still reaps a stale worktree whose *ignored* symlinkDirectories parent holds only links', async () => {
    // The same nested value under a repo that ignores the parent (`.cache/`
    // in `.gitignore`, `worktree.symlinkDirectories: [".cache/build"]`): git
    // collapses the wholly-ignored subtree to `!! .cache/` and never names
    // the link, so the collapsed arm has to answer for `!!` too. The `??`
    // case above pins only the untracked side, so narrowing that arm to
    // `status === '??'` would keep every existing case green while
    // `.cache/`-style checkouts silently became unreapable forever.
    // 上と同じ入れ子の設定値を、親ディレクトリを無視しているリポジトリ（`.gitignore` に `.cache/`、
    // `worktree.symlinkDirectories: [".cache/build"]`）で使う場合: git は全体が無視されたサブツリーを
    // `!! .cache/` に畳み、リンク名は出さない。よって畳まれたディレクトリ用の分岐は `!!` にも
    // 対応しなければならない。上の `??` のケースは未追跡側しか固定しないので、その分岐を
    // `status === '??'` に狭めても既存ケースは全部緑のまま、`.cache/` 型のチェックアウトが
    // 黙って永久に削除不能になってしまう。
    await addIgnoreRule('.cache/');
    const cacheTarget = path.join(repoParent, 'cache-build');
    await fs.mkdir(cacheTarget);
    await fs.writeFile(path.join(cacheTarget, 'o.txt'), 'x\n');
    const wtPath = await createAgentWorktree('agent-aabbccd');
    await fs.mkdir(path.join(wtPath, '.cache'));
    await fs.symlink(
      cacheTarget,
      path.join(wtPath, '.cache', 'build'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await agePastCutoff(wtPath);
    worktreeServiceLogger.debug.mockClear();

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(1);
    // Reaping unlinks the link; the shared target must survive.
    // 削除はリンクを外すだけで、共有されているリンク先は残っていなければならない。
    await expect(
      fs.access(path.join(cacheTarget, 'o.txt')),
    ).resolves.toBeUndefined();
    expect(worktreeServiceLogger.debug).toHaveBeenCalledWith(
      expect.stringContaining('waiving !! .cache/ (symlink)'),
    );
  });

  it('preserves a stale worktree holding a real file beside a nested symlink', async () => {
    // The collapsed-directory waiver has to stay symlink-only: one real file
    // beside the link is untracked work and must pin the checkout.
    // 畳まれたディレクトリへの免除はシンボリックリンクだけの場合に限らなければならない。
    // リンクの横に本物のファイルが 1 つでもあれば、それは未追跡の作業であり、チェックアウトを残す理由になる。
    const cacheTarget = path.join(repoParent, 'tools-cache');
    await fs.mkdir(cacheTarget);
    const wtPath = await createAgentWorktree('agent-aabbccd');
    await fs.mkdir(path.join(wtPath, 'tools'));
    await fs.symlink(
      cacheTarget,
      path.join(wtPath, 'tools', 'cache'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await fs.writeFile(path.join(wtPath, 'tools', 'notes.md'), 'keep\n');
    await agePastCutoff(wtPath);

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(0);
    await expect(
      fs.access(path.join(wtPath, 'tools', 'notes.md')),
    ).resolves.toBeUndefined();
  });

  // chmod-based denial needs POSIX semantics; Windows ACLs do not map, and
  // root with its DAC capabilities opens mode-000 directories without a
  // warning.
  // chmod による読み取り拒否は POSIX の権限モデルが前提。Windows の ACL には対応せず、
  // また root は DAC の特権でモード 000 のディレクトリも警告なしに開けてしまう。
  // 【補足】そのため arePermissionBitsEnforced() が false の環境ではスキップする。
  it.skipIf(!arePermissionBitsEnforced())(
    'preserves a stale worktree when the probe cannot enumerate a directory',
    async () => {
      // `git status` answers a directory it cannot open with a stderr
      // warning and exit 0, so the content is absent from stdout with no
      // line to keep it. Beside a waivable entry (the node_modules
      // symlink) that silent gap would let the sweep reach
      // removeUserWorktree over content the probe never saw.
      // `git status` は開けないディレクトリに対し stderr に警告を出すだけで終了コード 0 を返すので、
      // その中身は stdout に現れず、残す理由になる行も出ない。免除可能なエントリ（node_modules の
      // シンボリックリンク）と並ぶと、この黙った欠落により、判定処理が見ていない内容の上で
      // 掃除が removeUserWorktree まで進んでしまう。
      // 【補足】期待値: stderr に何か出たら「作業あり」とみなして残す（フェイルクローズ）。
      // .git や .gitignore が残り、`git worktree list` にも登録が残っていることまで確認する。
      const target = path.join(repoRoot, 'node_modules', 'x');
      await fs.mkdir(target, { recursive: true });
      await fs.writeFile(path.join(target, 'i.js'), '//\n');
      const wtPath = await createAgentWorktree('agent-aabbccd');
      await fs.symlink(
        path.join(repoRoot, 'node_modules'),
        path.join(wtPath, 'node_modules'),
        'dir',
      );
      await fs.mkdir(path.join(wtPath, 'locked'));
      await fs.writeFile(
        path.join(wtPath, 'locked', 'precious.txt'),
        'irreplaceable\n',
      );
      await fs.chmod(path.join(wtPath, 'locked'), 0o000);
      await agePastCutoff(wtPath);
      worktreeServiceLogger.debug.mockClear();

      try {
        const removed = await cleanupStaleAgentWorktrees(repoRoot);

        expect(removed).toBe(0);
        await expect(
          fs.access(path.join(wtPath, '.git')),
        ).resolves.toBeUndefined();
        await expect(
          fs.access(path.join(wtPath, '.gitignore')),
        ).resolves.toBeUndefined();
        const registered = execFileSync(
          'git',
          ['worktree', 'list', '--porcelain'],
          { cwd: repoRoot, encoding: 'utf8' },
        );
        expect(registered).toContain(`worktree ${wtPath}`);
        expect(worktreeServiceLogger.debug).toHaveBeenCalledWith(
          expect.stringContaining('reported on stderr'),
        );
      } finally {
        // Restore readability so afterEach can remove the fixture.
        // afterEach がフィクスチャを削除できるよう、読み取り権限を元に戻す。
        await fs.chmod(path.join(wtPath, 'locked'), 0o755);
      }
    },
  );

  it('preserves a stale worktree whose only content is an empty ignored directory', async () => {
    // git lists empty *ignored* directories (never empty untracked ones), so
    // the collapsed arm can be reached with zero children — where "every
    // child is a symlink" is vacuously true. `build` is not in
    // DISPOSABLE_IGNORED_ROOTS, so without the at-least-one-link requirement
    // this checkout is waived, reaped, and the breadcrumb names an exemption
    // (`symlink`) that does not exist in it.
    // git は空の *無視* ディレクトリを列挙する（空の未追跡ディレクトリは決して列挙しない）ので、
    // 畳まれたディレクトリ用の分岐に子が 0 個の状態で到達しうる ── そのとき「子がすべて
    // シンボリックリンク」は空集合に対して自明に真（vacuously true）になってしまう。`build` は
    // DISPOSABLE_IGNORED_ROOTS に含まれないので、「少なくとも 1 つはリンクがある」という条件が
    // 無いとこのチェックアウトは免除・削除され、しかもログには実在しない免除理由（`symlink`）が出る。
    await addIgnoreRule('build/');
    const wtPath = await createAgentWorktree('agent-aabbccd');
    await fs.mkdir(path.join(wtPath, 'build'));
    await agePastCutoff(wtPath);
    worktreeServiceLogger.debug.mockClear();

    const removed = await cleanupStaleAgentWorktrees(repoRoot);

    expect(removed).toBe(0);
    await expect(
      fs.access(path.join(wtPath, 'build')),
    ).resolves.toBeUndefined();
    expect(worktreeServiceLogger.debug).not.toHaveBeenCalledWith(
      expect.stringContaining('waiving !! build/ (symlink)'),
    );
  });

  it('reads a directory with no .git of its own as dirty, not as the enclosing repo', async () => {
    // A path inside a valid repo whose own .git is gone (a sweep's rm that
    // threw partway): without the guard, git's upward discovery answers
    // about the enclosing repo — which is clean here — and would read as
    // "no work", authorizing the destructive sinks this predicate gates.
    // 有効なリポジトリの中にありながら自分の .git を失ったパス（掃除の rm が途中で例外を投げた
    // 場合など）: ガードが無いと git は上位ディレクトリへ遡って .git を探し、外側のリポジトリ
    // ── ここではクリーン ── について答えてしまう。すると「作業なし」と読まれ、この判定関数が
    // 守っている破壊的な処理（削除）を許可してしまう。だから「作業あり」（true）を期待する。
    const orphan = path.join(repoRoot, 'orphaned-worktree');
    await fs.mkdir(orphan);
    await expect(worktreeHasWork(orphan)).resolves.toBe(true);
  });
});

// 【補足】worktreeHasWork 単体: git リポジトリですらない一時ディレクトリを渡したとき、
// git が失敗しても「作業なし」ではなく「作業あり」（true）を返す＝フェイルクローズ
// （fail-closed: 判断できない時は安全側＝削除しない側に倒す）であることを確認する。
describe('worktreeHasWork', () => {
  it('fails closed on a path git cannot read as a worktree', async () => {
    const dir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-haswork-')),
    );
    try {
      await expect(worktreeHasWork(dir)).resolves.toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
