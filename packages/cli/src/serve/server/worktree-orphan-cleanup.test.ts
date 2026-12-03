/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Delegation coverage for `executeWorktreeCleanup`'s has-work gate
 * (#12758): the daemon reaper must consult the shared core predicate
 * (`worktreeHasWork`), so a checkout whose only content is git-ignored
 * is preserved while one holding only disposable build output stays
 * reaping. Real git fixture — the behavior under test is the exact
 * status argv, which a mocked stand-in cannot see.
 *
 * 日本語
 * `executeWorktreeCleanup` の「作業あり（has-work）ゲート」が判定を委譲していることの検証（#12758）:
 * デーモンの刈り取り処理（reaper）は共通の core 述語（`worktreeHasWork`）を参照しなければならない。
 * そうすることで、中身が git-ignore されたファイルだけのチェックアウトは保全され、使い捨てのビルド成果物
 * だけを持つチェックアウトは引き続き刈り取られる。本物の git を使ったフィクスチャ — 検証対象は git status に
 * 渡す正確な引数（argv）であり、モックの代役ではそれを観測できないため。
 */
// 【補足】このファイルの役割: worktree-orphan-cleanup.ts の executeWorktreeCleanup()（セッション記録の削除・
// アーカイブ後に、そのセッションの git worktree チェックアウトを「スナップショットを取ってから削除」または
// 「保全（preserve）」する処理）のテスト。本物の git リポジトリを一時ディレクトリに作って検証する。
// 基本方針は「ユーザーの作業を絶対に失わない」こと:
// - 作業のあるチェックアウトはスナップショット（tar.gz + .json）を取ってから削除する（P6 U3）
// - 手付かず（pristine）のもの、使い捨てのビルド成果物だけのものはスナップショット無しで削除する
// - スナップショットで忠実に表現できない状態（index だけにある変更、assume-unchanged / skip-worktree で
//   隠れた変更、サブモジュール、進行中の merge / bisect など）は削除せず保全する
// - スナップショット取得中に起きた変更（エディタの自動保存など）を検知したら削除しない
// - 「持ち込み（carried）オーバーレイ」（worktree 作成時に元のチェックアウトからコピーした未コミット変更）は、
//   持ち込み元がまだ同じ内容を保持している間だけ作業とみなさず、スナップショット無しで回収する
// テスト名の R5-4・P6 U3・S6-1 などはレビュー指摘・設計項目の番号への参照と思われる【推測】。
// 本番の呼び出し元は保持数上限による退避（worktree-retention.ts）やセッション削除時の孤児クリーンアップ。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  GitWorktreeService,
  readWorktreeSnapshotMeta,
  restoreWorktreeSnapshot,
  writeWorktreeSessionMarker,
  type WorktreeSession,
} from '@qwen-code/qwen-code-core';
import {
  checkoutChangeDigestForTesting,
  executeWorktreeCleanup,
  type WorktreeCleanupPlan,
} from './worktree-orphan-cleanup.js';

// 【補足】以下は vi.hoisted() で作る「障害注入／一時停止ゲート」の設定群。巻き上げられる vi.mock() の
// ファクトリから参照され、各テストが active を設定したときだけ動作する（afterEach で必ず解除）。
// - sourceHashGate: 持ち込み元の large-carry.bin のハッシュ計算中に処理を一時停止させ、その間に
//   テストが worktree へファイルを書き込めるようにする（started で開始を通知、resume で再開）
// - digestReadFailure: チェックアウトの変更ダイジェスト計算（secret.env の同一性計算）を指定回数失敗させる。
//   afterCapture はスナップショット取得「後」から失敗を有効にするための予約
// - carriedSourceVerification: 持ち込み元の検証直後にコールバックを呼び、持ち込み元を書き換えさせる
// - captureInconsistent: スナップショット結果を「チェックアウトと一致しない」に改ざんする
// - archiveVerificationGate: アーカイブ内容の検証成功直後に一時停止し、その間に git 操作を始めさせる
const sourceHashGate = vi.hoisted(() => ({
  active: undefined as
    | { source: string; started: () => void; resume: Promise<void> }
    | undefined,
}));
const digestReadFailure = vi.hoisted(() => ({
  active: undefined as { source: string; remaining: number } | undefined,
  afterCapture: undefined as { source: string; remaining: number } | undefined,
}));
const carriedSourceVerification = vi.hoisted(() => ({
  active: undefined as { source: string; afterCheck: () => void } | undefined,
}));
const captureInconsistent = vi.hoisted(() => ({ active: false }));
const archiveVerificationGate = vi.hoisted(() => ({
  active: undefined as
    | {
        worktreePath: string;
        started: () => void;
        resume: Promise<void>;
      }
    | undefined,
}));
// 【補足】runGit の部分モック。本物の git 実行は先に開始しておき（pending）、ゲートが有効で
// large-carry.bin の hash-object なら、結果を返す前に一時停止する。
vi.mock(
  '@qwen-code/qwen-code-core/utils/git-branches.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/git-branches.js')
      >();
    return {
      ...actual,
      runGit: async (...args: Parameters<typeof actual.runGit>) => {
        const pending = actual.runGit(...args);
        const gate = sourceHashGate.active;
        if (
          gate &&
          args[0] === gate.source &&
          args[1].includes('hash-object') &&
          args[1].includes('large-carry.bin')
        ) {
          gate.started();
          await gate.resume;
        }
        return pending;
      },
    };
  },
);

// 【補足】core パッケージの部分モック。スナップショット取得・持ち込み元検証・持ち込み同一性計算の 3 関数を、
// 本物を呼びつつ上記のゲート／障害注入を差し込むラッパーに置き換える。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    captureWorktreeSnapshot: async (
      ...args: Parameters<typeof actual.captureWorktreeSnapshot>
    ) => {
      const result = await actual.captureWorktreeSnapshot(...args);
      if (digestReadFailure.afterCapture) {
        digestReadFailure.active = digestReadFailure.afterCapture;
        digestReadFailure.afterCapture = undefined;
      }
      return captureInconsistent.active
        ? { ...result, checkoutMatchesCapture: false }
        : result;
    },
    carriedOverlayStillHeldBySource: async (
      ...args: Parameters<typeof actual.carriedOverlayStillHeldBySource>
    ) => {
      const held = await actual.carriedOverlayStillHeldBySource(...args);
      const gate = carriedSourceVerification.active;
      if (gate && args[0] === gate.source) gate.afterCheck();
      return held;
    },
    computeCarriedIdentities: async (
      worktreePath: string,
      paths: readonly string[],
    ) => {
      const pending = actual.computeCarriedIdentities(worktreePath, paths);
      const failure = digestReadFailure.active;
      if (
        failure &&
        worktreePath === failure.source &&
        paths.includes('secret.env') &&
        failure.remaining > 0
      ) {
        failure.remaining -= 1;
        throw new Error('injected digest read failure');
      }
      const gate = sourceHashGate.active;
      if (
        gate &&
        worktreePath === gate.source &&
        paths.includes('large-carry.bin')
      ) {
        gate.started();
        await gate.resume;
      }
      return pending;
    },
  };
});

// 【補足】スナップショット検証（verifyRestoredWorktreeSnapshot）の部分モック。検証が成功した直後に
// archiveVerificationGate で一時停止できるようにする。
vi.mock(
  '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
      >();
    return {
      ...actual,
      verifyRestoredWorktreeSnapshot: async (
        ...args: Parameters<typeof actual.verifyRestoredWorktreeSnapshot>
      ) => {
        const result = await actual.verifyRestoredWorktreeSnapshot(...args);
        const gate = archiveVerificationGate.active;
        if (result && gate && args[0].worktreePath === gate.worktreePath) {
          gate.started();
          await gate.resume;
        }
        return result;
      },
    };
  },
);

// 【補足】git コマンドを同期実行するヘルパー（出力は捨てる。失敗時は例外）。
function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

