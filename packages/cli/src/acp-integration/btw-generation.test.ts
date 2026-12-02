/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: btw-generation.ts の executeBtwGeneration()（`/btw` コマンド＝
// 本筋の会話を止めずに「ちなみに」の横道質問へ答える機能を、ACP の生成イベント
// started / delta / reset として配信する関数）の単体テスト。
// 呼び出し元: packages/cli/src/acp-integration/acpAgent.ts（生成リクエストの処理）。
// LLM を実際に呼ぶ部分（BtwSession に渡す runner）だけをモックし、BtwSession 本体は本物を使うことで、
// 履歴の引き継ぎやリトライ時のリセットなど core 側の振る舞いも含めて検証している。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  BtwRunParams,
  BtwRunResult,
} from '@qwen-code/qwen-code-core/agents/btw-session.js';

// 【補足】runner は 1 回分の横道質問を LLM に投げる関数のモック。テストごとに
// onText（ストリーム断片）/ onRetry（再試行）を呼ぶ挙動や戻り値を差し替える。
const { runner } = vi.hoisted(() => ({
  runner: vi.fn<(params: BtwRunParams) => Promise<BtwRunResult | null>>(),
}));

// 【補足】getBtwSession だけを差し替え、Config ごとに runner を注入した本物の BtwSession を返す。
// WeakMap で Config をキーにキャッシュするのは本物の挙動（同じ設定なら同じセッション＝履歴共有）を
// 再現するため。WeakMap はキーのオブジェクトが不要になれば GC 対象になる Map。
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

import { executeBtwGeneration } from './btw-generation.js';

let config: Config;

// 【補足】毎テスト新しい Config オブジェクトを作るので、WeakMap 上の BtwSession（と履歴）も
// テスト間で共有されない。
beforeEach(() => {
  vi.clearAllMocks();
  config = {
    getModel: () => 'main',
    getSessionId: () => 'session',
  } as unknown as Config;
});

