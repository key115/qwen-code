// 【補足】このファイルの役割: `qwen serve` の「セッション用 git worktree の保持数制限（retention）」
// 関連テストで使うフィクスチャ群。一時ディレクトリに本物の git リポジトリを作り、セッションに紐づく
// worktree・サイドカー（worktree 情報の JSON）・トランスクリプト（会話ログ .jsonl）を用意する。
// 保持処理本体: packages/cli/src/serve/server/worktree-retention.ts（設定 worktree.maxRetained を超えた
// 古い worktree を片付ける）。主な利用元: packages/cli/src/serve/server/session-archive.test.ts、
// session-worktree-restore.test.ts、server-workspace-service.test.ts。
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import {
  createWorktreeSessionMarkerExclusive,
  GitWorktreeService,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  writeWorktreeSession,
  type WorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import type { AcpSessionBridge } from '../serve/acp-session-bridge.js';
import type { SessionArchiveState } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../serve/workspace-registry.js';

// 【補足】makeRetentionRepo() が返すテスト用一式: ワークスペースのランタイム、リポジトリのパス、
// 初回コミットのハッシュ（head）、セッション管理サービス、worktree 操作サービス、隔離した HOME。
export interface RetentionTestRuntime {
  runtime: WorkspaceRuntime;
  repo: string;
  head: string;
  service: SessionService;
  git: GitWorktreeService;
  home: string;
}

// 【補足】git コマンドを同期実行して標準出力を返す。環境変数を最小限にし、グローバル/システムの git 設定を
// /dev/null に向けることで、開発者マシンの ~/.gitconfig（署名必須やフックなど）の影響を受けないようにする。
function git(cwd: string, home: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      HOME: home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  }).trim();
}

// 【補足】root 配下に名前付きのテスト用リポジトリを作る。手順:
//   1. repo-<name>（リポジトリ）、home-<name>（隔離 HOME）を作り、main ブランチで git init。
//   2. tracked.txt と delete-me.txt をコミット（後で「変更あり（dirty）」状態を作るための素材）。
//   3. WorkspaceRuntime 相当のオブジェクトを組み立てる。name が 'primary' なら主ワークスペース扱い。
//      bridge.getSessionSummary は常に SessionNotFoundError を投げ、「稼働中ではない（オフラインで保持された）
//      セッション」として扱われるようにしている。
// 必要なプロパティだけを持つオブジェクトを `as unknown as 型` で無理やり型に合わせている（テスト用の簡易化）。
export function makeRetentionRepo(
  root: string,
  name: string,
): RetentionTestRuntime {
  const repo = path.join(root, `repo-${name}`);
  const home = path.join(root, `home-${name}`);
  const runtimeBaseDir = path.join(root, `storage-${name}`);
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  git(repo, home, 'init', '-q');
  git(repo, home, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(repo, home, 'config', 'user.name', 'Retention Test');
  git(repo, home, 'config', 'user.email', 'retention@example.invalid');
  git(repo, home, 'config', 'commit.gpgsign', 'false');
  git(repo, home, 'config', 'core.fileMode', 'true');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), `base-${name}\n`);
  fs.writeFileSync(path.join(repo, 'delete-me.txt'), 'removed-in-snapshot\n');
  git(repo, home, 'add', '.');
  git(repo, home, 'commit', '-qm', 'initial', '--no-verify');
  const head = git(repo, home, 'rev-parse', 'HEAD');
  const runtimeBase = runtimeBaseDir;
  const runtime = {
    workspaceId: name,
    workspaceCwd: repo,
    primary: name === 'primary',
    trusted: true,
    removable: true,
    sessionRuntimeBaseDir: runtimeBase,
    generationGuard: createWorkspaceGenerationGuard(),
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: {
        PATH: process.env['PATH'],
        HOME: home,
        QWEN_HOME: path.join(home, '.qwen'),
        QWEN_RUNTIME_DIR: runtimeBase,
        LC_ALL: 'C.UTF-8',
      },
    },
    bridge: {
      getSessionSummary: () => {
        const error = new Error('Offline retained session');
        Object.assign(error, {
          name: 'SessionNotFoundError',
          code: 'session_not_found',
        });
        throw error;
      },
    } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
  return {
    runtime,
    repo,
    head,
    service: new SessionService(repo, { runtimeBaseDir }),
    git: new GitWorktreeService(repo),
    home,
  };
}

