/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: generated-ui-state.ts（Generated UI カードの表示状態の保存・復元）のテスト。
// Generated UI カードは LLM/ツールが生成しクライアントに表示されるインタラクティブな UI 部品で、
// その状態（例: チェックリストのチェック状態）はセッションのトランスクリプト（会話記録 JSONL）に副レコードとして保存される。
// 前半の describe は GeneratedUiStateService 単体（load / persist をモック）で、リビジョンによる
// 楽観的排他制御（古いリビジョンからの書き込みは 'stale'）・サイズ上限・カード数上限・読み込み失敗時の扱いを検証する。
// 後半の describe は実際の ChatRecordingService で一時ディレクトリにトランスクリプトを書き、
// 巻き戻し（rewind）・メッセージ削除・チェックポイントと保存が絡んだときに、状態が会話のブランチに正しく追従するかを検証する。
// 本番での接続は packages/cli/src/acp-integration/acpAgent.ts の bindGeneratedUiStateService()。
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { prepareTranscriptRecords } from '../utils/transcript-records.js';
import {
  ChatRecordingService,
  type ChatRecord,
} from './chatRecordingService.js';
import { SessionWriterLease } from './session-writer-lease.js';
import { selectActiveSideArtifactRecordUuids } from './session-artifact-persistence.js';
import {
  GENERATED_UI_STATE_MAX_BYTES,
  GENERATED_UI_STATE_MAX_CARDS,
  GeneratedUiStateError,
  GeneratedUiStateService,
  restoreGeneratedUiStates,
  type GeneratedUiStateRecordPayload,
  type GeneratedUiStateRestore,
} from './generated-ui-state.js';

// 【補足】テスト用のカード ID（`gc_` + 22 文字。形式チェックを通る値）。
const CARD = 'gc_aaaaaaaaaaaaaaaaaaaaaa';
const OTHER = 'gc_bbbbbbbbbbbbbbbbbbbbbb';

// 【補足】外から resolve できる Promise を作るヘルパー。非同期処理の途中にテストから割り込むために使う。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// 【補足】GeneratedUiStateService をモックの load / persist で組み立てるハーネス。
// replaceBranch() は「会話のブランチが置き換わった（rewind 等）」状況を模擬し、load の返す内容と
// ブランチ世代番号（branchGeneration）を同時に更新する。サービスは世代番号の変化を見て状態を読み直す。
function service(
  initial: GeneratedUiStateRestore = { states: new Map(), maxRevision: 0 },
) {
  let restore = initial;
  let generation = 0;
  const persisted: GeneratedUiStateRecordPayload[] = [];
  const persist = vi.fn(async (payload: GeneratedUiStateRecordPayload) => {
    persisted.push(payload);
  });
  const load = vi.fn(async () => restore);
  const state = new GeneratedUiStateService({
    load,
    persist,
    branchGeneration: () => generation,
  });
  return {
    state,
    persisted,
    persist,
    load,
    replaceBranch(next: GeneratedUiStateRestore) {
      restore = next;
      generation += 1;
    },
  };
}

