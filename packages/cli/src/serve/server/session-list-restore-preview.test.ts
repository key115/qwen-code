/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-list.ts の「worktree 復元プレビュー」部分のテスト。
// セッション一覧の各行に付く worktree 情報のうち、worktreeRemoved（チェックアウトは削除済みだが
// スナップショット tar.gz が退避されている状態）と canRestore（UI に「復元」ボタンを出してよいか）が、
// どの条件で付与・拒否されるかを、実際の Git リポジトリ（一時ディレクトリ）を使って検証する。
// 対象関数: enrichWorktreeSidecars() / listWorkspaceSessionsForResponse() /
// searchWorkspaceSessionsForResponse() / isBridgeSessionRetirementFenced()。
// フィクスチャは packages/cli/src/test-utils/worktree-session-retention-fixtures.ts、
// 削除＋スナップショット取得は worktree-orphan-cleanup.ts の preclassify/executeWorktreeCleanup() を使う。
// 基本方針は「疑わしければ canRestore=false（fail closed）」で、プレビューはディスクを書き換えない（読み取り専用）こと。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildWorktreeSnapshotMeta,
  captureWorktreeSnapshot,
  writeWorktreeSession,
  readWorktreeSession,
  GitWorktreeService,
  WorktreeSessionReadInconclusiveError,
} from '@qwen-code/qwen-code-core';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import {
  executeWorktreeCleanup,
  preclassifyWorktreeCleanup,
} from './worktree-orphan-cleanup.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
  type RetentionTestRuntime,
} from '../../test-utils/worktree-session-retention-fixtures.js';
import {
  enrichWorktreeSidecars,
  isBridgeSessionRetirementFenced,
  listWorkspaceSessionsForResponse,
  searchWorkspaceSessionsForResponse,
} from './session-list.js';

