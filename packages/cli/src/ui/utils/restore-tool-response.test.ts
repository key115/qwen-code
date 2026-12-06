/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ./restore-tool-response.ts の単体テスト。
// `/restore`（ui/commands/restoreCommand.ts）でチェックポイントを復元すると、LLM 履歴の末尾に
// 「応答がまだ無いツール呼び出し（functionCall）」が残る。そのツールを再実行した結果
// （functionResponse）を、元の呼び出し ID に付け替えて履歴へ 1 回だけ追加するのがテスト対象。
// モックではなく本物の LlmClient / LlmChat / FileHistoryService を使い（spyOn で一部だけ差し替え）、
// 実際の履歴操作で「不正な履歴を作らない（fail closed）」ことを確認する。
// f.sends（sendMessageStream のスパイ）が呼ばれないことを毎回確認しているのは、
// 応答の追加だけを行い、モデルへの新しいリクエストを勝手に送らないことを保証するため。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FileHistoryService } from '@qwen-code/qwen-code-core/services/fileHistoryService.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { Content, Part } from '@google/genai';
import { makeFakeConfig } from '@qwen-code/qwen-code-core/test-utils/config.js';
import { LlmClient } from '@qwen-code/qwen-code-core/core/client.js';
import { LlmChat } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import {
  markApiHistoryPrompt,
  getApiHistoryPromptId,
} from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import {
  createRestoreToolResponseBinding,
  selectRestoreCheckpointCall,
  completeRestoreToolResponse,
} from './restore-tool-response.js';