// 【補足】サービス単体の振る舞い。set(cardId, baseRevision, value) は、baseRevision が現在のリビジョンと
// 一致すれば保存してリビジョンを +1 し（'saved'）、一致しなければ現在値を返して拒否する（'stale'）。
describe('GeneratedUiStateService', () => {
  it('reports a never-saved card as revision 0 with a null value', async () => {
    const { state } = service();
    await expect(state.get(CARD)).resolves.toEqual({
      cardId: CARD,
      revision: 0,
      value: null,
    });
  });

  // 【補足】楽観的排他制御の基本: 2 つのクライアントが同じリビジョン 0 から書くと、後の方は 'stale' と現在値を受け取る。
  // 永続化されるのは成功した 1 件だけ。
  it('saves against the current revision and rejects a stale writer with the current value', async () => {
    const { state, persisted } = service();
    await expect(state.set(CARD, 0, { items: ['a'] })).resolves.toEqual({
      outcome: 'saved',
      cardId: CARD,
      revision: 1,
    });
    await expect(state.set(CARD, 0, { items: ['b'] })).resolves.toEqual({
      outcome: 'stale',
      cardId: CARD,
      revision: 1,
      value: { items: ['a'] },
    });
    await expect(state.get(CARD)).resolves.toEqual({
      cardId: CARD,
      revision: 1,
      value: { items: ['a'] },
    });
    expect(persisted).toEqual([
      { version: 1, cardId: CARD, revision: 1, value: { items: ['a'] } },
    ]);
  });

  // 【補足】値が変わらない保存は成功扱いにするが、トランスクリプトに無駄なレコードを追加しない。
  it('acknowledges an unchanged value without appending a record', async () => {
    const { state, persist } = service();
    await state.set(CARD, 0, { n: 1 });
    await expect(state.set(CARD, 1, { n: 1 })).resolves.toEqual({
      outcome: 'saved',
      cardId: CARD,
      revision: 1,
    });
    expect(persist).toHaveBeenCalledTimes(1);
  });

  // 【補足】上限（GENERATED_UI_STATE_MAX_BYTES）を超える値は例外ではなく 'too_large' という結果で返し、永続化しない。
  it('reports an oversized value without persisting it', async () => {
    const { state, persist } = service();
    const value = 'x'.repeat(GENERATED_UI_STATE_MAX_BYTES);
    await expect(state.set(CARD, 0, value)).resolves.toEqual({
      outcome: 'too_large',
      cardId: CARD,
      limitBytes: GENERATED_UI_STATE_MAX_BYTES,
    });
    expect(persist).not.toHaveBeenCalled();
  });

  // 【補足】不正な入力（形式違いのカード ID、負や小数のリビジョン、JSON にできない値）は GeneratedUiStateError を同期的に投げる。
  it('rejects malformed card ids, revisions and non-JSON values', async () => {
    const { state } = service();
    for (const call of [
      () => state.get('card-1'),
      () => state.set('gc_short', 0, 1),
      () => state.set(CARD, -1, 1),
      () => state.set(CARD, 0.5, 1),
      () => state.set(CARD, 0, undefined),
      () => state.set(CARD, 0, () => 1),
    ]) {
      expect(call).toThrow(GeneratedUiStateError);
    }
  });

  // 【補足】1 セッションで状態を保存できるカードの種類数は GENERATED_UI_STATE_MAX_CARDS まで。上限に達すると
  // 新しいカードの保存は state_card_limit で拒否されるが、既存カードの更新はできる。
  it('limits how many cards one session can save', async () => {
    const states = new Map(
      Array.from({ length: GENERATED_UI_STATE_MAX_CARDS }, (_, index) => [
        `gc_${String(index).padStart(22, '0')}`,
        { revision: 1, value: index },
      ]),
    );
    const { state } = service({ states, maxRevision: 1 });
    await expect(state.set(CARD, 0, 1)).rejects.toMatchObject({
      code: 'state_card_limit',
    });
    // An existing card can still be updated. （既存のカードはまだ更新できる）
    await expect(
      state.set(`gc_${'0'.repeat(22)}`, 1, 'updated'),
    ).resolves.toMatchObject({ outcome: 'saved', revision: 2 });
  });

  // 【補足】トランスクリプトが読めないときに「状態なし（空）」と見なすと、クライアントが状態を初期値で上書きしてしまう。
  // そのため state_unavailable エラーにすること。
  it('never treats an unreadable transcript as empty state', async () => {
    const { state } = service({ unavailable: true });
    await expect(state.get(CARD)).rejects.toMatchObject({
      code: 'state_unavailable',
    });
  });

  // 【補足】永続化に失敗したら、メモリ上の状態を信用せず次回アクセス時に読み直すこと（load が 2 回目）。
  // また、ブランチが置き換わったら（世代番号の変化）読み直して新しいブランチの状態を返すこと（load が 3 回目）。
  it('reloads after a failed save and after the active branch is replaced', async () => {
    const harness = service({
      states: new Map([[CARD, { revision: 3, value: 'before' }]]),
      maxRevision: 3,
    });
    harness.persist.mockRejectedValueOnce(new Error('disk full'));
    await expect(harness.state.set(CARD, 3, 'lost')).rejects.toMatchObject({
      code: 'state_unavailable',
    });
    await expect(harness.state.get(CARD)).resolves.toMatchObject({
      revision: 3,
      value: 'before',
    });
    expect(harness.load).toHaveBeenCalledTimes(2);

    harness.replaceBranch({
      states: new Map([[CARD, { revision: 1, value: 'rewound' }]]),
      maxRevision: 3,
    });
    await expect(harness.state.get(CARD)).resolves.toMatchObject({
      revision: 1,
      value: 'rewound',
    });
    await expect(harness.state.get(OTHER)).resolves.toMatchObject({
      revision: 0,
    });
    expect(harness.load).toHaveBeenCalledTimes(3);
  });

  // 【補足】競合状態: 状態の読み込み（load）中に rewind でブランチが置き換わった場合、古いブランチの内容で
  // 書き込みを判定してはならない。読み込み完了後にブランチを再確認し、新しいブランチの現在値（'retained'）に対して
  // 'stale' を返し、永続化もしないこと。
  it('rechecks the active branch after a rewind during transcript load', async () => {
    const oldBranch = {
      states: new Map([[CARD, { revision: 2, value: 'abandoned' }]]),
      maxRevision: 2,
    };
    const harness = service(oldBranch);
    const loadStarted = deferred();
    const loadFinished = deferred();
    harness.load.mockImplementationOnce(async () => {
      loadStarted.resolve();
      await loadFinished.promise;
      return oldBranch;
    });
    const write = harness.state.set(CARD, 2, 'delayed');
    await loadStarted.promise;
    harness.replaceBranch({
      states: new Map([[CARD, { revision: 1, value: 'retained' }]]),
      maxRevision: 2,
    });
    loadFinished.resolve();
    await expect(write).resolves.toMatchObject({
      outcome: 'stale',
      revision: 1,
      value: 'retained',
    });
    expect(harness.persist).not.toHaveBeenCalled();
  });
});