// 【補足】core の readWorktreeSession だけを差し替え可能なスパイ（vi.fn）にするためのモック。
// vi.hoisted() は vi.mock() のファクトリより先に評価されるので、ファクトリ内から coreMocks を参照できる。
// 既定では本物の実装に委譲し、特定のテストだけ mockImplementationOnce で「読み取り不確定」エラーを注入する。
// 【補足】`typeof import('...')` は Java にない構文で、動的 import の戻り値（モジュール）の型を取り出す。
const coreMocks = vi.hoisted(() => ({
  realRead: undefined as
    | typeof import('@qwen-code/qwen-code-core').readWorktreeSession
    | undefined,
  read: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  coreMocks.realRead = actual.readWorktreeSession;
  coreMocks.read.mockImplementation(actual.readWorktreeSession);
  return { ...actual, readWorktreeSession: coreMocks.read };
});

// 【補足】各テストごとに作る一時ディレクトリ。リポジトリ・ホーム・ストレージをすべてこの下に置き、afterEach で丸ごと消す。
let root: string;

// 【補足】毎テストでモックの呼び出し履歴と差し替えを初期化し、本物の readWorktreeSession に戻す。
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-restore-preview-'));
  coreMocks.read.mockReset();
  coreMocks.read.mockImplementation(coreMocks.realRead!);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

// 【補足】enrichWorktreeSidecars() に渡す最小の「永続セッション要約」マップ（sessionId → 要約）を作るヘルパー。
// worktree 情報はまだ持たない状態から始め、enrich 後に付与された worktree を検証する。
function summaries(target: RetentionTestRuntime, sessionId: string) {
  return new Map<string, BridgeSessionSummary>([
    [
      sessionId,
      {
        sessionId,
        workspaceCwd: target.repo,
      } as unknown as BridgeSessionSummary,
    ],
  ]);
}

// 【補足】「worktree が削除済みで、スナップショットが退避されている」セッションを実際に作るヘルパー。
// 1. makeRetainedSession() で dirty（未コミット変更あり）な worktree 付きセッションを作る。
// 2. preclassifyWorktreeCleanup() で削除計画を立て、executeWorktreeCleanup({ requireSnapshot: true }) で
//    スナップショット（tar.gz + メタ JSON）を取得してからチェックアウトを削除する。
// 3. writeBinding が false でなければ、サイドカーに worktreeRemoved.archiveKey（スナップショットのファイル名）を書く。
//    false の場合は「過去の削除処理が結び付けを書き損ねた」状態を再現する。
// 戻り値はセッション情報に archiveKey を加えたもの。
async function removedRecord(
  target: RetentionTestRuntime,
  options: { sessionId?: string; slug?: string; writeBinding?: boolean } = {},
) {
  const session = await makeRetainedSession(target, {
    sessionId: options.sessionId,
    slug: options.slug ?? 'preview-removed',
    dirty: true,
  });
  const plan = await preclassifyWorktreeCleanup(
    target.service,
    session.id,
    target.repo,
  );
  if (!plan) throw new Error('Missing owned fixture binding');
  const result = await executeWorktreeCleanup(plan, {
    requireSnapshot: true,
  });
  if (!result.removed || !result.snapshot) {
    throw new Error('Fixture did not remove after capture');
  }
  const archiveKey = path.basename(result.snapshot.snapshotPath);
  if (options.writeBinding !== false) {
    await writeWorktreeSession(session.sidecarPath, {
      ...session.sidecar,
      worktreeRemoved: { archiveKey },
    });
  }
  return { ...session, archiveKey };
}

// 【補足】一覧行の worktree 復元プレビュー（worktreeRemoved / canRestore）の付与条件をまとめて検証する。
describe('worktree restoration preview metadata', () => {
  // 【補足】削除済み worktree はチェックアウト内のマーカー（.qwen-session）も消えているが、
  // サイドカーに結び付けがあれば「削除済み・復元可能」として表示されることを確認する。
  // branch が '' なのは detached HEAD のフィクスチャだから。
  it('surfaces an owned removed record even though its marker is absent', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const record = await removedRecord(target);
    const map = summaries(target, record.id);
    await enrichWorktreeSidecars(map, target.service, 'active');
    expect(await readWorktreeSession(record.sidecarPath)).toEqual(
      expect.objectContaining({
        workspaceCwd: target.repo,
        worktreeRemoved: { archiveKey: record.archiveKey },
      }),
    );
    const worktree = map.get(record.id)!.worktree;
    expect(worktree?.branch).toBe('');
    expect(worktree?.worktreeRemoved?.archiveKey).toBe(record.archiveKey);
    expect(worktree?.canRestore).toBe(true);
  });

  // 【補足】同じ会話記録がアーカイブ側（archive/）にもある「双子（twin）」状態では、復元ルートが active 以外を
  // 拒否するため、削除済み情報は出しても canRestore は false でなければならないことを確認する。
  it('does not advertise restoration while the session has an archived twin', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const record = await removedRecord(target);
    const archiveDir = path.join(
      path.dirname(record.transcriptPath),
      'archive',
    );
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.copyFileSync(
      record.transcriptPath,
      path.join(archiveDir, path.basename(record.transcriptPath)),
    );
    const map = summaries(target, record.id);

    await enrichWorktreeSidecars(map, target.service, 'active');

    const worktree = map.get(record.id)!.worktree;
    expect(worktree?.worktreeRemoved).toEqual({
      archiveKey: record.archiveKey,
    });
    expect(worktree?.canRestore).toBe(false);
  });

  // 【補足】過去の削除処理がサイドカーへ worktreeRemoved を書き損ねたケース。チェックアウトが本当に無く、
  // セッション/slug が一致するスナップショットがあれば復元可能として表示する。
  // ただし一覧取得は読み取り専用なので、サイドカーに結び付けを書き戻してはいけない（最後の 2 つの expect）。
  it('offers restoration after a historical removal omitted its binding without writing the record', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const record = await removedRecord(target, { writeBinding: false });
    const map = summaries(target, record.id);

    await enrichWorktreeSidecars(map, target.service, 'active');

    expect(map.get(record.id)!.worktree?.canRestore).toBe(true);
    expect(map.get(record.id)!.worktree?.worktreeRemoved).toEqual({
      archiveKey: record.archiveKey,
    });
    expect(await readWorktreeSession(record.sidecarPath)).toEqual(
      expect.objectContaining({ workspaceCwd: target.repo }),
    );
    expect(
      (await readWorktreeSession(record.sidecarPath))?.worktreeRemoved,
    ).toBeUndefined();
  });

  // 【補足】結び付けの無いスナップショットを「採用」してはいけない 3 つの状況をパラメータ化テスト（it.each）で検証する。
  // - another-workspace: サイドカーの workspaceCwd が別リポジトリを指す。
  // - occupied-directory: チェックアウトのパスに別のディレクトリが存在する（ENOENT ではない）。
  // - coordinate-mismatch: サイドカーの worktreePath が管理下の想定位置（座標）と一致しない。
  // いずれも worktree 情報は表示されず、サイドカーも書き換えられないこと。
  // 【補足】`as const` で配列要素をリテラル型に固定し、scenario の型を 3 つの文字列のユニオン型にしている。
  it.each([
    'another-workspace',
    'occupied-directory',
    'coordinate-mismatch',
  ] as const)('does not adopt an unbound snapshot for %s', async (scenario) => {
    const target = makeRetentionRepo(root, 'primary');
    const record = await removedRecord(target, { writeBinding: false });
    if (scenario === 'another-workspace') {
      const other = makeRetentionRepo(root, 'secondary');
      await writeWorktreeSession(record.sidecarPath, {
        ...record.sidecar,
        workspaceCwd: other.repo,
      });
    } else if (scenario === 'occupied-directory') {
      fs.mkdirSync(record.worktreePath, { recursive: true });
    } else {
      await writeWorktreeSession(record.sidecarPath, {
        ...record.sidecar,
        worktreePath: path.join(
          path.dirname(record.worktreePath),
          'unexpected-coordinate',
        ),
      });
    }
    const map = summaries(target, record.id);

    await enrichWorktreeSidecars(map, target.service, 'active');

    expect(map.get(record.id)!.worktree).toBeUndefined();
    expect(
      (await readWorktreeSession(record.sidecarPath))?.worktreeRemoved,
    ).toBeUndefined();
  });

  // 【補足】サイドカーが指すスナップショット tar.gz を削除すると、削除済み情報は残るが canRestore は false になることを確認する
  // （「組（pair）」は tar.gz とメタ JSON の 2 ファイル）。
  it('refuses availability when the owned archive pair no longer exists', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const record = await removedRecord(target);
    fs.rmSync(path.join(path.dirname(record.sidecarPath), record.archiveKey));
    const map = summaries(target, record.id);
    await enrichWorktreeSidecars(map, target.service, 'active');
    expect(map.get(record.id)!.worktree?.worktreeRemoved).toEqual({
      archiveKey: record.archiveKey,
    });
    expect(map.get(record.id)!.worktree?.canRestore).toBe(false);
  });

  // 【補足】結び付け自体はあっても、サイドカーの workspaceCwd が選択中ランタイムと違えば復元不可とすることを確認する
  // （別ワークスペースの worktree を誤って復元しないためのワークスペース境界チェック）。
  it('rejects a sidecar whose workspace does not match the selected runtime', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const other = makeRetentionRepo(root, 'secondary');
    const record = await removedRecord(target);
    await writeWorktreeSession(record.sidecarPath, {
      ...record.sidecar,
      workspaceCwd: other.repo,
      worktreeRemoved: { archiveKey: record.archiveKey },
    });
    const map = summaries(target, record.id);
    await enrichWorktreeSidecars(map, target.service, 'active');
    expect(map.get(record.id)!.worktree?.canRestore).toBe(false);
  });

  // 【補足】originalCwd が選択中ランタイムのルート外なら復元不可とする。さらに、プレビュー判定の過程で
  // 削除アクション（stderr に出る `action=delete` ログ）が一切発生しないこと、つまり判定が副作用を持たないことも確認する。
  it('refuses availability when the original cwd is outside the selected runtime roots', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const other = makeRetentionRepo(root, 'secondary');
    const record = await removedRecord(target);
    await writeWorktreeSession(record.sidecarPath, {
      ...record.sidecar,
      originalCwd: other.repo,
      worktreeRemoved: { archiveKey: record.archiveKey },
    });
    const map = summaries(target, record.id);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    await enrichWorktreeSidecars(map, target.service, 'active');
    expect(map.get(record.id)!.worktree?.canRestore).toBe(false);
    expect(
      stderr.mock.calls.filter((call) =>
        String(call[0]).includes('action=delete'),
      ),
    ).toEqual([]);
  });

  // 【補足】サイドカーに supersededBy（チェックアウトが後継セッションへ引き継がれた印）がある場合は復元不可とし、
  // 同様に削除アクションが走らないことを確認する。
  it('refuses availability when the checkout belongs to a replacement session', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const record = await removedRecord(target);
    await writeWorktreeSession(record.sidecarPath, {
      ...record.sidecar,
      supersededBy: 'replacement-session',
      worktreeRemoved: { archiveKey: record.archiveKey },
    });
    const map = summaries(target, record.id);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    await enrichWorktreeSidecars(map, target.service, 'active');
    expect(map.get(record.id)!.worktree?.canRestore).toBe(false);
    expect(
      stderr.mock.calls.filter((call) =>
        String(call[0]).includes('action=delete'),
      ),
    ).toEqual([]);
  });

  // 【補足】チェックアウトとマーカーが健在な通常の worktree では、同じディレクトリに孤立したスナップショットがあっても
  // それを採用せず、worktreeRemoved / canRestore プロパティ自体を付けない（toHaveProperty で「存在しない」ことを確認）。
  it('preserves a normal marker-owned worktree without adopting an orphan archive', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const session = await makeRetainedSession(target, {
      slug: 'ordinary-live',
      dirty: true,
    });
    const meta = await buildWorktreeSnapshotMeta(session.worktreePath, {
      sessionId: session.id,
      slug: session.sidecar.slug,
      baseCommit: target.head,
    });
    await captureWorktreeSnapshot({
      worktreePath: session.worktreePath,
      snapshotDir: path.dirname(session.sidecarPath),
      meta,
    });
    const map = summaries(target, session.id);
    await enrichWorktreeSidecars(map, target.service, 'active');
    const worktree = map.get(session.id)!.worktree;
    expect(worktree?.slug).toBe('ordinary-live');
    expect(worktree?.branch).toBe('');
    expect(worktree).not.toHaveProperty('worktreeRemoved');
    expect(worktree).not.toHaveProperty('canRestore');
  });

  // 【補足】既定ビューと organized ビューの両方で、稼働中（live）セッション側が持つ古い worktreeRemoved / canRestore より、
  // ディスク上の現在の状態（永続サイドカー＋スナップショット）が優先されることを検証する。
  // 1. 削除済み状態: archiveKey は永続側の値、canRestore は true。一方 branch は live 側の値を使う。
  // 2. サイドカーから結び付けを外し、チェックアウトとマーカーを再作成（＝復元済み）すると、削除系フィールドは消える。
  // また、live と永続の重複マージで同じ sessionId の行が 1 件だけになることも確認する。
  it.each([undefined, 'organized'] as const)(
    'uses current snapshot lifecycle fields instead of stale live fields (%s)',
    async (view) => {
      const target = makeRetentionRepo(root, 'primary');
      const record = await removedRecord(target);
      const live = summaries(target, record.id).get(record.id)!;
      live.worktree = {
        slug: record.sidecar.slug,
        path: record.worktreePath,
        branch: 'current-live-branch',
        worktreeRemoved: {
          archiveKey: 'obsolete.worktree-snapshot.tar.gz',
        },
        canRestore: false,
      };
      const bridge = {
        listWorkspaceSessions: () => [live],
      } as unknown as AcpSessionBridge;
      const load = async () => {
        const result = await runWithWorkspaceRuntimeStorage(
          target.runtime,
          () =>
            listWorkspaceSessionsForResponse(
              bridge,
              target.repo,
              { size: 100, ...(view ? { view } : {}) },
              { runtimeBaseDir: target.runtime.sessionRuntimeBaseDir },
            ),
        );
        expect(
          result.sessions.filter((row) => row.sessionId === record.id),
        ).toHaveLength(1);
        return result.sessions.find((row) => row.sessionId === record.id)!;
      };

      const retained = await load();
      expect(retained.worktree?.worktreeRemoved?.archiveKey).toBe(
        record.archiveKey,
      );
      expect(retained.worktree?.canRestore).toBe(true);
      expect(retained.worktree?.branch).toBe('current-live-branch');

      await writeWorktreeSession(record.sidecarPath, record.sidecar);
      fs.mkdirSync(record.worktreePath, { recursive: true });
      fs.writeFileSync(
        path.join(record.worktreePath, '.qwen-session'),
        record.id,
      );
      const reopened = await load();
      expect(reopened.worktree?.worktreeRemoved).toBeUndefined();
      expect(reopened.worktree?.canRestore).toBeUndefined();
      expect(reopened.worktree?.branch).toBe('current-live-branch');
    },
  );

  // 【補足】organized ビューは永続一覧をキャッシュする（session-list.ts の persistedSessionListCache）。
  // 2 回目の読み込みでサイドカー読み取りが「不確定」（WorktreeSessionReadInconclusiveError）になった場合、
  // キャッシュ済みの削除済み情報は残しつつ canRestore だけを false にする（不確かなら復元させない）ことを確認する。
  it('keeps a cached removed record disabled when revalidation is inconclusive', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const record = await removedRecord(target);
    const bridge = {
      listWorkspaceSessions: () => [],
    } as unknown as AcpSessionBridge;
    const load = async () => {
      const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
        listWorkspaceSessionsForResponse(
          bridge,
          target.repo,
          { size: 100, view: 'organized' },
          { runtimeBaseDir: target.runtime.sessionRuntimeBaseDir },
        ),
      );
      return result.sessions.find((row) => row.sessionId === record.id)!;
    };

    expect((await load()).worktree?.canRestore).toBe(true);
    coreMocks.read.mockImplementationOnce(async () => {
      throw new WorktreeSessionReadInconclusiveError(record.sidecarPath);
    });

    const retained = await load();
    expect(retained.worktree?.path).toBe(record.worktreePath);
    expect(retained.worktree?.worktreeRemoved?.archiveKey).toBe(
      record.archiveKey,
    );
    expect(retained.worktree?.canRestore).toBe(false);
  });

  // 【補足】サイドカーが壊れている（JSON が途中で切れている）場合と、本当に存在しない場合の扱いの違いを検証する。
  // - 破損: 読み取り失敗として、削除済み情報は保持しつつ canRestore=false。
  // - 不在: worktree 情報そのものを行から取り除く。
  it('preserves an invalid removed binding but clears it for genuine absence', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const record = await removedRecord(target);
    const bridge = {
      listWorkspaceSessions: () => [],
    } as unknown as AcpSessionBridge;
    const load = async () => {
      const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
        listWorkspaceSessionsForResponse(
          bridge,
          target.repo,
          { size: 100, view: 'organized' },
          { runtimeBaseDir: target.runtime.sessionRuntimeBaseDir },
        ),
      );
      return result.sessions.find((row) => row.sessionId === record.id)!;
    };

    expect((await load()).worktree?.canRestore).toBe(true);
    fs.writeFileSync(record.sidecarPath, '{truncated');
    const invalid = await load();
    expect(invalid.worktree?.worktreeRemoved).toEqual({
      archiveKey: record.archiveKey,
    });
    expect(invalid.worktree?.canRestore).toBe(false);

    fs.rmSync(record.sidecarPath);
    expect((await load()).worktree).toBeUndefined();
  });

  // 【補足】enrichWorktreeSidecars() の「座標を更新するのはいつか」という規則（通常は走査時の値を保持、
  // 削除済み→復元直後だけ更新）を 2 つのケースで検証する。
  it('preserves a non-removed scan snapshot across concurrent sidecar writes while refreshing a restored entry', async () => {
    const target = makeRetentionRepo(root, 'primary');

    // 1. A non-removed scan snapshot must not be torn by a concurrent sidecar write.
    // 1. 削除済みでない走査スナップショットは、並行するサイドカー書き込みによって中途半端に書き換わってはならない。
    // 【補足】enrich 前にサイドカーの slug/branch を変えても、行の worktree は走査時の値（before-*）のまま残ることを確認する。
    const live = await makeRetainedSession(target, {
      slug: 'before-sidecar-write',
    });
    const liveMap = summaries(target, live.id);
    const liveRow = liveMap.get(live.id)!;
    liveMap.set(live.id, {
      ...liveRow,
      worktree: {
        slug: 'before-sidecar-write',
        path: live.worktreePath,
        branch: 'qwen/before-sidecar-write',
      },
    });
    await writeWorktreeSession(live.sidecarPath, {
      ...live.sidecar,
      slug: 'after-sidecar-write',
      worktreeBranch: 'qwen/after-sidecar-write',
    });
    await enrichWorktreeSidecars(liveMap, target.service, 'active');
    expect(liveMap.get(live.id)!.worktree?.slug).toBe('before-sidecar-write');
    expect(liveMap.get(live.id)!.worktree?.branch).toBe(
      'qwen/before-sidecar-write',
    );

    // 2. A cached removed entry that has just been restored to detached HEAD refreshes branch and clears removal fields.
    // 2. キャッシュ上は削除済みだったエントリが detached HEAD として復元された直後は、branch を更新（'' に）し、削除系フィールドを消す。
    const restored = await makeRetainedSession(target, {
      slug: 'restored-detached-refresh',
    });
    const restoredMap = summaries(target, restored.id);
    restoredMap.set(restored.id, {
      ...restoredMap.get(restored.id)!,
      worktree: {
        slug: restored.sidecar.slug,
        path: restored.worktreePath,
        branch: 'qwen/old-branch',
        worktreeRemoved: {
          archiveKey: `${restored.id}.1.1.worktree-snapshot.tar.gz`,
        },
        canRestore: true,
      },
    });
    await writeWorktreeSession(restored.sidecarPath, {
      ...restored.sidecar,
      worktreeBranch: '',
    });
    await enrichWorktreeSidecars(restoredMap, target.service, 'active');
    expect(restoredMap.get(restored.id)!.worktree?.branch).toBe('');
    expect(
      restoredMap.get(restored.id)!.worktree?.worktreeRemoved,
    ).toBeUndefined();
    expect(restoredMap.get(restored.id)!.worktree?.canRestore).toBeUndefined();
  });

  // 【補足】enrichWorktreeSidecars() の第 5 引数 isSessionRetirementFenced が true を返すセッション（退役処理中）は、
  // スナップショットが揃っていても canRestore=false になることを確認する（第 4 引数 AbortSignal は undefined）。
  it('sets canRestore to false when a retained session is fenced for retirement', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const record = await removedRecord(target, { slug: 'retired-preview' });
    const map = summaries(target, record.id);

    await enrichWorktreeSidecars(
      map,
      target.service,
      'active',
      undefined,
      (id) => id === record.id,
    );

    expect(map.get(record.id)!.worktree?.worktreeRemoved).toEqual({
      archiveKey: record.archiveKey,
    });
    expect(map.get(record.id)!.worktree?.canRestore).toBe(false);
  });

  // 【補足】アンアーカイブ（archived → active への移動）が途中で中断し、スナップショットの tar.gz とメタ JSON が
  // ハードリンクで両ディレクトリに存在する（nlink === 2）状態を fs.linkSync で再現する。
  // 1. 退役台帳が正常なら、この中断状態は収束可能と判断され canRestore=true。プレビューは双子ファイルを消さない（読み取り専用）。
  // 2. 退役台帳の読み取りが例外を投げる（破損）場合、一覧では canRestore=false（fail closed）。
  // 3. 全文検索（searchWorkspaceSessionsForResponse）経由でも、isBridgeSessionRetirementFenced() を渡せば同様に false。
  // mergeLive: false は稼働中セッションとのマージを省き、永続側だけを検証するための指定。
  it('keeps canRestore true for an interrupted unarchive twin (nlink === 2) and fails closed on corrupt retirement ledger in list/search', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const record = await removedRecord(target, {
      slug: 'interrupted-twin-preview',
    });
    const activeDir = path.dirname(record.sidecarPath);
    const archivedDir = path.dirname(
      target.service.getWorktreeSessionPathForArchiveState(
        record.id,
        'archived',
      ),
    );
    fs.mkdirSync(archivedDir, { recursive: true });
    const metaName = `${record.archiveKey.slice(0, -'.tar.gz'.length)}.json`;
    fs.linkSync(
      path.join(activeDir, record.archiveKey),
      path.join(archivedDir, record.archiveKey),
    );
    fs.linkSync(
      path.join(activeDir, metaName),
      path.join(archivedDir, metaName),
    );

    const openBridge = {
      listSessions: () => [],
      getSessionRetirement: () => undefined,
    } as unknown as AcpSessionBridge;
    const openListed = await runWithWorkspaceRuntimeStorage(
      target.runtime,
      () =>
        listWorkspaceSessionsForResponse(
          openBridge,
          target.repo,
          { size: 20 },
          {
            mergeLive: false,
            runtimeBaseDir: target.runtime.sessionRuntimeBaseDir,
          },
        ),
    );
    const openRow = openListed.sessions.find((s) => s.sessionId === record.id);
    expect(openRow?.worktree?.canRestore).toBe(true);
    // Preview must remain strictly read-only (twins untouched on disk).
    // プレビューは厳密に読み取り専用でなければならない（ディスク上の双子ファイルには触れない）。
    expect(fs.existsSync(path.join(archivedDir, record.archiveKey))).toBe(true);

    const corruptLedgerBridge = {
      listSessions: () => [],
      getSessionRetirement: () => {
        throw new Error('corrupt retirement ledger');
      },
    } as unknown as AcpSessionBridge;
    const fencedListed = await runWithWorkspaceRuntimeStorage(
      target.runtime,
      () =>
        listWorkspaceSessionsForResponse(
          corruptLedgerBridge,
          target.repo,
          { size: 20 },
          {
            mergeLive: false,
            runtimeBaseDir: target.runtime.sessionRuntimeBaseDir,
          },
        ),
    );
    expect(
      fencedListed.sessions.find((s) => s.sessionId === record.id)?.worktree
        ?.canRestore,
    ).toBe(false);

    // 【補足】検索でヒットさせるため、会話記録（JSONL）を検索語を含むユーザーメッセージ 1 行で上書きする。
    fs.writeFileSync(
      record.transcriptPath,
      JSON.stringify({
        uuid: 'u-1',
        parentUuid: null,
        sessionId: record.id,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: record.worktreePath,
        version: '0.28.3',
        message: {
          role: 'user',
          parts: [{ text: 'searchable retired twin prompt' }],
        },
      }) + '\n',
    );
    const searchResult = await runWithWorkspaceRuntimeStorage(
      target.runtime,
      () =>
        searchWorkspaceSessionsForResponse(
          target.repo,
          'searchable retired twin prompt',
          { maxResults: 10 },
          {
            runtimeBaseDir: target.runtime.sessionRuntimeBaseDir,
            isSessionRetirementFenced: (id) =>
              isBridgeSessionRetirementFenced(corruptLedgerBridge, id),
          },
        ),
    );
    const searchRow = searchResult.results.find(
      (r) => r.session.sessionId === record.id,
    );
    expect(searchRow).toBeDefined();
    expect(searchRow?.session.worktree?.canRestore).toBe(false);
  });

  // 【補足】旧形式の大文字 UUID のセッション ID でも、退役台帳は小文字に正規化した ID で引かれる。
  // isBridgeSessionRetirementFenced() が生の ID と正規化後の ID の両方を確認するので、
  // 小文字キーにしか応答しないブリッジでもフェンスが効き canRestore=false になることを確認する。
  it('fences an uppercase legacy UUID session in list preview when retirement lookup only matches lowercase', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const upperId = '550E8400-E29B-41D4-A716-446655440901';
    const record = await removedRecord(target, {
      sessionId: upperId,
      slug: 'upper-fenced-preview',
    });

    const openBridge = {
      listSessions: () => [],
      getSessionRetirement: () => undefined,
    } as unknown as AcpSessionBridge;
    const openListed = await runWithWorkspaceRuntimeStorage(
      target.runtime,
      () =>
        listWorkspaceSessionsForResponse(
          openBridge,
          target.repo,
          { size: 20 },
          {
            mergeLive: false,
            runtimeBaseDir: target.runtime.sessionRuntimeBaseDir,
          },
        ),
    );
    expect(
      openListed.sessions.find((s) => s.sessionId === record.id)?.worktree
        ?.canRestore,
    ).toBe(true);

    // Bridge answers ONLY the normalized lowercase key, never the raw uppercase key.
    // このブリッジは正規化済みの小文字キーにだけ応答し、生の大文字キーには決して応答しない。
    const lowercaseOnlyBridge = {
      listSessions: () => [],
      getSessionRetirement: (candidateId: string) =>
        candidateId === upperId.toLowerCase()
          ? {
              sessionId: upperId.toLowerCase(),
              operationId: 'op-upper-fenced',
              eventEpoch: 'epoch-1',
              state: 'retired',
            }
          : undefined,
    } as unknown as AcpSessionBridge;
    const fencedListed = await runWithWorkspaceRuntimeStorage(
      target.runtime,
      () =>
        listWorkspaceSessionsForResponse(
          lowercaseOnlyBridge,
          target.repo,
          { size: 20 },
          {
            mergeLive: false,
            runtimeBaseDir: target.runtime.sessionRuntimeBaseDir,
          },
        ),
    );
    expect(
      fencedListed.sessions.find((s) => s.sessionId === record.id)?.worktree
        ?.canRestore,
    ).toBe(false);
  });

  // 【補足】中断したアンアーカイブの双子状態でも、スナップショットのメタ JSON の slug がサイドカーと食い違っていれば
  // 収束可能とは見なさず canRestore=false にすることを確認する（別 worktree のスナップショットを誤って使わないため）。
  it('rejects an interrupted unarchive twin in list preview when snapshot metadata slug does not match', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const record = await removedRecord(target, {
      slug: 'expected-twin-slug',
    });
    const activeDir = path.dirname(record.sidecarPath);
    const archivedDir = path.dirname(
      target.service.getWorktreeSessionPathForArchiveState(
        record.id,
        'archived',
      ),
    );
    fs.mkdirSync(archivedDir, { recursive: true });
    const metaName = `${record.archiveKey.slice(0, -'.tar.gz'.length)}.json`;
    const activeMetaPath = path.join(activeDir, metaName);
    const parsedMeta = JSON.parse(fs.readFileSync(activeMetaPath, 'utf8'));
    fs.writeFileSync(
      activeMetaPath,
      JSON.stringify({ ...parsedMeta, slug: 'mismatched-twin-slug' }),
    );
    fs.linkSync(
      path.join(activeDir, record.archiveKey),
      path.join(archivedDir, record.archiveKey),
    );
    fs.linkSync(activeMetaPath, path.join(archivedDir, metaName));

    const openBridge = {
      listSessions: () => [],
      getSessionRetirement: () => undefined,
    } as unknown as AcpSessionBridge;
    const listed = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      listWorkspaceSessionsForResponse(
        openBridge,
        target.repo,
        { size: 20 },
        {
          mergeLive: false,
          runtimeBaseDir: target.runtime.sessionRuntimeBaseDir,
        },
      ),
    );
    expect(
      listed.sessions.find((s) => s.sessionId === record.id)?.worktree
        ?.canRestore,
    ).toBe(false);
  });

  // 【補足】複数の削除済みレコードがあっても、ランタイムのルート（Git の top-level）の取得は 1 回だけであることを
  // GitWorktreeService.prototype.getRepoTopLevel へのスパイで確認する（enrichWorktreeSidecars() 内の遅延キャッシュの検証）。
  it('attests the selected runtime root once for multiple preview records', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const first = await removedRecord(target);
    const second = await removedRecord(target, { slug: 'preview-removed-2' });
    const map = summaries(target, first.id);
    map.set(second.id, summaries(target, second.id).get(second.id)!);
    const rootLookup = vi.spyOn(
      GitWorktreeService.prototype,
      'getRepoTopLevel',
    );

    await enrichWorktreeSidecars(map, target.service, 'active');

    expect(rootLookup).toHaveBeenCalledTimes(1);
    expect(map.get(first.id)!.worktree?.canRestore).toBe(true);
    expect(map.get(second.id)!.worktree?.canRestore).toBe(true);
  });

  // 【補足】2 段階で canRestore=false になるケースを検証する: 座標（worktreePath）の不一致と、アーカイブ済みセッション。
  it('does not advertise canRestore for archived sessions or mismatched coordinates', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const record = await removedRecord(target);

    // Mismatched managed coordinates with an existing binding must not be restorable.
    // 結び付けが存在していても、管理下の座標が一致しなければ復元可能としてはならない。
    await writeWorktreeSession(record.sidecarPath, {
      ...record.sidecar,
      worktreePath: path.join(
        path.dirname(record.worktreePath),
        'different-slug-dir',
      ),
      worktreeRemoved: { archiveKey: record.archiveKey },
    });
    const mismatchedMap = summaries(target, record.id);
    await enrichWorktreeSidecars(mismatchedMap, target.service, 'active');
    expect(mismatchedMap.get(record.id)!.worktree?.canRestore).toBe(false);

    // Archived sessions require unarchiving before restoration.
    // アーカイブ済みセッションは、復元の前にアンアーカイブが必要。
    // 【補足】サイドカーとスナップショット一式をアーカイブ側ディレクトリへ移動し、archiveState='archived' で enrich する。
    await writeWorktreeSession(record.sidecarPath, {
      ...record.sidecar,
      worktreeRemoved: { archiveKey: record.archiveKey },
    });
    const archivedSidecar =
      target.service.getWorktreeSessionPathForArchiveState(
        record.id,
        'archived',
      );
    fs.mkdirSync(path.dirname(archivedSidecar), { recursive: true });
    fs.renameSync(record.sidecarPath, archivedSidecar);
    for (const file of fs.readdirSync(path.dirname(record.sidecarPath))) {
      if (
        file.startsWith(`${record.id}.`) &&
        file.includes('.worktree-snapshot.')
      ) {
        fs.renameSync(
          path.join(path.dirname(record.sidecarPath), file),
          path.join(path.dirname(archivedSidecar), file),
        );
      }
    }
    const archivedMap = summaries(target, record.id);
    await enrichWorktreeSidecars(archivedMap, target.service, 'archived');
    expect(archivedMap.get(record.id)!.worktree?.worktreeRemoved).toEqual({
      archiveKey: record.archiveKey,
    });
    expect(archivedMap.get(record.id)!.worktree?.canRestore).toBe(false);
  });

  // 【補足】organized ビューのキャッシュに worktree 情報が載った後で、チェックアウト内のマーカーが別セッションの ID に
  // 書き換わった（チェックアウトを他者が取得した）場合、次の読み込みで worktree 情報が取り除かれることを確認する。
  it('removes a cached projection when its current marker has a new owner', async () => {
    const target = makeRetentionRepo(root, 'primary');
    const session = await makeRetainedSession(target, {
      slug: 'owned-before-reclaim',
      dirty: true,
    });
    const bridge = {
      listWorkspaceSessions: () => [],
    } as unknown as AcpSessionBridge;
    const load = async () => {
      const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
        listWorkspaceSessionsForResponse(
          bridge,
          target.repo,
          { size: 100, view: 'organized' },
          { runtimeBaseDir: target.runtime.sessionRuntimeBaseDir },
        ),
      );
      return result.sessions.find((row) => row.sessionId === session.id)!;
    };
    expect((await load()).worktree?.slug).toBe('owned-before-reclaim');

    fs.writeFileSync(
      path.join(session.worktreePath, '.qwen-session'),
      'another-session',
    );
    expect((await load()).worktree).toBeUndefined();
  });
});