describe('executeBtwGeneration', () => {
  it('streams the side answer and returns usage', async () => {
    // 【補足】正常系: started → delta(seq 0, 1) の順でイベントが出て、質問文は trim され、
    // 戻り値に解決後のモデル名とトークン使用量（usage）が入ることを確認する。
    runner.mockImplementation(async (params) => {
      await params.onText('Hello');
      await params.onText(' world');
      return {
        text: 'Hello world',
        usage: { model: 'resolved', inputTokens: 3, outputTokens: 2 },
      };
    });
    const emit = vi.fn().mockResolvedValue(undefined);

    expect(
      await executeBtwGeneration(
        config,
        ' Why? ',
        new AbortController().signal,
        emit,
      ),
    ).toEqual({
      model: 'resolved',
      modelSource: 'main',
      inputTokens: 3,
      outputTokens: 2,
    });
    expect(runner).toHaveBeenCalledWith(
      expect.objectContaining({ config, question: 'Why?', history: [] }),
    );
    expect(emit.mock.calls.map(([event]) => event)).toEqual([
      { type: 'started', model: 'main', modelSource: 'main' },
      { type: 'delta', seq: 0, text: 'Hello' },
      { type: 'delta', seq: 1, text: ' world' },
    ]);
  });

  it('threads earlier answers into the next question', async () => {
    // 【補足】同じ Config で 2 回質問すると、2 回目の runner 呼び出しの history に
    // 1 回目の質問と回答が渡されること（横道会話の文脈が続くこと）を確認する。
    runner.mockResolvedValueOnce({ text: 'first answer' });
    runner.mockResolvedValueOnce({ text: 'second answer' });
    const emit = vi.fn().mockResolvedValue(undefined);
    const signal = new AbortController().signal;

    await executeBtwGeneration(config, 'first?', signal, emit);
    await executeBtwGeneration(config, 'second?', signal, emit);

    expect(runner.mock.calls[1][0].history).toEqual([
      { question: 'first?', response: 'first answer' },
    ]);
  });

  it('emits reset when a retry restarts the answer', async () => {
    // 【補足】再試行で回答を最初からやり直す（restart: true）と、クライアントに表示済みの
    // 部分テキストを消すための reset イベントが出ることを確認する。
    runner.mockImplementation(async (params) => {
      await params.onText('partial');
      await params.onRetry({ restart: true });
      await params.onText('final');
      return { text: 'final' };
    });
    const emit = vi.fn().mockResolvedValue(undefined);

    await executeBtwGeneration(
      config,
      'Why?',
      new AbortController().signal,
      emit,
    );

    expect(emit.mock.calls.map(([event]) => event.type)).toEqual([
      'started',
      'delta',
      'reset',
      'delta',
    ]);
  });

  it('emits the notice when a retried attempt only tries to call a tool', async () => {
    // 【補足】リセット後にテキストが出ず、モデルがツール呼び出しだけを試みた場合、
    // 「shell を呼ぼうとした」旨の通知を delta として送ることを確認する。seq は reset で巻き戻らないので 1。
    runner.mockImplementation(async (params) => {
      await params.onText('partial');
      await params.onRetry({ restart: true });
      return { text: null, toolCallName: 'shell' };
    });
    const emit = vi.fn().mockResolvedValue(undefined);

    await executeBtwGeneration(
      config,
      'Why?',
      new AbortController().signal,
      emit,
    );

    expect(emit).toHaveBeenLastCalledWith({
      type: 'delta',
      seq: 1,
      text: expect.stringContaining('tried to call shell'),
    });
  });

  it('emits the no-response notice when a restarted retry settles empty', async () => {
    // 【補足】リセット後に何も返らなかった場合は「No response received.」を送る。
    runner.mockImplementation(async (params) => {
      await params.onText('partial');
      await params.onRetry({ restart: true });
      return { text: null };
    });
    const emit = vi.fn().mockResolvedValue(undefined);

    await executeBtwGeneration(
      config,
      'Why?',
      new AbortController().signal,
      emit,
    );

    expect(emit).toHaveBeenLastCalledWith({
      type: 'delta',
      seq: 1,
      text: 'No response received.',
    });
  });

  it('emits the notice when the only streamed text is whitespace', async () => {
    // 【補足】空白だけのテキストは「表示内容なし」とみなし、ツール呼び出し通知を追加で送る。
    runner.mockImplementation(async (params) => {
      await params.onText(' ');
      return { text: ' ', toolCallName: 'shell' };
    });
    const emit = vi.fn().mockResolvedValue(undefined);

    await executeBtwGeneration(
      config,
      'Why?',
      new AbortController().signal,
      emit,
    );

    expect(emit).toHaveBeenLastCalledWith({
      type: 'delta',
      seq: 1,
      text: expect.stringContaining('tried to call shell'),
    });
  });

  it('streams the notice when the model only tried to call a tool', async () => {
    // 【補足】最初からテキスト無しでツール呼び出しだけだった場合、通知が seq 0 で送られる。
    runner.mockResolvedValue({ text: null, toolCallName: 'shell' });
    const emit = vi.fn().mockResolvedValue(undefined);

    await executeBtwGeneration(
      config,
      'Why?',
      new AbortController().signal,
      emit,
    );

    expect(emit).toHaveBeenLastCalledWith({
      type: 'delta',
      seq: 0,
      text: expect.stringContaining('tried to call shell'),
    });
  });

  it('streams the no-context notice when no conversation context exists', async () => {
    // 【補足】runner が null（参照できる会話文脈が無い）を返した場合、専用の通知を送り、
    // usage を含まない戻り値になることを確認する。
    runner.mockResolvedValue(null);
    const emit = vi.fn().mockResolvedValue(undefined);

    expect(
      await executeBtwGeneration(
        config,
        'Why?',
        new AbortController().signal,
        emit,
      ),
    ).toEqual({ model: 'main', modelSource: 'main' });
    expect(emit.mock.calls.map(([event]) => event)).toEqual([
      { type: 'started', model: 'main', modelSource: 'main' },
      {
        type: 'delta',
        seq: 0,
        text: 'No conversation context available for /btw',
      },
    ]);
  });

  it('rethrows a model failure', async () => {
    // 【補足】モデル呼び出しの失敗は握りつぶさず呼び出し元（acpAgent.ts）へ再スローする。
    runner.mockRejectedValue(new Error('boom'));

    await expect(
      executeBtwGeneration(
        config,
        'Why?',
        new AbortController().signal,
        vi.fn().mockResolvedValue(undefined),
      ),
    ).rejects.toThrow('boom');
  });

  it('does not publish text or succeed after cancellation', async () => {
    // 【補足】中断シグナル（AbortSignal）が発火した後は、遅れて届いたテキストを配信せず
    // （emit は started の 1 回のみ）、AbortError で reject することを確認する。
    const controller = new AbortController();
    runner.mockImplementation(async (params) => {
      controller.abort();
      await params.onText('late text');
      throw new Error('Should not reach completion');
    });
    const emit = vi.fn();

    await expect(
      executeBtwGeneration(config, 'Why?', controller.signal, emit),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(emit).toHaveBeenCalledTimes(1);
  });
});
