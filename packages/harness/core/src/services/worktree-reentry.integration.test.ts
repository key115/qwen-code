/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import nativeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createRuntimeConfig } from '../test-utils/worktreeSession.js';
import { releaseConfigWorktreeOwnership } from '../config/worktreeRuntime.js';
import { resetForTest } from '../utils/Shell.js';
import {
  worktreeSessionService,
  toTranscriptWorktreeSession,
  releasePersistedWorktreeSessionOwnership,
  releasePersistedWorktreeOwnerHandoff,
} from './worktreeSessionService.js';
import { readWorktreeOwnerState } from './worktree-owner-state.js';
import { createWorktreeService } from './worktreeService.js';

// 【補足】このファイルの役割: 同じ名前の worktree に複数セッションが順番に／同時に入る「再入場（reentry）」の結合テスト。
// 本物の git リポジトリを一時ディレクトリに作り、worktreeSessionService.ts（worktree への入場 enter・退出 leave・
// 再開 restore・確認 finalize）と worktree-owner-state.ts（所有者記録）の連携を検証する。主な観点:
//   1. 作成時の基準コミット（.git/worktrees/<名前>/QWEN_BASE に永続化される baseline）を使い、
//      前のセッションのコミット済み作業を「変更なし」と誤判定して消さないこと
//   2. 所有者（owner: 削除権限あり）と同居者（attached: 使えるが削除不可）の区別、所有権の引き継ぎ
//   3. 失敗時のロールバックで所有権を壊さないこと
// 【補足】ownerPid が 0 の所有記録は「所有者セッションは閉じたが再開すれば権限を取り戻せる」状態を表す
// （releaseConfigWorktreeOwnership がセッション終了時にこの状態にする）。生存中のプロセス ID なら他セッションは attached になる。
describe('named worktree reentry', () => {
  let root: string;
  const originalCwd = process.cwd();

  // 【補足】main ブランチと空コミット 1 つの Git リポジトリを作り、カレントディレクトリをそこへ移す。resetForTest は utils/Shell.ts のシェル状態（作業ディレクトリ等）を初期化する。
  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'worktree-reentry-')),
    );
    execFileSync('git', ['init', '-q', '-b', 'main', root]);
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'initial',
      ],
      { cwd: root },
    );
    resetForTest(root);
    process.chdir(root);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    process.chdir(originalCwd);
    resetForTest(originalCwd);
    await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】指定セッション ID で、名前 'same' の worktree を作成（既にあれば再利用）して入場するヘルパー。
  // prepare（準備）→ enter（実行時設定の切り替えと所有権の取得）の 2 段階で、本番の /worktree 入場と同じ流れをたどる。
  // record は worktree 状態を履歴に記録するコールバックで、失敗させて異常系を試すのに使う。configure で Config のモックを調整できる。
  async function enter(
    sessionId: string,
    record = vi.fn().mockResolvedValue(undefined),
    sparsePaths?: string[],
    configure?: (
      config: ReturnType<typeof createRuntimeConfig>['config'],
    ) => void,
  ) {
    const { config } = createRuntimeConfig(root);
    vi.mocked(config.getSessionId).mockReturnValue(sessionId);
    configure?.(config);
    const prepared = await worktreeSessionService.prepare(
      { sessionId },
      {
        kind: 'create',
        name: 'same',
        originalCwd: root,
        projectRoot: root,
        options: { baseRef: 'head', sparsePaths },
      },
    );
    const context = {
      config,
      sessionId,
      phase: 'runtime' as const,
      recordWorktreeState: record,
    };
    const settings = await worktreeSessionService.enter(context, prepared);
    return { config, context, settings };
  }

  // 【補足】cwd で空コミットを作り、その SHA を返すヘルパー。
  function commit(cwd: string, message: string): string {
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        message,
      ],
      { cwd },
    );
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
    }).trim();
  }

  // 【補足】作成時の基準コミット（baseline）の永続化に関するテスト群。
  // 「worktree に変更があるか」は baseline からのコミット数で判断する。baseline を現在の HEAD などで代用すると、
  // 前セッションのコミット済み作業が「変更なし」に見え、通常の削除で作業が失われてしまうため、その防止を検証する。
  describe('durable creation baseline', () => {
    const baselinePath = () => path.join(root, '.git/worktrees/same/QWEN_BASE');

    // 【補足】最初のセッションでコミットした後、keep で退出またはセッション終了し、メイン側も独自に進めてから
    // 2 番目のセッションが同名で入った場合: baseline は最初の値のまま、コミット 1 件が検出され、
    // 通常の削除は「変更あり」で拒否され、強制削除（force）だけが通ることを確認する。
    it.each(['keep', 'close'] as const)(
      'preserves committed work after %s and same-name reentry',
      async (exit) => {
        const a = await enter('session-a');
        const base = a.settings.baseSha;
        const tip = commit(a.settings.path, 'work from first session');
        if (exit === 'keep')
          await worktreeSessionService.leave(a.context, {
            action: 'keep',
          });
        else await releaseConfigWorktreeOwnership(a.config);
        commit(root, 'main advanced independently');
        const b = await enter('session-b');
        expect(b.settings.baseSha).toBe(base);
        expect(await fs.readFile(baselinePath(), 'utf8')).toBe(base + '\n');
        await expect(
          worktreeSessionService.finalize(b.context, { action: 'inspect' }),
        ).resolves.toMatchObject({ changedFiles: 0, commits: 1 });
        await expect(
          worktreeSessionService.leave(b.context, {
            action: 'remove',
            force: false,
          }),
        ).rejects.toThrow('contains changes');
        expect(
          execFileSync('git', ['rev-parse', 'worktree-same'], {
            cwd: root,
            encoding: 'utf8',
          }).trim(),
        ).toBe(tip);
        expect((await fs.stat(b.settings.path)).isDirectory()).toBe(true);
        await worktreeSessionService.leave(b.context, {
          action: 'remove',
          force: true,
        });
        await expect(fs.stat(b.settings.path)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      },
    );

    // 【補足】baseline ファイルが無い・不正（'HEAD' という文字列）・シンボリックリンク（外部ファイルを指す改ざんの恐れ）・
    // 存在しないコミットを指す場合、現在の HEAD で代用せず「不明」として扱うこと。コミット数は null、通常の削除は
    // 「検証できない（Cannot verify）」で拒否される。
    it.each(['missing', 'malformed', 'symlink', 'missing-commit'] as const)(
      'treats a %s baseline as unknown instead of current HEAD',
      async (state) => {
        const a = await enter('session-a');
        const tip = commit(a.settings.path, 'retained work');
        await worktreeSessionService.leave(a.context, {
          action: 'keep',
        });
        await fs.rm(baselinePath(), { force: true });
        if (state === 'malformed') await fs.writeFile(baselinePath(), 'HEAD\n');
        if (state === 'missing-commit')
          await fs.writeFile(baselinePath(), '0'.repeat(40) + '\n');
        if (state === 'symlink') {
          const outside = path.join(root, 'outside-baseline');
          await fs.writeFile(outside, tip + '\n');
          await fs.symlink(outside, baselinePath());
        }
        const b = await enter('session-b');
        if (state !== 'missing-commit') expect(b.settings.baseSha).toBe('');
        await expect(
          worktreeSessionService.finalize(b.context, { action: 'inspect' }),
        ).resolves.toMatchObject({ commits: null });
        await expect(
          worktreeSessionService.leave(b.context, {
            action: 'remove',
            force: false,
          }),
        ).rejects.toThrow('Cannot verify');
        expect(
          execFileSync('git', ['rev-parse', 'worktree-same'], {
            cwd: root,
            encoding: 'utf8',
          }).trim(),
        ).toBe(tip);
      },
    );

    // 【補足】作成時の baseline 書き込みが失敗したら入場自体をエラーにし、作られた checkout は残すこと。
    // その後に入ったセッションでは baseline 不明として通常削除を拒否する。
    it('retains the checkout and refuses ordinary deletion after its initial baseline write fails', async () => {
      const write = fs.writeFile;
      const fault = vi
        .spyOn(nativeFs.promises, 'writeFile')
        .mockImplementation(async (...args) => {
          if (path.basename(String(args[0])) === 'QWEN_BASE')
            throw Object.assign(new Error('baseline write denied'), {
              code: 'EACCES',
            });
          return write(...args);
        });
      syncBuiltinESMExports();
      await expect(enter('session-a')).rejects.toThrow(
        'Cannot persist worktree creation baseline',
      );
      fault.mockRestore();
      syncBuiltinESMExports();
      const b = await enter('session-b');
      expect(b.settings.baseSha).toBe('');
      await expect(
        worktreeSessionService.leave(b.context, {
          action: 'remove',
          force: false,
        }),
      ).rejects.toThrow('Cannot verify');
      expect((await fs.stat(b.settings.path)).isDirectory()).toBe(true);
    });

    // 【補足】古い不具合のある版が履歴（transcript）に書いた originalHeadCommit（ここでは作業後の tip）を信用せず、
    // ディスク上の永続 baseline を優先すること。baseline が無ければ不明扱いにする。
    // いずれの場合も通常削除は拒否され、ディレクトリが残ることを確認する。
    it.each(['valid', 'missing'] as const)(
      'does not trust a stale transcript baseline when the durable baseline is %s',
      async (state) => {
        const a = await enter('session-a');
        const tip = commit(
          a.settings.path,
          'commit before old buggy transcript',
        );
        await releaseConfigWorktreeOwnership(a.config);
        if (state === 'missing') await fs.rm(baselinePath(), { force: true });
        const { config } = createRuntimeConfig(root);
        vi.mocked(config.getSessionId).mockReturnValue('session-a');
        const context = {
          config,
          sessionId: 'session-a',
          phase: 'restore' as const,
          recordWorktreeState: vi.fn().mockResolvedValue(undefined),
        };
        await worktreeSessionService.restore(context, {
          ...toTranscriptWorktreeSession(a.settings, 'session-a'),
          originalHeadCommit: tip,
        });
        expect(config.getWorktreeSettings()?.baseSha).toBe(
          state === 'valid' ? a.settings.baseSha : '',
        );
        await expect(
          worktreeSessionService.leave(
            { ...context, phase: 'runtime' },
            { action: 'remove', force: false },
          ),
        ).rejects.toThrow(
          state === 'valid' ? 'contains changes' : 'Cannot verify',
        );
        expect((await fs.stat(a.settings.path)).isDirectory()).toBe(true);
      },
    );

    // 【補足】サブエージェント用の worktree（createWorktreeService）でも同名再利用時に baseline が保たれ、自動クリーンアップ（maybeCleanup）がコミット済み作業のある checkout を消さないこと。
    it('preserves committed agent checkout content after reusing its name', async () => {
      const service = await createWorktreeService(root);
      const a = await service.setup('agent-baseline', { baseRef: 'head' });
      commit(a.path, 'agent work from previous run');
      const b = await service.setup('agent-baseline', { baseRef: 'head' });
      expect(b.baseSha).toBe(a.baseSha);
      await expect(service.maybeCleanup(b)).resolves.toBe(false);
      expect((await fs.stat(a.path)).isDirectory()).toBe(true);
    });

    // 【補足】メモリ上にキャッシュされた設定の baseSha が古く（誤って tip に）なっていても、確認・削除の直前にディスクの baseline を読み直すこと。
    it('rechecks the durable baseline before inspection and removal even if cached settings are stale', async () => {
      const a = await enter('session-a');
      const tip = commit(
        a.settings.path,
        'committed work with stale runtime settings',
      );
      const cached = a.config.getWorktreeSettings()!;
      cached.baseSha = tip;
      cached.originalHeadCommit = tip;
      await expect(
        worktreeSessionService.finalize(a.context, { action: 'inspect' }),
      ).resolves.toMatchObject({ commits: 1 });
      await expect(
        worktreeSessionService.leave(a.context, {
          action: 'remove',
          force: false,
        }),
      ).rejects.toThrow('contains changes');
      expect((await fs.stat(a.settings.path)).isDirectory()).toBe(true);
    });
  });

  // 【補足】所有者が生存中に 2 番目のセッションが入ると、同じディレクトリを attached として使えるが、強制削除も許されないこと。所有記録は最初のセッションのまま。
  it('lets a second live session reuse the directory without deletion authority', async () => {
    const a = await enter('session-a');
    const b = await enter('session-b');
    expect(b.settings.path).toBe(a.settings.path);
    expect(b.settings.lifecycle).toBe('attached');
    expect(
      (await readWorktreeOwnerState(a.settings.path))?.ownerSessionId,
    ).toBe('session-a');
    await expect(
      worktreeSessionService.leave(b.context, {
        action: 'remove',
        force: true,
      }),
    ).rejects.toThrow('Only the current worktree owner');
    expect((await fs.stat(a.settings.path)).isDirectory()).toBe(true);
  });

  // 【補足】前の所有者が終了（ownerPid=0）した後に入った新セッションは所有者（owner）になり、通常の削除もできること。
  it('lets a new session take ownership after the previous owner closes', async () => {
    const a = await enter('session-a');
    await releaseConfigWorktreeOwnership(a.config);
    const b = await enter('session-b');
    expect(b.settings.lifecycle).toBe('owner');
    expect(
      (await readWorktreeOwnerState(b.settings.path))?.ownerSessionId,
    ).toBe('session-b');
    await worktreeSessionService.leave(b.context, {
      action: 'remove',
      force: false,
    });
    await expect(fs.stat(b.settings.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】新セッションの worktree 状態の記録（record）が失敗したら、所有権の引き継ぎを行わず（または元に戻し）前の所有者の記録を保つこと。
  it('preserves the previous owner when persisting the new session fails', async () => {
    const a = await enter('session-a');
    await releaseConfigWorktreeOwnership(a.config);
    await expect(
      enter('session-b', vi.fn().mockRejectedValue(new Error('record failed'))),
    ).rejects.toThrow('record failed');
    expect(
      (await readWorktreeOwnerState(a.settings.path))?.ownerSessionId,
    ).toBe('session-a');
    expect((await fs.stat(a.settings.path)).isDirectory()).toBe(true);
  });

  // 【補足】引き継ぎ後に旧セッション側の後始末（releasePersistedWorktreeSessionOwnership）が走っても、新しい所有者の記録を消さないこと。
  it('settles the old session without releasing the new owner after takeover', async () => {
    const a = await enter('session-a');
    await releaseConfigWorktreeOwnership(a.config);
    const b = await enter('session-b');
    await releasePersistedWorktreeSessionOwnership(
      toTranscriptWorktreeSession(a.settings, 'session-a'),
      'session-a',
    );
    expect(
      (await readWorktreeOwnerState(b.settings.path))?.ownerSessionId,
    ).toBe('session-b');
  });

  // 【補足】所有権を取った後で入場処理（ファイル履歴の cwd 付け替え）が失敗したら、前の所有者（session-a, ownerPid=0）の記録に戻すこと。
  it('restores ownership if entry fails after taking over', async () => {
    const a = await enter('session-a');
    await releaseConfigWorktreeOwnership(a.config);
    await expect(
      enter('session-b', undefined, undefined, (config) => {
        vi.mocked(config.getFileHistoryManager).mockReturnValue({
          rebaseCwd: () => {
            throw new Error('rebase failed');
          },
        } as never);
      }),
    ).rejects.toThrow('rebase failed');
    expect(await readWorktreeOwnerState(a.settings.path)).toMatchObject({
      ownerSessionId: 'session-a',
      ownerPid: 0,
    });
  });

  // 【補足】旧セッションが記録していた保留中の解放（pendingOwnerReleasePath）を処理する際、既に別セッションが所有している旧 checkout の記録は消さないこと。
  it('settles a persisted handoff after another session takes over its old checkout', async () => {
    const a = await enter('session-a');
    await releaseConfigWorktreeOwnership(a.config);
    const b = await enter('session-b');
    const current = path.join(root, 'other-checkout');
    execFileSync('git', ['worktree', 'add', '--detach', current, 'HEAD'], {
      cwd: root,
      stdio: 'ignore',
    });
    await releasePersistedWorktreeOwnerHandoff(
      {
        ...toTranscriptWorktreeSession(a.settings, 'session-a'),
        worktreePath: current,
        worktreeCwd: current,
        lifecycle: 'attached',
        pendingOwnerReleasePath: a.settings.path,
      },
      'session-a',
    );
    expect(
      (await readWorktreeOwnerState(b.settings.path))?.ownerSessionId,
    ).toBe('session-b');
  });

  // 【補足】前の所有者プロセスの生存確認（process.kill(pid, 0)）が EPERM で失敗した場合、死んだとみなさず attached として入ること（安全側）。
  it('does not take ownership when the previous process cannot be inspected', async () => {
    const a = await enter('session-a');
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' });
    });
    expect((await enter('session-b')).settings.lifecycle).toBe('attached');
    expect(
      (await readWorktreeOwnerState(a.settings.path))?.ownerSessionId,
    ).toBe('session-a');
  });

  // 【補足】別セッションが attached で使用中でも、削除権限は所有者にあり、所有者は削除できること。
  it('keeps deletion authority with the owner while another session is attached', async () => {
    const a = await enter('session-a');
    const b = await enter('session-b');
    expect(b.settings.lifecycle).toBe('attached');
    await worktreeSessionService.leave(a.context, {
      action: 'remove',
      force: false,
    });
    await expect(fs.stat(b.settings.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】所有者プロセスが正常終了処理なしに落ちた（クラッシュ）場合の引き継ぎ。実際に子プロセスを起動して ownerPid に設定し、
  // 生存中は attached、SIGKILL で終了させた後は新セッションが owner になる。baseline も引き継がれ、コミット済み作業は保護されることを確認する。
  it('takes over after the owner process exits without normal cleanup', async () => {
    const a = await enter('session-a');
    commit(a.settings.path, 'committed work before the owner crashed');
    const ownerPath = path.join(root, '.git/worktrees/same/qwen-worktree.json');
    const child = spawn(process.execPath, [
      '-e',
      'setInterval(() => {}, 1000)',
    ]);
    await once(child, 'spawn');
    try {
      const state = await readWorktreeOwnerState(a.settings.path);
      await fs.writeFile(
        ownerPath,
        JSON.stringify({
          ...state,
          ownerPid: child.pid,
        }),
      );
      expect((await enter('session-b')).settings.lifecycle).toBe('attached');
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
      const c = await enter('session-c');
      expect(c.settings.lifecycle).toBe('owner');
      expect(c.settings.baseSha).toBe(a.settings.baseSha);
      await expect(
        worktreeSessionService.finalize(c.context, { action: 'inspect' }),
      ).resolves.toMatchObject({ commits: 1 });
      await expect(
        worktreeSessionService.leave(c.context, {
          action: 'remove',
          force: false,
        }),
      ).rejects.toThrow('contains changes');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
    }
  });

  // 【補足】ownerPid の無い旧形式の記録は「生存中の所有者」として扱い（attached で入る）、ownerPid=-1 のような不正値は所有判定不能としてエラーにすること。
  it('keeps legacy ownership and rejects malformed process metadata', async () => {
    const a = await enter('session-a');
    const ownerPath = path.join(root, '.git/worktrees/same/qwen-worktree.json');
    await fs.writeFile(
      ownerPath,
      JSON.stringify({ version: 1, ownerSessionId: 'session-a' }),
    );
    expect((await enter('session-b')).settings.lifecycle).toBe('attached');
    await fs.writeFile(
      ownerPath,
      JSON.stringify({ version: 1, ownerSessionId: 'session-a', ownerPid: -1 }),
    );
    await expect(enter('session-c')).rejects.toThrow(
      'Cannot verify worktree ownership',
    );
    expect((await fs.stat(a.settings.path)).isDirectory()).toBe(true);
  });

  // 【補足】生存中の所有者がいる worktree に attached で入る際、別の sparse checkout 指定（['other']）を適用して所有者の作業ツリーを変えないこと。
  it('does not change sparse checkout when attaching to a live owner', async () => {
    await fs.mkdir(path.join(root, 'app'), { recursive: true });
    await fs.writeFile(path.join(root, 'app/file.txt'), 'keep');
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-q',
        '-m',
        'app',
      ],
      { cwd: root },
    );
    const a = await enter('session-a');
    const b = await enter('session-b', undefined, ['other']);
    expect(b.settings.lifecycle).toBe('attached');
    expect(
      await fs.readFile(path.join(a.settings.path, 'app/file.txt'), 'utf8'),
    ).toBe('keep');
  });

  // 【補足】同じセッションが再開（restore）された後、古い（引退した）Config の終了処理が所有権を解放してしまわないこと。
  // 所有記録は Config ごとの占有 ID で区別され、新しい Config の終了時にだけ ownerPid=0 になる。
  it('does not let a retired configuration release a reopened session ownership', async () => {
    const old = await enter('session-a');
    const { config: reopened } = createRuntimeConfig(root);
    vi.mocked(reopened.getSessionId).mockReturnValue('session-a');
    await worktreeSessionService.restore(
      {
        config: reopened,
        sessionId: 'session-a',
        phase: 'restore',
        recordWorktreeState: vi.fn().mockResolvedValue(undefined),
      },
      toTranscriptWorktreeSession(old.settings, 'session-a'),
    );
    const currentOwner = await readWorktreeOwnerState(old.settings.path);
    await releaseConfigWorktreeOwnership(old.config);
    expect(await readWorktreeOwnerState(old.settings.path)).toEqual(
      currentOwner,
    );
    expect((await enter('session-c')).settings.lifecycle).toBe('attached');
    await releaseConfigWorktreeOwnership(reopened);
    expect((await readWorktreeOwnerState(old.settings.path))?.ownerPid).toBe(0);
  });

  // 【補足】再開時に所有権を取得した後で実行時設定の復元が失敗したら、所有記録を取得前の状態に戻し、Config にも worktree 設定を残さないこと。
  it('rolls back process ownership when restoring the runtime fails after claiming', async () => {
    const old = await enter('session-a');
    await releaseConfigWorktreeOwnership(old.config);
    const previousOwner = await readWorktreeOwnerState(old.settings.path);
    const { config: reopened } = createRuntimeConfig(root);
    vi.mocked(reopened.getSessionId).mockReturnValue('session-a');
    vi.mocked(reopened.getFileHistoryManager).mockReturnValue({
      rebaseCwd: () => {
        throw new Error('restore rebase failed');
      },
    } as never);
    await expect(
      worktreeSessionService.restore(
        {
          config: reopened,
          sessionId: 'session-a',
          phase: 'restore',
          recordWorktreeState: vi.fn().mockResolvedValue(undefined),
        },
        toTranscriptWorktreeSession(old.settings, 'session-a'),
      ),
    ).rejects.toThrow('restore rebase failed');
    expect(reopened.getWorktreeSettings()).toBeUndefined();
    expect(await readWorktreeOwnerState(old.settings.path)).toEqual(
      previousOwner,
    );
    expect((await enter('session-c')).settings.lifecycle).toBe('owner');
  });

  // 【補足】所有記録の置き換え（一時ファイル → rename）が成功（コミット）した後に、失敗しうる一時ファイル削除を行わないこと。成功後の後処理の失敗で全体が失敗扱いになるのを防ぐ。
  it('does not perform fallible temporary cleanup after ownership replacement commits', async () => {
    const old = await enter('session-a');
    await releaseConfigWorktreeOwnership(old.config);
    const unlink = fs.unlink;
    const cleanup = vi
      .spyOn(nativeFs.promises, 'unlink')
      .mockImplementation(async (file) => {
        if (String(file).endsWith('.tmp'))
          throw Object.assign(new Error('temporary cleanup failed'), {
            code: 'EIO',
          });
        return unlink(file);
      });
    syncBuiltinESMExports();
    expect((await enter('session-b')).settings.lifecycle).toBe('owner');
    expect(
      cleanup.mock.calls.some(([file]) => String(file).endsWith('.tmp')),
    ).toBe(false);
  });

  // 【補足】入場／再開が失敗し、さらに所有権のロールバック（2 回目の rename）まで失敗した場合、
  // 後片付けの手がかり（Config 上の owner 状態）を保持してエラーにすること。障害が収まった後に通常の終了処理で
  // 解放でき（ownerPid=0）、次のセッションが owner になれることを確認する。
  it.each(['enter', 'restore'] as const)(
    'retains cleanup evidence when %s ownership rollback also fails',
    async (operation) => {
      const old = await enter('session-a');
      await releaseConfigWorktreeOwnership(old.config);
      const { config } = createRuntimeConfig(root);
      const sessionId = operation === 'restore' ? 'session-a' : 'session-b';
      vi.mocked(config.getSessionId).mockReturnValue(sessionId);
      vi.mocked(config.getFileHistoryManager).mockReturnValue({
        rebaseCwd: () => {
          throw new Error('runtime failed');
        },
      } as never);
      const rename = fs.rename;
      let replacements = 0;
      const fault = vi
        .spyOn(nativeFs.promises, 'rename')
        .mockImplementation(async (from, to) => {
          if (String(from).endsWith('.tmp') && ++replacements === 2)
            throw Object.assign(new Error('rollback write failed'), {
              code: 'EIO',
            });
          return rename(from, to);
        });
      syncBuiltinESMExports();
      const context = {
        config,
        sessionId,
        phase: 'runtime' as const,
        recordWorktreeState: vi.fn().mockResolvedValue(undefined),
      };
      const attempt =
        operation === 'restore'
          ? worktreeSessionService.restore(
              context,
              toTranscriptWorktreeSession(old.settings, 'session-a'),
            )
          : worktreeSessionService
              .prepare(
                { sessionId },
                {
                  kind: 'create',
                  name: 'same',
                  originalCwd: root,
                  projectRoot: root,
                  options: { baseRef: 'head' },
                },
              )
              .then((prepared) =>
                worktreeSessionService.enter(context, prepared),
              );
      await expect(attempt).rejects.toThrow(/rollback|Recovery also failed/);
      fault.mockRestore();
      syncBuiltinESMExports();
      expect(config.getWorktreeSettings()?.lifecycle).toBe('owner');
      await releaseConfigWorktreeOwnership(config);
      expect((await readWorktreeOwnerState(old.settings.path))?.ownerPid).toBe(
        0,
      );
      expect((await enter('session-c')).settings.lifecycle).toBe('owner');
    },
  );
});
