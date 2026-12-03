/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-service/index.ts（createDaemonWorkspaceService）が持つ
// 「スキル一覧スナップショット」（stale-while-revalidate 方式のキャッシュ）と、それを使う
// スキル削除（deleteWorkspaceSkill）の正しさに関する回帰テスト（regression test）集。
// - getWorkspaceSkillsStatus: ACP 子プロセス → デーモンローカル列挙 → 保持スナップショット の順に
//   フォールバックし、snapshot メタ情報（observedAt / ageMs / stale / refreshing）を付けて返す。
// - 偽タイマー（vi.useFakeTimers）で時間を進め、タイムアウト・1 秒スロットル・5 秒の
//   バックグラウンド再取得タイムアウト・遅延結果の順序付けなど、時間依存の挙動を検証する。
// - 関連: ../../workspace-skills-refresh-policy.ts（間隔 1 秒・タイムアウト 5 秒の定数）、
//   ../../workspace-skills-status.ts（デーモンローカル列挙プロバイダー）、
//   ../../workspace-skill-management.ts（実ファイル削除）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ServeWorkspaceSkillsStatus } from '@qwen-code/acp-bridge/status';

// 【補足】vi.hoisted() は vi.mock() より前に評価される値を作るための仕組み。
// vi.mock のファクトリはモジュール読み込み時（テスト実行前）に動くため、通常の const は参照できない。
// stderr へのログ出力をこのモックで捕捉し、「エラー内容がログに出たか」を検証に使う。
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('../../../utils/stdioHelpers.js', () => ({
  writeStderrLine: mockWriteStderrLine,
  writeStderrLineSafe: mockWriteStderrLine,
}));

// 【補足】モック登録後に動的 import（トップレベル await）で読み込むことで、
// index.js が読み込む stdioHelpers がモック版に差し替わった状態にする。
const { createDaemonWorkspaceService } = await import('../index.js');
import { createWorkspaceSkillsStatusProvider } from '../../workspace-skills-status.js';
import type {
  DaemonWorkspaceServiceDeps,
  WorkspaceRequestContext,
} from '../types.js';

// 【補足】外から resolve できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// `let resolve!:` の `!` は「後で必ず代入される」と型検査器に伝える確定代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// 【補足】指定した名前のスキルを持つ「初期化済み・エラーなし」のスキル状態を作るテスト用ファクトリ。
// installedPath は <workspace>/.qwen/skills/<name>/SKILL.md（project レベルの配置）。
function inventory(
  names: string[],
  workspaceCwd = '/workspace',
): ServeWorkspaceSkillsStatus {
  return {
    v: 1,
    workspaceCwd,
    initialized: true,
    skills: names.map((name) => ({
      kind: 'skill',
      status: 'ok',
      name,
      description: name,
      level: 'project',
      modelInvocable: true,
      installedPath: path.join(
        workspaceCwd,
        '.qwen',
        'skills',
        name,
        'SKILL.md',
      ),
    })),
  };
}

// 【補足】依存をすべてモックにした DaemonWorkspaceService を作る。overrides で個別に差し替える。
// queryWorkspaceStatus の既定は idle()（= ACP 子プロセスが居ない状態のプレースホルダー）を返す。
// Partial<T> は T の全プロパティを省略可能にした型。
function service(overrides: Partial<DaemonWorkspaceServiceDeps> = {}) {
  return createDaemonWorkspaceService({
    boundWorkspace: '/workspace',
    isWorkspaceTrusted: () => true,
    contextFilename: 'QWEN.md',
    persistDisabledTools: vi.fn().mockResolvedValue(undefined),
    persistDisabledSkills: vi
      .fn()
      .mockResolvedValue({ changed: true, disabled: [] }),
    persistDisabledSkillsBatch: vi.fn().mockResolvedValue({
      outcomes: [],
      settingsChanges: [],
    }),
    queryWorkspaceStatus: vi.fn(async (_method, idle) => idle()),
    invokeWorkspaceCommand: vi.fn().mockResolvedValue({}),
    publishWorkspaceEvent: vi.fn(),
    ...overrides,
  });
}

const ctx: WorkspaceRequestContext = {
  route: 'TEST /workspace/skills',
  workspaceCwd: '/workspace',
};

