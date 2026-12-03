/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  BtwRunParams,
  BtwRunResult,
} from '@qwen-code/qwen-code-core/agents/btw-session.js';
import { btwCommand } from './btwCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { CommandKind } from './types.js';
import { MessageType, type HistoryItemBtw } from '../types.js';
// 【補足】このファイルの役割: `/btw <質問>` スラッシュコマンド（btwCommand.ts）のテスト。
// /btw はメイン会話を止めずに「ついでの質問」をモデルに投げる機能で、状態管理は
// packages/core/src/agents/btw-session.ts の BtwSession が担う。ここでは実際の LLM 呼び出し
// （runner）だけをモックに差し替え、BtwSession 本体は本物を使って、
// - 対話モード: 回答を専用表示エリア（setBtwItem）にストリーミング表示し、コマンド自体は待たずに返る
// - ACP モード: 回答を待ってメッセージとして返す
// という 2 つの動作と、入力検証・キャンセル・エラー表示・過去の質問の再表示を検証する。

// 【補足】i18n の翻訳関数 t() を、キーをそのまま返す（{{name}} だけ置換する）簡易版に差し替える。
// これにより期待値を英語の原文で書ける。
vi.mock('../../i18n/index.js', () => ({
  t: (key: string, params?: Record<string, string>) => {
    if (params) {
      return Object.entries(params).reduce(
        (str, [k, v]) => str.replace(`{{${k}}}`, v),
        key,
      );
    }
    return key;
  },
}));

// 【補足】runner は BtwSession が LLM に問い合わせるときに呼ぶ関数のモック。テストごとに
// 戻り値（Promise）を制御して、ストリーミング途中・成功・失敗・中断を再現する。
// recordBtwUse は「/btw を使った」ことをヒント表示機能（services/tips）に記録する関数のモック。
// vi.mock のファクトリ内から参照するので vi.hoisted() で先に作っておく。
const { runner, recordBtwUse } = vi.hoisted(() => ({
  runner: vi.fn<(params: BtwRunParams) => Promise<BtwRunResult | null>>(),
  recordBtwUse: vi.fn(),
}));

vi.mock('../../services/tips/index.js', () => ({ recordBtwUse }));

// 【補足】getBtwSession() だけを差し替え、モックの runner を注入した本物の BtwSession を返す。
// WeakMap で Config ごとに 1 つのセッションをキャッシュするのは本物と同じ振る舞い
// （同じ Config なら同じセッション＝質問履歴が共有される）を再現するため。
vi.mock(
  '@qwen-code/qwen-code-core/agents/btw-session.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/agents/btw-session.js')
      >();
    const sessions = new WeakMap<
      Config,
      InstanceType<typeof actual.BtwSession>
    >();
    return {
      ...actual,
      getBtwSession: (config: Config) => {
        let session = sessions.get(config);
        if (!session) {
          session = new actual.BtwSession(config, runner);
          sessions.set(config, session);
        }
        return session;
      },
    };
  },
);