describe('restored tool response binding with real client and chat', () => {
  // 【補足】各テストで一時ディレクトリを作り（mkdtempSync）、終了後に削除する。
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'restore-binding-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  // 【補足】テスト共通のセットアップ。
  // - makeFakeConfig でテスト用 Config を作り、本物の LlmClient / LlmChat を生成する。
  // - client.getChat() と config.getLlmClient() をスパイで固定し、テスト側で後から差し替えられるようにする。
  // - 履歴末尾 tail は「edit ツールの未応答の functionCall（id: original-edit）」。
  //   markApiHistoryPrompt でプロンプト ID 'session########0' を付けておく。
  function setup(history?: Content[]) {
    const config = makeFakeConfig({
      targetDir: directory,
      cwd: directory,
      usageStatisticsEnabled: false,
      disableAllHooks: true,
    });
    const client = new LlmClient(config);
    const chat = new LlmChat(config);
    const getChat = vi.spyOn(client, 'getChat').mockReturnValue(chat);
    vi.spyOn(config, 'getLlmClient').mockReturnValue(client);
    const sends = vi.spyOn(client, 'sendMessageStream');
    const args = {
      file_path: path.join(directory, 'owned.txt'),
      old_string: 'A',
      new_string: 'B',
    };
    const tail: Content = {
      role: 'model',
      parts: [{ functionCall: { id: 'original-edit', name: 'edit', args } }],
    };
    markApiHistoryPrompt(tail, 'session########0');
    client.setHistory(
      history ?? [{ role: 'user', parts: [{ text: 'original input' }] }, tail],
    );
    return { config, client, chat, getChat, sends, args, tail };
  }

  // 【補足】再実行したツールの実際の応答パーツ。新しい実行 ID（new-execution）の functionResponse に、
  // 画像（inlineData）とテキストの添付が続く。error=true なら失敗応答を返す。
  const response = (error = false): Part[] => [
    {
      functionResponse: {
        id: 'new-execution',
        name: 'edit',
        response: error
          ? { error: 'REAL_REPLAY_ERROR' }
          : { output: 'NEW_ACTUAL_REPLAY_SUCCESS_NOT_INITIAL' },
      },
    },
    { inlineData: { mimeType: 'image/png', data: 'TkVXX01FRElB' } },
    { text: 'actual replay attachment ordering' },
  ];

  it.each([false, true])(
    'pairs actual replay parts without changing media or fabricating success: error=%s',
    async (error) => {
      // 【補足】成功・失敗どちらの応答でも:
      //   - functionResponse の id/name だけを元の呼び出し（original-edit）に付け替え、内容・添付の順序は変えない。
      //   - 失敗を成功に書き換える（fabricate）こともしない。
      //   - 渡した配列 actual 自体は書き換えない（structuredClone した original と一致）。
      //   - 追加したエントリには元のプロンプト ID が引き継がれる。
      const f = setup();
      const binding = createRestoreToolResponseBinding(
        f.config,
        'edit',
        f.args,
      );
      expect(binding).toBeDefined();
      const actual = response(error);
      const original = structuredClone(actual);
      const result = await completeRestoreToolResponse(
        binding!,
        { callId: 'new-execution', name: 'edit', args: f.args },
        actual,
        () => true,
      );
      expect(result).toBe(true);
      const history = f.client.getHistoryShallow();
      expect(history).toHaveLength(3);
      expect(history[2].parts).toEqual([
        {
          ...original[0],
          functionResponse: {
            ...original[0].functionResponse!,
            id: 'original-edit',
            name: 'edit',
          },
        },
        ...original.slice(1),
      ]);
      expect(actual).toEqual(original);
      expect(getApiHistoryPromptId(history[2])).toBe('session########0');
      expect(
        f.client.getHistoryFunctionResponseIds().has('original-edit'),
      ).toBe(true);
      expect(
        f.client.getHistoryFunctionResponseIds().has('new-execution'),
      ).toBe(false);
      expect(f.sends).not.toHaveBeenCalled();
    },
  );

  it('publishes exactly once under concurrent duplicate completion', async () => {
    // 【補足】同じ束縛（binding）に対して完了処理が同時に 2 回走っても、履歴へ追加されるのは 1 回だけ
    // （結果は [true, false]）。Promise.all で並行実行を再現している。
    const f = setup();
    const binding = createRestoreToolResponseBinding(f.config, 'edit', f.args)!;
    expect(
      await Promise.all([
        completeRestoreToolResponse(
          binding,
          { callId: 'new-execution', name: 'edit', args: f.args },
          response(),
          () => true,
        ),
        completeRestoreToolResponse(
          binding,
          { callId: 'new-execution', name: 'edit', args: f.args },
          response(),
          () => true,
        ),
      ]),
    ).toEqual([true, false]);
    expect(f.client.getHistoryShallow()).toHaveLength(3);
    expect(f.sends).not.toHaveBeenCalled();
  });

  it.each([
    'wrong execution',
    'wrong name',
    'two results',
    'wrong execution args',
  ] as const)('rejects malformed actual completion: %s', async (mode) => {
    // 【補足】応答の実行 ID・ツール名が違う、応答が 2 つある、実行時の引数が束縛と違う、
    // といった不整合な完了は拒否し、履歴を変更しない（長さ 2 のまま）。
    const f = setup();
    const binding = createRestoreToolResponseBinding(f.config, 'edit', f.args)!;
    const parts = response();
    if (mode === 'wrong execution')
      parts[0].functionResponse!.id = 'other-execution';
    if (mode === 'wrong name') parts[0].functionResponse!.name = 'read_file';
    if (mode === 'two results') parts.push(structuredClone(parts[0]));
    const execution = {
      callId: 'new-execution',
      name: 'edit',
      args:
        mode === 'wrong execution args'
          ? { ...f.args, new_string: 'WRONG_TARGET_CONTENT' }
          : f.args,
    };
    expect(
      await completeRestoreToolResponse(binding, execution, parts, () => true),
    ).toBe(false);
    expect(f.client.getHistoryShallow()).toHaveLength(2);
  });

  it.each([
    'owner',
    'session',
    'client',
    'chat',
    'history reset',
    'append',
    'tail mutation',
  ] as const)(
    'does not publish into a successor after %s changes',
    async (mode) => {
      // 【補足】束縛を作った後に状況が変わったら（＝後継の状態 successor）、応答を追加しない:
      //   - owner: isCurrent() が false（呼び出し元がもう有効でない）
      //   - session / client / chat: セッション ID・クライアント・チャットが別物に入れ替わった
      //   - history reset: setHistory で履歴が丸ごと差し替えられた（revision が増える）
      //   - append: 次のターンが追加された
      //   - tail mutation: 末尾の functionCall の引数が書き換えられた
      // いずれも古い束縛で新しい会話を汚さないためのガード。
      const f = setup();
      const binding = createRestoreToolResponseBinding(
        f.config,
        'edit',
        f.args,
      )!;
      if (mode === 'session')
        vi.spyOn(f.config, 'getSessionId').mockReturnValue('successor-session');
      if (mode === 'client')
        vi.mocked(f.config.getLlmClient).mockReturnValue(
          new LlmClient(f.config),
        );
      if (mode === 'chat') f.getChat.mockReturnValue(new LlmChat(f.config));
      if (mode === 'history reset') {
        const revision = f.chat.getHistoryReplacementRevision();
        f.client.setHistory(f.client.getHistory());
        expect(f.chat.getHistoryReplacementRevision()).toBeGreaterThan(
          revision,
        );
      }
      if (mode === 'append')
        await f.client.addHistory({
          role: 'user',
          parts: [{ text: 'healthy next turn' }],
        });
      if (mode === 'tail mutation')
        f.chat.peekLastHistoryEntry()!.parts![0].functionCall!.args = {
          file_path: 'other',
        };
      const before = f.chat.getHistory();
      expect(
        await completeRestoreToolResponse(
          binding,
          { callId: 'new-execution', name: 'edit', args: f.args },
          response(),
          () => mode !== 'owner',
        ),
      ).toBe(false);
      expect(f.chat.getHistory()).toEqual(before);
      expect(f.sends).not.toHaveBeenCalled();
    },
  );

  it.each(['mismatch', 'ambiguous', 'paired'] as const)(
    'fails closed for an unresolved identity that is %s',
    (mode) => {
      // 【補足】束縛を作る時点で、応答先の呼び出しが一意に決まらない場合は例外を投げる（fail closed）:
      //   - mismatch: 末尾の呼び出しがツール名と一致しない
      //   - ambiguous: 同名の未応答呼び出しが 2 つある
      //   - paired: 既に応答済み（functionResponse と対になっている）
      const f = setup();
      if (mode === 'mismatch')
        f.tail.parts![0].functionCall!.name = 'read_file';
      if (mode === 'ambiguous')
        f.tail.parts!.push({
          functionCall: { id: 'second-edit', name: 'edit', args: f.args },
        });
      if (mode === 'paired')
        f.client.setHistory([
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'original-edit',
                  name: 'edit',
                  response: { output: 'OLD_SUCCESS' },
                },
              },
            ],
          },
          f.tail,
        ]);
      expect(() =>
        createRestoreToolResponseBinding(f.config, 'edit', f.args),
      ).toThrow(/pending|paired|ambiguous/);
    },
  );

  it('keeps legacy nonpending history unbound', () => {
    // 【補足】末尾に未応答のツール呼び出しが無い（旧形式の）履歴では、束縛を作らず undefined を返す。
    const f = setup([
      { role: 'user', parts: [{ text: 'no pending model tool' }] },
    ]);
    expect(
      createRestoreToolResponseBinding(f.config, 'edit', f.args),
    ).toBeUndefined();
    expect(f.sends).not.toHaveBeenCalled();
  });
  describe('checkpoint selection and durable async completion', () => {
    // 【補足】チェックポイントに保存された履歴を模したもの。ユーザー発話にだけプロンプト ID を付け、
    // モデルの未応答 functionCall にはプロンプト ID を付けない。
    // 【補足】チェックポイントから応答先の呼び出しを選ぶ selectRestoreCheckpointCall() と、
    // 記録サービス（ChatRecordingService）へディスク永続化してから履歴へ追加する「durable」な完了処理を検証する。
    function pendingCheckpoint(args: Record<string, unknown>) {
      const user: Content = {
        role: 'user',
        parts: [{ text: 'CHECKPOINT_USER' }],
      };
      markApiHistoryPrompt(user, 'real-user-prompt');
      const tail: Content = {
        role: 'model',
        parts: [{ functionCall: { id: 'original-edit', name: 'edit', args } }],
      };
      return { user, tail, history: [user, tail] };
    }

    it('selects the real user prompt fallback without a fabricated assistant stamp', () => {
      // 【補足】tail にプロンプト ID が無い場合は、直前のユーザー発話の ID（real-user-prompt）を代わりに使う。
      // アシスタント側に ID を捏造（fabricate）して付けないことも確認する。
      const f = setup();
      const saved = pendingCheckpoint(f.args);
      expect(getApiHistoryPromptId(saved.tail)).toBeUndefined();
      expect(selectRestoreCheckpointCall(saved.history, 'edit')).toEqual({
        callId: 'original-edit',
        name: 'edit',
        args: f.args,
        promptId: 'real-user-prompt',
      });
    });

    it('recovers the unique legacy logical call when a hook changed execution arguments', () => {
      // 【補足】フック（hook）が実行時の引数を書き換えても、候補が 1 つしかなければ元の論理的な呼び出しを特定できる。
      // 束縛の args は実行時の値ではなく元の呼び出しの値のまま。
      const f = setup();
      const saved = pendingCheckpoint(f.args);
      f.client.setHistory(saved.history);
      expect(
        createRestoreToolResponseBinding(f.config, 'edit', {
          ...f.args,
          new_string: 'DIFFERENT',
        }),
      ).toMatchObject({
        callId: 'original-edit',
        name: 'edit',
        args: f.args,
        promptId: 'real-user-prompt',
      });
    });

    it('requires a saved call ID when modified arguments cannot distinguish sibling edits', () => {
      const f = setup();
      const saved = pendingCheckpoint(f.args);
      saved.tail.parts!.push({
        functionCall: {
          id: 'sibling-edit',
          name: 'edit',
          args: { ...f.args, new_string: 'SIBLING' },
        },
      });
      f.client.setHistory(saved.history);
      // The authorized rewrite exactly matches the sibling's original args.
      // 日本語
      // 承認された書き換え後の引数が、兄弟（sibling）呼び出しの元の引数とちょうど一致している。
      // 【補足】この状態では引数から呼び出しを区別できないため例外になる。保存済みの呼び出し ID
      // （'original-edit'）を指定すれば選べるが、存在しない ID（'absent'）なら例外になる。
      const executionArgs = { ...f.args, new_string: 'SIBLING' };
      expect(() =>
        createRestoreToolResponseBinding(f.config, 'edit', executionArgs),
      ).toThrow(/one pending/);
      expect(
        selectRestoreCheckpointCall(saved.history, 'edit', 'original-edit')
          ?.args,
      ).toEqual(f.args);
      expect(() =>
        selectRestoreCheckpointCall(saved.history, 'edit', 'absent'),
      ).toThrow(/one pending/);
    });

    it('rejects a duplicated original pending identity in the actual saved API parts', () => {
      // 【補足】同じ呼び出し ID の functionCall が 2 つある壊れた履歴は選択できず例外にする。
      const f = setup();
      const saved = pendingCheckpoint(f.args);
      saved.tail.parts!.push({
        functionCall: { id: 'original-edit', name: 'edit', args: f.args },
      });
      expect(() =>
        selectRestoreCheckpointCall(saved.history, 'edit'),
      ).toThrow();
    });

    it('does not select an already-paired terminal API history as a pending checkpoint', () => {
      // 【補足】既に応答済み（paired）の呼び出しは「未応答のチェックポイント」として選ばない。
      const f = setup();
      const saved = pendingCheckpoint(f.args);
      const paired: Content[] = [
        ...saved.history,
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'original-edit',
                name: 'edit',
                response: { output: 'ALREADY_PAIRED' },
              },
            },
          ],
        },
      ];
      expect(selectRestoreCheckpointCall(paired, 'edit')).toBeUndefined();
    });

    // 【補足】永続化ありの束縛を作るセットアップ。記録サービスの restoreToolBranch（ディスク書き込み）を
    // モックし、getChatRecordingService をスパイ（lookup）して後から別インスタンスに差し替えられるようにする。
    // addHistory のスパイで、メモリ上の履歴への追加が起きたかを確認する。
    function durableSetup() {
      const f = setup();
      const restore = vi.fn().mockResolvedValue(true);
      const recorder = { restoreToolBranch: restore } as unknown as NonNullable<
        ReturnType<typeof f.config.getChatRecordingService>
      >;
      const lookup = vi
        .spyOn(f.config, 'getChatRecordingService')
        .mockReturnValue(recorder);
      const binding = createRestoreToolResponseBinding(
        f.config,
        'edit',
        f.args,
        {
          recorder,
          truncatedCount: 1,
        },
      );
      if (!binding) throw new Error('Missing durable binding');
      const addHistory = vi.spyOn(f.client, 'addHistory');
      const execution = { callId: 'new-execution', name: 'edit', args: f.args };
      const completion = {
        toolCallResult: {
          callId: 'new-execution',
          status: 'success' as const,
          resultDisplay: 'ACTUAL_NEW_DISPLAY',
        },
      };
      return {
        ...f,
        restore,
        recorder,
        lookup,
        binding,
        addHistory,
        execution,
        completion,
      };
    }

    it('publishes approved replay arguments against the unchanged logical anchor only for the bound execution', async () => {
      // 【補足】ユーザーが承認時に引数を変更した（modified_by_user）実行でも、束縛した実行 ID と一致すれば
      // 公開（publish）する。一方、別の実行 ID（foreign-execution）の完了は拒否する。
      // 記録には元の引数（args）と実際の実行内容（execution）の両方を渡し、履歴の元の functionCall の
      // 引数は書き換えない（論理的な基準点 anchor を維持する）。
      const f = durableSetup();
      f.binding.executionCallId = f.execution.callId;
      const actualExecution = {
        ...f.execution,
        args: {
          ...f.args,
          new_string: 'USER_APPROVED',
          modified_by_user: true,
        },
      };
      const foreignParts = response();
      foreignParts[0].functionResponse!.id = 'foreign-execution';
      expect(
        await completeRestoreToolResponse(
          f.binding,
          { ...actualExecution, callId: 'foreign-execution' },
          foreignParts,
          () => true,
          f.completion,
        ),
      ).toBe(false);
      expect(f.restore).not.toHaveBeenCalled();
      expect(
        await completeRestoreToolResponse(
          f.binding,
          actualExecution,
          response(),
          () => true,
          f.completion,
        ),
      ).toBe(true);
      expect(f.restore).toHaveBeenCalledWith(
        expect.objectContaining({
          args: f.args,
          execution: actualExecution,
          originalCallId: 'original-edit',
        }),
      );
      expect(
        f.client.getHistoryFunctionResponseIds().has('original-edit'),
      ).toBe(true);
      expect(f.tail.parts![0].functionCall!.args).toEqual(f.args);
    });

    it('admits only one completion before an awaited strict recorder write settles', async () => {
      // 【補足】記録サービスへの書き込み（restore）が完了するまで待たせた状態で 2 回目の完了を呼ぶと、
      // 2 回目は即座に false になる。1 回目は書き込み完了後に true となり、その後で初めて
      // メモリ上の履歴へ追加される（ディスク → メモリの順で、二重追加もしない）。
      // try/finally で release を必ず呼び、テスト失敗時に Promise が宙づりにならないようにしている。
      const f = durableSetup();
      let release!: (result: boolean) => void;
      f.restore.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            release = resolve;
          }),
      );
      const actual = response();
      const first = completeRestoreToolResponse(
        f.binding,
        f.execution,
        actual,
        () => true,
        f.completion,
      );
      const second = completeRestoreToolResponse(
        f.binding,
        f.execution,
        actual,
        () => true,
        f.completion,
      );
      try {
        expect(f.restore).toHaveBeenCalledTimes(1);
        expect(f.restore).toHaveBeenCalledWith(
          expect.objectContaining({
            execution: f.execution,
            responseParts: actual,
            toolCallResult: f.completion.toolCallResult,
            originalCallId: 'original-edit',
          }),
        );
        expect(f.addHistory).not.toHaveBeenCalled();
        expect(await second).toBe(false);
      } finally {
        release(true);
      }
      expect(await first).toBe(true);
      expect(f.addHistory).toHaveBeenCalledTimes(1);
      expect(
        f.client.getHistoryFunctionResponseIds().has('original-edit'),
      ).toBe(true);
      expect(
        f.client.getHistoryFunctionResponseIds().has('new-execution'),
      ).toBe(false);
      expect(f.sends).not.toHaveBeenCalled();
    });

    it('refuses a captured recorder replacement before completion enters strict recording', async () => {
      // 【補足】束縛時に捕まえた記録サービスと、現在の記録サービスが別物（差し替え済み）なら、
      // 書き込みに入る前に拒否する。
      const f = durableSetup();
      f.lookup.mockReturnValue({
        restoreToolBranch: vi.fn(),
      } as unknown as typeof f.recorder);
      expect(
        await completeRestoreToolResponse(
          f.binding,
          f.execution,
          response(),
          () => true,
          f.completion,
        ),
      ).toBe(false);
      expect(f.restore).not.toHaveBeenCalled();
      expect(f.addHistory).not.toHaveBeenCalled();
      expect(f.sends).not.toHaveBeenCalled();
    });

    it('does not append API response when recorder ownership changes across its async boundary', async () => {
      // 【補足】書き込みの await 中に記録サービスが差し替わった場合、書き込み完了後でも
      // メモリ上の履歴へは追加しない（非同期境界をまたいだ所有者変更の検出）。
      const f = durableSetup();
      let release!: (result: boolean) => void;
      f.restore.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            release = resolve;
          }),
      );
      const pending = completeRestoreToolResponse(
        f.binding,
        f.execution,
        response(),
        () => true,
        f.completion,
      );
      f.lookup.mockReturnValue({
        restoreToolBranch: vi.fn(),
      } as unknown as typeof f.recorder);
      release(true);
      expect(await pending).toBe(false);
      expect(f.addHistory).not.toHaveBeenCalled();
      expect(f.sends).not.toHaveBeenCalled();
    });

    it('propagates strict persistence failure without adding an in-memory response', async () => {
      // 【補足】ディスクへの書き込みが失敗したらその例外をそのまま呼び出し元へ伝え（rejects）、
      // メモリ上の履歴には応答を追加しない。ディスクとメモリの不整合を防ぐため。
      const f = durableSetup();
      const failure = new Error('ACTUAL_STRICT_WRITE_FAILED');
      f.restore.mockRejectedValue(failure);
      await expect(
        completeRestoreToolResponse(
          f.binding,
          f.execution,
          response(),
          () => true,
          f.completion,
        ),
      ).rejects.toBe(failure);
      expect(f.addHistory).not.toHaveBeenCalled();
      expect(
        f.client.getHistoryFunctionResponseIds().has('original-edit'),
      ).toBe(false);
      expect(f.sends).not.toHaveBeenCalled();
    });
  });
  it('records real file-history snapshots added and changed after binding creation, with complete backup dates and metadata', async () => {
    // 【補足】本物の FileHistoryService を使い、束縛を作った「後」に追加・変更されたファイル履歴の
    // スナップショットが、完了時点の最新状態で記録に渡されることを検証する。
    // 手順:
    //   1. 最初のスナップショットを作り、束縛時点の状態 atBinding を保存する。
    //   2. ファイルを書き換えて trackEdit → さらに書き換えて次のスナップショットを作る。
    //   3. バックアップファイルが version 1/2 として保存され、中身が正しいことを確認する。
    //   4. 完了処理で記録に渡された survivingFileHistorySnapshots が最新状態と一致し、
    //      Date 型が文字列化されていない、かつ元オブジェクトの参照ではなくコピーであることを確認する。
    const f = setup();
    const history = new FileHistoryService(
      f.config.getSessionId(),
      true,
      directory,
    );
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
      path.join(directory, 'owned-home'),
    );
    vi.spyOn(f.config, 'getFileHistoryService').mockReturnValue(history);
    const restore = vi.fn().mockResolvedValue(true);
    const recorder = { restoreToolBranch: restore } as unknown as NonNullable<
      ReturnType<typeof f.config.getChatRecordingService>
    >;
    vi.spyOn(f.config, 'getChatRecordingService').mockReturnValue(recorder);
    await history.makeSnapshot('real-initial-prompt');
    const atBinding = structuredClone(history.getSnapshots());
    const binding = createRestoreToolResponseBinding(f.config, 'edit', f.args, {
      recorder,
      truncatedCount: 1,
    });
    if (!binding) throw new Error('Missing binding');
    writeFileSync(f.args.file_path, 'REAL_BACKUP_A');
    await history.trackEdit(f.args.file_path);
    writeFileSync(f.args.file_path, 'REAL_BACKUP_B');
    await history.makeSnapshot('real-later-prompt');
    const latest = structuredClone(history.getSnapshots());
    expect(latest).toHaveLength(2);
    expect(atBinding).toHaveLength(1);
    expect(Object.keys(atBinding[0].trackedFileBackups)).toHaveLength(0);
    const key = path.relative(directory, f.args.file_path);
    const first = latest[0].trackedFileBackups[key];
    const second = latest[1].trackedFileBackups[key];
    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
    for (const snapshot of latest)
      expect(snapshot.timestamp).toBeInstanceOf(Date);
    for (const backup of [first, second]) {
      expect(backup.backupTime).toBeInstanceOf(Date);
      expect(typeof backup.backupFileName).toBe('string');
    }
    expect(first.backupFileName).not.toBe(second.backupFileName);
    const backupRoot = path.join(
      directory,
      'owned-home',
      'file-history',
      f.config.getSessionId(),
    );
    expect(
      readFileSync(path.join(backupRoot, first.backupFileName!), 'utf8'),
    ).toBe('REAL_BACKUP_A');
    expect(
      readFileSync(path.join(backupRoot, second.backupFileName!), 'utf8'),
    ).toBe('REAL_BACKUP_B');
    expect(
      await completeRestoreToolResponse(
        binding,
        { callId: 'new-execution', name: 'edit', args: f.args },
        response(),
        () => true,
        {
          toolCallResult: {
            callId: 'new-execution',
            status: 'success',
            resultDisplay: 'REAL_NEW_COMPLETION',
          },
        },
      ),
    ).toBe(true);
    expect(restore).toHaveBeenCalledTimes(1);
    const captured = restore.mock.calls[0][0].survivingFileHistorySnapshots;
    expect(captured).toEqual(latest);
    expect(captured).not.toEqual(atBinding);
    expect(captured).not.toBe(history.getSnapshots());
    expect(captured[0]).not.toBe(history.getSnapshots()[0]);
    expect(captured[0].timestamp).toBeInstanceOf(Date);
    expect(captured[1].trackedFileBackups[key]).toEqual(second);
    expect(captured[1].trackedFileBackups[key].backupTime).toBeInstanceOf(Date);
  });
});