// 【補足】一時ディレクトリをワークスペースとして作り、指定名の SKILL.md を実際に書き出してから
// run を実行し、最後に必ず削除する。実ファイル削除を伴うテストで使う。
async function withInstalledSkills(
  names: string[],
  run: (status: ServeWorkspaceSkillsStatus) => Promise<void>,
) {
  const workspace = await fs.mkdtemp(
    path.join(os.tmpdir(), 'skill-delete-race-'),
  );
  try {
    const status = inventory(names, workspace);
    for (const skill of status.skills) {
      await fs.mkdir(path.dirname(skill.installedPath!), { recursive: true });
      await fs.writeFile(
        skill.installedPath!,
        `---\nname: ${skill.name}\ndescription: Fixture skill\n---\nInstructions.\n`,
      );
    }
    await run(status);
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
}

// 【補足】全テストで偽タイマーを使い、システム時刻を 10,000ms に固定して開始する
// （snapshot の observedAt / ageMs を決定的に検証できるようにするため）。
describe('Skill snapshot correctness regressions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    mockWriteStderrLine.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】ACP 問い合わせが 10 秒でタイムアウト（reject）した後、ローカル列挙が即時/6 秒遅延の
  // どちらでも、その結果（local-review）が返ることを検証する。初回（フォアグラウンド）読み取りには
  // 5 秒タイムアウトを付けない設計なので、遅いローカル列挙でも途中で打ち切られないことを確認している。
  it.each([0, 6_000])(
    'returns local skills after ACP times out with a %i ms local read',
    async (localDelay) => {
      const local = vi.fn(
        () =>
          new Promise<ServeWorkspaceSkillsStatus>((resolve) => {
            setTimeout(() => resolve(inventory(['local-review'])), localDelay);
          }),
      );
      const svc = service({
        queryWorkspaceStatus: vi.fn(
          () =>
            new Promise<never>((_resolve, reject) => {
              setTimeout(
                () => reject(new Error('ACP request timed out')),
                10_000,
              );
            }),
        ),
        workspaceSkillsStatusProvider: local,
      });

      const read = svc.getWorkspaceSkillsStatus(ctx);
      await vi.advanceTimersByTimeAsync(10_000 + localDelay + 1);

      await expect(read).resolves.toMatchObject({
        initialized: true,
        skills: [{ name: 'local-review' }],
      });
      expect(local).toHaveBeenCalledOnce();
    },
  );

  // 【補足】ACP もローカル列挙も失敗した「利用不可」と、正しく初期化された「空カタログ」を区別できるか。
  // - 失敗時: initialized=false・errors あり・snapshot なし。2 回目は 1 秒スロットル中なので
  //   再問い合わせせず即「利用不可」を返す（query/local が 1 回ずつしか呼ばれない）。
  // - 空カタログ: initialized=true・errors なし・snapshot あり（正常な観測として保持される）。
  it('distinguishes unavailable inventory from an initialized empty catalog', async () => {
    const query = vi.fn().mockRejectedValue(new Error('child unavailable'));
    const local = vi.fn().mockRejectedValue(new Error('local unavailable'));
    const svc = service({
      queryWorkspaceStatus: query,
      workspaceSkillsStatusProvider: local,
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await svc.getWorkspaceSkillsStatus(ctx);
      expect(result).toMatchObject({ initialized: false, skills: [] });
      expect(result.errors).toEqual([
        expect.objectContaining({
          kind: 'skills',
          status: 'error',
          error: expect.stringContaining('unavailable'),
        }),
      ]);
      expect(result.snapshot).toBeUndefined();
    }
    expect(query).toHaveBeenCalledOnce();
    expect(local).toHaveBeenCalledOnce();

    const empty = service({
      queryWorkspaceStatus: vi.fn().mockResolvedValue(inventory([])),
    });
    const result = await empty.getWorkspaceSkillsStatus(ctx);
    expect(result).toMatchObject({ initialized: true, skills: [] });
    expect(result.errors).toBeUndefined();
    expect(result.snapshot).toBeDefined();
  });

  // 【補足】一度成功した一覧を保持した後、ACP が「初期化済みだがエラー付き」を返しても、
  // エラー結果では保持データを上書きせず、元の一覧と observedAt を維持し、経過時間（ageMs）だけが
  // 進むことを検証する（2 回目でバックグラウンド再取得、3 回目は 1 秒未満なので再取得しない）。
  it('retains usable inventory and its age after an initialized error response', async () => {
    const failed: ServeWorkspaceSkillsStatus = {
      ...inventory([]),
      errors: [{ kind: 'skills', status: 'error', error: 'bad manifest' }],
    };
    const query = vi
      .fn()
      .mockResolvedValueOnce(inventory(['retained-review']))
      .mockResolvedValue(failed);
    const svc = service({ queryWorkspaceStatus: query });
    const initial = await svc.getWorkspaceSkillsStatus(ctx);

    await vi.advanceTimersByTimeAsync(1_000);
    await svc.getWorkspaceSkillsStatus(ctx);
    await vi.advanceTimersByTimeAsync(500);
    const result = await svc.getWorkspaceSkillsStatus(ctx);

    expect(result.skills.map((skill) => skill.name)).toEqual([
      'retained-review',
    ]);
    expect(result.errors).toBeUndefined();
    expect(result.snapshot).toEqual({
      observedAt: initial.snapshot!.observedAt,
      ageMs: 1_500,
      stale: true,
      refreshing: false,
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  // 【補足】保持データが無い状態で ACP がエラー付き結果を返し、ローカル列挙も無い/同じくエラーの場合、
  // 「初期化済み」と偽らずに initialized=false + errors を返すことを検証する。
  it.each([false, true])(
    'returns unavailable after an initialized error without usable fallback (errored local provider: %s)',
    async (withLocal) => {
      const failed: ServeWorkspaceSkillsStatus = {
        ...inventory([]),
        errors: [{ kind: 'skills', status: 'error', error: 'bad manifest' }],
      };
      const svc = service({
        queryWorkspaceStatus: vi.fn().mockResolvedValue(failed),
        ...(withLocal
          ? { workspaceSkillsStatusProvider: vi.fn().mockResolvedValue(failed) }
          : {}),
      });

      const result = await svc.getWorkspaceSkillsStatus(ctx);

      expect(result.initialized).toBe(false);
      expect(result.errors).toEqual([
        expect.objectContaining({ kind: 'skills', status: 'error' }),
      ]);
      expect(result.snapshot).toBeUndefined();
    },
  );

  // 【補足】ACP 子がエラー付き結果を返した場合、ローカル列挙の結果にフォールバックし、
  // エラー内容は stderr ログにだけ出すことを検証する。requireFresh=true のときは
  // ローカルプロバイダーのキャッシュを無効化（invalidate）してから列挙させる。
  it.each([false, true])(
    'uses local inventory after an initialized child error (requireFresh: %s)',
    async (requireFresh) => {
      const failed: ServeWorkspaceSkillsStatus = {
        ...inventory([]),
        errors: [{ kind: 'skills', status: 'error', error: 'bad manifest' }],
      };
      const invalidate = vi.fn();
      const local = Object.assign(
        vi.fn().mockResolvedValue(inventory(['local-review'])),
        { invalidate },
      );
      const svc = service({
        queryWorkspaceStatus: vi.fn().mockResolvedValue(failed),
        workspaceSkillsStatusProvider: local,
      });

      const result = await svc.getWorkspaceSkillsStatus(ctx, { requireFresh });

      expect(result.initialized).toBe(true);
      expect(result.skills.map((skill) => skill.name)).toEqual([
        'local-review',
      ]);
      expect(result.errors).toBeUndefined();
      expect(mockWriteStderrLine).toHaveBeenCalledWith(
        expect.stringContaining('bad manifest'),
      );
      expect(local).toHaveBeenCalledExactlyOnceWith('/workspace');
      expect(invalidate).toHaveBeenCalledTimes(requireFresh ? 1 : 0);
    },
  );

  // 【補足】ウォーム状態（スナップショットあり）での定期ポーリングで、応答が 2.5 秒/6 秒かかっても
  // 一覧が child-2, child-3, child-4 と前進し続けることを検証する。6 秒の場合は 5 秒の
  // バックグラウンドタイムアウトに掛かるが、遅れて完了した結果も最終的に反映される設計を確認している。
  it.each([2_500, 6_000])(
    'advances inventory across three warm polls with %i ms responses',
    async (delayMs) => {
      let count = 0;
      const query = vi.fn().mockImplementation(() => {
        const name = `child-${++count}`;
        return new Promise<ServeWorkspaceSkillsStatus>((resolve) => {
          setTimeout(() => resolve(inventory([name])), delayMs);
        });
      });
      const svc = service({ queryWorkspaceStatus: query });
      const initial = svc.getWorkspaceSkillsStatus(ctx);
      await vi.advanceTimersByTimeAsync(delayMs);
      expect((await initial).skills[0]?.name).toBe('child-1');
      for (let cycle = 0; cycle < 3; cycle++) {
        await svc.getWorkspaceSkillsStatus(ctx);
        await vi.advanceTimersByTimeAsync(delayMs);
        expect((await svc.getWorkspaceSkillsStatus(ctx)).skills[0]?.name).toBe(
          `child-${cycle + 2}`,
        );
      }
    },
  );

  // 【補足】1 秒ごとにポーリングし、各観測に 6 秒かかる状況で、タイムアウトによる再試行が
  // 重複しても一覧が前進し（child-4 まで）、refreshing=true が報告され、問い合わせ回数が
  // 想定どおり（5 回）に抑えられることを検証する。
  it('advances slow observations while one-second polling starts retries', async () => {
    let count = 0;
    const query = vi.fn().mockImplementation(() => {
      const name = `child-${++count}`;
      return new Promise<ServeWorkspaceSkillsStatus>((resolve) => {
        setTimeout(() => resolve(inventory([name])), 6_000);
      });
    });
    const svc = service({ queryWorkspaceStatus: query });
    const initial = svc.getWorkspaceSkillsStatus(ctx);
    await vi.advanceTimersByTimeAsync(6_000);
    await initial;
    for (let second = 0; second < 16; second++) {
      await svc.getWorkspaceSkillsStatus(ctx);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    const current = await svc.getWorkspaceSkillsStatus(ctx);
    expect(current.skills[0]?.name).toBe('child-4');
    expect(current.snapshot?.refreshing).toBe(true);
    expect(query).toHaveBeenCalledTimes(5);
  });

  // 【補足】遅れて完了した古い読み取り（late）が、後から開始して先に反映された新しい読み取り（newer）を
  // 上書きしないことを検証する。時計が巻き戻る（clock rollback）場合も含めるのは、反映順序を
  // 時刻ではなく開始順の通し番号（sequence）で判定していることを確かめるため。
  it.each([false, true])(
    'does not replace a newer published observation with a late result (clock rollback: %s)',
    async (rollback) => {
      const late = deferred<ServeWorkspaceSkillsStatus>();
      const newer = deferred<ServeWorkspaceSkillsStatus>();
      const query = vi
        .fn()
        .mockResolvedValueOnce(inventory(['initial']))
        .mockImplementationOnce(() => late.promise)
        .mockImplementationOnce(() => newer.promise);
      const svc = service({ queryWorkspaceStatus: query });
      await svc.getWorkspaceSkillsStatus(ctx);
      await vi.advanceTimersByTimeAsync(1_000);
      await svc.getWorkspaceSkillsStatus(ctx);
      await vi.advanceTimersByTimeAsync(5_000);
      if (rollback) vi.setSystemTime(9_000);
      await svc.getWorkspaceSkillsStatus(ctx);
      newer.resolve(inventory(['newer']));
      await vi.advanceTimersByTimeAsync(0);
      const published = await svc.getWorkspaceSkillsStatus(ctx);
      late.resolve(inventory(['late']));
      await vi.advanceTimersByTimeAsync(0);
      const afterLate = await svc.getWorkspaceSkillsStatus(ctx);
      expect(afterLate.skills[0]?.name).toBe('newer');
      expect(afterLate.snapshot).toEqual(published.snapshot);
      expect(query).toHaveBeenCalledTimes(3);
    },
  );

  // 【補足】ACP 子が居ない（idle）ときに、6 秒かかるローカル列挙をタイムアウトせずに待って返すこと。
  it('waits for slow local enumeration after the child is unavailable', async () => {
    const local = vi.fn(
      () =>
        new Promise<ServeWorkspaceSkillsStatus>((resolve) => {
          setTimeout(() => resolve(inventory(['local-review'])), 6_000);
        }),
    );
    const svc = service({ workspaceSkillsStatusProvider: local });

    const read = svc.getWorkspaceSkillsStatus(ctx);
    await vi.advanceTimersByTimeAsync(6_000);

    await expect(read).resolves.toMatchObject({
      initialized: true,
      skills: [{ name: 'local-review' }],
    });
    expect(local).toHaveBeenCalledOnce();
  });

  // 【補足】初回の読み取り中に invalidateWorkspaceSkillsStatus() で世代が進んだ場合、
  // その読み取り自体は観測結果（observed-review）を呼び出し元へ返すが、スナップショットとしては
  // 反映（publish）しないため、次の読み取りは新規に問い合わせて current-review を返すことを検証する。
  it('returns a successful superseded cold observation without publishing it', async () => {
    const old = deferred<ServeWorkspaceSkillsStatus>();
    const query = vi
      .fn()
      .mockImplementationOnce(() => old.promise)
      .mockResolvedValue(inventory(['current-review']));
    const svc = service({ queryWorkspaceStatus: query });

    const read = svc.getWorkspaceSkillsStatus(ctx);
    await vi.advanceTimersByTimeAsync(0);
    svc.invalidateWorkspaceSkillsStatus();
    old.resolve(inventory(['observed-review']));

    await expect(read).resolves.toMatchObject({
      initialized: true,
      skills: [{ name: 'observed-review' }],
    });
    await expect(svc.getWorkspaceSkillsStatus(ctx)).resolves.toMatchObject({
      initialized: true,
      skills: [{ name: 'current-review' }],
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  // 【補足】読み取り中にランタイムが退役（assertGenerationOpen が例外を投げる状態）したら、
  // 結果を返さずに例外で拒否することを検証する。無効化の有無の両方で確認する。
  it.each([false, true])(
    'rejects a cold result after runtime retirement (invalidated: %s)',
    async (invalidate) => {
      let active = true;
      const pending = deferred<ServeWorkspaceSkillsStatus>();
      const svc = service({
        queryWorkspaceStatus: vi.fn().mockImplementation(() => pending.promise),
        assertGenerationOpen: () => {
          if (!active) throw new Error('retired runtime');
        },
      });
      const read = svc.getWorkspaceSkillsStatus(ctx);
      await vi.advanceTimersByTimeAsync(0);
      if (invalidate) svc.invalidateWorkspaceSkillsStatus();
      active = false;
      pending.resolve(inventory(['review']));
      await expect(read).rejects.toThrow('retired runtime');
    },
  );

  // 【補足】削除は保持データではなく新規の権威ある（authoritative）読み取りで判断する。
  // その読み取りが 6 秒かかってもタイムアウトせず、実ファイル（SKILL.md）が削除されることを検証する。
  it('deletes an installed skill after a six-second authoritative read', async () => {
    await withInstalledSkills(['review'], async (status) => {
      const svc = service({
        boundWorkspace: status.workspaceCwd,
        queryWorkspaceStatus: vi.fn().mockImplementation(
          () =>
            new Promise<ServeWorkspaceSkillsStatus>((resolve) => {
              setTimeout(() => resolve(status), 6_000);
            }),
        ),
      });
      const result = svc.deleteWorkspaceSkill(
        { ...ctx, workspaceCwd: status.workspaceCwd },
        'review',
        'workspace',
      );
      await vi.advanceTimersByTimeAsync(6_000);
      await expect(result).resolves.toEqual({
        skillName: 'review',
        scope: 'workspace',
        deleted: true,
      });
      await expect(
        fs.stat(status.skills[0]!.installedPath!),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  // 【補足】存在しない名前（typo）の削除が新規読み取りを待っている間も、通常の読み取りは
  // 既存スナップショットを即返す（observedAt 不変）こと、そして削除は WorkspaceSkillNotFoundError で
  // 拒否され、削除用の読み取りはスナップショットを更新しないことを検証する。
  it('keeps warm inventory available while a refused delete checks fresh inventory', async () => {
    const pending = deferred<ServeWorkspaceSkillsStatus>();
    const query = vi
      .fn()
      .mockResolvedValueOnce(inventory(['review']))
      .mockImplementationOnce(() => pending.promise);
    const svc = service({ queryWorkspaceStatus: query });
    const initial = await svc.getWorkspaceSkillsStatus(ctx);

    const deletion = svc.deleteWorkspaceSkill(ctx, 'typo', 'workspace');
    let duringDelete: ServeWorkspaceSkillsStatus | undefined;
    void svc.getWorkspaceSkillsStatus(ctx).then((result) => {
      duringDelete = result;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(duringDelete?.skills.map((skill) => skill.name)).toEqual(['review']);
    expect(duringDelete?.snapshot?.observedAt).toBe(
      initial.snapshot?.observedAt,
    );

    pending.resolve(inventory(['review']));
    await expect(deletion).rejects.toMatchObject({
      name: 'WorkspaceSkillNotFoundError',
      skillName: 'typo',
    });
    const afterDelete = await svc.getWorkspaceSkillsStatus(ctx);
    expect(afterDelete.skills.map((skill) => skill.name)).toEqual(['review']);
    expect(afterDelete.snapshot?.observedAt).toBe(initial.snapshot?.observedAt);
    expect(query).toHaveBeenCalledTimes(2);
  });

  // 【補足】実際のデーモンローカル列挙プロバイダー（createWorkspaceSkillsStatusProvider）を使い、
  // 初回読み取り後に外部からスキルがインストールされたケースを再現する。
  // - read: requireFresh で新規列挙すれば新スキルが見え、通常読み取りのスナップショットは不変。
  // - delete: 削除時の新規列挙で新スキルを見つけ、実際に削除できる。
  // QWEN_HOME を一時ディレクトリにして、実ユーザーのホーム設定を読まないよう隔離している。
  it.each(['read', 'delete'] as const)(
    'refreshes the local provider for a foreground %s after an external install',
    async (operation) => {
      await withInstalledSkills([], async ({ workspaceCwd }) => {
        const qwenHome = path.join(workspaceCwd, 'isolated-home');
        await fs.mkdir(qwenHome);
        vi.stubEnv('QWEN_HOME', qwenHome);
        try {
          const svc = service({
            boundWorkspace: workspaceCwd,
            workspaceSkillsStatusProvider:
              createWorkspaceSkillsStatusProvider(),
          });
          const request = { ...ctx, workspaceCwd };
          const initial = await svc.getWorkspaceSkillsStatus(request);
          expect(initial.initialized).toBe(true);
          expect(initial.skills.map((skill) => skill.name)).not.toContain(
            'later-installed',
          );
          const skillPath = path.join(
            workspaceCwd,
            '.qwen',
            'skills',
            'later-installed',
            'SKILL.md',
          );
          await fs.mkdir(path.dirname(skillPath), { recursive: true });
          await fs.writeFile(
            skillPath,
            '---\nname: later-installed\ndescription: Newly installed fixture\n---\nInstructions.\n',
          );

          if (operation === 'read') {
            const current = await svc.getWorkspaceSkillsStatus(request, {
              requireFresh: true,
            });
            expect(current.skills.map((skill) => skill.name)).toContain(
              'later-installed',
            );
            expect(
              (await svc.getWorkspaceSkillsStatus(request)).snapshot
                ?.observedAt,
            ).toBe(initial.snapshot?.observedAt);
          } else {
            await expect(
              svc.deleteWorkspaceSkill(request, 'later-installed', 'workspace'),
            ).resolves.toEqual({
              skillName: 'later-installed',
              scope: 'workspace',
              deleted: true,
            });
            await expect(fs.stat(skillPath)).rejects.toMatchObject({
              code: 'ENOENT',
            });
          }
        } finally {
          vi.unstubAllEnvs();
        }
      });
    },
  );

  // 【補足】スキル一覧を列挙できない場合、削除は推測で進めず 503 skills_config_unavailable で
  // 失敗する（fail closed）ことを検証する。
  it('fails closed when the runtime Skill catalog cannot be enumerated', async () => {
    const svc = service({
      queryWorkspaceStatus: vi.fn().mockRejectedValue(new Error('unavailable')),
    });

    await expect(
      svc.deleteWorkspaceSkill(ctx, 'review', 'workspace'),
    ).rejects.toMatchObject({
      code: 'skills_config_unavailable',
      statusCode: 503,
    });
  });

  // 【補足】保持スナップショット（foo）があっても、削除時に新規の取得元が両方失敗したら、
  // 保持データで判断せず 503 で拒否することを検証する（古い情報による誤判定の防止）。
  it('does not delete from a retained catalog when fresh sources fail', async () => {
    const idle: ServeWorkspaceSkillsStatus = {
      ...inventory([]),
      initialized: false,
    };
    const query = vi
      .fn()
      .mockResolvedValueOnce(inventory(['foo']))
      .mockResolvedValue(idle);
    const local = vi.fn().mockRejectedValue(new Error('unavailable'));
    const svc = service({
      queryWorkspaceStatus: query,
      workspaceSkillsStatusProvider: local,
    });

    await expect(svc.getWorkspaceSkillsStatus(ctx)).resolves.toMatchObject({
      initialized: true,
      skills: [{ name: 'foo' }],
    });

    await expect(
      svc.deleteWorkspaceSkill(ctx, 'bar', 'workspace'),
    ).rejects.toMatchObject({
      code: 'skills_config_unavailable',
      statusCode: 503,
    });
  });

  // 【補足】異なる 2 つのスキルの削除を並行実行し、各々の一覧読み取りが成功した後で
  // 両方とも削除に成功し、ファイルが消えていることを検証する（並行削除が互いを妨げないこと）。
  // Promise.allSettled は全 Promise の成否を { status, value|reason } の配列で返す。
  it('deletes different skills concurrently after both inventory reads succeed', async () => {
    await withInstalledSkills(['review', 'plan'], async (status) => {
      const workspace = status.workspaceCwd;
      const first = deferred<ServeWorkspaceSkillsStatus>();
      const second = deferred<ServeWorkspaceSkillsStatus>();
      const query = vi
        .fn()
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => second.promise)
        .mockResolvedValue(status);
      const svc = service({
        boundWorkspace: workspace,
        queryWorkspaceStatus: query,
      });
      const request = { ...ctx, workspaceCwd: workspace };

      const deleteReview = svc.deleteWorkspaceSkill(
        request,
        'review',
        'workspace',
      );
      await vi.advanceTimersByTimeAsync(0);
      const deletePlan = svc.deleteWorkspaceSkill(request, 'plan', 'workspace');
      const results = Promise.allSettled([deleteReview, deletePlan]);
      await vi.advanceTimersByTimeAsync(0);
      first.resolve(status);
      second.resolve(status);

      expect(await results).toEqual([
        {
          status: 'fulfilled',
          value: { skillName: 'review', scope: 'workspace', deleted: true },
        },
        {
          status: 'fulfilled',
          value: { skillName: 'plan', scope: 'workspace', deleted: true },
        },
      ]);
      for (const skill of status.skills) {
        await expect(fs.stat(skill.installedPath!)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      }
    });
  });

  // 【補足】保持カタログがある状態でバックグラウンド再取得がエラー付き結果を返した場合、
  // その結果は破棄されるが、エラー内容は stderr に記録される（追跡可能である）ことを検証する。
  it('traces discarded error cells with a retained catalog', async () => {
    const failed: ServeWorkspaceSkillsStatus = {
      ...inventory([]),
      errors: [{ kind: 'skills', status: 'error', error: 'bad manifest' }],
    };
    const query = vi
      .fn()
      .mockResolvedValueOnce(inventory(['retained-review']))
      .mockResolvedValue(failed);
    const svc = service({ queryWorkspaceStatus: query });
    await svc.getWorkspaceSkillsStatus(ctx);

    await vi.advanceTimersByTimeAsync(1_000);
    const warm = await svc.getWorkspaceSkillsStatus(ctx);
    await vi.advanceTimersByTimeAsync(0);

    expect(warm.skills[0]?.name).toBe('retained-review');
    expect(warm.errors).toBeUndefined();
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('bad manifest'),
    );
  });

  // 【補足】snapshot の observedAt は読み取り「開始」時刻なので、観測にかかった時間（2 秒）も
  // 経過時間 ageMs に含まれることを検証する。
  it('counts observation time in the published snapshot age', async () => {
    const query = vi.fn().mockImplementation(
      () =>
        new Promise<ServeWorkspaceSkillsStatus>((resolve) => {
          setTimeout(() => resolve(inventory(['slow-review'])), 2_000);
        }),
    );
    const svc = service({ queryWorkspaceStatus: query });
    const read = svc.getWorkspaceSkillsStatus(ctx);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await read;

    expect(result.skills[0]?.name).toBe('slow-review');
    expect(result.snapshot?.ageMs).toBeGreaterThanOrEqual(1_500);
  });
});
