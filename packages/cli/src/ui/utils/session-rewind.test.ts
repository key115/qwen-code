/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./session-rewind.ts の rewindSession() の単体テスト。
// rewindSession() は /rewind（Esc 2 回押し等）で選んだ過去のユーザーターンまで、
// (a) 編集されたファイル（file history のチェックポイント）、(b) モデルに送る API 履歴、
// (c) 画面の UI 履歴、(d) セッション記録（chat recording の JSONL）をまとめて巻き戻す「トランザクション」。
// 呼び出し元は ui/AppContainer.tsx と ui/opentui/opentui-app-shell.tsx。
// RestoreOption は 'code'（ファイルのみ）/ 'conversation'（会話のみ）/ 'both'（両方）。
// このテストでは、処理順序・巻き戻し境界の特定・途中で失敗/中断した場合に何も壊さないことを検証する。
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import type { Content } from '@google/genai';
import { markApiHistoryPrompt } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import type { HistoryItem } from '../types.js';
import { rewindSession } from './session-rewind.js';

// 【補足】各テスト共通のフィクスチャを作る関数。
// - api: モデル側の履歴。ユーザー発話 'same' が 2 回あり、テキストだけでは区別できない。
//   markApiHistoryPrompt() で各 Content に promptId（p1/p2）を紐付け、ID ベースで境界を特定できるようにする。
// - history: UI 履歴。/help のようにモデルへ送られない行（sentToModel: false）や info 行も混ざる。
// - rewind / truncateHistory / rewindRecording / commit: それぞれ「ファイル復元」「API 履歴の切り詰め」
//   「記録の巻き戻し」「UI への反映」のモック。呼ばれた順番を order 配列に積み、実行順序を検証できるようにする。
// - snapshots: ファイル履歴のチェックポイント一覧（promptId ごと）。
// - config: Config のうち rewindSession が使うメソッドだけを持つ偽オブジェクト。`as unknown as Config` で
//   型チェックを迂回している（Java のモックライブラリでインターフェースの一部だけ実装するのに相当）。
function setup() {
  const order: string[] = [];
  const api: Content[] = [
    { role: 'user', parts: [{ text: 'same' }] },
    { role: 'model', parts: [{ text: 'answer' }] },
    { role: 'user', parts: [{ text: 'same' }] },
  ];
  markApiHistoryPrompt(api[0], 'p1');
  markApiHistoryPrompt(api[2], 'p2');
  const history: HistoryItem[] = [
    { id: 1, type: 'user', text: 'same', promptId: 'p1', sentToModel: true },
    { id: 2, type: 'user', text: '/help', sentToModel: false },
    { id: 3, type: 'info', text: 'help output' },
    { id: 4, type: 'user', text: 'same', promptId: 'p2', sentToModel: true },
  ];
  const rewind = vi.fn(async () => {
    order.push('files');
    return { filesChanged: ['owned.txt'], filesFailed: [] as string[] };
  });
  const truncateHistory = vi.fn(() => {
    order.push('core');
  });
  const rewindRecording = vi.fn(() => {
    order.push('record');
  });
  const snapshots = [
    { promptId: 'p1' },
    { promptId: 'p2' },
    { promptId: 'p3' },
  ];
  const getSnapshots = vi.fn(() => snapshots);
  const getRewindTurnIndex = vi.fn((promptId: string) =>
    snapshots.findIndex((snapshot) => snapshot.promptId === promptId),
  );
  const client = { getHistoryShallow: () => api, truncateHistory };
  const config = {
    getShellExecutionSandbox: () => undefined,
    getLlmClient: vi.fn(() => client),
    getFileHistoryService: () => ({ rewind, getSnapshots }),
    getChatRecordingService: vi.fn(() => ({
      rewindRecording,
      getRewindTurnIndex,
    })),
  } as unknown as Config;
  const commit = vi.fn(() => {
    order.push('ui');
  });
  return {
    config,
    history,
    order,
    rewind,
    truncateHistory,
    rewindRecording,
    getSnapshots,
    getRewindTurnIndex,
    snapshots,
    api,
    commit,
  };
}