// 【補足】実際の ChatRecordingService（トランスクリプトを JSONL ファイルに書くサービス）と組み合わせた統合テスト。
// cleanups には後始末処理を積み、afterEach で逆順に実行する（後に作ったものから先に片付ける）。
describe('Generated UI state in a recorded transcript', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  // 【補足】一時ディレクトリにトランスクリプトを作り、書き込み権のリース（SessionWriterLease）を取って
  // ChatRecordingService を有効化する。返すヘルパー:
  //   - save: 状態の副レコードを直接書く（generation を指定すれば「古いブランチ世代で準備した書き込み」を再現できる）
  //   - prompt / reply: ユーザー発言とアシスタント応答を記録する
  //   - read: ファイルを読み、有効なブランチ上のレコード（active）から状態を復元する
  //   - openState: このトランスクリプトに接続した GeneratedUiStateService を作る
  async function recording() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ui-state-'));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
    const transcriptPath = path.join(root, 'chats', 'session.jsonl');
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: root,
      sessionId: 'session',
      transcriptPath,
    });
    cleanups.push(() => lease.release());
    const config = {
      getSessionId: () => 'session',
      getResumedSessionData: () => undefined,
      getProjectRoot: () => root,
      getCliVersion: () => 'test',
      getModel: () => 'model',
      getAuthType: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
    } as unknown as Config;
    const recorder = new ChatRecordingService(config, undefined, true);
    recorder.activate(lease);
    cleanups.push(() => recorder.close().catch(() => undefined));
    let turn = 0;
    const save = (
      cardId: string,
      revision: number,
      value: unknown,
      generation = recorder.getBranchGeneration(),
    ) =>
      recorder.recordGeneratedUiState(
        { version: 1, cardId, revision, value },
        generation,
      );
    const prompt = (text: string) =>
      recorder.recordUserMessage(
        text,
        undefined,
        undefined,
        `prompt-${turn}`,
        `daemon-${turn++}`,
      );
    const reply = (text: string) =>
      recorder.recordAssistantTurn({ model: 'model', message: text });
    const read = async () => {
      await recorder.flush();
      const records = (await fs.readFile(transcriptPath, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ChatRecord);
      const active = prepareTranscriptRecords(records).records.map(
        (record) => record.uuid,
      );
      return {
        records,
        active,
        ...restoreGeneratedUiStates(records, active),
      };
    };
    const openState = () =>
      new GeneratedUiStateService({
        load: read,
        persist: (payload, generation) =>
          recorder.recordGeneratedUiState(payload, generation),
        branchGeneration: () => recorder.getBranchGeneration(),
      });
    return { recorder, save, prompt, reply, read, openState };
  }

  // 【補足】ターンの切れ目・ターンの途中・他の副レコード（ファイル履歴スナップショットやアーティファクトイベント）の
  // 間など、どの位置で保存しても、確認応答された保存はすべて読み戻せること。
  it('reads back every acknowledged save, at an idle tail, mid-turn and between side records', async () => {
    const { recorder, save, prompt, reply, read } = await recording();
    prompt('show a checklist');
    reply('here it is');
    await save(CARD, 1, 'idle');
    await save(CARD, 2, 'idle again');
    prompt('add an item');
    await save(OTHER, 1, 'mid-turn');
    recorder.recordFileHistorySnapshot({
      promptId: 'prompt-1',
      trackedFileBackups: {},
      timestamp: new Date(),
    });
    await recorder.recordSessionArtifactEvent({
      version: 1,
      sessionId: 'session',
      sequence: 1,
      changes: [],
    } as never);
    await save(CARD, 3, 'after side records');
    reply('added');
    const { states } = await read();
    expect(Object.fromEntries(states)).toEqual({
      [CARD]: { revision: 3, value: 'after side records' },
      [OTHER]: { revision: 1, value: 'mid-turn' },
    });
  });

  // 【補足】rewind で捨てたブランチ上の保存は状態から消えること。ただしリビジョン番号は捨てたブランチの分も
  // 予約済みとして扱い、再利用しない（rewind 後の保存はリビジョン 3）。同じ番号を再利用すると、古いクライアントの
  // 遅れた書き込みが新しい状態と区別できなくなるため。
  it('drops saves made on a branch that a rewind abandons', async () => {
    const { recorder, prompt, reply, read, openState } = await recording();
    const state = openState();
    prompt('first');
    reply('one');
    await state.set(CARD, 0, 'kept');
    prompt('second');
    reply('two');
    await state.set(CARD, 1, 'abandoned');
    const before = recorder.getBranchGeneration();
    recorder.rewindRecording(1, { truncatedCount: 2 });
    expect(recorder.getBranchGeneration()).not.toBe(before);
    expect(Object.fromEntries((await read()).states)).toEqual({
      [CARD]: { revision: 1, value: 'kept' },
    });
    // Reopening the store still reserves revisions from the abandoned branch. （ストアを開き直しても、捨てられたブランチのリビジョンは予約されたまま）
    const reopened = openState();
    await expect(reopened.set(CARD, 1, 'after rewind')).resolves.toMatchObject({
      outcome: 'saved',
      revision: 3,
    });
    await expect(reopened.set(CARD, 2, 'delayed')).resolves.toMatchObject({
      outcome: 'stale',
      revision: 3,
      value: 'after rewind',
    });
    expect(Object.fromEntries((await read()).states)).toEqual({
      [CARD]: { revision: 3, value: 'after rewind' },
    });
    prompt('third');
    reply('three');
    expect((await read()).states.get(CARD)?.value).toBe('after rewind');
  });

  // 【補足】rewind で会話が空になった場合でも、最後に使ったリビジョンは予約され、次の保存は 2 になること。
  it('reserves the last saved revision after rewind to an empty branch', async () => {
    const { recorder, prompt, reply, openState } = await recording();
    prompt('first');
    reply('one');
    await openState().set(CARD, 0, 'abandoned');
    recorder.rewindRecording(0, { truncatedCount: 2 });
    const reopened = openState();
    await expect(reopened.get(CARD)).resolves.toMatchObject({
      revision: 0,
      value: null,
    });
    await expect(reopened.set(CARD, 0, 'replacement')).resolves.toMatchObject({
      outcome: 'saved',
      revision: 2,
    });
  });

  // 【補足】rewind 前のブランチ世代番号で準備された書き込みは拒否されること（古いブランチへの書き込み防止）。
  it('rejects a recorder write prepared before rewind', async () => {
    const { recorder, save, prompt, reply, read } = await recording();
    prompt('first');
    reply('one');
    prompt('second');
    const generation = recorder.getBranchGeneration();
    recorder.rewindRecording(1, { truncatedCount: 1 });
    await expect(save(CARD, 1, 'delayed', generation)).rejects.toThrow();
    expect((await read()).states.size).toBe(0);
  });

  // 【補足】ブランチのチェックポイント記録と並行して投入された保存は、同じブランチ上なので失われないこと。
  it('keeps a save queued during a checkpoint on the same branch', async () => {
    const { recorder, save, prompt, reply, read } = await recording();
    const cursor = recorder.getBranchCheckpointCursor();
    prompt('first');
    reply('one');
    const checkpoint = recorder.recordBranchCheckpointTransaction({
      cursor,
      stopReason: 'end_turn',
    });
    const [point] = await Promise.all([checkpoint, save(CARD, 1, 'queued')]);
    expect(point).toBeDefined();
    expect((await read()).states.get(CARD)?.value).toBe('queued');
  });

  // 【補足】メッセージグループの削除でブランチが置き換わった後に、待ち行列にあった保存が追記されようとしたら
  // 'branch change' で拒否されること。
  it('rejects a queued save if deletion replaced the branch before append', async () => {
    const { recorder, save, prompt, reply, read } = await recording();
    prompt('first');
    reply('one');
    const groups = await recorder.getMessageGroups();
    const deletion = recorder.deleteMessageGroups({
      snapshot: groups.snapshot,
      groupIds: [groups.groups[0]!.id],
    });
    await Promise.all([
      deletion,
      expect(save(CARD, 1, 'abandoned')).rejects.toThrow('branch change'),
    ]);
    expect((await read()).states.size).toBe(0);
  });

  // 【補足】会話が 1 つも無い状態では、保存を紐付ける場所が無いので拒否されること。
  it('refuses a save before there is any conversation to attach it to', async () => {
    const { save, prompt, reply, read } = await recording();
    await expect(save(CARD, 1, 'orphan')).rejects.toThrow();
    prompt('first');
    reply('one');
    await save(CARD, 1, 'anchored');
    expect((await read()).states.get(CARD)?.value).toBe('anchored');
  });

  // 【補足】保存の直前のメッセージが削除されても、保存自体は残ること（状態はメッセージの付属物ではない）。
  it('keeps saves when the messages they were made after are deleted', async () => {
    const { recorder, save, prompt, reply, read } = await recording();
    prompt('first');
    reply('one');
    await save(CARD, 1, 'during first');
    prompt('second');
    reply('two');
    await save(CARD, 2, 'during second');
    const groups = await recorder.getMessageGroups();
    expect(groups.groups).toHaveLength(2);
    await recorder.deleteMessageGroups({
      snapshot: groups.snapshot,
      groupIds: [groups.groups[1]!.id],
    });
    expect(Object.fromEntries((await read()).states)).toEqual({
      [CARD]: { revision: 2, value: 'during second' },
    });
  });

  // 【補足】最初のグループや、残り 1 つのグループを削除しても、最初のターンでの保存が残ること。
  // rewind で捨てた revision 4 の値は状態から消えるが、maxRevision は 4 のまま（番号の予約）。
  it('keeps first-turn saves when deleting the first or only remaining group', async () => {
    const { recorder, save, prompt, reply, read } = await recording();
    prompt('first');
    reply('one');
    await save(CARD, 1, 'first value');
    await save(OTHER, 2, 'only value');
    prompt('second');
    reply('two');
    await save(CARD, 3, 'latest value');
    prompt('discarded');
    reply('three');
    await save(CARD, 4, 'abandoned');
    recorder.rewindRecording(2, { truncatedCount: 2 });

    const expected = {
      [CARD]: { revision: 3, value: 'latest value' },
      [OTHER]: { revision: 2, value: 'only value' },
    };
    for (const groupCount of [2, 1]) {
      const groups = await recorder.getMessageGroups();
      expect(groups.groups).toHaveLength(groupCount);
      await recorder.deleteMessageGroups({
        snapshot: groups.snapshot,
        groupIds: [groups.groups[0]!.id],
      });
      const { states, maxRevision } = await read();
      expect(Object.fromEntries(states)).toEqual(expected);
      expect(maxRevision).toBe(4);
    }
  });

  // 【補足】最初のグループを削除した後で、残った最初のターンまで rewind しても、そのターンより前の保存は残ること。
  it('keeps a save from before the first remaining turn when that turn is rewound', async () => {
    const { recorder, save, prompt, reply, read } = await recording();
    prompt('first');
    reply('one');
    await save(CARD, 1, 'before later turn');
    prompt('second');
    reply('two');
    await save(CARD, 2, 'after later turn');
    const groups = await recorder.getMessageGroups();
    await recorder.deleteMessageGroups({
      snapshot: groups.snapshot,
      groupIds: [groups.groups[0]!.id],
    });
    recorder.rewindRecording(0, { truncatedCount: 2 });
    expect((await read()).states.get(CARD)).toEqual({
      revision: 1,
      value: 'before later turn',
    });
  });

  // 【補足】状態の副レコードがアーティファクトのレコードの間に挟まっても、有効なアーティファクトレコードの
  // 選択（selectActiveSideArtifactRecordUuids）に影響しないこと。
  it('leaves artifact selection unchanged when state saves sit between artifact records', async () => {
    const { recorder, save, prompt, reply, read } = await recording();
    prompt('first');
    reply('one');
    await save(CARD, 1, 'a');
    await recorder.recordSessionArtifactEvent({
      version: 1,
      sessionId: 'session',
      sequence: 1,
      changes: [],
    } as never);
    await save(CARD, 2, 'b');
    prompt('second');
    reply('two');
    const { records, active } = await read();
    const artifactUuids = records
      .filter((record) => record.subtype === 'session_artifact_event')
      .map((record) => record.uuid);
    expect(selectActiveSideArtifactRecordUuids(records, active)).toEqual(
      artifactUuids,
    );
  });
});