// 【補足】保持対象となるセッションを 1 つ作る。手順:
//   1. head から切り離し（detached）状態の worktree を作成。branch 指定があればブランチを切る。
//   2. dirty 指定なら、追跡ファイルの内容と実行権限の変更、未追跡バイナリの追加、ファイル削除を行い
//      「未コミットの変更がある」状態にする（片付けで変更が失われないかの検証用）。
//   3. worktree にセッションのマーカーを作り、サイドカー JSON（archiveState に応じた場所）を書く。
//   4. トランスクリプトを 1 行書き、最終アクティビティ時刻（activity）をファイルの更新時刻にも反映する。
//      保持処理は「最近使われていない」順に片付けるため、activity で古さを制御できる。
export async function makeRetainedSession(
  target: RetentionTestRuntime,
  options: {
    slug: string;
    sessionId?: string;
    dirty?: boolean;
    branch?: string;
    activity?: string;
    archiveState?: SessionArchiveState;
  },
): Promise<{
  id: string;
  worktreePath: string;
  sidecarPath: string;
  transcriptPath: string;
  sidecar: WorktreeSession;
}> {
  const { repo, head, home, git: serviceRoot, service } = target;
  const slug = options.slug;
  const created = await serviceRoot.createUserWorktree(slug, head, {
    detached: true,
  });
  if (!created.success || !created.worktree) {
    throw new Error(created.error ?? `Could not create fixture ${slug}`);
  }
  const worktreePath = created.worktree.path;
  const sessionId = options.sessionId ?? randomUUID();
  const archiveState = options.archiveState ?? 'active';
  const branch = options.branch ?? '';
  if (branch) git(worktreePath, home, 'checkout', '-b', branch);
  if (options.dirty) {
    const tracked = path.join(worktreePath, 'tracked.txt');
    fs.writeFileSync(tracked, `dirty-${slug}\n`);
    fs.chmodSync(tracked, 0o755);
    fs.writeFileSync(
      path.join(worktreePath, 'untracked.bin'),
      Buffer.from([0, 1, 2, 255]),
    );
    fs.rmSync(path.join(worktreePath, 'delete-me.txt'));
  }
  await createWorktreeSessionMarkerExclusive(worktreePath, sessionId);
  const sidecar: WorktreeSession = {
    slug,
    worktreePath,
    worktreeBranch: branch,
    originalCwd: repo,
    workspaceCwd: repo,
    originalBranch: 'main',
    originalHeadCommit: head,
    worktreeBase: head,
  };
  const sidecarPath = service.getWorktreeSessionPathForArchiveState(
    sessionId,
    archiveState,
  );
  await writeWorktreeSession(sidecarPath, sidecar);
  const transcriptPath = path.join(
    path.dirname(sidecarPath),
    `${sessionId}.jsonl`,
  );
  const activity = options.activity ?? new Date().toISOString();
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(
    transcriptPath,
    JSON.stringify({
      version: 1,
      sessionId,
      cwd: worktreePath,
      type: 'user',
      role: 'user',
      timestamp: activity,
      content: `fixture prompt for ${slug}`,
    }) + '\n',
  );
  if (archiveState === 'active') {
    await service.setLastUserPromptAt(sessionId, activity);
  }
  fs.utimesSync(transcriptPath, new Date(activity), new Date(activity));
  fs.utimesSync(sidecarPath, new Date(activity), new Date(activity));
  return { id: sessionId, worktreePath, sidecarPath, transcriptPath, sidecar };
}

// 【補足】リポジトリの .qwen/settings.json に worktree.maxRetained（保持上限）を書く。
// value に 'raw' を渡すと壊れた JSON を書き、設定の読み込み失敗時の挙動を検証できる。
// 数値以外（負数や文字列など）を渡せば、不正値で保持処理が一時停止することも検証できる。
export function configureRetention(
  target: RetentionTestRuntime,
  value: unknown,
): void {
  const dir = path.join(target.repo, '.qwen');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    value === 'raw'
      ? '{not-json'
      : JSON.stringify({ $version: 4, worktree: { maxRetained: value } }),
  );
}
