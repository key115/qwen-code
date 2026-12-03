/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-list.ts（デーモンのセッション一覧／検索 API の実装）の単体テスト。
// 主な検証対象は listWorkspaceSessionsForResponse() と searchWorkspaceSessionsForResponse() で、
// - 永続セッション（ディスク上の chats/*.jsonl）と稼働中（live）セッション（ブリッジ）のマージとページング
// - カーソル（nextCursor）の形式・互換性・ビュー/並び順をまたいだ再利用の拒否
// - サイドカー（*.pr.json / worktree / 成果物要約 / goal 等）の読み込みと破損時の扱い
// - 中断シグナル（AbortSignal）による途中停止、organized ビュー（ピン留め/グループ）の整理
// などを、一時ディレクトリに実ファイルを書いて検証する。呼び出し元は routes/session.ts の一覧・検索ルート。
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionOrganizationService,
  GROUP_COLOR_OPTIONS,
} from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
  resetSessionTranscriptIndexCacheForTest,
  setSessionTranscriptCooperativeReadBudgetForTest,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { createWorktreeSessionMarkerExclusive } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  InvalidCursorError,
  listWorkspaceSessionsForResponse,
  searchWorkspaceSessionsForResponse,
} from './session-list.js';

// Mid-scan abort harness: the wrapper aborts the caller's signal as the
// second async sidecar read starts, deterministically landing the abort
// inside the enrichment loop (no timer race against fast local reads).
//
// 日本語
// スキャン途中の中断を再現する仕掛け: ラッパーは 2 回目の非同期サイドカー読み込みが始まった時点で呼び出し側の
// シグナルを中断し、中断を確実に補完（enrichment）ループの内側で起こす（高速なローカル読み込みとタイマーが競合しない）。
// 【補足】成果物要約サイドカーの読み込み関数だけを vi.mock で包み、読み込み回数（reads）を数える。
// beforeRead は読み込み前に任意の待機を差し込むためのフック。vi.hoisted() でモックファクトリから参照可能にしている。
const abortHarness = vi.hoisted(() => ({
  controller: undefined as AbortController | undefined,
  reads: 0,
  beforeRead: undefined as (() => Promise<void>) | undefined,
}));

vi.mock(
  '@qwen-code/qwen-code-core/services/session-artifact-summary-sidecar.js',
  async (importOriginal) => {
    const mod =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/session-artifact-summary-sidecar.js')
      >();
    return {
      ...mod,
      readSessionArtifactSummarySidecarAsync: async (
        filePath: string,
        options?: { signal?: AbortSignal },
      ) => {
        abortHarness.reads += 1;
        if (abortHarness.reads === 2) abortHarness.controller?.abort();
        await abortHarness.beforeRead?.();
        return mod.readSessionArtifactSummarySidecarAsync(filePath, options);
      },
    };
  },
);