describe('executeWorktreeCleanup — has-work gate (#12758)', () => {
  // 【補足】本物の git と 256 MiB 級のファイルを扱うテストがあるため、タイムアウトを 30 秒に延ばす。
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

  // Repo sits one level down so afterEach removes the worktrees dir and
  // any siblings wholesale.
  // リポジトリを 1 階層下に置くことで、afterEach が worktrees ディレクトリや兄弟ディレクトリをまとめて削除できる。
  let repoParent: string;
  let repoRoot: string;
  let caseSensitiveFilesystem: boolean;

  // 【補足】そのセッションのスナップショット本体（*.worktree-snapshot.tar.gz）と、メタデータ（*.json）の
  // パス一覧を返すヘルパー。スナップショットはサイドカーと同じ repoParent に作られる。
  function archives(sessionId: string): string[] {
    return fs
      .readdirSync(repoParent)
      .filter(
        (n) =>
          n.startsWith(`${sessionId}.`) &&
          n.endsWith('.worktree-snapshot.tar.gz'),
      )
      .map((n) => path.join(repoParent, n));
  }

  function archiveMetas(sessionId: string): string[] {
    return fs
      .readdirSync(repoParent)
      .filter(
        (n) =>
          n.startsWith(`${sessionId}.`) &&
          n.endsWith('.worktree-snapshot.json'),
      )
      .map((n) => path.join(repoParent, n));
  }

  // 【補足】各テストの前に、.gitignore（secret.env と node_modules/）だけをコミットしたリポジトリを作る。
  // core.excludesFile を空ファイルにして開発者のグローバル ignore 設定の影響を排除し、
  // ファイルシステムが大文字小文字を区別するかを調べておく（.GIT / .QWEN-SESSION のテストで使う）。
  beforeEach(() => {
    repoParent = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-orphan-cleanup-')),
    );
    repoRoot = path.join(repoParent, 'repo');
    fs.mkdirSync(repoRoot);
    git(repoRoot, 'init', '-q');
    // Name the initial branch without `git init -b` (git < 2.28 lacks it).
    // `git init -b` を使わずに初期ブランチ名を設定する（git 2.28 未満には -b が無いため）。
    git(repoRoot, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(repoRoot, 'config', 'user.email', 't@e.com');
    git(repoRoot, 'config', 'user.name', 't');
    git(repoRoot, 'config', 'commit.gpgsign', 'false');
    const emptyExcludes = path.join(repoParent, 'empty-excludes');
    fs.writeFileSync(emptyExcludes, '');
    git(repoRoot, 'config', 'core.excludesFile', emptyExcludes);
    fs.writeFileSync(
      path.join(repoRoot, '.gitignore'),
      'secret.env\nnode_modules/\n',
    );
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-qm', 'init', '--no-verify');
    const caseProbe = path.join(repoRoot, 'case-probe');
    fs.writeFileSync(caseProbe, '');
    caseSensitiveFilesystem = !fs.existsSync(path.join(repoRoot, 'CASE-PROBE'));
    fs.rmSync(caseProbe);
  });

  afterEach(() => {
    sourceHashGate.active = undefined;
    digestReadFailure.active = undefined;
    digestReadFailure.afterCapture = undefined;
    carriedSourceVerification.active = undefined;
    captureInconsistent.active = false;
    archiveVerificationGate.active = undefined;
    fs.rmSync(repoParent, { recursive: true, force: true });
  });

  // 【補足】main から worktree を作り、セッションマーカーを書き、クリーンアップ計画（WorktreeCleanupPlan）を
  // 組み立てるヘルパー。本番では preclassifyWorktreeCleanup() が作る計画を、ここでは手で作っている。
  // lockKey は所有権ロックのキーで、realpath 済みの worktree パス。
  async function planFor(slug: string): Promise<WorktreeCleanupPlan> {
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree(slug, 'main');
    expect(result.success).toBe(true);
    const worktreePath = fs.realpathSync(result.worktree!.path);
    const sessionId = `session-${slug}`;
    await writeWorktreeSessionMarker(worktreePath, sessionId);
    const sidecar: WorktreeSession = {
      slug,
      worktreePath,
      worktreeBranch: result.worktree!.branch,
      originalCwd: repoRoot,
      originalBranch: 'main',
      originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim(),
    };
    return {
      sessionId,
      sidecar,
      sidecarPath: path.join(repoParent, `${sessionId}.worktree.json`),
      lockKey: worktreePath,
    };
  }

  // 【補足】スナップショット（tar.gz）の書き込みが始まったのを 5ms 間隔のポーリングで検知し、その瞬間に
  // edit() を実行するヘルパー。「取得中にエディタが自動保存した」状況を再現する。
  // 一時ファイル（*.worktree-snapshot.tar.gz.*.tmp）が 1 MiB 以上になった時点を「取得開始」とみなす。
  // 戻り値の edited() で実際に編集できたかを確認し、stop() でタイマーを止める。
  function editAtCaptureStart(sessionId: string, edit: () => void) {
    let edited = false;
    const timer = setInterval(() => {
      const name = fs
        .readdirSync(repoParent)
        .find(
          (entry) =>
            entry.startsWith(`${sessionId}.`) &&
            entry.includes('.worktree-snapshot.tar.gz.') &&
            entry.endsWith('.tmp'),
        );
      let captureStarted = false;
      try {
        // Wait until the large payload is streaming, not just creation of the
        // temp output: the small edited entries have then already been read.
        // 一時出力ファイルが作られただけでなく、大きなペイロードが書き込まれている最中になるまで待つ:
        // そうなれば、編集対象の小さなエントリは既に読み込み済みになっている。
        captureStarted =
          name !== undefined &&
          fs.statSync(path.join(repoParent, name)).size >= 1024 * 1024;
      } catch {
        return;
      }
      if (!captureStarted) return;
      clearInterval(timer);
      edit();
      edited = true;
    }, 5);
    return {
      edited: () => edited,
      stop: () => clearInterval(timer),
    };
  }

  // 【補足】中身が git-ignore されたファイル（secret.env）だけでも「作業あり」とみなし、スナップショットを取ってから
  // 削除すること。ログにアーカイブの完全なパスが出ること、スナップショットから復元すると secret.env が戻ることも確認する。
  it('snapshots then deletes a checkout whose only content is git-ignored (P6 U3)', async () => {
    // A longer session id keeps the archive path ABOVE safeLogValue's 82-char
    // budget, so the no-truncation assertion stays load-bearing (M37). The
    // agent- prefix is reserved for the agent-<7hex> shape, so use a plain
    // longer slug.
    // 長めのセッション ID にして、アーカイブのパスが safeLogValue の 82 文字の上限を「超える」ようにし、
    // 「切り詰めない」アサーションが意味を持つようにする（M37）。agent- 接頭辞は agent-<7桁の16進> の形に
    // 予約されているので、普通の長い slug を使う。
    const slug = 'snapshot-pointer-long';
    const plan = await planFor(slug);
    fs.writeFileSync(path.join(plan.lockKey, 'secret.env'), 'AWS_KEY=x\n');

    // The snapshot log line is the only durable pointer to the archive until
    // U5 lands: pin that it names the FULL archive path (round-7).
    // U5 が実装されるまで、スナップショットのログ行がアーカイブへの唯一の永続的な手がかりである:
    // そのログがアーカイブの「完全な」パスを示すことを固定する（round-7）。
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let logged = '';
    try {
      await executeWorktreeCleanup(plan);
    } finally {
      // Read the calls BEFORE mockRestore — restore resets the mock state.
      // mockRestore の「前に」呼び出し履歴を読む — restore するとモックの状態がリセットされるため。
      logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      stderrSpy.mockRestore();
    }
    expect(logged).toContain(
      `worktree cleanup snapshotted checkout action=delete`,
    );
    expect(logged).toContain(
      `snapshot=${JSON.stringify(archives(plan.sessionId)[0])}`,
    );

    // P6: the ignored work is preserved in a snapshot, then the checkout is
    // deleted (snapshot-then-delete replaces the old permanent preserve).
    // P6: ignore されたファイルの作業はスナップショットに保存され、その後チェックアウトは削除される
    // （「スナップショットしてから削除」が、以前の「永久に保全」を置き換えた）。
    expect(fs.existsSync(plan.lockKey)).toBe(false);
    expect(archives(plan.sessionId).length > 0).toBe(true);
    expect(archiveMetas(plan.sessionId).length > 0).toBe(true);
    const restored = path.join(repoParent, 'restored-ignored-work');
    git(repoRoot, 'worktree', 'add', '--detach', restored, 'HEAD');
    const snapshotMeta = await readWorktreeSnapshotMeta(
      archiveMetas(plan.sessionId)[0],
    );
    await restoreWorktreeSnapshot(
      archives(plan.sessionId)[0],
      restored,
      snapshotMeta,
    );
    expect(fs.readFileSync(path.join(restored, 'secret.env'), 'utf8')).toBe(
      'AWS_KEY=x\n',
    );
  });

  // 【補足】node_modules のような使い捨てのビルド成果物だけなら、従来どおり削除すること（作業とみなさない）。
  it('still removes a checkout holding only disposable build output', async () => {
    const plan = await planFor('agent-aabbccd');
    fs.mkdirSync(path.join(plan.lockKey, 'node_modules', 'x'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(plan.lockKey, 'node_modules', 'x', 'i.js'),
      '//\n',
    );

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(false);
  });

  // 【補足】「未マージのコミットがあるか」の判定は、worktree 作成時の基点（worktreeBase）を基準にすること。
  // 兄弟チェックアウトの HEAD から作った worktree で originalHeadCommit（リポジトリトップの HEAD）を基準にすると、
  // クリーンなのに未マージと誤判定され永久に残ってしまう。
  it('judges unmerged commits against worktreeBase, not originalHeadCommit (R5-4)', async () => {
    // The branch-route shape: a detached worktree created at a sibling
    // checkout's HEAD records originalHeadCommit = repo top HEAD. The
    // reaper must pass the CREATION base to removeUserWorktree — with the
    // repo top HEAD the clean checkout reads as unmerged and is preserved
    // forever after the session record is already gone.
    // ブランチルートの形: 兄弟チェックアウトの HEAD で作られた detached worktree は、originalHeadCommit として
    // リポジトリトップの HEAD を記録する。刈り取り処理は removeUserWorktree に「作成時の」基点を渡さなければならない —
    // リポジトリトップの HEAD を渡すと、クリーンなチェックアウトが未マージと判定され、セッション記録が既に消えた後も
    // 永久に保全されてしまう。
    const service = new GitWorktreeService(repoRoot);
    const rootHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    const sibling = await service.createUserWorktree('sibling', 'main', {
      detached: true,
    });
    expect(sibling.success).toBe(true);
    const siblingPath = sibling.worktree!.path;
    fs.writeFileSync(path.join(siblingPath, 'ahead.txt'), 'ahead\n');
    git(siblingPath, 'add', 'ahead.txt');
    git(siblingPath, 'commit', '-qm', 'sibling work', '--no-verify');
    const siblingHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: siblingPath,
      encoding: 'utf8',
    }).trim();
    expect(siblingHead).not.toBe(rootHead);
    const created = await service.createUserWorktree('task-base', siblingHead, {
      detached: true,
    });
    expect(created.success).toBe(true);
    const worktreePath = fs.realpathSync(created.worktree!.path);
    const sessionId = 'session-task-base';
    await writeWorktreeSessionMarker(worktreePath, sessionId);
    const plan: WorktreeCleanupPlan = {
      sessionId,
      sidecar: {
        slug: 'task-base',
        worktreePath,
        worktreeBranch: '',
        originalCwd: repoRoot,
        originalBranch: 'main',
        originalHeadCommit: rootHead,
        worktreeBase: siblingHead,
      },
      sidecarPath: path.join(repoParent, `${sessionId}.worktree.json`),
      lockKey: worktreePath,
    };

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(worktreePath)).toBe(false);
  });

  // 【補足】「持ち込み（carryDirtyState）」付きで worktree を作り、計画を組み立てるヘルパー。
  // recordOverlay=true ならサイドカーに carriedEntries（持ち込んだパスと内容の同一性）を記録し、
  // false なら古い形式のサイドカー（持ち込み記録なし）を模擬する。
  async function carriedPlan(
    slug: string,
    recordOverlay: boolean,
  ): Promise<WorktreeCleanupPlan> {
    // A dirty source: a tracked edit plus an untracked file, both carried
    // into a detached session worktree. The overlay is the checkout's only
    // content (no commit was added inside it).
    // 汚れた（dirty）持ち込み元: 追跡ファイルの編集と未追跡ファイルの両方を、detached のセッション worktree に
    // 持ち込む。オーバーレイがチェックアウトの唯一の中身である（worktree 内ではコミットを追加していない）。
    fs.writeFileSync(path.join(repoRoot, 'carry.txt'), 'carried-untracked\n');
    fs.appendFileSync(path.join(repoRoot, '.gitignore'), 'extra-rule\n');
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree(slug, 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(result.success).toBe(true);
    const carriedEntries = result.carriedEntries!;
    expect(carriedEntries.length).toBeGreaterThan(0);
    const worktreePath = fs.realpathSync(result.worktree!.path);
    const sessionId = `session-${slug}`;
    await writeWorktreeSessionMarker(worktreePath, sessionId);
    const sidecar: WorktreeSession = {
      slug,
      worktreePath,
      worktreeBranch: '',
      originalCwd: repoRoot,
      originalBranch: 'main',
      originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim(),
      ...(recordOverlay ? { carriedEntries } : {}),
    };
    return {
      sessionId,
      sidecar,
      sidecarPath: path.join(repoParent, `${sessionId}.worktree.json`),
      lockKey: worktreePath,
    };
  }

  // 【補足】持ち込み元の検証（256 MiB のファイルのハッシュ計算）の最中に worktree へ新しいファイルが保存された場合、
  // その変更を検知してチェックアウトを削除しないこと。sourceHashGate で検証を一時停止させ、その間に書き込む。
  it('preserves a new file written while the carry source is verified', async () => {
    fs.writeFileSync(
      path.join(repoRoot, 'large-carry.bin'),
      randomBytes(256 * 1024 * 1024),
    );
    const plan = await carriedPlan('carried-late-file', true);
    let sourceStarted!: () => void;
    let releaseSource!: () => void;
    const started = new Promise<void>((resolve) => {
      sourceStarted = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      releaseSource = resolve;
    });
    sourceHashGate.active = {
      source: repoRoot,
      started: sourceStarted,
      resume,
    };
    const cleanup = executeWorktreeCleanup(plan);
    try {
      await started;
      fs.writeFileSync(
        path.join(plan.lockKey, 'editor-draft.txt'),
        'saved-now\n',
      );
    } finally {
      releaseSource();
      sourceHashGate.active = undefined;
      await cleanup;
    }
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(
      fs.readFileSync(path.join(plan.lockKey, 'editor-draft.txt'), 'utf8'),
    ).toBe('saved-now\n');
  });

  // 【補足】削除直前のコールバック beforeRemoval の待機中に書き込まれたファイルも検知し、スナップショットは作るが
  // チェックアウトは削除しない（removed=false）こと。
  it('preserves a file written while beforeRemoval is pending', async () => {
    const plan = await planFor('callback-late-file');
    let notifyCallbackStarted!: () => void;
    let releaseCallback!: () => void;
    const callbackStarted = new Promise<void>((resolve) => {
      notifyCallbackStarted = resolve;
    });
    const resumeCallback = new Promise<void>((resolve) => {
      releaseCallback = resolve;
    });
    const cleanup = executeWorktreeCleanup(plan, {
      requireSnapshot: true,
      beforeRemoval: async () => {
        notifyCallbackStarted();
        await resumeCallback;
        return true;
      },
    });
    try {
      await callbackStarted;
      fs.writeFileSync(
        path.join(plan.lockKey, 'late-callback.txt'),
        'saved-after-ack\n',
      );
    } finally {
      releaseCallback();
    }

    const outcome = await cleanup;

    expect(outcome.removed).toBe(false);
    expect(archives(plan.sessionId)).toHaveLength(1);
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(
      fs.readFileSync(path.join(plan.lockKey, 'late-callback.txt'), 'utf8'),
    ).toBe('saved-after-ack\n');
  });

  // 【補足】beforeRemoval（紐付けコールバック）の後に、物理削除前のガード（beforePhysicalRemoval）と
  // 内容（バイト）のガードを再実行すること。beforePhysicalRemoval が 2 回呼ばれ、コールバック中の書き込みで
  // 削除が中止されることを確認する。
  it('revalidates physical and byte guards after the binding callback', async () => {
    const plan = await planFor('binding-callback-late-file');
    let physicalChecks = 0;
    const outcome = await executeWorktreeCleanup(plan, {
      requireSnapshot: true,
      beforePhysicalRemoval: async () => {
        physicalChecks += 1;
        return true;
      },
      beforeRemoval: async () => {
        expect(physicalChecks).toBe(1);
        fs.writeFileSync(
          path.join(plan.lockKey, 'late-after-binding.txt'),
          'saved-after-binding\n',
        );
        return true;
      },
    });

    expect(physicalChecks).toBe(2);
    expect(outcome.removed).toBe(false);
    expect(archives(plan.sessionId)).toHaveLength(1);
    expect(
      fs.readFileSync(
        path.join(plan.lockKey, 'late-after-binding.txt'),
        'utf8',
      ),
    ).toBe('saved-after-binding\n');
  });

  // 【補足】アーカイブ検証の後、削除の前に git bisect のような git 操作が始まった場合、削除しないこと
  // （スナップショットは作成済みで返す）。進行中の git 操作の状態（BISECT_START）はスナップショットに含まれないため。
  it('preserves a Git operation started after archive verification', async () => {
    const plan = await planFor('late-bisect-after-verification');
    let notifyStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    archiveVerificationGate.active = {
      worktreePath: plan.lockKey,
      started: notifyStarted,
      resume,
    };
    const cleanup = executeWorktreeCleanup(plan, { requireSnapshot: true });
    try {
      await started;
      git(plan.lockKey, 'bisect', 'start');
    } finally {
      release();
      archiveVerificationGate.active = undefined;
    }

    const outcome = await cleanup;

    expect(outcome.removed).toBe(false);
    expect(outcome.snapshot).toBeDefined();
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd: plan.lockKey,
      encoding: 'utf8',
    }).trim();
    expect(
      fs.existsSync(path.resolve(plan.lockKey, gitDir, 'BISECT_START')),
    ).toBe(true);
  });

  // 【補足】持ち込みのみ（スナップショット無しで削除できるはず）のチェックアウトで、検証中に assume-unchanged ビットを
  // 立てて隠れた編集が行われた場合、それを検知して削除もスナップショットもせず保全し、インシデントログを出すこと。
  // チェックアウトの状態（ダイジェスト・インデックスのビット・ファイル内容）は一切変えない。
  it('preserves a hidden edit before a bare carried-only deletion', async () => {
    fs.writeFileSync(path.join(repoRoot, 'victim.txt'), 'clean-at-gate\n');
    git(repoRoot, 'add', 'victim.txt');
    git(repoRoot, 'commit', '-qm', 'bare hidden-index fixture', '--no-verify');
    fs.writeFileSync(
      path.join(repoRoot, 'large-carry.bin'),
      randomBytes(256 * 1024 * 1024),
    );
    const plan = await carriedPlan('carried-hidden-bare-edit', true);
    const beforeDigest = await checkoutChangeDigestForTesting(plan.lockKey);
    let sourceStarted!: () => void;
    let releaseSource!: () => void;
    const started = new Promise<void>((resolve) => {
      sourceStarted = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      releaseSource = resolve;
    });
    sourceHashGate.active = {
      source: repoRoot,
      started: sourceStarted,
      resume,
    };
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let incidentLog = '';
    const cleanup = executeWorktreeCleanup(plan);
    try {
      await started;
      git(
        plan.lockKey,
        'update-index',
        '--assume-unchanged',
        '--',
        'victim.txt',
      );
      fs.writeFileSync(
        path.join(plan.lockKey, 'victim.txt'),
        'hidden-bare-edit\n',
      );
    } finally {
      releaseSource();
      sourceHashGate.active = undefined;
      try {
        await cleanup;
      } finally {
        incidentLog = stderrSpy.mock.calls
          .map((call) => String(call[0]))
          .join('');
        stderrSpy.mockRestore();
      }
    }
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(archives(plan.sessionId)).toHaveLength(0);
    expect(incidentLog).toContain('hidden index bit appeared during cleanup');
    expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(
      beforeDigest,
    );
    expect(
      execFileSync('git', ['ls-files', '-v', '--', 'victim.txt'], {
        cwd: plan.lockKey,
        encoding: 'utf8',
      }).startsWith('h '),
    ).toBe(true);
    expect(fs.readFileSync(path.join(plan.lockKey, 'victim.txt'), 'utf8')).toBe(
      'hidden-bare-edit\n',
    );
  });

  // 【補足】チェックアウトの変更ダイジェストの読み取りが失敗した場合（初回／最終／両方）、変化を確認できないので
  // フェイルクローズで保全すること（スナップショットは作るが削除しない）。
  it.each(['initial', 'final', 'both'])(
    'preserves a carried checkout when the %s digest read fails',
    async (point) => {
      if (point === 'final') {
        fs.writeFileSync(
          path.join(repoRoot, 'large-carry.bin'),
          randomBytes(16 * 1024),
        );
      }
      const plan = await carriedPlan(`digest-${point}`, true);
      const ignoredFile = path.join(plan.lockKey, 'secret.env');
      fs.writeFileSync(ignoredFile, 'digest-exercise\n');
      const before = await checkoutChangeDigestForTesting(plan.lockKey);
      expect(before).not.toBeNull();
      let fault!: { source: string; remaining: number };
      if (point === 'final') {
        fault = { source: plan.lockKey, remaining: 1 };
        digestReadFailure.afterCapture = fault;
      }
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const cleanup = executeWorktreeCleanup(plan);
      let incidentLog = '';
      try {
        if (point !== 'final') {
          fault = {
            source: plan.lockKey,
            remaining: point === 'both' ? 2 : 1,
          };
          digestReadFailure.active = fault;
        }
        await cleanup;
      } finally {
        sourceHashGate.active = undefined;
        digestReadFailure.active = undefined;
        digestReadFailure.afterCapture = undefined;
        incidentLog = stderrSpy.mock.calls
          .map((call) => String(call[0]))
          .join('');
        stderrSpy.mockRestore();
      }
      expect(fault.remaining).toBe(0);
      expect(fs.existsSync(plan.lockKey)).toBe(true);
      expect(archives(plan.sessionId)).toHaveLength(1);
      expect(incidentLog).toContain(
        'checkout changed during cleanup (or its change digest is unreadable)',
      );
      expect(fs.readFileSync(ignoredFile, 'utf8')).toBe('digest-exercise\n');
      expect(
        fs.readFileSync(path.join(plan.lockKey, 'carry.txt'), 'utf8'),
      ).toBe('carried-untracked\n');
      expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(before);
    },
  );

  // 【補足】スナップショット取得の結果が「現在のチェックアウトと一致しない」と報告された場合は削除しないこと。
  it('preserves the checkout when the returned capture is not current', async () => {
    const plan = await planFor('capture-not-current');
    fs.writeFileSync(path.join(plan.lockKey, 'secret.env'), 'keep-me\n');
    const before = await checkoutChangeDigestForTesting(plan.lockKey);
    captureInconsistent.active = true;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let incidentLog = '';
    try {
      await executeWorktreeCleanup(plan);
    } finally {
      captureInconsistent.active = false;
      incidentLog = stderrSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      stderrSpy.mockRestore();
    }
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.readFileSync(path.join(plan.lockKey, 'secret.env'), 'utf8')).toBe(
      'keep-me\n',
    );
    expect(archives(plan.sessionId)).toHaveLength(1);
    expect(incidentLog).toContain('checkout changed during capture');
    expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(before);
  });

  // 【補足】サイドカーに持ち込み記録があり、中身が手付かずの持ち込みコピーだけなら、スナップショット無しで
  // 回収（削除）すること（持ち込み元がまだ同じ内容を持っているので失われない）。
  it('collects a carried-only checkout when the sidecar records the overlay (R9-6)', async () => {
    const plan = await carriedPlan('carried-collect', true);

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(false);
    // A pristine carried overlay is collected WITHOUT a snapshot — the source
    // checkout still holds it. Dropping the gate's carriedEntries argument
    // would read the overlay as work and write an archive instead.
    // 手付かずの持ち込みオーバーレイはスナップショット「無し」で回収される — 持ち込み元のチェックアウトがまだ
    // 保持しているため。ゲートに carriedEntries 引数を渡し忘れると、オーバーレイを作業とみなしてアーカイブを書いてしまう。
    expect(archives('session-carried-collect').length > 0).toBe(false);
  });

  // 【補足】持ち込み元の検証が通った後に持ち込み元が変更された場合（再検証で検知）、スナップショット無しの削除を中止し、
  // チェックアウトを保全すること。
  it('preserves a carried checkout when the source changes after verification', async () => {
    const plan = await carriedPlan('late-source-verification', true);
    let checks = 0;
    carriedSourceVerification.active = {
      source: repoRoot,
      afterCheck: () => {
        checks += 1;
        if (checks === 1) {
          fs.writeFileSync(path.join(repoRoot, 'carry.txt'), 'source-moved\n');
        }
      },
    };
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let incidentLog = '';
    try {
      await executeWorktreeCleanup(plan);
    } finally {
      incidentLog = stderrSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      stderrSpy.mockRestore();
    }
    expect(fs.readFileSync(path.join(plan.lockKey, 'carry.txt'), 'utf8')).toBe(
      'carried-untracked\n',
    );
    expect(checks).toBe(2);
    expect(incidentLog).toContain('carried source changed during cleanup');
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, 'carry.txt'))).toBe(true);
    expect(archives(plan.sessionId)).toHaveLength(0);
  });

  // 【補足】持ち込み記録の無い古い形式のサイドカーでは、持ち込みコピーもセッション自身の作業とみなし、
  // スナップショットを取ってから削除すること。
  it('snapshots then deletes a carried-only checkout with no recorded overlay (R9-6 legacy + P6 U3)', async () => {
    // A legacy sidecar names no carriedPaths, so the carried copy reads as
    // the session's own work (the R9-6 exemption does not apply). P6 U3 then
    // snapshots that work and deletes the checkout instead of stranding it.
    // 古い形式のサイドカーは carriedPaths を記録していないので、持ち込みコピーはセッション自身の作業として扱われる
    // （R9-6 の免除は適用されない）。そこで P6 U3 がその作業のスナップショットを取り、チェックアウトを放置せずに削除する。
    const plan = await carriedPlan('carried-legacy', false);

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(false);
    expect(archives(plan.sessionId).length > 0).toBe(true);
  });

  // 【補足】スナップショット取得が失敗したら、作業のあるチェックアウトを削除せず保全すること（フェイルクローズ）。
  // 大文字小文字を区別するファイルシステムでのみ再現できるため、Windows と macOS ではスキップする。
  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')(
    'preserves a dirty checkout when the snapshot capture fails (P6 U3 fail-closed)',
    async () => {
      // .GIT is real work on a case-sensitive volume, not the git link. It
      // passes the earlier has-work probes but capture refuses a protected
      // case variant, so the preserve comes from the capture refusal itself.
      // 大文字小文字を区別するボリュームでは .GIT は git のリンクではなく本物の作業ファイルである。これは前段の
      // 作業あり判定を通過するが、スナップショット取得は保護された名前の大文字小文字違いを拒否するので、
      // 保全はスナップショット取得の拒否そのものによって起きる。
      const plan = await planFor('snapfail');
      fs.writeFileSync(path.join(plan.lockKey, '.GIT'), 'real work\n');

      await executeWorktreeCleanup(plan);

      expect(fs.existsSync(plan.lockKey)).toBe(true);
      expect(fs.readFileSync(path.join(plan.lockKey, '.GIT'), 'utf8')).toBe(
        'real work\n',
      );
      expect(archives('session-snapfail')).toHaveLength(0);
    },
  );

  // 【補足】assume-unchanged ビットで隠された編集（git status に出ない）を、ls-files -v で検知して保全すること。
  it('preserves a no-carry checkout whose edit is hidden under assume-unchanged (F6 default path)', async () => {
    const plan = await planFor('hidden-nocarry');
    // A tracked file edited under a hidden index bit: git status omits it, so
    // the base predicate (no carriedEntries) refuses via ls-files -v rather
    // than read clean and delete bare. The hidden version also cannot be
    // faithfully snapshotted, so the capture refuses and the checkout is kept.
    // 隠れたインデックスビットの下で編集された追跡ファイル: git status はそれを表示しないので、基本の述語
    // （carriedEntries なし）はクリーンと読んでスナップショット無しで削除する代わりに、ls-files -v で拒否する。
    // 隠れた版はスナップショットに忠実に保存することもできないので、取得は拒否され、チェックアウトは保持される。
    fs.writeFileSync(path.join(plan.lockKey, '.gitignore'), 'hidden-edit\n');
    git(plan.lockKey, 'update-index', '--assume-unchanged', '.gitignore');

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.existsSync(path.join(plan.lockKey, '.gitignore'))).toBe(true);
    expect(archives('session-hidden-nocarry').length > 0).toBe(false);
  });

  // 【補足】セッションが持ち込みファイルを編集していた場合は作業とみなし、スナップショットを取ってから削除すること。
  // 復元すると編集後の内容が戻ることを確認する。
  it('snapshots a session edit to a carried path instead of deleting it bare (F1)', async () => {
    const plan = await carriedPlan('carried-reedit', true);
    // The session keeps editing a carried untracked file: new work the
    // source checkout does not hold. The gate must read it as work, so the
    // reaper snapshots before deleting and the edit survives in the archive.
    // セッションが持ち込んだ未追跡ファイルを編集し続けた: これは持ち込み元が持っていない新しい作業である。ゲートは
    // これを作業と判定しなければならず、刈り取り処理は削除前にスナップショットを取り、編集はアーカイブに残る。
    fs.writeFileSync(path.join(plan.lockKey, 'carry.txt'), 'session-edit\n');

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(false);
    expect(archives(plan.sessionId).length > 0).toBe(true);
    const restored = path.join(repoParent, 'restored-reedit');
    git(repoRoot, 'worktree', 'add', '--detach', restored, 'HEAD');
    const meta = await readWorktreeSnapshotMeta(
      archiveMetas(plan.sessionId)[0],
    );
    await restoreWorktreeSnapshot(archives(plan.sessionId)[0], restored, meta);
    expect(fs.readFileSync(path.join(restored, 'carry.txt'), 'utf8')).toBe(
      'session-edit\n',
    );
  });

  // 【補足】ステージ済みの内容とワーキングツリーの内容が異なる（インデックスにしか無い版がある）場合は、
  // tar で表現できないので削除もスナップショットもせず保全すること。
  it('preserves a checkout whose staged content differs from the worktree (N1)', async () => {
    const plan = await planFor('mm-preserve');
    // Stage A then edit the worktree to B (status AM/MM): the staged A lives
    // only in the index, which the worktree tar cannot represent. The capture
    // must refuse so the checkout (and its index) is preserved, not deleted.
    // A をステージしてからワーキングツリーを B に編集する（status AM/MM）: ステージされた A はインデックスにしか無く、
    // worktree の tar では表現できない。取得は拒否し、チェックアウト（とそのインデックス）を削除せず保全しなければならない。
    fs.writeFileSync(path.join(plan.lockKey, 'file.txt'), 'staged-A\n');
    git(plan.lockKey, 'add', 'file.txt');
    fs.writeFileSync(path.join(plan.lockKey, 'file.txt'), 'worktree-B\n');

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.existsSync(path.join(plan.lockKey, 'file.txt'))).toBe(true);
    expect(archives('session-mm-preserve').length > 0).toBe(false);
  });

  // 【補足】初期化済みサブモジュール（gitlink に中身がある）を持つチェックアウトは丸ごと保全すること。
  it('preserves a checkout with an initialized submodule (P1)', async () => {
    const plan = await planFor('submodule-preserve');
    // A populated gitlink models an initialized submodule whose object database
    // can hold unpushed commits; neither the tar nor the removal preserves it,
    // so the whole checkout must be kept (no snapshot, no deletion).
    // 中身のある gitlink は、未 push のコミットを持ち得るオブジェクトデータベースを持つ初期化済みサブモジュールを
    // 模している。tar も削除処理もそれを保存しないので、チェックアウト全体を保持しなければならない（スナップショットも削除もしない）。
    const subSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    git(
      plan.lockKey,
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${subSha},lib`,
    );
    fs.mkdirSync(path.join(plan.lockKey, 'lib'));
    fs.writeFileSync(path.join(plan.lockKey, 'lib', 'file.txt'), 'sub work\n');

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.existsSync(path.join(plan.lockKey, 'lib', 'file.txt'))).toBe(
      true,
    );
    expect(archives('session-submodule-preserve').length > 0).toBe(false);
  });

  // 【補足】worktree 側は手付かずでも、持ち込み元が後から持ち込みファイルを変更していたら、worktree が持ち込み時の内容の
  // 唯一のコピーになるので、スナップショットを取ってから削除すること。
  it('snapshots a pristine carried-only checkout when the source moved on (R5-2)', async () => {
    const plan = await carriedPlan('carried-source-gone', true);
    // The worktree side is pristine, but the source re-edited the carried
    // untracked file after creation: the worktree now holds the only copy of
    // the carry-time content, so collecting it bare would lose that content.
    // worktree 側は手付かずだが、作成後に持ち込み元が持ち込んだ未追跡ファイルを再編集した: いまや worktree が
    // 持ち込み時の内容の唯一のコピーを持っているので、スナップショット無しで回収するとその内容が失われる。
    fs.writeFileSync(path.join(repoRoot, 'carry.txt'), 'source-moved-on\n');

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(false);
    expect(archives(plan.sessionId).length > 0).toBe(true);
    const restored = path.join(repoParent, 'restored-source-gone');
    git(repoRoot, 'worktree', 'add', '--detach', restored, 'HEAD');
    const meta = await readWorktreeSnapshotMeta(
      archiveMetas(plan.sessionId)[0],
    );
    await restoreWorktreeSnapshot(archives(plan.sessionId)[0], restored, meta);
    expect(fs.readFileSync(path.join(restored, 'carry.txt'), 'utf8')).toBe(
      'carried-untracked\n',
    );
  });

  // 【補足】持ち込み元の検証は、originalCwd ではなくサイドカーに記録された持ち込み元（carriedFrom）に対して行うこと。
  it('verifies the recorded carry source, not originalCwd, when they differ (R5-14)', async () => {
    // A session /cd'd into a sibling checkout: the carry comes from the
    // sibling (carriedFrom) while originalCwd stays the workspace root. The
    // workspace root is a decoy that still holds the carry-time content, so
    // verifying IT would wrongly authorize the no-archive delete after the
    // true source moved on — the worktree holds the overlay's last copy.
    // セッションが /cd で兄弟チェックアウトに移動した: 持ち込みは兄弟（carriedFrom）から来ているが、originalCwd は
    // ワークスペースのルートのままである。ワークスペースのルートは持ち込み時の内容をまだ保持している「おとり（decoy）」
    // なので、それを検証してしまうと、本当の持ち込み元が変わった後でもアーカイブ無しの削除を誤って許可してしまう —
    // worktree がオーバーレイの最後のコピーを持っているのに。
    fs.writeFileSync(path.join(repoRoot, 'carry.txt'), 'carried-untracked\n');
    fs.appendFileSync(path.join(repoRoot, '.gitignore'), 'extra-rule\n');
    const sibling = path.join(repoParent, 'sibling');
    git(repoRoot, 'worktree', 'add', '--detach', sibling, 'HEAD');
    fs.writeFileSync(path.join(sibling, 'carry.txt'), 'carried-untracked\n');
    fs.appendFileSync(path.join(sibling, '.gitignore'), 'extra-rule\n');
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree(
      'carried-divergent',
      'main',
      {
        detached: true,
        carryDirtyState: true,
        dirtyStateSource: sibling,
      },
    );
    expect(result.success).toBe(true);
    const worktreePath = fs.realpathSync(result.worktree!.path);
    const sessionId = 'session-carried-divergent';
    await writeWorktreeSessionMarker(worktreePath, sessionId);
    const plan: WorktreeCleanupPlan = {
      sessionId,
      sidecar: {
        slug: 'carried-divergent',
        worktreePath,
        worktreeBranch: '',
        originalCwd: repoRoot,
        originalBranch: 'main',
        originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: repoRoot,
          encoding: 'utf8',
        }).trim(),
        carriedFrom: sibling,
        carriedEntries: result.carriedEntries!,
      },
      sidecarPath: path.join(repoParent, `${sessionId}.worktree.json`),
      lockKey: worktreePath,
    };
    // The true source moves on; the decoy workspace root still matches.
    // 本当の持ち込み元は変更される。おとりのワークスペースルートはまだ一致したまま。
    fs.writeFileSync(path.join(sibling, 'carry.txt'), 'sibling-moved-on\n');

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(false);
    expect(archives(plan.sessionId).length > 0).toBe(true);
    const restored = path.join(repoParent, 'restored-divergent');
    git(repoRoot, 'worktree', 'add', '--detach', restored, 'HEAD');
    const meta = await readWorktreeSnapshotMeta(
      archiveMetas(plan.sessionId)[0],
    );
    await restoreWorktreeSnapshot(archives(plan.sessionId)[0], restored, meta);
    expect(fs.readFileSync(path.join(restored, 'carry.txt'), 'utf8')).toBe(
      'carried-untracked\n',
    );
  });

  // 【補足】セッションが持ち込んだ未追跡ファイルを削除した場合もスナップショットを取ること。
  it('snapshots when the session deleted a carried untracked file (R5-8)', async () => {
    const plan = await carriedPlan('carried-del-untracked', true);
    // An untracked deletion leaves no status record; only the content-only
    // verification catches it, so the reaper must snapshot rather than read
    // the checkout clean and delete it bare.
    // 未追跡ファイルの削除は status に記録が残らない。内容のみの検証だけがそれを検出できるので、刈り取り処理は
    // チェックアウトをクリーンと読んでスナップショット無しで削除するのではなく、スナップショットを取らなければならない。
    fs.rmSync(path.join(plan.lockKey, 'carry.txt'));

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(false);
    expect(archives(plan.sessionId).length > 0).toBe(true);
  });

  // 【補足】サブモジュールを初期化した後 deinit しても、オブジェクトデータベースは残るので保全すること。
  it('preserves a checkout whose submodule was initialized then deinited (R5-3)', async () => {
    // A real submodule: init inside the worktree leaves its object database
    // under the per-worktree <git-dir>/modules even after deinit empties the
    // working directory. That store can hold the only copy of unpushed
    // commits, so the whole checkout must be kept (no snapshot, no deletion).
    // 本物のサブモジュール: worktree 内で init すると、deinit でワーキングディレクトリを空にした後も、そのオブジェクト
    // データベースが worktree ごとの <git-dir>/modules の下に残る。その保存領域は未 push のコミットの唯一のコピーを
    // 持ち得るので、チェックアウト全体を保持しなければならない（スナップショットも削除もしない）。
    const subRoot = path.join(repoParent, 'subrepo');
    fs.mkdirSync(subRoot);
    git(subRoot, 'init', '-q');
    git(subRoot, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(subRoot, 'config', 'user.email', 't@e.com');
    git(subRoot, 'config', 'user.name', 't');
    git(subRoot, 'config', 'commit.gpgsign', 'false');
    git(subRoot, 'commit', '-qm', 'sub', '--allow-empty', '--no-verify');
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-q',
        subRoot,
        'lib',
      ],
      { cwd: repoRoot, stdio: 'pipe' },
    );
    git(repoRoot, 'commit', '-qm', 'add submodule', '--no-verify');
    const plan = await planFor('deinit-preserve');
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'update',
        '--init',
        '-q',
        'lib',
      ],
      { cwd: plan.lockKey, stdio: 'pipe' },
    );
    git(plan.lockKey, 'submodule', 'deinit', '-q', '-f', 'lib');

    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(archives('session-deinit-preserve').length > 0).toBe(false);
  });

  // 【補足】status がクリーンでも、一時停止中の merge（MERGE_HEAD がある）を持つチェックアウトは保全すること。
  it('preserves a checkout with a paused merge and a clean status (P1)', async () => {
    git(repoRoot, 'checkout', '-q', '-b', 'topic');
    git(repoRoot, 'commit', '-qm', 'empty', '--allow-empty', '--no-verify');
    git(repoRoot, 'checkout', '-q', 'main');
    const slug = 'merge-autostash';
    const plan = await planFor(slug);
    // --no-commit pauses with MERGE_HEAD and no working-tree changes: only
    // the pending-operation gate can preserve this checkout.
    // --no-commit は MERGE_HEAD があり、ワーキングツリーの変更が無い状態で一時停止する: このチェックアウトを
    // 保全できるのは、進行中の操作を調べるゲートだけである。
    execFileSync('git', ['merge', '--no-commit', '--no-ff', 'topic'], {
      cwd: plan.lockKey,
      stdio: 'pipe',
    });
    expect(
      execFileSync('git', ['status', '--porcelain'], {
        cwd: plan.lockKey,
        encoding: 'utf8',
      }),
    ).toBe('');
    await executeWorktreeCleanup(plan);

    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(
      execFileSync('git', ['rev-parse', 'MERGE_HEAD'], {
        cwd: plan.lockKey,
        encoding: 'utf8',
      }).trim(),
    ).not.toBe('');
    expect(archives(plan.sessionId).length).toBe(0);
  });

  // 【補足】スナップショット取得中に、既存の未追跡ファイルと ignore されたファイルが（同じパスのまま）書き換えられた場合も
  // 変更を検知して削除しないこと。また変更検知のために外部の diff ドライバー（textconv）を実行しないこと
  // （リポジトリ設定経由の任意コード実行を防ぐセキュリティ上の要件）。
  it('preserves same-path untracked and ignored rewrites during capture without running textconv (R8-1/R8-2)', async () => {
    const plan = await planFor('late-save');
    // Both files already exist before the first digest: seeing their names is
    // not enough. secret.env is ignored but NOT disposable, so it is part of
    // the archive and its rewritten bytes must participate in the digest.
    // どちらのファイルも最初のダイジェストより前から存在する: 名前が見えるだけでは不十分である。secret.env は
    // ignore されているが使い捨てではないので、アーカイブの一部であり、書き換えられたバイトはダイジェストに反映されなければならない。
    fs.writeFileSync(path.join(plan.lockKey, 'late.txt'), 'before\n');
    fs.writeFileSync(path.join(plan.lockKey, 'secret.env'), 'before\n');
    // The old status+`git diff HEAD` implementation could execute an external
    // diff driver. Keep the sentinel outside the checkout being removed.
    // 以前の「status + `git diff HEAD`」による実装は、外部の diff ドライバーを実行し得た。目印（sentinel）ファイルは、
    // 削除されるチェックアウトの外に置く。
    const textconvRan = path.join(repoParent, 'textconv-ran');
    const textconvScript = path.join(repoParent, 'textconv.cjs');
    fs.writeFileSync(
      textconvScript,
      `require('node:fs').writeFileSync(${JSON.stringify(textconvRan)}, 'ran');\n`,
    );
    git(
      plan.lockKey,
      'config',
      'diff.trap.textconv',
      `"${process.execPath}" "${textconvScript}"`,
    );
    fs.writeFileSync(
      path.join(plan.lockKey, '.gitattributes'),
      '.gitignore diff=trap\n',
    );
    fs.appendFileSync(path.join(plan.lockKey, '.gitignore'), 'tracked-edit\n');
    // Positive control: the configured driver really runs when textconv is
    // requested. Clear its marker before the production path so the final
    // absence pins the implementation rather than a malformed configuration.
    // 陽性対照（positive control）: textconv を要求すれば、設定したドライバーが本当に実行されることを確認する。
    // 本番の処理経路の前に目印を消しておくので、最後に目印が無いことは「設定の誤り」ではなく「実装」を固定する。
    execFileSync('git', ['diff', '--textconv', 'HEAD'], {
      cwd: plan.lockKey,
      stdio: 'pipe',
    });
    expect(fs.existsSync(textconvRan)).toBe(true);
    fs.rmSync(textconvRan);
    // Incompressible payload keeps the tar window open long enough for an
    // editor autosave to land mid-capture.
    // 圧縮できないペイロードにより tar の書き込み時間を十分に長くし、エディタの自動保存が取得の途中に入るようにする。
    fs.writeFileSync(
      path.join(plan.lockKey, 'payload.bin'),
      randomBytes(256 * 1024 * 1024),
    );
    const lateEdit = editAtCaptureStart(plan.sessionId, () => {
      fs.writeFileSync(
        path.join(plan.lockKey, 'late.txt'),
        'after-untracked\n',
      );
      fs.writeFileSync(
        path.join(plan.lockKey, 'secret.env'),
        'after-ignored\n',
      );
    });
    try {
      await executeWorktreeCleanup(plan);
    } finally {
      lateEdit.stop();
    }
    // Removal is conditional on the checkout still matching the capture:
    // late bytes must force preservation, and no diff driver may have run.
    // 削除はチェックアウトが取得結果とまだ一致していることが条件である: 遅れて書かれたバイトは保全を強制しなければ
    // ならず、diff ドライバーは一度も実行されていてはならない。
    expect(lateEdit.edited()).toBe(true);
    expect(archives(plan.sessionId)).toHaveLength(1);
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.readFileSync(path.join(plan.lockKey, 'late.txt'), 'utf8')).toBe(
      'after-untracked\n',
    );
    expect(fs.readFileSync(path.join(plan.lockKey, 'secret.env'), 'utf8')).toBe(
      'after-ignored\n',
    );
    expect(fs.existsSync(textconvRan)).toBe(false);
  });

  // 【補足】status では `!! private/` のようにディレクトリ単位にまとめて（collapse して）表示される ignore ディレクトリの
  // 中身の変更も、取得中に検知して削除しないこと。
  it('preserves edits inside a collapsed ignored directory during capture (R8-1)', async () => {
    const plan = await planFor('late-ignored-directory');
    fs.appendFileSync(path.join(plan.lockKey, '.gitignore'), 'private/\n');
    fs.mkdirSync(path.join(plan.lockKey, 'private'));
    fs.writeFileSync(
      path.join(plan.lockKey, 'private', 'late.txt'),
      'before\n',
    );
    expect(
      execFileSync(
        'git',
        [
          'status',
          '--porcelain',
          '--untracked-files=all',
          '--ignored=matching',
        ],
        { cwd: plan.lockKey, encoding: 'utf8' },
      ),
    ).toContain('!! private/');
    fs.writeFileSync(
      path.join(plan.lockKey, 'payload.bin'),
      randomBytes(256 * 1024 * 1024),
    );
    const lateEdit = editAtCaptureStart(plan.sessionId, () => {
      fs.writeFileSync(
        path.join(plan.lockKey, 'private', 'late.txt'),
        'after-ignored-directory\n',
      );
    });
    try {
      await executeWorktreeCleanup(plan);
    } finally {
      lateEdit.stop();
    }
    expect(lateEdit.edited()).toBe(true);
    expect(archives(plan.sessionId)).toHaveLength(1);
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(
      fs.readFileSync(path.join(plan.lockKey, 'private', 'late.txt'), 'utf8'),
    ).toBe('after-ignored-directory\n');
  });

  // 【補足】アーカイブ書き込み中にシンボリックリンクのリンク先が変えられた場合も検知して削除しないこと
  // （Windows はシンボリックリンク作成に権限が必要なためスキップ）。
  it.skipIf(process.platform === 'win32')(
    'preserves a symlink retargeted while the archive is being written (R8-1)',
    async () => {
      const plan = await planFor('late-symlink');
      fs.symlinkSync('before-target', path.join(plan.lockKey, 'late-link'));
      fs.writeFileSync(
        path.join(plan.lockKey, 'payload.bin'),
        randomBytes(256 * 1024 * 1024),
      );
      const link = path.join(plan.lockKey, 'late-link');
      const lateEdit = editAtCaptureStart(plan.sessionId, () => {
        fs.rmSync(link);
        fs.symlinkSync('after-target', link);
      });
      try {
        await executeWorktreeCleanup(plan);
      } finally {
        lateEdit.stop();
      }
      expect(lateEdit.edited()).toBe(true);
      expect(archives(plan.sessionId)).toHaveLength(1);
      expect(fs.existsSync(plan.lockKey)).toBe(true);
      expect(fs.readlinkSync(link)).toBe('after-target');
    },
  );

  // 【補足】追跡ファイルの削除・リネームは通常の作業として、ダイジェストに正しく記録され、スナップショットを取ってから
  // 削除されること。ダイジェストは NUL 区切りの「パス\0状態\0ハッシュ\0…」の形式。
  it.each(['delete', 'rename'] as const)(
    'archives and deletes after a tracked %s (audit digest)',
    async (kind) => {
      const plan = await planFor(`tracked-${kind}`);
      if (kind === 'delete') {
        fs.rmSync(path.join(plan.lockKey, '.gitignore'));
      } else {
        git(plan.lockKey, 'mv', '.gitignore', 'renamed.txt');
      }
      const digest = await checkoutChangeDigestForTesting(plan.lockKey);
      expect(digest).not.toBeNull();
      if (kind === 'delete') {
        expect(digest?.includes('.gitignore\0 D\0\0')).toBe(true);
        expect(digest?.includes('\0absent')).toBe(true);
      } else {
        // The source-path NUL record is not a status row and must not turn
        // into a phantom path losing its first three characters.
        // （リネーム元を示す）元パスの NUL 区切りレコードは status の行ではないので、先頭 3 文字が欠けた
        // 幻のパス（ここでは 'tignore'）に化けてはならない。
        expect(digest?.includes('tignore\0')).toBe(false);
        expect(digest?.includes('renamed.txt\0R \0')).toBe(true);
      }
      await executeWorktreeCleanup(plan);
      expect(archives(plan.sessionId)).toHaveLength(1);
      expect(fs.existsSync(plan.lockKey)).toBe(false);
      const meta = await readWorktreeSnapshotMeta(
        archiveMetas(plan.sessionId)[0],
      );
      expect(meta.dirty.deleted).toContain('.gitignore');
    },
  );

  // 【補足】スナップショット取得中に起きた、作業判定（監査）の対象となる様々な変化を検知して削除しないこと:
  // - nested-disposable: ignore ディレクトリ内にある node_modules（通常は使い捨て扱い）の中身の変更
  // - nested-tmp: マーカーに似た名前のディレクトリ（.qwen-session.notes）内の .tmp ファイル（通常は一時ファイル扱い）の変更
  // - nested-repository: 入れ子の git リポジトリ内のファイル変更
  // - hidden-index: assume-unchanged ビットを立てた隠れた編集（インシデントログも出る）
  // - bisect: git bisect の開始（進行中の git 操作）
  it.each([
    'nested-disposable',
    'nested-tmp',
    'nested-repository',
    'hidden-index',
    'bisect',
  ] as const)('preserves late audit state during capture: %s', async (kind) => {
    if (kind === 'hidden-index') {
      fs.writeFileSync(path.join(repoRoot, 'victim.txt'), 'clean-at-gate\n');
      git(repoRoot, 'add', 'victim.txt');
      git(
        repoRoot,
        'commit',
        '-qm',
        'clean hidden-index fixture',
        '--no-verify',
      );
    }
    const plan = await planFor(`late-${kind}`);
    if (kind === 'nested-disposable') {
      fs.appendFileSync(path.join(plan.lockKey, '.gitignore'), 'private/\n');
      fs.mkdirSync(path.join(plan.lockKey, 'private', 'node_modules'), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(plan.lockKey, 'private', 'node_modules', 'result.txt'),
        'before\n',
      );
    } else if (kind === 'nested-tmp') {
      fs.mkdirSync(path.join(plan.lockKey, '.qwen-session.notes'));
      fs.writeFileSync(
        path.join(plan.lockKey, '.qwen-session.notes', 'draft.tmp'),
        'before\n',
      );
    } else if (kind === 'nested-repository') {
      const embedded = path.join(plan.lockKey, 'embedded');
      fs.mkdirSync(embedded);
      git(embedded, 'init', '-q');
      fs.writeFileSync(path.join(embedded, 'draft.txt'), 'before\n');
      expect(
        execFileSync(
          'git',
          [
            'status',
            '--porcelain',
            '--untracked-files=all',
            '--ignored=matching',
          ],
          { cwd: plan.lockKey, encoding: 'utf8' },
        ),
      ).toContain('?? embedded/');
    }
    fs.writeFileSync(
      path.join(plan.lockKey, 'payload.bin'),
      randomBytes(256 * 1024 * 1024),
    );
    const late = editAtCaptureStart(plan.sessionId, () => {
      if (kind === 'nested-disposable') {
        fs.writeFileSync(
          path.join(plan.lockKey, 'private', 'node_modules', 'result.txt'),
          'after\n',
        );
      } else if (kind === 'nested-tmp') {
        fs.writeFileSync(
          path.join(plan.lockKey, '.qwen-session.notes', 'draft.tmp'),
          'after\n',
        );
      } else if (kind === 'nested-repository') {
        fs.writeFileSync(
          path.join(plan.lockKey, 'embedded', 'draft.txt'),
          'after\n',
        );
      } else if (kind === 'hidden-index') {
        git(
          plan.lockKey,
          'update-index',
          '--assume-unchanged',
          '--',
          'victim.txt',
        );
        fs.writeFileSync(
          path.join(plan.lockKey, 'victim.txt'),
          'MID-CAPTURE-EDIT\n',
        );
      } else {
        git(plan.lockKey, 'bisect', 'start');
      }
    });
    const beforeHiddenIndexDigest =
      kind === 'hidden-index'
        ? await checkoutChangeDigestForTesting(plan.lockKey)
        : null;
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let incidentLog = '';
    try {
      await executeWorktreeCleanup(plan);
    } finally {
      incidentLog = stderrSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      late.stop();
      stderrSpy.mockRestore();
    }
    expect(late.edited()).toBe(true);
    expect(archives(plan.sessionId)).toHaveLength(1);
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    if (kind === 'nested-disposable') {
      expect(
        fs.readFileSync(
          path.join(plan.lockKey, 'private', 'node_modules', 'result.txt'),
          'utf8',
        ),
      ).toBe('after\n');
    } else if (kind === 'nested-tmp') {
      expect(
        fs.readFileSync(
          path.join(plan.lockKey, '.qwen-session.notes', 'draft.tmp'),
          'utf8',
        ),
      ).toBe('after\n');
    } else if (kind === 'nested-repository') {
      expect(
        fs.readFileSync(
          path.join(plan.lockKey, 'embedded', 'draft.txt'),
          'utf8',
        ),
      ).toBe('after\n');
    } else if (kind === 'hidden-index') {
      expect(
        execFileSync('git', ['ls-files', '-v', '--', 'victim.txt'], {
          cwd: plan.lockKey,
          encoding: 'utf8',
        }).startsWith('h '),
      ).toBe(true);
      expect(incidentLog).toContain('hidden index bit appeared during cleanup');
      expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(
        beforeHiddenIndexDigest,
      );
      expect(
        fs.readFileSync(path.join(plan.lockKey, 'victim.txt'), 'utf8'),
      ).toBe('MID-CAPTURE-EDIT\n');
    } else {
      const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
        cwd: plan.lockKey,
        encoding: 'utf8',
      }).trim();
      expect(
        fs.existsSync(path.resolve(plan.lockKey, gitDir, 'BISECT_START')),
      ).toBe(true);
    }
  });

  // 【補足】取得中にサブモジュールが初期化された場合（status は変わらず、オブジェクト保存先はチェックアウトの外の
  // .git/worktrees 配下）も検知し、チェックアウトとサブモジュールの保存領域を残すこと。
  it('preserves a submodule initialized during capture (R13-1)', async () => {
    const subRoot = path.join(repoParent, 'subrepo');
    fs.mkdirSync(subRoot);
    git(subRoot, 'init', '-q');
    git(subRoot, 'config', 'user.email', 't@e.com');
    git(subRoot, 'config', 'user.name', 't');
    git(subRoot, 'config', 'commit.gpgsign', 'false');
    git(subRoot, 'commit', '-qm', 'sub', '--allow-empty', '--no-verify');
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-q',
        subRoot,
        'lib',
      ],
      { cwd: repoRoot, stdio: 'pipe' },
    );
    git(repoRoot, 'commit', '-qm', 'add submodule', '--no-verify');
    const plan = await planFor('late-submodule');
    fs.writeFileSync(
      path.join(plan.lockKey, 'payload.bin'),
      randomBytes(256 * 1024 * 1024),
    );
    const before = await checkoutChangeDigestForTesting(plan.lockKey);
    const statusBefore = execFileSync('git', ['status', '--porcelain'], {
      cwd: plan.lockKey,
      encoding: 'utf8',
    });
    let moduleStore = '';
    const late = editAtCaptureStart(plan.sessionId, () => {
      execFileSync(
        'git',
        [
          '-c',
          'protocol.file.allow=always',
          'submodule',
          'update',
          '--init',
          '-q',
          'lib',
        ],
        { cwd: plan.lockKey, stdio: 'pipe' },
      );
      moduleStore = execFileSync(
        'git',
        ['-C', 'lib', 'rev-parse', '--absolute-git-dir'],
        { cwd: plan.lockKey, encoding: 'utf8' },
      ).trim();
      expect(
        execFileSync('git', ['status', '--porcelain'], {
          cwd: plan.lockKey,
          encoding: 'utf8',
        }),
      ).toBe(statusBefore);
    });
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let incidentLog = '';
    try {
      await executeWorktreeCleanup(plan);
    } finally {
      incidentLog = stderrSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      late.stop();
      stderrSpy.mockRestore();
    }
    expect(late.edited()).toBe(true);
    expect(
      moduleStore.startsWith(
        path.join(repoRoot, '.git', 'worktrees') + path.sep,
      ),
    ).toBe(true);
    expect(path.relative(plan.lockKey, moduleStore).startsWith('..')).toBe(
      true,
    );
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.existsSync(moduleStore)).toBe(true);
    expect(incidentLog).toContain(
      'initialized submodule appeared during cleanup',
    );
    expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(before);
  });

  // 【補足】sparse-checkout の skip-worktree ビットで隠された削除を、UTF-8 として不正なバイト列を含むディレクトリ名でも
  // 正しく検知して保全すること。ファイルシステムが不正なバイト列の名前を許さない場合や、古い git に
  // `sparse-checkout check-rules` が無い場合は ctx.skip() でスキップする。
  it.skipIf(process.platform === 'win32')(
    'preserves a hidden sparse deletion with non-UTF-8 directory bytes',
    async (ctx) => {
      const badName = Buffer.from('c\xffne', 'latin1');
      const sourceDir = Buffer.concat([
        Buffer.from(`${repoRoot}${path.sep}`),
        badName,
      ]);
      const sourceFile = Buffer.concat([sourceDir, Buffer.from('/victim.txt')]);
      try {
        fs.mkdirSync(sourceDir);
        fs.writeFileSync(sourceFile, 'original\n');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EILSEQ' || code === 'EINVAL' || code === 'ENOTSUP') {
          ctx.skip();
        }
        throw error;
      }
      git(repoRoot, 'add', '-A');
      git(repoRoot, 'commit', '-qm', 'non-UTF-8 sparse fixture', '--no-verify');
      const plan = await planFor('sparse-nonutf8-deletion');
      git(plan.lockKey, 'sparse-checkout', 'init', '--cone');
      execFileSync('git', ['sparse-checkout', 'set', '--stdin'], {
        cwd: plan.lockKey,
        input: Buffer.concat([badName, Buffer.from('\n')]),
        stdio: 'pipe',
      });
      const relative = Buffer.concat([badName, Buffer.from('/victim.txt')]);
      const victim = Buffer.concat([
        Buffer.from(`${plan.lockKey}${path.sep}`),
        relative,
      ]);
      fs.unlinkSync(victim);
      execFileSync(
        'git',
        ['update-index', '--skip-worktree', '-z', '--stdin'],
        {
          cwd: plan.lockKey,
          input: Buffer.concat([relative, Buffer.from('\0')]),
          stdio: 'pipe',
        },
      );
      expect(
        execFileSync('git', ['ls-files', '-v', '-z', '--', 'c*'], {
          cwd: plan.lockKey,
          stdio: 'pipe',
        }).equals(
          Buffer.concat([Buffer.from('S '), relative, Buffer.from('\0')]),
        ),
      ).toBe(true);
      let rules: Buffer;
      try {
        rules = execFileSync('git', ['sparse-checkout', 'check-rules', '-z'], {
          cwd: plan.lockKey,
          input: Buffer.from(`${relative.toString('utf8')}\0`, 'utf8'),
        });
      } catch (error) {
        if (
          String((error as { stderr?: unknown }).stderr).includes(
            "unknown subcommand: `check-rules'",
          )
        ) {
          ctx.skip();
        }
        throw error;
      }
      expect(rules).toHaveLength(0);
      expect(
        execFileSync('git', ['status', '--porcelain'], {
          cwd: plan.lockKey,
          encoding: 'utf8',
        }),
      ).toBe('');
      const before = await checkoutChangeDigestForTesting(plan.lockKey);
      await executeWorktreeCleanup(plan);
      expect(fs.existsSync(plan.lockKey)).toBe(true);
      expect(fs.existsSync(victim)).toBe(false);
      expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(before);
      expect(archives(plan.sessionId)).toHaveLength(0);
    },
  );

  // 【補足】sparse-checkout のコーン内にあるのに skip-worktree ビットで隠された追跡ファイルの削除
  // （git status には出ない）を検知し、保全すること。
  it('preserves a tracked deletion hidden by skip-worktree in sparse checkout', async () => {
    fs.writeFileSync(path.join(repoRoot, 'victim.txt'), 'delete-intent\n');
    git(repoRoot, 'add', 'victim.txt');
    git(repoRoot, 'commit', '-qm', 'hidden deletion fixture', '--no-verify');
    const plan = await planFor('sparse-hidden-deletion');
    git(plan.lockKey, 'sparse-checkout', 'init', '--cone');
    git(plan.lockKey, 'sparse-checkout', 'set', '.');
    git(plan.lockKey, 'update-index', '--skip-worktree', '--', 'victim.txt');
    fs.unlinkSync(path.join(plan.lockKey, 'victim.txt'));
    expect(
      execFileSync('git', ['ls-files', '-v', '--', 'victim.txt'], {
        cwd: plan.lockKey,
        encoding: 'utf8',
      }).startsWith('S '),
    ).toBe(true);
    expect(
      execFileSync('git', ['status', '--porcelain'], {
        cwd: plan.lockKey,
        encoding: 'utf8',
      }),
    ).toBe('');
    const before = await checkoutChangeDigestForTesting(plan.lockKey);
    await executeWorktreeCleanup(plan);
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.existsSync(path.join(plan.lockKey, 'victim.txt'))).toBe(false);
    expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(before);
    expect(archives(plan.sessionId)).toHaveLength(0);
  });

  // 【補足】`sparse-checkout check-rules` を持たない古い git を模した偽の git スクリプトを PATH の先頭に置き、
  // その環境でも skip-worktree で隠れた削除は保全し、通常の sparse 除外（コーン外のファイルが無いだけ）は
  // 作業とみなさず回収すること。process.env の PATH は finally で必ず元に戻す。
  it.skipIf(process.platform === 'win32')(
    'keeps legacy Git hidden deletions but collects ordinary sparse omissions',
    async () => {
      fs.mkdirSync(path.join(repoRoot, 'cone'));
      fs.writeFileSync(path.join(repoRoot, 'cone', 'a.txt'), 'a\n');
      fs.mkdirSync(path.join(repoRoot, 'other'));
      fs.writeFileSync(path.join(repoRoot, 'other', 'b.txt'), 'b\n');
      fs.writeFileSync(path.join(repoRoot, 'victim.txt'), 'delete-intent\n');
      git(repoRoot, 'add', '.');
      git(repoRoot, 'commit', '-qm', 'legacy sparse fixtures', '--no-verify');
      const hidden = await planFor('legacy-sparse-hidden-deletion');
      const ordinary = await planFor('legacy-ordinary-sparse');
      for (const plan of [hidden, ordinary]) {
        git(plan.lockKey, 'sparse-checkout', 'init', '--cone');
        git(plan.lockKey, 'sparse-checkout', 'set', 'cone');
        expect(fs.existsSync(path.join(plan.lockKey, 'other', 'b.txt'))).toBe(
          false,
        );
      }
      git(
        hidden.lockKey,
        'update-index',
        '--skip-worktree',
        '--',
        'victim.txt',
      );
      fs.unlinkSync(path.join(hidden.lockKey, 'victim.txt'));
      expect(
        execFileSync('git', ['status', '--porcelain'], {
          cwd: hidden.lockKey,
          encoding: 'utf8',
        }),
      ).toBe('');

      const bin = fs.mkdtempSync(path.join(repoParent, 'legacy-git-'));
      fs.writeFileSync(
        path.join(bin, 'git'),
        `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nif (process.argv.includes('check-rules')) {\n  process.stderr.write("error: unknown subcommand: \`check-rules'\\n");\n  process.exit(129);\n}\nconst child = spawnSync('git', process.argv.slice(2), {\n  env: { ...process.env, PATH: process.env.QWEN_R15_REAL_PATH },\n  stdio: 'inherit',\n});\nif (child.error) process.exit(127);\nprocess.exit(child.status ?? 1);\n`,
        { mode: 0o755 },
      );
      const originalPath = process.env['PATH'];
      const before = await checkoutChangeDigestForTesting(hidden.lockKey);
      try {
        process.env['QWEN_R15_REAL_PATH'] = originalPath;
        process.env['PATH'] = `${bin}${path.delimiter}${originalPath ?? ''}`;
        await executeWorktreeCleanup(hidden);
        expect(fs.existsSync(hidden.lockKey)).toBe(true);
        expect(fs.existsSync(path.join(hidden.lockKey, 'victim.txt'))).toBe(
          false,
        );
        expect(await checkoutChangeDigestForTesting(hidden.lockKey)).toBe(
          before,
        );
        expect(archives(hidden.sessionId)).toHaveLength(0);

        await executeWorktreeCleanup(ordinary);
        expect(fs.existsSync(ordinary.lockKey)).toBe(false);
        expect(archives(ordinary.sessionId)).toHaveLength(0);
      } finally {
        delete process.env['QWEN_R15_REAL_PATH'];
        if (originalPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = originalPath;
      }
      expect(
        execFileSync(
          'git',
          ['ls-files', '-v', '--', 'victim.txt', 'other/b.txt'],
          { cwd: hidden.lockKey, encoding: 'utf8' },
        ),
      ).toBe('S other/b.txt\nS victim.txt\n');
    },
  );

  // 【補足】コーン外（skip-worktree の S フラグ付き）のファイルが実体化されて編集された場合（status には出ない）も、
  // 「インデックスのフラグがファイルの版を隠している」として保全すること。
  it('preserves an edited out-of-cone S path that became materialized (R11-2)', async () => {
    fs.mkdirSync(path.join(repoRoot, 'cone'));
    fs.writeFileSync(path.join(repoRoot, 'cone', 'a.txt'), 'a\n');
    fs.mkdirSync(path.join(repoRoot, 'other'));
    fs.writeFileSync(path.join(repoRoot, 'other', 'b.txt'), 'HEAD\n');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-qm', 'materialized sparse edit', '--no-verify');
    const plan = await planFor('materialized-sparse-edit');
    git(plan.lockKey, 'sparse-checkout', 'init', '--cone');
    git(plan.lockKey, 'sparse-checkout', 'set', 'cone');
    git(plan.lockKey, 'config', 'sparse.expectFilesOutsideOfPatterns', 'true');
    const victim = path.join(plan.lockKey, 'other', 'b.txt');
    fs.mkdirSync(path.dirname(victim), { recursive: true });
    fs.writeFileSync(victim, 'session-only-edit\n');
    const tag = execFileSync('git', ['ls-files', '-v', '--', 'other/b.txt'], {
      cwd: plan.lockKey,
      encoding: 'utf8',
    }).trim();
    const status = execFileSync(
      'git',
      [
        'status',
        '--porcelain',
        '--untracked-files=all',
        '--ignored=matching',
        '--',
        'other/b.txt',
      ],
      { cwd: plan.lockKey, encoding: 'utf8' },
    ).trim();
    expect(tag.startsWith('S ')).toBe(true);
    expect(status).toBe('');
    const before = await checkoutChangeDigestForTesting(plan.lockKey);
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    let incidentLog = '';
    try {
      await executeWorktreeCleanup(plan);
    } finally {
      incidentLog = stderrSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      stderrSpy.mockRestore();
    }
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.readFileSync(victim, 'utf8')).toBe('session-only-edit\n');
    expect(await checkoutChangeDigestForTesting(plan.lockKey)).toBe(before);
    expect(archives(plan.sessionId)).toHaveLength(0);
    expect(incidentLog).toContain('an index flag hides a file version');
  });

  // 【補足】保護対象の名前（セッションマーカー .qwen-session）の大文字小文字違い .QWEN-SESSION が追跡ファイルとして
  // 存在するリポジトリでは、スナップショットに忠実に保存できないので保全すること（大文字小文字を区別する FS のみ）。
  it('preserves a clean tracked protected case-variant (audit capture)', async (ctx) => {
    if (!caseSensitiveFilesystem) ctx.skip();
    fs.writeFileSync(path.join(repoRoot, '.QWEN-SESSION'), 'tracked variant\n');
    git(repoRoot, 'add', '.QWEN-SESSION');
    git(repoRoot, 'commit', '-qm', 'track marker variant', '--no-verify');
    const plan = await planFor('tracked-case-variant');
    fs.writeFileSync(path.join(plan.lockKey, 'unique-work.txt'), 'unique\n');
    expect(
      execFileSync('git', ['status', '--porcelain', '--', '.QWEN-SESSION'], {
        cwd: plan.lockKey,
        encoding: 'utf8',
      }),
    ).toBe('');
    await executeWorktreeCleanup(plan);
    expect(fs.existsSync(plan.lockKey)).toBe(true);
    expect(fs.existsSync(path.join(plan.lockKey, 'unique-work.txt'))).toBe(
      true,
    );
    expect(archives(plan.sessionId)).toHaveLength(0);
  });

  // 【補足】持ち込み元が無関係な別リポジトリのチェックアウトだった場合、持ち込み内容がバイト単位で一致していても
  // 「持ち込み元が保持している」という免除を与えず、スナップショットを取ってから削除すること（同一リポジトリ確認）。
  it('snapshots rather than deleting when the source is an unrelated repository (S6-1)', async () => {
    fs.writeFileSync(path.join(repoRoot, 'carry.txt'), 'carried-untracked\n');
    fs.appendFileSync(path.join(repoRoot, '.gitignore'), 'extra-rule\n');
    const outer = path.join(repoParent, 'outer');
    fs.mkdirSync(outer);
    git(outer, 'init', '-q');
    git(outer, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(outer, 'config', 'user.email', 't@e.com');
    git(outer, 'config', 'user.name', 't');
    git(outer, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(outer, 'README.md'), 'readme-base\n');
    git(outer, 'add', '.');
    git(outer, 'commit', '-qm', 'init', '--no-verify');
    const checkout = path.join(outer, 'sub');
    git(outer, 'worktree', 'add', '--detach', checkout, 'HEAD');
    // The decoy source carries the overlay content byte-for-byte, so without
    // the same-repository check the waiver would be wrongly granted.
    // おとりの持ち込み元はオーバーレイの内容をバイト単位で同じに持っているので、同一リポジトリの確認が無ければ
    // 免除が誤って与えられてしまう。
    fs.writeFileSync(path.join(checkout, 'carry.txt'), 'carried-untracked\n');
    fs.writeFileSync(
      path.join(checkout, '.gitignore'),
      'secret.env\nnode_modules/\nextra-rule\n',
    );
    const service = new GitWorktreeService(repoRoot);
    const result = await service.createUserWorktree('unrelated-decoy', 'main', {
      detached: true,
      carryDirtyState: true,
      dirtyStateSource: checkout,
    });
    expect(result.success).toBe(true);
    const worktreePath = fs.realpathSync(result.worktree!.path);
    // Premise of the decoy: the overlay really came from this different
    // checkout, not from originalCwd. Without this assertion the test could
    // pass by never exercising the sibling-source branch at all (S6-1).
    // おとりの前提: オーバーレイは本当に originalCwd ではなくこの別のチェックアウトから来ている。このアサーションが
    // 無いと、兄弟の持ち込み元を扱う分岐をまったく通らずにテストが通ってしまう可能性がある（S6-1）。
    expect(fs.realpathSync(checkout)).not.toBe(fs.realpathSync(repoRoot));
    expect(fs.readFileSync(path.join(worktreePath, 'carry.txt'), 'utf8')).toBe(
      'carried-untracked\n',
    );
    expect(
      result.carriedEntries?.some((entry) => entry.path === 'carry.txt'),
    ).toBe(true);
    const sessionId = 'session-unrelated-decoy';
    await writeWorktreeSessionMarker(worktreePath, sessionId);
    const plan: WorktreeCleanupPlan = {
      sessionId,
      sidecar: {
        slug: 'unrelated-decoy',
        worktreePath,
        worktreeBranch: '',
        originalCwd: repoRoot,
        originalBranch: 'main',
        originalHeadCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: repoRoot,
          encoding: 'utf8',
        }).trim(),
        carriedFrom: checkout,
        carriedEntries: result.carriedEntries!,
      },
      sidecarPath: path.join(repoParent, `${sessionId}.worktree.json`),
      lockKey: worktreePath,
    };
    await executeWorktreeCleanup(plan);
    expect(fs.existsSync(plan.lockKey)).toBe(false);
    expect(archives(sessionId).length).toBeGreaterThan(0);
  });
});