// 【補足】外から resolve/reject できる Promise を作るヘルパー（いわゆる Deferred）。
// 「LLM の応答がまだ返ってこない」状態を作り、任意のタイミングで完了させるために使う。
// `let resolve!:` の `!` は「代入前に使わない」と TypeScript に伝える確定代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】setTimeout(0) を待つことで、保留中の Promise のコールバック（マイクロタスク）を消化させる。
// 対話モードの /btw は結果を待たずに返るため、後続の表示更新を待つのに使う。
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('btwCommand', () => {
  let mockContext: CommandContext;

  // 【補足】Config のモック。モデル名とセッション ID だけを持ち、必要に応じて上書きできる。
  const createConfig = (overrides: Record<string, unknown> = {}) => ({
    getModel: () => 'test-model',
    getSessionId: () => 'test-session-id',
    ...overrides,
  });

  // 【補足】setBtwItem（/btw 表示エリアの更新関数）に最後に渡された値の btw 部分を取り出すヘルパー。
  // `.mock.calls.at(-1)?.[0]` は「最後の呼び出しの第 1 引数」。
  const lastBtw = () =>
    (
      vi.mocked(mockContext.ui.setBtwItem).mock.calls.at(-1)?.[0] as
        | HistoryItemBtw
        | null
        | undefined
    )?.btw;

  beforeEach(() => {
    vi.clearAllMocks();
    mockContext = createMockCommandContext({
      services: { config: createConfig() },
    });
  });

  // 【補足】コマンド名と種別の確認。
  it('should have correct metadata', () => {
    expect(btwCommand.name).toBe('btw');
    expect(btwCommand.kind).toBe(CommandKind.BUILT_IN);
  });

  // 【補足】質問が空で、再表示できる過去の回答もない場合は使い方のエラーを返す。
  it('should return usage when no question is provided and nothing to reopen', async () => {
    expect(await btwCommand.action!(mockContext, '  ')).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Please provide a question. Usage: /btw <your question>',
    });
  });

  // 【補足】質問が最大長（4096 文字）を超えるとエラーになる。
  it('should return error when question exceeds BTW_MAX_INPUT_LENGTH', async () => {
    expect(
      await btwCommand.action!(mockContext, 'x'.repeat(4097)),
    ).toMatchObject({
      messageType: 'error',
      content: 'Question too long (max 4096 chars)',
    });
  });

  // 【補足】設定（Config）が未ロードならエラーを返す。
  it('should return error when config is not loaded', async () => {
    mockContext = createMockCommandContext({ services: { config: null } });
    expect(await btwCommand.action!(mockContext, 'hi')).toMatchObject({
      messageType: 'error',
      content: 'Config not loaded.',
    });
  });

  // 【補足】対話モード（既定）の検証。回答は専用の btw 表示エリアに出る。
  describe('interactive mode', () => {
    // 【補足】コマンドは undefined を返してすぐ戻り（メイン会話をブロックしない）、
    // 1. まず「回答待ち（isPending: true）」の状態が表示され、中断用の AbortController が登録される
    // 2. runner の onText コールバックで届いた文字列が途中経過として表示される
    // 3. runner が完了すると isPending: false の最終状態になる
    // という流れを確認する。
    it('streams into the btw area and shows the answer without blocking', async () => {
      const result = deferred<BtwRunResult>();
      let params: BtwRunParams | undefined;
      runner.mockImplementation((p) => {
        params = p;
        return result.promise;
      });

      expect(await btwCommand.action!(mockContext, 'why?')).toBeUndefined();
      expect(lastBtw()).toMatchObject({
        question: 'why?',
        answer: '',
        isPending: true,
      });
      expect(mockContext.ui.btwAbortControllerRef.current).toBeInstanceOf(
        AbortController,
      );
      expect(recordBtwUse).toHaveBeenCalledTimes(1);

      await params!.onText('because');
      expect(lastBtw()).toMatchObject({ answer: 'because', isPending: true });

      result.resolve({ text: 'because' });
      await flush();
      expect(
        vi.mocked(mockContext.ui.setBtwItem).mock.calls.at(-1)?.[0],
      ).toEqual({
        type: MessageType.BTW,
        btw: {
          question: 'why?',
          answer: 'because',
          isPending: false,
          historyCount: 0,
        },
      });
    });

    // 【補足】前の質問の回答中に新しい質問をしても、前の質問はキャンセルされずに完了し、
    // 履歴（historyCount: 1）に残ることを確認する。
    it('keeps an earlier question running when a new one starts', async () => {
      const results: Array<ReturnType<typeof deferred<BtwRunResult>>> = [];
      runner.mockImplementation(() => {
        const result = deferred<BtwRunResult>();
        results.push(result);
        return result.promise;
      });

      await btwCommand.action!(mockContext, 'first?');
      await btwCommand.action!(mockContext, 'second?');
      results[0].resolve({ text: 'first answer' });
      results[1].resolve({ text: 'second answer' });
      await flush();

      expect(lastBtw()).toMatchObject({
        question: 'second?',
        answer: 'second answer',
        historyCount: 1,
      });
    });

    // 【補足】2 回目の質問には 1 回目の質疑が履歴として渡される（会話の流れを踏まえて回答できる）。
    // また、引数なしの `/btw` で最後の回答を再表示できることを確認する。
    it('threads earlier answers and reopens the last one with a bare /btw', async () => {
      runner.mockResolvedValueOnce({ text: 'one' });
      runner.mockResolvedValueOnce({ text: 'two' });

      await btwCommand.action!(mockContext, 'first?');
      await flush();
      await btwCommand.action!(mockContext, 'second?');
      await flush();
      expect(runner.mock.calls[1][0].history).toEqual([
        { question: 'first?', response: 'one' },
      ]);

      vi.mocked(mockContext.ui.setBtwItem).mockClear();
      expect(await btwCommand.action!(mockContext, '')).toBeUndefined();
      expect(lastBtw()).toMatchObject({
        question: 'second?',
        answer: 'two',
        isPending: false,
      });
    });

    // 【補足】表示中のリクエストを AbortController 経由で中断できることを確認する。
    // runner のモックは abort シグナルを受けたら AbortError で reject する（本物の LLM 呼び出しと同じ挙動）。
    it('cancels the shown request through cancelBtw', async () => {
      runner.mockImplementation(
        (params) =>
          new Promise((_, reject) =>
            params.signal.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            ),
          ),
      );

      await btwCommand.action!(mockContext, 'why?');
      mockContext.ui.btwAbortControllerRef.current!.abort();
      await flush();

      expect(runner.mock.calls[0][0].signal.aborted).toBe(true);
      // Nothing to reopen: the cancelled question never became history.
      // 再表示するものはない: キャンセルされた質問は履歴にならない。
      expect(await btwCommand.action!(mockContext, '')).toMatchObject({
        messageType: 'error',
      });
    });

    // 【補足】API エラーは btw 表示エリアにエラーとして表示し、履歴には記録しないこと。
    it('shows a failure in the btw area without recording it', async () => {
      runner.mockRejectedValue(new Error('rate limited'));

      await btwCommand.action!(mockContext, 'why?');
      await flush();

      expect(lastBtw()).toMatchObject({
        answer: '(API error: rate limited)',
        isError: true,
        isPending: false,
      });
    });
  });

  // 【補足】ACP モード（IDE 連携など、非対話のクライアント）の検証。表示エリアがないので、
  // 回答を待って message アクションとして返す。
  describe('acp mode', () => {
    beforeEach(() => {
      mockContext = createMockCommandContext({
        services: { config: createConfig() },
        executionMode: 'acp',
      });
    });

    // 【補足】回答はメッセージとして返り、表示エリアやヒント記録は使わないこと。
    it('returns the answer as a message', async () => {
      runner.mockResolvedValue({ text: 'answer' });
      expect(await btwCommand.action!(mockContext, 'why?')).toEqual({
        type: 'message',
        messageType: 'info',
        content: 'answer',
      });
      expect(mockContext.ui.setBtwItem).not.toHaveBeenCalled();
      expect(recordBtwUse).not.toHaveBeenCalled();
    });

    // 【補足】モデルがテキストを返さなかった場合は「応答なし」の代替メッセージになる。
    it('returns the no-response fallback when the model returns no text', async () => {
      runner.mockResolvedValue({ text: null });
      expect(await btwCommand.action!(mockContext, 'why?')).toEqual({
        type: 'message',
        messageType: 'info',
        content: 'No response received.',
      });
    });

    // 【補足】失敗時はエラーメッセージを返す。
    it('returns an error message on failure', async () => {
      runner.mockRejectedValue(new Error('boom'));
      expect(await btwCommand.action!(mockContext, 'why?')).toEqual({
        type: 'message',
        messageType: 'error',
        content: 'Failed to answer btw question: boom',
      });
    });

    // 【補足】runner が null を返す＝参照できる会話の文脈がない場合はエラーになる。
    it('returns an error when no conversation context exists', async () => {
      runner.mockResolvedValue(null);
      expect(await btwCommand.action!(mockContext, 'why?')).toMatchObject({
        messageType: 'error',
        content:
          'Failed to answer btw question: No conversation context available for /btw',
      });
    });

    // 【補足】ACP モードでは引数なしの /btw による再表示はできない（エラーになる）。
    it('does not reopen with a bare /btw', async () => {
      runner.mockResolvedValue({ text: 'answer' });
      await btwCommand.action!(mockContext, 'why?');
      expect(await btwCommand.action!(mockContext, '')).toMatchObject({
        messageType: 'error',
      });
    });
  });
});