// 【補足】永続＋稼働中セッションを統合した「カタログ」のページングを中心に、一覧 API 全般を検証するトップレベルの describe。
describe('merged session catalog pagination', () => {
  let directory: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'session-catalog-'));
    workspaceCwd = path.join(directory, 'workspace');
    runtimeBaseDir = path.join(directory, 'runtime');
    await fs.mkdir(workspaceCwd);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetSessionTranscriptIndexCacheForTest();
    abortHarness.controller = undefined;
    abortHarness.beforeRead = undefined;
    await fs.rm(directory, { recursive: true, force: true });
  });

  // 【補足】index から決定的なセッション要約を作るヘルパー。sessionId は UUID 形式、createdAt は index 分だけ後の時刻なので、
  // index が大きいほど新しいセッションになる（多くのテストで期待順序の根拠になる）。
  function summary(index: number): BridgeSessionSummary {
    return {
      sessionId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      workspaceCwd,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      clientCount: 1,
      hasActivePrompt: false,
    };
  }

  // 【補足】セッションを永続化する（chats/<id>.jsonl にユーザーメッセージ 1 行を書く）ヘルパー。
  // promptTime はそのメッセージの timestamp（= 最後の質問時刻）、archived=true なら chats/archive/ に置く。
  // ファイルの更新時刻（mtime）は createdAt に揃えるので、活動時刻順の並びは createdAt 順になる。
  async function persist(
    session: BridgeSessionSummary,
    promptTime = session.createdAt,
    archived = false,
  ): Promise<void> {
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
      ...(archived ? ['archive'] : []),
    );
    await fs.mkdir(chats, { recursive: true });
    const file = path.join(chats, `${session.sessionId}.jsonl`);
    await fs.writeFile(
      file,
      `${JSON.stringify({
        uuid: `${session.sessionId}-user`,
        parentUuid: null,
        sessionId: session.sessionId,
        timestamp: promptTime,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'stored prompt' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    const time = new Date(session.createdAt);
    await fs.utimes(file, time, time);
  }

  // 【補足】指定のセッションを「稼働中」として返す最小のブリッジ（AcpSessionBridge）スタブを作る。
  // listWorkspaceSessions は一覧、getSessionSummary は個別取得で、見つからなければ SessionNotFoundError を投げる。
  // list のスパイも返すので、ブリッジが問い合わせられたかどうかをテストで確認できる。
  function bridgeFor(sessions: BridgeSessionSummary[]) {
    const list = vi.fn(() => sessions);
    const getSessionSummary = vi.fn((sessionId: string) => {
      const session = sessions.find((row) => row.sessionId === sessionId);
      if (!session) throw new SessionNotFoundError(sessionId);
      return session;
    });
    return {
      list,
      bridge: {
        listWorkspaceSessions: list,
        getSessionSummary,
      } as unknown as AcpSessionBridge,
    };
  }

  // 【補足】既定ビューと organized ビューの両方で、サイドカー（worktree / PR / 成果物要約 / goal / プロンプト台帳）を
  // 「返すページの行だけ」読むことを、SessionService のパス取得メソッドへのスパイで確認する（全件読むと遅いため）。
  // 稼働中のみの行（live）は PR サイドカーだけ読まれる。最後に同じページを再取得すると、キャッシュを鵜呑みにせず
  // 選択行を再検証する（worktree サイドカーを再度読む）ことも確認する。
  it.each([undefined, 'organized'] as const)(
    'reads sidecars only for the selected page (%s)',
    async (view) => {
      const first = summary(2);
      const second = summary(1);
      const live = summary(0);
      await persist(first);
      await persist(second);
      const { bridge } = bridgeFor([live]);
      const options = { size: 1, ...(view ? { view } : {}) };
      const readOptions = { runtimeBaseDir, paginateMerged: true };
      const worktree = vi.spyOn(
        SessionService.prototype,
        'getWorktreeSessionPathForArchiveState',
      );
      const pr = vi.spyOn(
        SessionService.prototype,
        'getPrSessionPathForArchiveState',
      );
      const artifact = vi.spyOn(
        SessionService.prototype,
        'getArtifactSummaryPathForArchiveState',
      );
      const goal = vi.spyOn(
        SessionService.prototype,
        'getGoalSessionPathForArchiveState',
      );
      const ledger = vi.spyOn(SessionService.prototype, 'getPromptLedgerPath');

      const firstPage = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        readOptions,
      );
      expect(firstPage.sessions.map((row) => row.sessionId)).toEqual([
        first.sessionId,
      ]);
      for (const reader of [worktree, pr, artifact, goal]) {
        expect(reader.mock.calls).toEqual([[first.sessionId, 'active']]);
      }
      expect(ledger.mock.calls).toEqual([[first.sessionId]]);

      const secondPage = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor: firstPage.nextCursor },
        readOptions,
      );
      const lastPage = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor: secondPage.nextCursor },
        readOptions,
      );
      expect(secondPage.sessions.map((row) => row.sessionId)).toEqual([
        second.sessionId,
      ]);
      expect(lastPage.sessions.map((row) => row.sessionId)).toEqual([
        live.sessionId,
      ]);
      expect(lastPage.nextCursor).toBeUndefined();
      const persistedReads = [
        [first.sessionId, 'active'],
        [second.sessionId, 'active'],
      ];
      expect(worktree.mock.calls).toEqual(persistedReads);
      expect(artifact.mock.calls).toEqual(persistedReads);
      expect(goal.mock.calls).toEqual(persistedReads);
      expect(pr.mock.calls).toEqual([
        ...persistedReads,
        [live.sessionId, 'active'],
      ]);

      // A later request that reuses the settled projection revalidates the
      // selected row instead of trusting the cached removal state.
      // 確定済みの投影（キャッシュ）を再利用する後続リクエストは、キャッシュされた削除状態を信用せず、選択行を再検証する。
      const repeatedPage = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor: firstPage.nextCursor },
        readOptions,
      );
      expect(repeatedPage.sessions.map((row) => row.sessionId)).toEqual([
        second.sessionId,
      ]);
      expect(worktree.mock.calls).toEqual([
        ...persistedReads,
        [second.sessionId, 'active'],
      ]);
      expect(ledger.mock.calls).toEqual([
        [first.sessionId],
        [second.sessionId],
      ]);
    },
  );

  // 【補足】sortBy='lastUserPromptAt'（質問時刻順）では、ページに切る前に全件を質問時刻で並べ替えることを確認する。
  // live 行は updatedAt（活動時刻）が最新でも、質問時刻順では先頭に来ない。
  // また、質問時刻順で発行されたカーソルを updatedAt 順で使うと拒否される（並び順をまたぐカーソルは無効）。
  it.each([undefined, 'organized'] as const)(
    'sorts the complete set by question time before paging (%s)',
    async (view) => {
      for (let index = 0; index < 4; index++) await persist(summary(index));
      const { bridge } = bridgeFor([
        { ...summary(0), updatedAt: summary(20).createdAt },
      ]);
      const options = {
        size: 2,
        sortBy: 'lastUserPromptAt' as const,
        ...(view ? { view } : {}),
      };
      const first = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        { runtimeBaseDir, paginateMerged: true },
      );
      expect(first.sessions.map((row) => row.sessionId)).toEqual([
        summary(3).sessionId,
        summary(2).sessionId,
      ]);
      const next = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor: first.nextCursor },
        { runtimeBaseDir, paginateMerged: true },
      );
      expect(next.sessions.map((row) => row.sessionId)).toEqual([
        summary(1).sessionId,
        summary(0).sessionId,
      ]);
      await expect(
        listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          {
            ...options,
            sortBy: 'updatedAt',
            cursor: first.nextCursor,
          },
          { runtimeBaseDir, paginateMerged: true },
        ),
      ).rejects.toThrow();
    },
  );

  // 【補足】旧来の上限 256 MiB を超える巨大な会話記録（truncate で 257 MiB に拡張）では、最後の質問時刻を求めるために
  // 行を走査しない（O(1)）ことを確認する。協調的読み込み予算のフックで走査行数を数え、0 であることと結果が undefined であることを見る。
  it('keeps prompt-time reads O(1) above the legacy 256 MiB limit', async () => {
    const session = summary(0);
    await persist(session);
    const chats = path.join(
      runtimeBaseDir,
      'projects',
      workspaceCwd.replace(/[^a-zA-Z0-9]/g, '-'),
      'chats',
    );
    const file = path.join(chats, `${session.sessionId}.jsonl`);
    await fs.truncate(file, 257 * 1024 * 1024);

    let scannedLines = 0;
    setSessionTranscriptCooperativeReadBudgetForTest(1, 0, () => {
      scannedLines += 1;
    });
    const snapshot = await new SessionService(workspaceCwd, {
      runtimeBaseDir,
    }).getLastUserPromptAt(session.sessionId);

    expect(snapshot).toBeUndefined();
    expect(scannedLines).toBe(0);
  });

  // 【補足】アーカイブ済み一覧（archiveState='archived'）でも、質問時刻順はファイルの活動時刻ではなく
  // 会話記録内のユーザーメッセージ時刻で並ぶことを確認する。
  it('sorts archived sessions by their archived question time, not activity', async () => {
    const sessions = [summary(0), summary(1), summary(2)];
    await persist(sessions[0]!, '2026-01-01T00:02:00.000Z', true);
    await persist(sessions[1]!, '2026-01-01T00:03:00.000Z', true);
    await persist(sessions[2]!, '2026-01-01T00:01:00.000Z', true);
    const { bridge } = bridgeFor([]);
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {
        size: 10,
        sortBy: 'lastUserPromptAt' as const,
        archiveState: 'archived' as const,
      },
      { runtimeBaseDir },
    );
    expect(page.sessions.map((row) => row.sessionId)).toEqual([
      sessions[1]!.sessionId,
      sessions[0]!.sessionId,
      sessions[2]!.sessionId,
    ]);
    expect(page.sessions.map((row) => row.lastUserPromptAt)).toEqual([
      '2026-01-01T00:03:00.000Z',
      '2026-01-01T00:02:00.000Z',
      '2026-01-01T00:01:00.000Z',
    ]);
  });

  // 【補足】質問時刻が不明（undefined）な行は末尾に回り、同じ時刻同士は安定した順序になることを確認する。
  // さらに organized ビューでは、ピン留め（isPinned）された行が質問時刻順より優先して先頭に来ることを確認する。
  it('places unknown question times last with stable ties and preserves organized pins', async () => {
    const { bridge } = bridgeFor([summary(0), summary(1), summary(2)]);
    vi.spyOn(
      SessionService.prototype,
      'getLastUserPromptAt',
    ).mockImplementation(async (id) =>
      id === summary(0).sessionId ? undefined : summary(1).createdAt,
    );
    const options = { size: 10, sortBy: 'lastUserPromptAt' as const };
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir },
    );
    expect(page.sessions.map((row) => row.sessionId)).toEqual([
      summary(1).sessionId,
      summary(2).sessionId,
      summary(0).sessionId,
    ]);
    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      new SessionOrganizationService(workspaceCwd).updateSessionOrganization(
        summary(0).sessionId,
        { isPinned: true },
      ),
    );
    const pinned = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { ...options, view: 'organized' },
      { runtimeBaseDir },
    );
    expect(pinned.sessions[0]?.sessionId).toBe(summary(0).sessionId);
  });

  // 【補足】lastUserPromptAt は返却行に対してだけ読み込まれ（読み込みは 1 回）、稼働中の活動時刻（updatedAt）とは
  // 独立に、会話記録に記録されたユーザー時刻が入ることを確認する。
  it('enriches only returned rows with the recorded user time, independent of live activity', async () => {
    await persist(summary(0));
    await persist(summary(1));
    const { bridge } = bridgeFor([
      { ...summary(0), updatedAt: summary(10).createdAt },
    ]);
    const read = vi.spyOn(SessionService.prototype, 'getLastUserPromptAt');
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1 },
      { runtimeBaseDir, paginateMerged: true },
    );
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0]?.sessionId).toBe(summary(0).sessionId);
    expect(page.sessions[0]?.lastUserPromptAt).toBe(summary(0).createdAt);
    expect(page.sessions[0]?.updatedAt).toBe(summary(10).createdAt);
    expect(read.mock.calls).toEqual([[summary(0).sessionId, 'active']]);
  });

  // 【補足】活動時刻順のカーソルを質問時刻順で使うと InvalidCursorError になり、しかも会話記録を一切読む前に
  // 拒否される（無駄なディスク I/O をしない）ことを確認する。
  it('rejects a cross-sort cursor before reading any transcript', async () => {
    const { bridge } = bridgeFor([summary(0), summary(1), summary(2)]);
    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1 },
      { runtimeBaseDir, paginateMerged: true },
    );
    expect(first.nextCursor).toBeDefined();
    const read = vi.spyOn(SessionService.prototype, 'getLastUserPromptAt');
    await expect(
      listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { size: 1, sortBy: 'lastUserPromptAt', cursor: first.nextCursor },
        { runtimeBaseDir, paginateMerged: true },
      ),
    ).rejects.toThrow(InvalidCursorError);
    expect(read).not.toHaveBeenCalled();
  });

  // 【補足】1 件の会話記録の読み込みが失敗しても、ページ全体を失敗させず、その行の lastUserPromptAt だけを
  // undefined にすることを確認する（session-list.ts の enrichPromptTimes() の方針）。
  it('keeps the whole page when one transcript cannot be read', async () => {
    const { bridge } = bridgeFor([summary(0), summary(1)]);
    vi.spyOn(
      SessionService.prototype,
      'getLastUserPromptAt',
    ).mockImplementation(async (id) => {
      if (id === summary(0).sessionId)
        throw new Error('transcript replaced during read');
      return summary(1).createdAt;
    });
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 2 },
      { runtimeBaseDir, paginateMerged: true },
    );
    expect(page.sessions.map((row) => row.sessionId).sort()).toEqual([
      summary(0).sessionId,
      summary(1).sessionId,
    ]);
    const rows = new Map(
      page.sessions.map((row) => [row.sessionId, row.lastUserPromptAt]),
    );
    expect(rows.get(summary(0).sessionId)).toBeUndefined();
    expect(rows.get(summary(1).sessionId)).toBe(summary(1).createdAt);
  });

  // 【補足】索引化の上限（SESSION_TRANSCRIPT_MAX_INDEX_BYTES）を超えた古い会話記録でも、行は一覧に表示し続けるが、
  // 質問時刻は推測で埋めず undefined のままにすることを確認する。
  it('keeps an oversized historical row visible without inventing its question time', async () => {
    const item = summary(0);
    await persist(item);
    const file = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
      `${item.sessionId}.jsonl`,
    );
    const assistants = Array.from(
      { length: 12 },
      (_, index) =>
        JSON.stringify({
          uuid: `assistant-${index}`,
          parentUuid: index
            ? `assistant-${index - 1}`
            : `${item.sessionId}-user`,
          sessionId: item.sessionId,
          timestamp: item.createdAt,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'output' }] },
          cwd: workspaceCwd,
        }) + '\n',
    ).join('');
    await fs.appendFile(file, assistants);
    await fs.truncate(file, SESSION_TRANSCRIPT_MAX_INDEX_BYTES + 1);
    const { bridge } = bridgeFor([]);
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1 },
      { runtimeBaseDir, paginateMerged: true },
    );
    expect(page.sessions.map((row) => row.sessionId)).toEqual([item.sessionId]);
    expect(page.sessions[0]?.lastUserPromptAt).toBeUndefined();
  });

  // 【補足】質問時刻の読み込みは同時 2 件まで（ワーカープール）であり、中断（AbortController.abort）すると
  // 待機中のリクエストが中断理由（reason）で reject され、残りの行の読み込みは開始されないことを確認する。
  // 読み込みモックは解決されない Promise を返し、resolve 関数を pending に溜めて後から解放する。
  // 読み込み関数の第 3 引数にシグナルが渡されていることも確認する。
  it('bounds timestamp reads to two and aborts the waiter without starting later rows', async () => {
    const { bridge } = bridgeFor([
      summary(1),
      summary(2),
      summary(3),
      summary(4),
    ]);
    const pending: Array<(value: string | undefined) => void> = [];
    const read = vi
      .spyOn(SessionService.prototype, 'getLastUserPromptAt')
      .mockImplementation(
        () => new Promise((resolve) => pending.push(resolve)),
      );
    const controller = new AbortController();
    const request = listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 4 },
      { runtimeBaseDir, paginateMerged: true, signal: controller.signal },
    );
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    const reason = new Error('test stopped');
    controller.abort(reason);
    await expect(request).rejects.toBe(reason);
    pending.forEach((resolve) => resolve(undefined));
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[0]?.[2]).toMatchObject({
      signal: controller.signal,
    });
  });

  // 【補足】mergeLive: false（永続分のみ／信頼されていない副ワークスペースの一覧）では、質問時刻は読むが
  // キャッシュ用サイドカー（<id>.prompt-time.json）を書き込まないことを確認する（読み取り専用であるべきため）。
  it('disables prompt-time sidecar writes when listing persisted-only / untrusted secondary workspaces', async () => {
    const item = summary(0);
    await persist(item);
    const chatsDir = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    const sidecarPath = path.join(
      chatsDir,
      `${item.sessionId}.prompt-time.json`,
    );
    const { bridge } = bridgeFor([]);

    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1 },
      { runtimeBaseDir, paginateMerged: true, mergeLive: false },
    );
    expect(page.sessions[0]?.lastUserPromptAt).toBe(item.createdAt);
    await expect(fs.stat(sidecarPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】永続行（0, 2）と稼働中行（1〜5、うち 2 は両方にあり活動時刻が最新）をマージしてページングしたとき、
  // 行の取りこぼしや重複が無いことを確認する。期待順は活動時刻の新しい順: [2, 5] → [4, 3] → [1, 0]。
  // 重複行（2）は稼働中の情報（clientCount=1）でマージされる。
  it('paginates persisted and live-only rows without dropping or duplicating merged rows', async () => {
    await persist(summary(0));
    await persist(summary(2));
    const live = [1, 2, 3, 4, 5].map(summary);
    live[1] = { ...live[1]!, updatedAt: summary(6).createdAt };
    const { bridge } = bridgeFor(live);
    const readOptions = { runtimeBaseDir, paginateMerged: true };

    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 2 },
      readOptions,
    );
    expect(first.sessions.map((session) => session.sessionId)).toEqual(
      [2, 5].map((index) => summary(index).sessionId),
    );
    expect(first.sessions[0]?.clientCount).toBe(1);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 2, cursor: first.nextCursor },
      readOptions,
    );
    expect(second.sessions.map((session) => session.sessionId)).toEqual(
      [4, 3].map((index) => summary(index).sessionId),
    );
    expect(second.nextCursor).toEqual(expect.any(String));

    const last = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 2, cursor: second.nextCursor },
      readOptions,
    );
    expect(last.sessions.map((session) => session.sessionId)).toEqual(
      [1, 0].map((index) => summary(index).sessionId),
    );
    expect(last.nextCursor).toBeUndefined();
  });

  // 【補足】稼働中のみの行のページサイズが、未指定なら既定 20、過大指定なら上限 100 に丸められることを確認する
  // （session-list.ts の DEFAULT_SESSION_PAGE_SIZE / MAX_SESSION_PAGE_SIZE）。`$expectedSize` はテスト名への値の埋め込み。
  it.each([
    { options: undefined, expectedSize: 20 },
    { options: { size: 1_000 }, expectedSize: 100 },
  ])(
    'bounds live-only pages to $expectedSize rows',
    async ({ options, expectedSize }) => {
      const { bridge } = bridgeFor(
        Array.from({ length: 101 }, (_, i) => summary(i)),
      );

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        { runtimeBaseDir, paginateMerged: true },
      );

      expect(result.sessions).toHaveLength(expectedSize);
      expect(result.nextCursor).toEqual(expect.any(String));
    },
  );

  // 【補足】paginateMerged: true のとき、organized ビューでも稼働中のみの行がカーソルで次ページへ続き、
  // 3 ページで全件を新しい順に辿り終えることを確認する。
  it('continues live-only organized pages when merged pagination is enabled', async () => {
    const { bridge } = bridgeFor([summary(0), summary(1), summary(2)]);
    const options = { size: 1, view: 'organized' as const, group: 'all' };
    const readOptions = { runtimeBaseDir, paginateMerged: true };
    const seen: string[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 3; page++) {
      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor },
        readOptions,
      );
      expect(result.sessions).toHaveLength(1);
      seen.push(result.sessions[0]!.sessionId);
      cursor = result.nextCursor;
      if (page < 2) expect(cursor).toEqual(expect.any(String));
    }

    expect(seen).toEqual([2, 1, 0].map((index) => summary(index).sessionId));
    expect(cursor).toBeUndefined();
  });

  // 【補足】paginateMerged を指定しない旧来モードの organized ビューでは、稼働中のみの行は最初のページにだけ載り、
  // 2 ページ目は空になる（後方互換の挙動）ことを確認する。
  it('keeps legacy organized live-only rows on the first page only', async () => {
    const { bridge } = bridgeFor([summary(0), summary(1), summary(2)]);
    const options = { size: 1, view: 'organized' as const, group: 'all' };
    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir },
    );
    expect(first.sessions.map((row) => row.sessionId)).toEqual([
      summary(2).sessionId,
    ]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { ...options, cursor: first.nextCursor },
      { runtimeBaseDir },
    );
    expect(second.sessions).toEqual([]);
    expect(second.nextCursor).toBeUndefined();
  });

  // 【補足】organized ビューかつ質問時刻順では、稼働中のみの行（9、質問時刻不明）が後続ページで末尾に現れ、
  // 取りこぼされないことを確認する。
  it('keeps a live-only row reachable on later organized pages under question sort', async () => {
    for (let index = 0; index < 4; index++) await persist(summary(index));
    const { bridge } = bridgeFor([
      { ...summary(9), updatedAt: summary(20).createdAt },
    ]);
    const options = {
      size: 2,
      view: 'organized' as const,
      group: 'all',
      sortBy: 'lastUserPromptAt' as const,
    };
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor },
        { runtimeBaseDir },
      );
      seen.push(...result.sessions.map((row) => row.sessionId));
      cursor = result.nextCursor;
      if (cursor === undefined) break;
    }
    expect(seen).toEqual(
      [3, 2, 1, 0, 9].map((index) => summary(index).sessionId),
    );
  });

  // 【補足】メタデータ経路のページカーソルが、質問時刻の並び順に結び付いている（活動時刻ではない）ことを確認する。
  it('binds a metadata page cursor to the question ordering', async () => {
    // Prompt order (0,1,2,3) is the reverse of the file mtimes (3,2,1,0), so
    // a cursor keyed by activity time sends page 2 back to page 1.
    // 質問の順序（0,1,2,3）はファイルの mtime 順（3,2,1,0）の逆なので、活動時刻をキーにしたカーソルだと
    // 2 ページ目が 1 ページ目に戻ってしまう。
    for (let index = 0; index < 4; index++) {
      await persist(
        summary(index),
        new Date(Date.UTC(2026, 0, 1, 0, 9 - index)).toISOString(),
      );
    }
    const { bridge } = bridgeFor([]);
    const options = { size: 2, sortBy: 'lastUserPromptAt' as const };
    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir },
    );
    expect(first.sessions.map((row) => row.sessionId)).toEqual([
      summary(0).sessionId,
      summary(1).sessionId,
    ]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { ...options, cursor: first.nextCursor },
      { runtimeBaseDir },
    );
    expect(second.sessions.map((row) => row.sessionId)).toEqual([
      summary(2).sessionId,
      summary(3).sessionId,
    ]);
  });

  // 【補足】旧形式の数値オフセットカーソル（'40'）は、paginateMerged 時のメタデータカーソルとしては無効として拒否されることを確認する。
  it('rejects an unfiltered legacy cursor as a metadata cursor', async () => {
    const { bridge } = bridgeFor([]);
    await expect(
      listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { cursor: '40' },
        { runtimeBaseDir, paginateMerged: true },
      ),
    ).rejects.toThrow('not a valid metadata cursor');
  });

  // 【補足】organized ビューで発行されたカーソルを、既定ビュー（活動時刻順）のリクエストに流用すると拒否されることを確認する。
  // 整理スナップショット（readSnapshot）はモックで「0 番がピン留め」に固定している。
  it('rejects an organized cursor when switching to activity ordering', async () => {
    await Promise.all([0, 1, 2].map((index) => persist(summary(index))));
    vi.spyOn(
      SessionOrganizationService.prototype,
      'readSnapshot',
    ).mockResolvedValue({
      groups: [],
      sessions: new Map([
        [
          summary(0).sessionId,
          {
            groupId: null,
            color: null,
            isPinned: true,
            updatedAt: summary(0).createdAt,
          },
        ],
      ]),
    });
    const { bridge } = bridgeFor([]);
    const readOptions = { runtimeBaseDir, paginateMerged: true };
    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1, view: 'organized' },
      readOptions,
    );
    expect(first.sessions.map((row) => row.sessionId)).toEqual([
      summary(0).sessionId,
    ]);
    expect(first.nextCursor).toEqual(expect.any(String));
    await expect(
      listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { size: 1, cursor: first.nextCursor },
        readOptions,
      ),
    ).rejects.toThrow('not a valid metadata cursor');
  });

  // 【補足】organized / metadata の 2 種類のカーソルについて、カーソルに埋め込まれた文脈（種別 catalogKind と
  // paginateMerged）の検証を共通の観点でまとめてテストする（describe.each でパラメータ化）。
  describe.each(['organized', 'metadata'] as const)(
    '%s cursor context',
    (kind) => {
      // 【補足】発行時と異なる paginateMerged でカーソルを使うと拒否されることを確認する。
      it.each([true, false])(
        'rejects a change from paginateMerged=%s',
        async (paginateMerged) => {
          const { bridge } = bridgeFor([summary(0), summary(1), summary(2)]);
          const options =
            kind === 'organized'
              ? { size: 1, view: 'organized' as const }
              : { size: 1, sourceType: 'default' };
          const first = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            options,
            { runtimeBaseDir, paginateMerged },
          );
          expect(first.nextCursor).toEqual(expect.any(String));
          await expect(
            listWorkspaceSessionsForResponse(
              bridge,
              workspaceCwd,
              { ...options, cursor: first.nextCursor },
              { runtimeBaseDir, paginateMerged: !paginateMerged },
            ),
          ).rejects.toThrow(`not a valid ${kind} cursor`);
        },
      );

      // 【補足】カーソルは base64url でエンコードされた JSON。構造が同じでも catalogKind（種別マーカー）を
      // 別種に書き換えたカーソルは拒否されることを確認する。
      it('rejects a foreign family marker even when the cursor structure matches', async () => {
        const { bridge } = bridgeFor([summary(0), summary(1)]);
        const options =
          kind === 'organized'
            ? { size: 1, view: 'organized' as const }
            : { size: 1 };
        const readOptions = { runtimeBaseDir, paginateMerged: true };
        const first = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          options,
          readOptions,
        );
        expect(first.nextCursor).toEqual(expect.any(String));
        const payload = JSON.parse(
          Buffer.from(first.nextCursor!, 'base64url').toString('utf8'),
        );
        payload.catalogKind = kind === 'organized' ? 'metadata' : 'organized';
        const cursor = Buffer.from(JSON.stringify(payload)).toString(
          'base64url',
        );
        await expect(
          listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { ...options, cursor },
            readOptions,
          ),
        ).rejects.toThrow(`not a valid ${kind} cursor`);
      });

      // 【補足】アップグレード前に発行された、catalogKind / paginateMerged を持たないカーソルは後方互換のため受け入れ、
      // 正しく次のページ（1 番）を返すことを確認する。
      it.each([true, false])(
        'accepts marker-free pre-upgrade cursors with paginateMerged=%s',
        async (paginateMerged) => {
          await Promise.all([0, 1, 2].map((index) => persist(summary(index))));
          const { bridge } = bridgeFor([]);
          const options =
            kind === 'organized'
              ? { size: 1, view: 'organized' as const }
              : { size: 1, sourceType: 'default' };
          const readOptions = { runtimeBaseDir, paginateMerged };
          const first = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            options,
            readOptions,
          );
          expect(first.nextCursor).toEqual(expect.any(String));
          const payload = JSON.parse(
            Buffer.from(first.nextCursor!, 'base64url').toString('utf8'),
          );
          delete payload.catalogKind;
          delete payload.paginateMerged;
          const cursor = Buffer.from(JSON.stringify(payload)).toString(
            'base64url',
          );
          const second = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { ...options, cursor },
            readOptions,
          );
          expect(second.sessions.map((row) => row.sessionId)).toEqual([
            summary(1).sessionId,
          ]);
          expect(second.nextCursor).toEqual(expect.any(String));
        },
      );
    },
  );

  // 【補足】includeGroups: true のとき、返却するグループ一覧が行の整理に使ったのと同じ 1 回のスナップショット
  // （readSnapshot は 1 回だけ呼ばれる）から作られ、色の選択肢（GROUP_COLOR_OPTIONS）も添えられることを確認する。
  // 別々に読むと、間に更新が入ったとき行とグループが食い違うため。
  it('returns groups from the same snapshot used to organize rows', async () => {
    await persist(summary(0));
    const { bridge } = bridgeFor([]);
    const groups = [
      {
        id: 'group-1',
        name: 'Group',
        color: 'blue' as const,
        order: 0,
        createdAt: summary(0).createdAt,
        updatedAt: summary(0).createdAt,
      },
    ];
    const snapshot = vi
      .spyOn(SessionOrganizationService.prototype, 'readSnapshot')
      .mockResolvedValue({
        groups,
        sessions: new Map([
          [
            summary(0).sessionId,
            {
              groupId: 'group-1',
              color: null,
              isPinned: false,
              updatedAt: summary(0).createdAt,
            },
          ],
        ]),
      });
    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized' },
      { runtimeBaseDir, paginateMerged: true, includeGroups: true },
    );
    expect(snapshot).toHaveBeenCalledOnce();
    expect(result.sessions[0]?.groupId).toBe('group-1');
    expect(result.groups).toEqual({
      groups,
      colorOptions: [...GROUP_COLOR_OPTIONS],
    });
  });

  // 【補足】mergeLive: false では稼働中ブリッジを一切問い合わせず（list が呼ばれない）、永続行だけを返す
  // （clientCount は 0）ことを確認する。
  it('honors persisted-only reads without querying the live bridge', async () => {
    await persist(summary(0));
    await persist(summary(2));
    const { bridge, list } = bridgeFor([summary(3)]);

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1 },
      { runtimeBaseDir, paginateMerged: true, mergeLive: false },
    );

    expect(result.sessions.map((session) => session.sessionId)).toEqual([
      summary(2).sessionId,
    ]);
    expect(result.sessions[0]?.clientCount).toBe(0);
    expect(result.nextCursor).toEqual(expect.any(String));
    expect(list).not.toHaveBeenCalled();
  });

  // 【補足】paginateMerged を明示しない旧来モードでは、最初のページに稼働中セッションを全件重ね合わせる
  // （size: 1 でも 3 行返り、nextCursor が無い）従来の挙動が保たれることを確認する。
  it('preserves the legacy first-page live overlay unless explicitly enabled', async () => {
    await persist(summary(0));
    const { bridge } = bridgeFor([summary(1), summary(2)]);

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1 },
      { runtimeBaseDir },
    );

    expect(result.sessions.map((session) => session.sessionId)).toEqual(
      [2, 1, 0].map((index) => summary(index).sessionId),
    );
    expect(result.nextCursor).toBeUndefined();
  });

  // 【補足】PR サイドカー（<id>.pr.json）が壊れているときの扱いを検証する。「R2-3」はレビュー指摘番号と思われる【推測】。
  // 重要なのは「壊れている＝紐付け不明（prs 未設定）」と「空リスト＝紐付け解除（prs: []）」を区別すること。
  describe('PR sidecar read failures (R2-3)', () => {
    // 【補足】chats/<id>.pr.json に任意の内容を書き込むヘルパー。
    async function writePrSidecar(
      session: BridgeSessionSummary,
      content: string,
    ): Promise<void> {
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      await fs.mkdir(chats, { recursive: true });
      await fs.writeFile(
        path.join(chats, `${session.sessionId}.pr.json`),
        content,
      );
    }

    // Both corruption forms must read as UNKNOWN bindings: broken JSON and
    // a shape-check failure. A well-formed empty list is NOT corruption —
    // it is an authoritative clear and must keep reading as prs: [].
    //
    // 日本語
    // 2 種類の破損（壊れた JSON と、形状チェックの失敗）はどちらも「不明な紐付け」として読まなければならない。
    // 正しい形式の空リストは破損ではなく、権威ある解除なので、引き続き prs: [] として読まなければならない。
    it.each(['{not json', '{"prs":[{"number":1}]}'])(
      'leaves prs unset for a corrupt persisted PR sidecar instead of an authoritative clear: %s',
      async (content) => {
        const corrupt = summary(0);
        const cleared = summary(1);
        const unbound = summary(2);
        await Promise.all([
          persist(corrupt),
          persist(cleared),
          persist(unbound),
        ]);
        await writePrSidecar(corrupt, content);
        await writePrSidecar(cleared, JSON.stringify({ prs: [] }));
        const { bridge } = bridgeFor([]);

        const result = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          {},
          { runtimeBaseDir },
        );

        const byId = new Map(
          result.sessions.map((session) => [session.sessionId, session]),
        );
        // A corrupt sidecar must not emit an authoritative tombstone
        // (prs: []): that would read as an unbind — nor drop the row.
        // 破損したサイドカーから権威ある削除済み印（tombstone, prs: []）を出してはならない（紐付け解除と読まれてしまう）。
        // また、行自体を落としてもならない。
        expect(byId.has(corrupt.sessionId)).toBe(true);
        expect(byId.get(corrupt.sessionId)?.prs).toBeUndefined();
        expect(byId.get(cleared.sessionId)?.prs).toEqual([]);
        expect(byId.get(unbound.sessionId)?.prs).toBeUndefined();
      },
    );

    // 【補足】稼働中のみのセッションでも、PR サイドカーが壊れていれば prs を未設定のままにすることを確認する。
    it.each(['{not json', '{"prs":[{"number":1}]}'])(
      'leaves prs unset for a corrupt PR sidecar on a live-only session: %s',
      async (content) => {
        const live = summary(7);
        await writePrSidecar(live, content);
        const { bridge } = bridgeFor([live]);

        const result = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          {},
          { runtimeBaseDir },
        );

        expect(result.sessions).toHaveLength(1);
        expect(result.sessions[0]?.sessionId).toBe(live.sessionId);
        expect(result.sessions[0]?.prs).toBeUndefined();
      },
    );
  });

  // 【補足】成果物要約サイドカー（<id>.artifacts.json、セッションが生成した成果物の件数 artifactCount を保持）を
  // 一覧行に補完する処理を検証する。稼働中エントリの値との優先関係、破損時、中断時、検索経由の補完も含む。
  describe('artifact summary sidecar enrichment', () => {
    // 【補足】chats/（archived なら chats/archive/）に <id>.artifacts.json を書き込むヘルパー。
    async function writeArtifactSummarySidecar(
      session: BridgeSessionSummary,
      content: string,
      archived = false,
    ): Promise<void> {
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
        ...(archived ? ['archive'] : []),
      );
      await fs.mkdir(chats, { recursive: true });
      await fs.writeFile(
        path.join(chats, `${session.sessionId}.artifacts.json`),
        content,
      );
    }

    // 【補足】正しい形式（version: 1）の成果物要約サイドカー本文を作る。
    const sidecarBody = (artifactCount: number) =>
      JSON.stringify({
        version: 1,
        artifactCount,
        updatedAt: '2026-11-17T00:00:00.000Z',
      });

    // 【補足】サイドカー読み込みを返却ページの行まで遅延（deferred）させても、稼働中エントリの値（3）が
    // サイドカーの古い値（99）より優先される関係が、1 ページ目・2 ページ目の両方で保たれることを確認する。
    it.each([undefined, 'organized'] as const)(
      'preserves sidecar values and live precedence across deferred pages (%s)',
      async (view) => {
        const sessions = [summary(2), summary(1)];
        for (const session of sessions) {
          await persist(session);
          await writeArtifactSummarySidecar(session, sidecarBody(99));
        }
        const { bridge } = bridgeFor(
          sessions.map((session) => ({ ...session, artifactCount: 3 })),
        );
        const options = { size: 1, ...(view ? { view } : {}) };
        const readOptions = { runtimeBaseDir, paginateMerged: true };
        const first = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          options,
          readOptions,
        );
        expect(first.sessions).toEqual([
          expect.objectContaining({
            sessionId: sessions[0]!.sessionId,
            artifactCount: 3,
          }),
        ]);
        expect(first.nextCursor).toEqual(expect.any(String));
        const second = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { ...options, cursor: first.nextCursor },
          readOptions,
        );
        expect(second.sessions).toEqual([
          expect.objectContaining({
            sessionId: sessions[1]!.sessionId,
            artifactCount: 3,
          }),
        ]);
        expect(second.nextCursor).toBeUndefined();
      },
    );

    // 【補足】アーカイブ済み一覧では、成果物要約・worktree・PR の各サイドカーをすべて chats/archive/ から読むことを確認する
    // （active 側の chats/ を読むと紐付けが消えて見えるため）。worktree は baseCommit=worktreeBase、baseBranch=originalBranch に変換される。
    it.each([undefined, 'organized'] as const)(
      'reads all deferred sidecar values from the archive directory (%s)',
      async (view) => {
        const archived = summary(0);
        await persist(archived, archived.createdAt, true);
        await writeArtifactSummarySidecar(archived, sidecarBody(5), true);
        const chats = path.join(
          new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
          'chats',
          'archive',
        );
        const worktreePath = path.join(directory, 'archived-worktree');
        await fs.mkdir(worktreePath);
        await createWorktreeSessionMarkerExclusive(
          worktreePath,
          archived.sessionId,
        );
        await writeWorktreeSession(
          path.join(chats, `${archived.sessionId}.worktree.json`),
          {
            slug: 'archived-worktree',
            worktreePath,
            worktreeBranch: 'topic',
            originalCwd: workspaceCwd,
            workspaceCwd,
            originalBranch: 'main',
            originalHeadCommit: 'source-sha',
            worktreeBase: 'base-sha',
          },
        );
        const pr = {
          number: 17738,
          url: 'https://github.com/QwenLM/qwen-code/pull/17738',
          createdAt: archived.createdAt,
          state: 'merged',
        };
        await fs.writeFile(
          path.join(chats, `${archived.sessionId}.pr.json`),
          JSON.stringify({ prs: [pr] }),
        );
        const { bridge } = bridgeFor([]);
        const result = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { archiveState: 'archived', ...(view ? { view } : {}) },
          { runtimeBaseDir, paginateMerged: true },
        );
        expect(result.sessions).toEqual([
          expect.objectContaining({
            sessionId: archived.sessionId,
            artifactCount: 5,
            worktree: {
              slug: 'archived-worktree',
              path: worktreePath,
              branch: 'topic',
              baseCommit: 'base-sha',
              baseBranch: 'main',
            },
            prs: [
              expect.objectContaining({
                number: pr.number,
                url: pr.url,
                state: 'merged',
              }),
            ],
          }),
        ]);
      },
    );

    // 【補足】2 つの同時リクエストが同じ遅延サイドカー読み込みを共有（重複排除）しているとき、片方の中断が
    // もう片方に波及しないことを確認する。手順:
    // 1. 1 つ目（cancelled）を開始し、beforeRead フックでサイドカー読み込みの途中に止める（started → release 待ち）。
    // 2. 2 つ目（healthy）を開始し、それが共有読み込みに abort リスナーを登録した時点（joined）を
    //    addEventListener のスパイで検知する（list が 2 回呼ばれた後の登録 = 共有待機への参加）。
    // 3. 1 つ目だけを中断して AbortError で reject されることを確認し、読み込みを解放する。
    // 4. 2 つ目は正常に artifactCount=7 を得て、実際の読み込みは 1 回だけ（共有された）であること。
    // deferred() は外から resolve できる Promise（Java の CompletableFuture に近い）を作る小さなヘルパー。
    it.each([undefined, 'organized'] as const)(
      'isolates cancellation while sharing a deferred sidecar read (%s)',
      async (view) => {
        const session = summary(0);
        await persist(session);
        await writeArtifactSummarySidecar(session, sidecarBody(7));
        const { bridge, list } = bridgeFor([]);
        function deferred() {
          let resolve!: () => void;
          const promise = new Promise<void>((done) => {
            resolve = done;
          });
          return { promise, resolve };
        }
        const started = deferred();
        const release = deferred();
        const joined = deferred();
        const controller = new AbortController();
        const healthyController = new AbortController();
        const addListener = healthyController.signal.addEventListener.bind(
          healthyController.signal,
        );
        vi.spyOn(
          healthyController.signal,
          'addEventListener',
        ).mockImplementation((...args) => {
          addListener(...args);
          // The first request is already blocked in enrichment. After the
          // second live overlay, its next abort listener belongs to the
          // shared sidecar wait, rather than the earlier catalog scan.
          // 1 つ目のリクエストは既に補完処理の中で止まっている。2 回目の稼働中オーバーレイの後に登録される
          // 次の abort リスナーは、先のカタログ走査ではなく、共有されたサイドカー待機のものである。
          if (args[0] === 'abort' && list.mock.calls.length === 2)
            joined.resolve();
        });
        abortHarness.reads = 0;
        abortHarness.beforeRead = async () => {
          started.resolve();
          await release.promise;
        };
        const options = { size: 1, ...(view ? { view } : {}) };
        const readOptions = { runtimeBaseDir, paginateMerged: true };
        const cancelled = listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          options,
          { ...readOptions, signal: controller.signal },
        );
        const cancelledOutcome = cancelled.then(
          () => {
            throw new Error('Expected the cancelled request to reject');
          },
          (error: unknown) => error,
        );
        await started.promise;
        const healthy = listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          options,
          { ...readOptions, signal: healthyController.signal },
        );
        try {
          await joined.promise;
          controller.abort();
          expect(await cancelledOutcome).toMatchObject({ name: 'AbortError' });
        } finally {
          release.resolve();
        }
        expect((await healthy).sessions[0]?.artifactCount).toBe(7);
        expect(abortHarness.reads).toBe(1);
      },
    );

    // 【補足】稼働していない（cold）セッションには、サイドカーに記録された件数がそのまま補完されることを確認する。
    it('enriches a cold session with the restorable count from the sidecar', async () => {
      const cold = summary(0);
      await persist(cold);
      await writeArtifactSummarySidecar(cold, sidecarBody(3));
      const { bridge } = bridgeFor([]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.artifactCount).toBe(3);
    });

    // 【補足】サイドカーが無い／JSON が壊れている／値が不正（負の件数）のいずれでも、artifactCount を未設定のままにすることを確認する。
    it.each(['missing', '{not json', '{"version":1,"artifactCount":-1}'])(
      'leaves artifactCount unset for a missing or corrupt sidecar: %s',
      async (content) => {
        const cold = summary(0);
        await persist(cold);
        if (content !== 'missing') {
          await writeArtifactSummarySidecar(cold, content);
        }
        const { bridge } = bridgeFor([]);

        const result = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          {},
          { runtimeBaseDir },
        );

        expect(result.sessions[0]?.artifactCount).toBeUndefined();
      },
    );

    // 【補足】サイドカーのパスにディレクトリがあり読み込みが例外（EISDIR）を投げても、ページ全体は成功し、
    // その行だけ artifactCount が未設定、他の行は正常に補完されることを確認する。
    it('keeps the list page resolving when a sidecar read throws (EISDIR)', async () => {
      const cold = summary(0);
      const healthy = summary(1);
      await persist(cold);
      await persist(healthy);
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      // A directory at the sidecar path makes the async reader throw
      // EISDIR (not ENOENT); the enricher's catch must contain it so one
      // unreadable sidecar cannot reject the whole page.
      // サイドカーのパスにディレクトリを置くと、非同期リーダーは（ENOENT ではなく）EISDIR を投げる。
      // 補完処理の catch がそれを封じ込め、読めないサイドカー 1 つでページ全体が reject されないようにしなければならない。
      await fs.mkdir(path.join(chats, `${cold.sessionId}.artifacts.json`), {
        recursive: true,
      });
      await writeArtifactSummarySidecar(healthy, sidecarBody(4));
      const { bridge } = bridgeFor([]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized' },
        { runtimeBaseDir },
      );

      const byId = new Map(
        result.sessions.map((session) => [session.sessionId, session]),
      );
      expect(byId.get(cold.sessionId)?.artifactCount).toBeUndefined();
      expect(byId.get(healthy.sessionId)?.artifactCount).toBe(4);
    });

    // 【補足】稼働中エントリが件数（3）を持っていれば、サイドカーの古い件数（99）より優先されることを確認する。
    it('lets the live count supersede a stale sidecar count', async () => {
      const session = summary(0);
      await persist(session);
      await writeArtifactSummarySidecar(session, sidecarBody(99));
      const { bridge } = bridgeFor([{ ...session, artifactCount: 3 }]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.artifactCount).toBe(3);
    });

    // 【補足】稼働中エントリが件数を持たない（= 成果物 0 件）場合、サイドカーの古い件数を捨てることを確認する。
    it('drops the stale sidecar count when the live entry reports none', async () => {
      const session = summary(0);
      await persist(session);
      await writeArtifactSummarySidecar(session, sidecarBody(99));
      // A live entry without artifactCount has zero artifacts; the sidecar's
      // 99 must not survive the merge.
      // artifactCount を持たない稼働中エントリは成果物 0 件である。サイドカーの 99 がマージ後に残ってはならない。
      const { bridge } = bridgeFor([session]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.artifactCount).toBeUndefined();
    });

    // 【補足】稼働中エントリが artifactCountPending（復元中で件数未確定）を示す場合は、サイドカーの件数を残すことを確認する。
    // 直前のテスト（件数なし＝0 件）との違いは「不明」と「ゼロ」の区別。
    it('keeps the sidecar count while the live entry marks its restore pending', async () => {
      const session = summary(0);
      await persist(session);
      await writeArtifactSummarySidecar(session, sidecarBody(3));
      // A restoring entry is live but not hydrated: the omitted count is
      // unknown, not zero, so the sidecar-enriched count must survive.
      // 復元中のエントリは稼働中だがまだ中身が読み込まれていない（hydrate 前）。省略された件数はゼロではなく「不明」なので、
      // サイドカーから補完した件数を残さなければならない。
      const { bridge } = bridgeFor([
        { ...session, artifactCountPending: true },
      ]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.artifactCount).toBe(3);
    });

    // 【補足】organized ビューでも同じサイドカーから件数が補完されることを確認する（一覧経路ごとの補完漏れ防止）。
    it('enriches the organized view from the same sidecar', async () => {
      const cold = summary(0);
      await persist(cold);
      await writeArtifactSummarySidecar(cold, sidecarBody(2));
      const { bridge } = bridgeFor([]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized' },
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.artifactCount).toBe(2);
    });

    // 【補足】アーカイブ済みセッションは chats/archive/ のサイドカーから件数が補完されることを確認する。
    it('enriches archived sessions from the archive chats dir', async () => {
      const archived = summary(0);
      await persist(archived, archived.createdAt, true);
      await writeArtifactSummarySidecar(archived, sidecarBody(5), true);
      const { bridge } = bridgeFor([]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { archiveState: 'archived' },
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.artifactCount).toBe(5);
    });

    // 【補足】全文検索（searchWorkspaceSessionsForResponse）のヒット行にもサイドカーの件数が補完されることを確認する。
    it('enriches search hits with the sidecar count', async () => {
      const cold = summary(0);
      await persist(cold);
      await writeArtifactSummarySidecar(cold, sidecarBody(3));

      const result = await searchWorkspaceSessionsForResponse(
        workspaceCwd,
        'stored prompt',
        {},
        { runtimeBaseDir },
      );

      const hit = result.results.find(
        (r) => r.session.sessionId === cold.sessionId,
      );
      expect(hit?.session.artifactCount).toBe(3);
    });

    // 【補足】ページ補完中に中断されると AbortError で reject し、中断された行（2 件目の読み込み）で処理が止まることを確認する。
    // 再試行時は、中断前に完了した 1 件目の結果を（キャッシュとして）再利用し、中断行と未訪問行の 2 件だけを読む（累計 4 回）。
    it('rejects when the signal aborts during page enrichment', async () => {
      const first = summary(0);
      const second = summary(1);
      const third = summary(2);
      await persist(first);
      await persist(second);
      await persist(third);
      await writeArtifactSummarySidecar(first, sidecarBody(3));
      await writeArtifactSummarySidecar(second, sidecarBody(4));
      await writeArtifactSummarySidecar(third, sidecarBody(5));
      const { bridge } = bridgeFor([]);
      abortHarness.controller = new AbortController();
      abortHarness.reads = 0;

      await expect(
        listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { view: 'organized' },
          { runtimeBaseDir, signal: abortHarness.controller.signal },
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
      // The request stops at the interrupted row.
      // リクエストは中断された行で止まる。
      expect(abortHarness.reads).toBe(2);

      // The first row's sidecars completed before cancellation. Keep that
      // result and read the interrupted and unvisited rows on retry.
      // 1 行目のサイドカー読み込みは中断前に完了している。その結果は保持し、再試行では中断された行と未訪問の行を読む。
      const retry = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized' },
        { runtimeBaseDir },
      );
      expect(abortHarness.reads).toBe(4);
      expect(
        retry.sessions.map((session) => session.artifactCount).sort(),
      ).toEqual([3, 4, 5]);
      abortHarness.controller = undefined;
    });
  });

  // 【補足】goal サイドカー（<id>.goal.json、セッションに設定された「ゴール」の状態）を一覧行の goal フィールドへ
  // 投影（projection）する処理を検証する。内部形式（v, goalId, updatedAt はエポックミリ秒）から、
  // API 応答形式（status, objective, updatedAt は ISO 文字列）へ変換される。
  describe('goal sidecar projection', () => {
    // 【補足】chats/（archived なら chats/archive/）に <id>.goal.json を書き込むヘルパー。
    async function writeGoalSidecar(
      session: BridgeSessionSummary,
      content: string,
      archived = false,
    ): Promise<void> {
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
        ...(archived ? ['archive'] : []),
      );
      await fs.mkdir(chats, { recursive: true });
      await fs.writeFile(
        path.join(chats, `${session.sessionId}.goal.json`),
        content,
      );
    }

    const projection = {
      v: 1,
      goalId: 'goal-1',
      status: 'paused',
      objective: 'ship it',
      updatedAt: 1_700_000_000_000,
    };

    // 【補足】永続セッションの行に、goal サイドカーが API 形式に変換されて付与されることを確認する。
    it('projects the goal sidecar onto a persisted summary', async () => {
      const session = summary(0);
      await persist(session);
      await writeGoalSidecar(session, JSON.stringify(projection));
      const { bridge } = bridgeFor([]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.goal).toEqual({
        status: 'paused',
        objective: 'ship it',
        updatedAt: new Date(1_700_000_000_000).toISOString(),
      });
    });

    // 【補足】アーカイブ済みセッションでも、両ビューで chats/archive/ の goal サイドカーが投影されることを確認する。
    it.each([undefined, 'organized'] as const)(
      'projects the goal sidecar of an archived session (%s)',
      async (view) => {
        const session = summary(0);
        await persist(session, session.createdAt, true);
        await writeGoalSidecar(session, JSON.stringify(projection), true);
        const { bridge } = bridgeFor([]);

        const result = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { archiveState: 'archived', view },
          { runtimeBaseDir },
        );

        expect(result.sessions[0]?.goal?.status).toBe('paused');
      },
    );

    // 【補足】goal サイドカーが壊れた JSON／必須項目が欠けた不正形式／存在しない場合、行は残したまま goal を未設定にすることを確認する。
    it.each([undefined, 'organized'] as const)(
      'leaves goal unset for a corrupt or absent sidecar (%s)',
      async (view) => {
        const corrupt = summary(0);
        const invalid = summary(2);
        const absent = summary(1);
        await Promise.all([
          persist(corrupt),
          persist(invalid),
          persist(absent),
        ]);
        await writeGoalSidecar(corrupt, '{not json');
        await writeGoalSidecar(invalid, '{"v":1}');
        const { bridge } = bridgeFor([]);

        const result = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { view },
          { runtimeBaseDir },
        );

        expect(result.sessions).toHaveLength(3);
        for (const session of result.sessions) {
          expect(session.goal).toBeUndefined();
        }
      },
    );

    it('keeps the goal projection through the live overlay merge', async () => {
      // A goal-bearing session always has a transcript: the journal hook
      // appends the goal_state record before writing the sidecar, so the
      // persisted list (transcript-driven) always sees it. The live bridge
      // summary carries no goal field; the overlay must not drop the
      // sidecar projection enriched onto the persisted entry.
      //
      // 日本語
      // goal を持つセッションには必ず会話記録がある: ジャーナルのフックがサイドカーを書く前に goal_state レコードを
      // 追記するので、（会話記録を起点とする）永続一覧は必ずそれを認識する。稼働中ブリッジの要約は goal フィールドを
      // 持たないが、オーバーレイ（重ね合わせ）は永続エントリに補完されたサイドカーの投影を落としてはならない。
      // 【補足】一方、clientCount など稼働中側の値は稼働中エントリのもの（2）が使われることも確認する。
      const session = summary(0);
      await persist(session);
      await writeGoalSidecar(session, JSON.stringify(projection));
      const { bridge } = bridgeFor([
        { ...session, clientCount: 2, hasActivePrompt: true },
      ]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.goal?.objective).toBe('ship it');
      expect(result.sessions[0]?.clientCount).toBe(2);
    });

    // 【補足】遅延ページングをまたいでも goal の優先関係が保たれることを確認する。
    // - 1 ページ目（first）: 稼働中エントリが goal を持つので、それ（liveGoal）がサイドカーより優先される。
    // - 2 ページ目（second）: 稼働中エントリは goal を持たないので永続サイドカーの値（persistedGoal）を使い、
    //   clientCount など稼働中側の値（2）はマージされる。
    it.each([undefined, 'organized'] as const)(
      'preserves persisted and live Goal precedence across deferred pages (%s)',
      async (view) => {
        const first = summary(1);
        const second = summary(0);
        for (const session of [first, second]) {
          await persist(session);
          await writeGoalSidecar(session, JSON.stringify(projection));
        }
        const persistedGoal = {
          status: 'paused',
          objective: 'ship it',
          updatedAt: new Date(projection.updatedAt).toISOString(),
        } as const;
        const liveGoal = {
          ...persistedGoal,
          status: 'active',
          objective: 'live goal',
        } as const;
        const { bridge } = bridgeFor([
          { ...first, goal: liveGoal },
          { ...second, clientCount: 2 },
        ]);
        const options = { size: 1, view };
        const readOptions = { runtimeBaseDir, paginateMerged: true };

        const firstPage = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          options,
          readOptions,
        );
        expect(firstPage.sessions).toEqual([
          expect.objectContaining({
            sessionId: first.sessionId,
            goal: liveGoal,
          }),
        ]);
        expect(firstPage.nextCursor).toEqual(expect.any(String));

        const secondPage = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { ...options, cursor: firstPage.nextCursor },
          readOptions,
        );
        expect(secondPage.sessions).toEqual([
          expect.objectContaining({
            sessionId: second.sessionId,
            goal: persistedGoal,
            clientCount: 2,
          }),
        ]);
        expect(secondPage.nextCursor).toBeUndefined();
      },
    );

    // 【補足】全文検索のヒット行にも goal サイドカーが投影されることを確認する。
    it('projects the goal sidecar onto search results', async () => {
      const session = summary(0);
      await persist(session);
      await writeGoalSidecar(session, JSON.stringify(projection));

      const result = await searchWorkspaceSessionsForResponse(
        workspaceCwd,
        'stored',
        {},
        { runtimeBaseDir },
      );

      const hit = result.results.find(
        (item) => item.session.sessionId === session.sessionId,
      );
      expect(hit).toBeDefined();
      expect(hit?.session.goal).toEqual({
        status: 'paused',
        objective: 'ship it',
        updatedAt: new Date(1_700_000_000_000).toISOString(),
      });
    });
  });
  // 【補足】プロンプト台帳（<id>.ledger.jsonl、各プロンプトの受理 in_flight と終了 terminal を追記する JSONL）から、
  // 「途中で打ち切られたので続行が必要」な行に needsContinuation=true を付ける処理を検証する。
  // session-list.ts の enrichPromptContinuation() と CONTINUATION_TEARDOWN_CODES（デーモン停止等の終了コード）が対象。
  describe('prompt-ledger continuation enrichment', () => {
    // 【補足】inFlight は受理記録、terminal() は指定の終了種別（＋任意の追加項目）を持つ終了記録を作る。
    const inFlight = { v: 1, promptId: 'p1', state: 'in_flight', at: 1 };
    const terminal = (
      value: string,
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      v: 1,
      promptId: 'p1',
      terminal: value,
      at: 2,
      ...extra,
    });

    // 【補足】レコード配列を 1 行 1 JSON の形式で chats/（または chats/archive/）の <id>.ledger.jsonl に書くヘルパー。
    async function writeLedger(
      session: BridgeSessionSummary,
      records: Array<Record<string, unknown>>,
      archived = false,
    ): Promise<void> {
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
        ...(archived ? ['archive'] : []),
      );
      await fs.mkdir(chats, { recursive: true });
      await fs.writeFile(
        path.join(chats, `${session.sessionId}.ledger.jsonl`),
        records.map((record) => JSON.stringify(record)).join('\n') + '\n',
      );
    }

    // 【補足】稼働中セッションとオプションを指定して一覧を取得する短縮ヘルパー。
    // `Parameters<typeof f>[2]` は関数 f の第 3 引数の型を取り出す TypeScript のユーティリティ型。
    async function listSessions(
      live: BridgeSessionSummary[] = [],
      options: Parameters<typeof listWorkspaceSessionsForResponse>[2] = {},
    ) {
      const { bridge } = bridgeFor(live);
      return listWorkspaceSessionsForResponse(bridge, workspaceCwd, options, {
        runtimeBaseDir,
      });
    }

    // 【補足】最後のレコードが「打ち切り」を示す場合に needsContinuation=true になることを確認する:
    // 受理だけで終了記録が無い／interrupted／デーモン停止・チャネル切断・セッション終了・強制終了による error。
    it.each([
      ['dangling admission', [inFlight]],
      ['reconciled interruption', [inFlight, terminal('interrupted')]],
      [
        'daemon shutdown flush',
        [inFlight, terminal('error', { code: 'daemon_shutdown' })],
      ],
      [
        'channel exit flush',
        [inFlight, terminal('error', { code: 'channel_closed' })],
      ],
      [
        'session close flush',
        [inFlight, terminal('error', { code: 'session_closed' })],
      ],
      [
        'session kill flush',
        [inFlight, terminal('error', { code: 'session_killed' })],
      ],
    ] as const)('flags a cut-off last record: %s', async (_label, records) => {
      const session = summary(0);
      await persist(session);
      await writeLedger(session, [...records]);
      const result = await listSessions();
      expect(result.sessions[0]?.needsContinuation).toBe(true);
    });

    // 【補足】正常完了・ユーザーによるキャンセル・モデルのエラー・期限超過、および中断の後に別のプロンプトが
    // 完了している（中断が上書きされた）場合は、続行不要として needsContinuation を付けないことを確認する。
    it.each([
      ['completed', [inFlight, terminal('completed')]],
      ['cancelled', [inFlight, terminal('cancelled')]],
      ['model error', [inFlight, terminal('error', { code: 'model_error' })]],
      [
        'deadline exceeded',
        [inFlight, terminal('error', { code: 'prompt_deadline_exceeded' })],
      ],
      [
        'superseded interruption',
        [
          inFlight,
          terminal('interrupted'),
          { v: 1, promptId: 'p2', state: 'in_flight', at: 3 },
          { v: 1, promptId: 'p2', terminal: 'completed', at: 4 },
        ],
      ],
    ] as const)('leaves the field absent: %s', async (_label, records) => {
      const session = summary(0);
      await persist(session);
      await writeLedger(session, [...records]);
      const result = await listSessions();
      expect(result.sessions[0]?.needsContinuation).toBeUndefined();
    });

    // 【補足】台帳が読めない場合は、推測で続行フラグを立てず未設定のままにすることを確認する。
    it('leaves the field absent for an unreadable ledger', async () => {
      const session = summary(0);
      await persist(session);
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      // A directory at the ledger path makes the read throw (EISDIR).
      // 台帳のパスにディレクトリを置くと、読み込みが例外（EISDIR）を投げる。
      await fs.mkdir(path.join(chats, `${session.sessionId}.ledger.jsonl`));
      const result = await listSessions();
      expect(result.sessions[0]?.needsContinuation).toBeUndefined();
    });

    // 【補足】アーカイブ済み一覧では、打ち切り記録があっても続行フラグを付けないことを確認する。
    it('does not enrich archived listings', async () => {
      const session = summary(0);
      await persist(session, session.createdAt, true);
      await writeLedger(session, [inFlight], true);
      const result = await listSessions([], { archiveState: 'archived' });
      expect(result.sessions[0]?.needsContinuation).toBeUndefined();
    });

    // 【補足】永続台帳上は打ち切りでも、稼働中セッションが現在作業中（実行中のプロンプト／作業状態 active／
    // 実行中のバックグラウンドタスク／バックグラウンドターン）なら、続行フラグを外すことを確認する
    // （session-list.ts の hasActiveSessionWork() の各条件に対応）。
    it.each([
      ['active prompt', { hasActivePrompt: true }],
      ['active work', { activeWorkState: 'active' as const }],
      ['running background tasks', { hasRunningBackgroundTasks: true }],
      [
        'background turn',
        {
          backgroundTurn: {
            turnId: 't1',
            taskId: 'task1',
            kind: 'shell' as const,
            startedAt: 1,
          },
        },
      ],
    ] as const)(
      'drops the persisted flag when live state shows %s',
      async (_label, liveExtra) => {
        const session = summary(0);
        await persist(session);
        await writeLedger(session, [inFlight]);
        const result = await listSessions([
          { ...session, clientCount: 1, ...liveExtra },
        ]);
        expect(result.sessions[0]?.needsContinuation).toBeUndefined();
      },
    );

    // 【補足】稼働中でもアイドル（作業していない）なら、続行フラグを残すことを確認する。
    it('keeps the flag when the live session is idle', async () => {
      const session = summary(0);
      await persist(session);
      await writeLedger(session, [inFlight]);
      const result = await listSessions([
        { ...session, clientCount: 1, hasActivePrompt: false },
      ]);
      expect(result.sessions[0]?.needsContinuation).toBe(true);
    });

    // 【補足】organized 経路とメタデータ絞り込み経路でも、続行フラグの補完が正しく行われることを検証する。
    describe.each([
      ['organized', { view: 'organized' as const }],
      ['metadata-filtered', { sourceType: 'default' }],
    ] as const)('%s list', (_label, options) => {
      // 【補足】続行が必要な行が 2 ページ目にあっても、そのページでフラグが付くこと（1 ページ目の行には付かないこと）を確認する。
      it('returns the continuation hint on the second page', async () => {
        const first = summary(2);
        const second = summary(1);
        await persist(first);
        await persist(second);
        await writeLedger(second, [inFlight, terminal('interrupted')]);

        const firstPage = await listSessions([second], { ...options, size: 1 });
        expect(firstPage.sessions.map((row) => row.sessionId)).toEqual([
          first.sessionId,
        ]);
        expect(firstPage.sessions[0]?.needsContinuation).toBeUndefined();
        expect(firstPage.nextCursor).toEqual(expect.any(String));

        const secondPage = await listSessions([second], {
          ...options,
          size: 1,
          cursor: firstPage.nextCursor,
        });
        expect(secondPage.sessions.map((row) => row.sessionId)).toEqual([
          second.sessionId,
        ]);
        expect(secondPage.sessions[0]?.needsContinuation).toBe(true);
        expect(secondPage.nextCursor).toBeUndefined();
      });

      // 【補足】ページ補完の最中に新しいプロンプトが始まった（beforeRead フックで稼働中状態を作業中にし、台帳に
      // 新しい受理記録を追記する）場合、最終的に続行フラグが外れることを確認する。
      // listWorkspaceSessionsForResponse() の末尾で稼働中ブリッジを再確認する処理の検証。
      it('clears the hint when a prompt starts during page enrichment', async () => {
        const first = summary(2);
        const second = summary(1);
        await persist(first);
        await persist(second);
        const completed = [inFlight, terminal('completed')];
        await writeLedger(second, completed);
        const live = [second];
        abortHarness.beforeRead = async () => {
          abortHarness.beforeRead = undefined;
          live[0] = { ...second, hasActivePrompt: true };
          await writeLedger(second, [
            ...completed,
            { ...inFlight, promptId: 'p2', at: 3 },
          ]);
        };

        const result = await listSessions(live, { ...options, size: 2 });
        expect(result.sessions.map((row) => row.sessionId)).toEqual([
          first.sessionId,
          second.sessionId,
        ]);
        expect(live[0]?.hasActivePrompt).toBe(true);
        expect(result.sessions[1]?.needsContinuation).toBeUndefined();
      });
    });
  });
});

// 【補足】デーモン再起動後に永続一覧から作られる worktree メタデータ（baseCommit / baseBranch）の取り出し元を検証する。
// 「R3-1」はレビュー指摘番号と思われる【推測】。
describe('worktree sidecar enrichment (R3-1)', () => {
  let directory: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'session-wt-enrich-'));
    workspaceCwd = path.join(directory, 'workspace');
    runtimeBaseDir = path.join(directory, 'runtime');
    await fs.mkdir(workspaceCwd);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  // 【補足】worktreeBase と originalHeadCommit の両方があるサイドカーでは、baseCommit に worktreeBase が使われることを確認する。
  // 会話記録・マーカー・サイドカーを手書きで用意し、稼働中ブリッジは空（再起動直後を模擬）にしている。
  it('reads worktree.baseCommit from worktreeBase, not originalHeadCommit, for restart survivors', async () => {
    // enrichWorktreeSidecars is the sole producer of worktree meta for sessions
    // listed after a daemon restart. worktreeBase is the worktree's own base;
    // originalHeadCommit is the source checkout's HEAD (differs for a worktree
    // created from a sibling managed worktree). The precedence must prefer
    // worktreeBase, and baseBranch comes from originalBranch.
    //
    // 日本語
    // enrichWorktreeSidecars は、デーモン再起動後に一覧へ載るセッションの worktree メタデータを作る唯一の処理である。
    // worktreeBase は worktree 自身の基点で、originalHeadCommit は元のチェックアウトの HEAD
    // （管理下の兄弟 worktree から作られた worktree では両者が異なる）。優先すべきは worktreeBase で、
    // baseBranch は originalBranch から取る。
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    await fs.writeFile(
      path.join(chats, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionId}-user`,
        parentUuid: null,
        sessionId,
        timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        type: 'user',
        message: { role: 'user', parts: [{ text: 'stored prompt' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    const worktreeDir = path.join(
      workspaceCwd,
      '.qwen',
      'worktrees',
      'my-task',
    );
    await fs.mkdir(worktreeDir, { recursive: true });
    await createWorktreeSessionMarkerExclusive(worktreeDir, sessionId);
    await writeWorktreeSession(path.join(chats, `${sessionId}.worktree.json`), {
      slug: 'my-task',
      worktreePath: worktreeDir,
      worktreeBranch: 'worktree-my-task',
      originalCwd: workspaceCwd,
      workspaceCwd,
      originalBranch: 'main',
      originalHeadCommit: 'source-sha',
      worktreeBase: 'base-sha',
    });
    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    const row = result.sessions.find((s) => s.sessionId === sessionId);
    expect(row?.worktree).toMatchObject({
      baseCommit: 'base-sha',
      baseBranch: 'main',
    });
  });

  // 【補足】worktreeBase を持たない旧形式サイドカーでは、baseCommit が originalHeadCommit にフォールバックすることを確認する。
  it('falls back to originalHeadCommit for a legacy sidecar with no worktreeBase', async () => {
    // Every released daemon writes originalHeadCommit (required) and no
    // worktreeBase (optional). The sibling above sets both, so it cannot see
    // the legacy fallback arm: dropping `|| sidecar.originalHeadCommit` from
    // the enrichment would leave it green. This sidecar omits worktreeBase
    // entirely, so baseCommit must come from originalHeadCommit.
    //
    // 日本語
    // リリース済みのどのデーモンも originalHeadCommit（必須）を書き、worktreeBase（任意）は書かない。上の兄弟テストは
    // 両方を設定しているので旧形式へのフォールバック分岐を検証できない（補完処理から `|| sidecar.originalHeadCommit` を
    // 消しても通ってしまう）。このサイドカーは worktreeBase を完全に省くので、baseCommit は originalHeadCommit から来なければならない。
    const sessionId = '00000000-0000-4000-8000-000000000002';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    await fs.writeFile(
      path.join(chats, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionId}-user`,
        parentUuid: null,
        sessionId,
        timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        type: 'user',
        message: { role: 'user', parts: [{ text: 'stored prompt' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    const worktreeDir = path.join(
      workspaceCwd,
      '.qwen',
      'worktrees',
      'legacy-task',
    );
    await fs.mkdir(worktreeDir, { recursive: true });
    await createWorktreeSessionMarkerExclusive(worktreeDir, sessionId);
    await writeWorktreeSession(path.join(chats, `${sessionId}.worktree.json`), {
      slug: 'legacy-task',
      worktreePath: worktreeDir,
      worktreeBranch: 'worktree-legacy-task',
      originalCwd: workspaceCwd,
      workspaceCwd,
      originalBranch: 'main',
      originalHeadCommit: 'legacy-sha',
    });
    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    const row = result.sessions.find((s) => s.sessionId === sessionId);
    expect(row?.worktree).toMatchObject({
      baseCommit: 'legacy-sha',
      baseBranch: 'main',
    });
  });
});
