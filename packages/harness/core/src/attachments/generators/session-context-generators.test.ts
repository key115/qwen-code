/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-context-generators.ts の getSessionContextAttachments() のテスト。
// session_context 添付は、Git の状態（ブランチ・最近のコミット）やユーザーのメールアドレス、紐づくプロジェクトなど
// 「セッションの文脈」をモデルに伝える。Git の状態は会話開始時に一度だけ集めて使い回し、
// 基準は会話履歴中の直近の session_context 添付から復元する（再開・フォーク・圧縮後でも一貫させるため）。
// テストは Git 収集処理をモックし、「いつ収集し直すか／しないか」「いつ再告知するか」を中心に検証する。
// 本番の呼び出し元は event-bus/llm/request-preparation.ts。
//
import { beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import type { Config } from '../../config/config.js';
import {
  collectGitContext,
  takeSystemContextPrefetch,
} from '../../context/system-context.js';
import type { Message } from '../../protocol/transcript/message.js';
import { normalizeMessagesForAPI } from '../../protocol/provider/request-converter.js';
import { runWithCwdOverride } from '../../utils/Shell.js';
import { createAttachmentMessage } from '../factory.js';
import { createAttachmentContext } from '../get-attachments.js';
import { SessionContextAttachment } from '../models/session-context-attachment.js';
import { getSessionContextAttachments } from './session-context-generators.js';

// 【補足】Git 情報の収集（collectGitContext）と起動時の先読み結果の取得（takeSystemContextPrefetch）をモックにする。
// 実際の git コマンドを走らせず、呼ばれた回数で「収集し直したか」を判定するため。
vi.mock('../../context/system-context.js', () => ({
  collectGitContext: vi.fn(),
  takeSystemContextPrefetch: vi.fn(),
}));

// 【補足】テストで使うパスと、2 種類の Git 状態（初期 initialGit と、後でコミット・ブランチ切替した latestGit）。
const root = path.resolve('/session-context-test/project');
const child = path.join(root, 'worktree');
const initialGit = 'Current branch: main\n\nRecent commits:\nabc123 initial';
const latestGit = 'Current branch: feature\n\nRecent commits:\ndef456 latest';

// 【補足】作業ディレクトリが root の添付コンテキストを作るヘルパー（呼ぶたびに新しい ctx）。
function context() {
  const ctx = createAttachmentContext(root);
  ctx.config = {
    getTargetDir: () => root,
    getWorkingDir: () => root,
  } as Config;
  return ctx;
}

// 【補足】会話履歴にすでに保存されている session_context 添付を再現するヘルパー。
// 引数を省くと context が空（Git なし）のスナップショットになる。
const saved = (gitStatus?: string) =>
  createAttachmentMessage(
    new SessionContextAttachment({
      type: 'session_context',
      context: gitStatus === undefined ? {} : { gitStatus },
    }),
  );

describe('session context attachments', () => {
  // 【補足】各テストの前に、Git 収集は既定で initialGit を返し、先読みは何も返さない状態にリセットする。
  beforeEach(() => {
    vi.mocked(collectGitContext)
      .mockReset()
      .mockResolvedValue({ gitStatus: initialGit });
    vi.mocked(takeSystemContextPrefetch).mockReset();
  });

  // 【補足】指定した cwd の下で添付を生成し、履歴に積める添付メッセージへ変換するヘルパー。
  // options の型は「getSessionContextAttachments の第 3 引数の型から sessionId を除いたもの」。
  // Parameters<typeof f>[2] は関数の引数型を取り出す型演算、Omit<T, K> はプロパティ K を除いた型（Java には無い型レベルの操作）。
  const announce = (
    history: Message[] = [],
    options: Omit<
      Parameters<typeof getSessionContextAttachments>[2],
      'sessionId'
    > = {},
    cwd = root,
  ) =>
    runWithCwdOverride(cwd, async () =>
      (
        await getSessionContextAttachments(context(), history, {
          sessionId: 'session',
          ...options,
        })
      ).map(createAttachmentMessage),
    );

  // 【補足】Git 状態が meta なユーザーメッセージ（<system-reminder> で包んだ '# gitStatus'）として API に渡り、
  // JSON に保存・復元しても同じ内容になり、復元後は再告知も再収集もしないことを確認する。
  it('projects and restores Git as a meta user reminder', async () => {
    const history = await announce();
    expect(history).toHaveLength(1);
    expect(history[0].attachment).toMatchObject({
      type: 'session_context',
      context: { gitStatus: initialGit },
    });
    const projected = normalizeMessagesForAPI(history);
    expect(projected[0].role).toBe('user');
    expect(JSON.stringify(projected)).toContain('# gitStatus');
    expect(JSON.stringify(projected)).toContain('<system-reminder>');
    const restored: Message[] = JSON.parse(JSON.stringify(history));
    expect(normalizeMessagesForAPI(restored)).toEqual(projected);
    expect(await announce(restored)).toEqual([]);
    expect(collectGitContext).toHaveBeenCalledTimes(1);
  });

  // 【補足】履歴にスナップショットがあれば、コミットが進んでも・cd しても・サブエージェント（フォーク）でも
  // Git を収集し直さず、保持されたスナップショット（abc123 initial）を使い続けること。
  // 会話の途中で Git 情報が変わるとプロンプトのプレフィックスが変わりキャッシュが効かなくなるため。
  // 先読み（prefetch）は 1 回だけ取り出され、履歴にスナップショットがあるので捨てられる。
  it('reuses the retained snapshot across commits, cd, resume and fork', async () => {
    const history = [saved(initialGit)];
    vi.mocked(collectGitContext).mockResolvedValue({ gitStatus: latestGit });
    for (const isSubagent of [false, true]) {
      expect(await announce(history, { isSubagent }, child)).toEqual([]);
    }
    expect(collectGitContext).not.toHaveBeenCalled();
    expect(takeSystemContextPrefetch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(normalizeMessagesForAPI(history))).toContain(
      'abc123 initial',
    );
  });

  // 【補足】圧縮や巻き戻しでスナップショットが履歴から消えた（空の履歴）ときだけ、新しい Git 状態を収集すること。
  it('collects fresh state only when compaction or rewind removes the snapshot', async () => {
    const history = await announce();
    vi.mocked(collectGitContext).mockResolvedValue({ gitStatus: latestGit });
    expect(await announce(history)).toEqual([]);
    const [refreshed] = await announce([]);
    expect(refreshed.attachment).toMatchObject({
      context: { gitStatus: latestGit },
    });
    expect(collectGitContext).toHaveBeenCalledTimes(2);
  });

  // 【補足】未配信の候補（履歴に載せていない前回の結果）は基準として扱わず、次回も新たに収集すること。
  it('does not advance the baseline for an undelivered candidate', async () => {
    await announce();
    vi.mocked(collectGitContext).mockResolvedValue({ gitStatus: latestGit });
    expect((await announce())[0].attachment).toMatchObject({
      context: { gitStatus: latestGit },
    });
    expect(collectGitContext).toHaveBeenCalledTimes(2);
  });

  // 【補足】起動時に先読みした Git 情報は、最初の 1 回だけ使って collectGitContext を省略する。
  // 履歴にすでにスナップショットがある場合は先読み結果（'unused startup'）を使わずに捨てること。
  it('uses startup prefetch once and discards it when history already has a snapshot', async () => {
    vi.mocked(takeSystemContextPrefetch).mockReturnValueOnce(
      Promise.resolve({ gitStatus: initialGit }),
    );
    const history = await announce();
    expect(collectGitContext).not.toHaveBeenCalled();
    vi.mocked(takeSystemContextPrefetch).mockReturnValueOnce(
      Promise.resolve({ gitStatus: 'unused startup' }),
    );
    expect(await announce(history)).toEqual([]);
    vi.mocked(collectGitContext).mockResolvedValue({ gitStatus: latestGit });
    expect((await announce())[0].attachment).toMatchObject({
      context: { gitStatus: latestGit },
    });
  });

  // 【補足】サブエージェントが新規に収集する場合は、自分の worktree（child）で収集し、
  // 親セッション用の先読み結果を横取りしないこと。
  it('collects a fresh child from its own worktree without consuming parent prefetch', async () => {
    await announce([], { isSubagent: true }, child);
    expect(collectGitContext).toHaveBeenCalledWith(child, undefined);
    expect(takeSystemContextPrefetch).not.toHaveBeenCalled();
  });

  // 【補足】Git でない・収集を省略（omitGitStatus）・収集失敗、のいずれでも空の基準（context: {}）を履歴に保存し、
  // モデルには何も見せず、毎ターン収集を再試行しないこと（失敗し続ける処理を繰り返さないため）。
  it.each(['non-git', 'omitted', 'failed'])(
    'persists an empty %s baseline without emitting text or retrying each turn',
    async (reason) => {
      if (reason === 'failed')
        vi.mocked(collectGitContext).mockRejectedValue(
          new Error('probe failed'),
        );
      else vi.mocked(collectGitContext).mockResolvedValue({});
      const history = await announce([], {
        omitGitStatus: reason === 'omitted',
      });
      expect(history).toHaveLength(1);
      expect(history[0].attachment).toMatchObject({ context: {} });
      expect(normalizeMessagesForAPI(history)).toEqual([]);
      expect(await announce(history)).toEqual([]);
      expect(collectGitContext).toHaveBeenCalledTimes(
        reason === 'omitted' ? 0 : 1,
      );
    },
  );

  // 【補足】新規収集を省略する設定でも、親から引き継いだスナップショットを捨てないこと。
  it('does not drop an inherited snapshot when new collection is omitted', async () => {
    expect(
      await announce([saved(initialGit)], {
        omitGitStatus: true,
        isSubagent: true,
      }),
    ).toEqual([]);
    expect(collectGitContext).not.toHaveBeenCalled();
  });

  // 【補足】直近のスナップショットが壊れていたら（gitStatus が数値）、より古い正常なスナップショットに戻らず、
  // 新たに収集したもので置き換えること。古い情報を正しいものとして扱わないため。
  it('replaces a malformed latest snapshot instead of falling back to an older one', async () => {
    const invalid = JSON.parse(JSON.stringify(saved()));
    invalid.attachment.context = { gitStatus: 42 };
    expect(normalizeMessagesForAPI([invalid])).toEqual([]);
    vi.mocked(collectGitContext).mockResolvedValue({ gitStatus: latestGit });
    expect(
      (await announce([saved(initialGit), invalid]))[0].attachment,
    ).toMatchObject({ context: { gitStatus: latestGit } });
  });

  // 【補足】Git 以外の項目（メールアドレス等）が変わったら、Git は収集し直さずに changed=true と
  // reason（変更理由、ここでは account_change）付きで再告知すること。変わらなかった Git 状態は引き継ぐ。
  // 保存・復元後は再告知しないこと、解決関数（sessionContext）が無いときも引き継いだ項目を保つことも確認する。
  it.each([false, true])(
    'announces changed non-Git fields for subagent=%s without refreshing Git',
    async (isSubagent) => {
      const history = [
        createAttachmentMessage(
          new SessionContextAttachment({
            type: 'session_context',
            context: {
              gitStatus: initialGit,
              userEmail: 'old@example.test',
              attachedProject: 'Project',
            },
          }),
        ),
      ];
      const options = {
        isSubagent,
        omitGitStatus: true,
        sessionContext: {
          context: { userEmail: 'new@example.test' },
          reason: 'account_change' as const,
        },
      };
      const changed = await announce(history, options);
      expect(changed[0].attachment).toEqual(
        expect.objectContaining({
          context: { gitStatus: initialGit, userEmail: 'new@example.test' },
          changed: true,
          reason: 'account_change',
        }),
      );
      expect(collectGitContext).not.toHaveBeenCalled();
      const restored: Message[] = JSON.parse(
        JSON.stringify([...history, ...changed]),
      );
      expect(await announce(restored, options)).toEqual([]);
      // No resolver means the inherited non-Git fields remain intact too.
      // 解決関数が無い場合も、引き継いだ Git 以外の項目はそのまま保たれる。
      expect(await announce(restored, { isSubagent })).toEqual([]);
    },
  );

  // 【補足】値が同じなら、更新理由（reason）が変わっただけでは再告知しないこと。初回告知には changed / reason は付かない。
  it('does not announce unchanged values just because the refresh reason changed', async () => {
    const history = await announce([], {
      sessionContext: { context: { attachedProject: 'Project' } },
    });
    expect(history[0].attachment).not.toHaveProperty('changed');
    expect(history[0].attachment).not.toHaveProperty('reason');
    expect(
      await announce(history, {
        sessionContext: {
          context: { attachedProject: 'Project' },
          reason: 'settings_sync',
        },
      }),
    ).toEqual([]);
    expect(collectGitContext).toHaveBeenCalledTimes(1);
  });

  // 【補足】最後の項目が無くなったことも「もう適用されない（no longer apply）」として告知し、
  // その後は空の状態を基準として保持する（何度も削除を告知しない）こと。
  it('announces removal of the last field and retains the empty baseline', async () => {
    const previous = createAttachmentMessage(
      new SessionContextAttachment({
        type: 'session_context',
        context: { attachedProject: 'Old project' },
      }),
    );
    const options = {
      sessionContext: { context: {}, reason: 'project_reread' as const },
    };
    const [removed] = await announce([previous], options);
    expect(removed.attachment).toEqual(
      expect.objectContaining({
        context: {},
        changed: true,
        reason: 'project_reread',
      }),
    );
    expect(JSON.stringify(normalizeMessagesForAPI([removed]))).toContain(
      'no longer apply',
    );
    expect(await announce([previous, removed], options)).toEqual([]);
    expect(collectGitContext).not.toHaveBeenCalled();
  });

  // 【補足】将来のバージョンで追加された未知の reason を含むスナップショットを復元しても、壊れたものとして扱わないこと
  // （前方互換性）。
  it('tolerates unknown reason metadata when restoring a changed snapshot', async () => {
    const previous = JSON.parse(JSON.stringify(saved(initialGit)));
    previous.attachment.changed = true;
    previous.attachment.reason = 'a_future_reason';
    expect(await announce([previous])).toEqual([]);
    expect(collectGitContext).not.toHaveBeenCalled();
  });

  // 【補足】圧縮後に「変更通知（changed）」のスナップショットしか残っていなくても、それを完全な基準として使うこと。
  // その上で新しい値との差分を reason: 'compaction' で告知する。履歴が空なら変更ではなく新規の告知になる。
  it('uses retained context as the baseline, even if only a changed snapshot survives compaction', async () => {
    const previous = createAttachmentMessage(
      new SessionContextAttachment({
        type: 'session_context',
        context: { gitStatus: initialGit, attachedProject: 'Retained' },
        changed: true,
        reason: 'settings_sync',
      }),
    );
    const [changed] = await announce([previous], {
      reason: 'compaction',
      sessionContext: { context: { attachedProject: 'After compact' } },
    });
    expect(changed.attachment).toEqual(
      expect.objectContaining({
        context: { gitStatus: initialGit, attachedProject: 'After compact' },
        changed: true,
        reason: 'compaction',
      }),
    );
    expect(collectGitContext).not.toHaveBeenCalled();
    const [fresh] = await announce([], {
      reason: 'compaction',
      sessionContext: { context: { attachedProject: 'After compact' } },
    });
    expect(fresh.attachment).not.toHaveProperty('changed');
    expect(fresh.attachment).not.toHaveProperty('reason');
    expect(collectGitContext).toHaveBeenCalledTimes(1);
  });

  // 【補足】補助的なリクエスト（isAuxiliary、本題以外のユーティリティ用途のリクエスト）は、履歴が空なら初回告知できるが、
  // 引き継いだスナップショットを自分の値で置き換えてはならないこと。
  it('lets an auxiliary query announce initially but never replace an inherited snapshot', async () => {
    const options = {
      isAuxiliary: true,
      sessionContext: { context: { userEmail: 'helper@example.test' } },
    };
    expect(await announce([saved(initialGit)], options)).toEqual([]);
    expect(collectGitContext).not.toHaveBeenCalled();
    const [fresh] = await announce([], options);
    expect(fresh.attachment).toEqual(
      expect.objectContaining({
        context: { gitStatus: initialGit, userEmail: 'helper@example.test' },
      }),
    );
    expect(fresh.attachment).not.toHaveProperty('changed');
  });
});