describe('shared rewind transaction', () => {
  // 【補足】rewindSession は AppContainer（Ink 版 UI）と OpenTUI 版の両方から使われる共通処理なので
  // 「shared」と呼んでいる。
  it('uses identified duplicate text and the recorded boundary, committing UI before the recording branch', async () => {
    // 【補足】同じテキスト 'same' が 2 回あっても、promptId（p2）で正しいターンを特定することを検証する。
    // 期待値の意味:
    //   1. ファイルは p2 のチェックポイントへ戻す（第 2 引数 true = 会話も切り詰める前提）。
    //   2. API 履歴は index 2（2 つ目の 'same' の手前）で切り詰める。
    //   3. UI には p2 より前の 3 行を渡し、入力欄の下書き（draft）として 'same' を戻す。
    //   4. 記録は turn index 1 まで巻き戻し、p1・p2 のスナップショットを残す。
    //   5. 実行順は files → core → ui → record。UI を確定させてから記録を分岐させる。
    const h = setup();
    const result = await rewindSession(
      h.config,
      h.history,
      h.history[3],
      'both',
      h.commit,
      () => true,
    );
    expect(h.rewind).toHaveBeenCalledExactlyOnceWith('p2', true);
    expect(h.truncateHistory).toHaveBeenCalledExactlyOnceWith(2);
    expect(h.commit).toHaveBeenCalledExactlyOnceWith(
      h.history.slice(0, 3),
      'same',
    );
    expect(h.rewindRecording).toHaveBeenCalledExactlyOnceWith(
      1,
      { truncatedCount: 1 },
      h.snapshots.slice(0, 2),
    );
    expect(h.order).toEqual(['files', 'core', 'ui', 'record']);
    expect(result).toEqual({
      stale: false,
      messages: [{ type: 'info', text: 'Restored 1 file(s).' }],
    });
  });

  it.each(['conversation', 'both'] as const)(
    'refuses an ambiguous identified boundary before files in %s',
    async (option) => {
      // 【補足】p1 の行を p2 と同じ内容に書き換えて境界を曖昧にした場合、ファイルにも会話にも手を付ける
      // 前にエラー（'no longer matches'）で中止することを検証する。中途半端な巻き戻しを防ぐため。
      const h = setup();
      h.history[0] = { ...h.history[3], id: 1 };
      const result = await rewindSession(
        h.config,
        h.history,
        h.history[3],
        option,
        h.commit,
        () => true,
      );
      expect(result.messages[0]).toMatchObject({
        type: 'error',
        text: expect.stringContaining('no longer matches'),
      });
      expect(h.rewind).not.toHaveBeenCalled();
      expect(h.truncateHistory).not.toHaveBeenCalled();
      expect(h.commit).not.toHaveBeenCalled();
    },
  );

  it('keeps conversation and snapshots on code-only restore', async () => {
    // 【補足】'code' ではファイルだけ戻し（第 2 引数 false）、会話と記録には触れない。
    const h = setup();
    await rewindSession(
      h.config,
      h.history,
      h.history[3],
      'code',
      h.commit,
      () => true,
    );
    expect(h.rewind).toHaveBeenCalledExactlyOnceWith('p2', false);
    expect(h.truncateHistory).not.toHaveBeenCalled();
    expect(h.rewindRecording).not.toHaveBeenCalled();
  });

  it.each(['conversation', 'both'] as const)(
    'preserves the no-client %s contract',
    async (option) => {
      // 【補足】モデルクライアント（LLM client）が無い場合の約束事（contract）:
      // 'both' ならファイルだけ戻して「会話は巻き戻せなかった」と info を追加、
      // 'conversation' なら何もせずエラーを返す。どちらも UI 反映や記録の巻き戻しはしない。
      // `undefined as never` は戻り値型チェックを通すための型キャスト。
      const h = setup();
      vi.mocked(h.config.getLlmClient).mockReturnValue(undefined as never);
      const result = await rewindSession(
        h.config,
        h.history,
        h.history[3],
        option,
        h.commit,
        () => true,
      );
      if (option === 'both') {
        expect(h.rewind).toHaveBeenCalledExactlyOnceWith('p2', false);
        expect(result.messages).toHaveLength(2);
        expect(result.messages[1]).toMatchObject({
          text: expect.stringContaining('no active client'),
        });
      } else {
        expect(h.rewind).not.toHaveBeenCalled();
        expect(result.messages[0]).toMatchObject({ type: 'error' });
      }
      expect(h.commit).not.toHaveBeenCalled();
      expect(h.rewindRecording).not.toHaveBeenCalled();
    },
  );

  it('reports a partial file restore without truncating conversation', async () => {
    // 【補足】ファイル復元が一部失敗したら、会話まで巻き戻すとファイルと会話の状態が食い違うため、
    // 会話・記録は切り詰めず、成功件数と失敗ファイル名の両方を報告する。
    const h = setup();
    h.rewind.mockResolvedValue({
      filesChanged: ['owned.txt'],
      filesFailed: ['failed.txt'],
    });
    const result = await rewindSession(
      h.config,
      h.history,
      h.history[3],
      'both',
      h.commit,
      () => true,
    );
    expect(result.messages).toEqual([
      { type: 'info', text: 'Restored 1 file(s).' },
      { type: 'error', text: 'Failed to restore 1 file(s): failed.txt' },
    ]);
    expect(h.truncateHistory).not.toHaveBeenCalled();
    expect(h.rewindRecording).not.toHaveBeenCalled();
  });

  it('keeps completed file side effects explicit but discards late conversation/UI messages', async () => {
    // 【補足】ファイル復元の await 中にユーザーが別操作をして、この巻き戻しが「古く（stale）」なったケース。
    // 手順:
    //   1. files という Promise を作り、release() が呼ばれるまでファイル復元を待たせる。
    //   2. rewindSession を開始（まだ完了しない）。
    //   3. isCurrent が false を返すよう current = false にしてから release() で復元を完了させる。
    // 期待: ファイル復元（既に起きた副作用）は実行済みだが、会話の切り詰め・UI 反映・記録は行わず、
    // { stale: true, messages: [] } を返す。`let release!:` の `!` は「後で必ず代入される」という
    // 明確な割り当てアサーション（definite assignment assertion）。
    const h = setup();
    let release!: () => void;
    const files = new Promise<void>((resolve) => {
      release = resolve;
    });
    let current = true;
    h.rewind.mockImplementation(async () => {
      await files;
      h.order.push('files-restored');
      return { filesChanged: ['owned.txt'], filesFailed: [] };
    });
    const pending = rewindSession(
      h.config,
      h.history,
      h.history[3],
      'both',
      h.commit,
      () => current,
    );
    current = false;
    release();
    expect(await pending).toEqual({ stale: true, messages: [] });
    expect(h.order).toEqual(['files-restored']);
    expect(h.truncateHistory).not.toHaveBeenCalled();
    expect(h.commit).not.toHaveBeenCalled();
    expect(h.rewindRecording).not.toHaveBeenCalled();
  });

  it('records actual removed live rows supplied by the snapshot consumer', async () => {
    // 【補足】UI 反映コールバックが実際に削除した行数（ここでは 7）を返した場合、
    // 推定値ではなくその値を truncatedCount として記録に渡すことを検証する。
    const h = setup();
    await rewindSession(
      h.config,
      h.history,
      h.history[3],
      'conversation',
      () => 7,
      () => true,
    );
    expect(h.rewindRecording).toHaveBeenCalledExactlyOnceWith(
      1,
      { truncatedCount: 7 },
      h.snapshots.slice(0, 2),
    );
  });

  it('retains hidden checkpoints through the identity-based recorded boundary', async () => {
    // 【補足】記録上の turn index（p2 → 3）を ID で引き、その位置までのスナップショット
    // （UI に表示されない hidden-image 等も含む先頭 4 件）を残すことを検証する。
    const h = setup();
    const snapshots = [
      { promptId: 'p1' },
      { promptId: 'evicted-record' },
      { promptId: 'hidden-image' },
      { promptId: 'p2' },
      { promptId: 'p3' },
    ];
    h.getSnapshots.mockReturnValue(snapshots);
    h.getRewindTurnIndex.mockImplementation((id) => (id === 'p2' ? 3 : -1));
    await rewindSession(
      h.config,
      h.history,
      h.history[3],
      'both',
      h.commit,
      () => true,
    );
    expect(h.rewindRecording).toHaveBeenCalledExactlyOnceWith(
      3,
      { truncatedCount: 1 },
      snapshots.slice(0, 4),
    );
  });

  it.each([
    'missing-record',
    'duplicate-checkpoint',
    'unlinked-legacy',
  ] as const)(
    'refuses %s before changing files or conversation',
    async (scenario) => {
      // 【補足】巻き戻し境界が一意に決まらない 3 つのケースで、何も変更せずに 'no unique' エラーにする:
      //   - missing-record: 記録側にこのターンが見つからない。
      //   - duplicate-checkpoint: 同じ promptId のチェックポイントが 2 つある。
      //   - unlinked-legacy: 旧形式の記録（rewindId のみ）で、チェックポイントと記録を対応付けられない。
      const h = setup();
      if (scenario === 'missing-record') {
        h.getRewindTurnIndex.mockReturnValue(-1);
      } else if (scenario === 'duplicate-checkpoint') {
        h.getSnapshots.mockReturnValue([
          { promptId: 'p2' },
          { promptId: 'p2' },
        ]);
      } else {
        const key = 'legacy-record:target';
        h.history[3] = { id: 4, type: 'user', text: 'same', rewindId: key };
        markApiHistoryPrompt(h.api[2], key);
        h.getSnapshots.mockReturnValue([{ promptId: 'unlinked' }]);
        h.getRewindTurnIndex.mockImplementation((id) => (id === key ? 3 : -1));
      }
      const result = await rewindSession(
        h.config,
        h.history,
        h.history[3],
        'both',
        h.commit,
        () => true,
      );
      expect(result.messages).toEqual([
        { type: 'error', text: expect.stringContaining('no unique') },
      ]);
      expect(h.rewind).not.toHaveBeenCalled();
      expect(h.truncateHistory).not.toHaveBeenCalled();
      expect(h.commit).not.toHaveBeenCalled();
      expect(h.rewindRecording).not.toHaveBeenCalled();
    },
  );

  it('keeps conversation rewind available without a recorder', async () => {
    // 【補足】記録サービス（ChatRecordingService）が無い構成でも、会話の巻き戻し自体はできることを検証する。
    const h = setup();
    vi.mocked(h.config.getChatRecordingService).mockReturnValue(undefined);
    await rewindSession(
      h.config,
      h.history,
      h.history[3],
      'conversation',
      h.commit,
      () => true,
    );
    expect(h.truncateHistory).toHaveBeenCalledExactlyOnceWith(2);
    expect(h.commit).toHaveBeenCalled();
    expect(h.rewindRecording).not.toHaveBeenCalled();
  });
});
