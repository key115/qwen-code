/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP セッション単位の Mods（ユーザーが追加する拡張。表示の書き換えや
// 表示翻訳などを行うプラグイン）連携を検証するテスト。対象は 2 つ:
//   1. AcpDisplayTranslationRows（./acp-display-translation-rows.ts）
//      — 表示翻訳モデルに送ってよい「行」（モデルの返答 AssistantMessage / 思考 Thinking）を
//        セッション自身の出力に限定する認可（authorize）ロジック。ファイル先頭の it 群。
//   2. AcpModSession / acpModRowSites（./acp-mod-session.ts）
//      — Mods の読み込み待ち（admit）、ACP クライアントからの行の問い合わせ（askRow）、
//        ログ通知、ターンへのモデルイベント転送。`describe('AcpModSession')` 内。
// AcpModSession は Session.ts から生成・利用される。実際の Mod 実行部分
// （packages/cli/src/services/mod-session.ts の ModSession）はモックに差し替えている。
// 【補足】「行（row）」とはクライアント（デスクトップ/Web Shell）が描画する 1 つの表示ブロックのこと。
// 認可は ModRowAuthorization（isCurrent() と signal）として返り、セッションのクリアや巻き戻しで
// 無効化（signal が abort）される。

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  StreamEventType,
  type StreamEvent,
} from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import type { GenerateContentResponse } from '@google/genai';
import type { LoadedSettings } from '../../config/settings.js';
import type { ModAcpHost, ModTurn } from '../../services/mod-session.js';
import { AcpDisplayTranslationRows } from './acp-display-translation-rows.js';
import {
  ACP_MODS_FAILED,
  AcpModSession,
  MOD_LOG_NOTIFICATION,
  acpModRowSites,
} from './acp-mod-session.js';

// 【補足】vi.mock() のファクトリーはファイル先頭へ巻き上げ（hoist）られるので、そこで参照する
// モック関数群も vi.hoisted() で先に作る。host には ModSession.create に渡されたホスト
// （ログ出力先・描画面 surface・描画サイト sites）を捕捉し、テストから中身を検証する。
const mocks = vi.hoisted(() => ({
  host: undefined as ModAcpHost | undefined,
  initialize: vi.fn<(signal: AbortSignal) => Promise<void>>(),
  flushLogs: vi.fn(),
  startTurn: vi.fn(),
  syncSession: vi.fn(),
  askRow: vi.fn(),
  close: vi.fn(),
}));

vi.mock('../../services/mod-session.js', () => ({
  ModSession: {
    create: (_config: unknown, _settings: unknown, host: ModAcpHost) => {
      mocks.host = host;
      return {
        initialize: mocks.initialize,
        flushLogs: mocks.flushLogs,
        startTurn: mocks.startTurn,
        syncSession: mocks.syncSession,
        canTranslateRow: () => false,
        askRow: mocks.askRow,
        close: mocks.close,
      };
    },
  },
}));

// 【補足】experimental.mods の ON/OFF だけを持つ最小の設定オブジェクトを作る。
const settings = (mods: boolean) =>
  ({ merged: { experimental: { mods } } }) as unknown as LoadedSettings;
const config = {} as Config;

// 【補足】受信途中（pending）の返答行は、ツール呼び出しのカードが「新しく」作られた時点で
// 確定（settle）して翻訳可能になる。同じツール呼び出し ID が再度届いても（既知 ID のため）確定しない。
// セッション ID が変わると既知 ID の記録もリセットされるので、同じ ID でも再び確定する。
// 【補足】recorder（会話記録サービス）が無い＝非記録セッションなので、永続化済みトランスクリプトからの
// 認可は無く、ライブで記憶した行だけが対象になる。
it('settles a row only when a preparing tool creates a card', async () => {
  let sessionId = 'session-1';
  const rows = new AcpDisplayTranslationRows({
    getSessionId: () => sessionId,
    getChatRecordingService: () => undefined,
  } as unknown as Config);
  const firstAttempt = {};
  rows.observe('Before the tool.', 'AssistantMessage', firstAttempt);
  rows.observeRootToolCall('read-report', true);
  const completed = await rows.authorize(
    'AssistantMessage',
    'Before the tool.',
  );
  expect(completed?.isCurrent()).toBe(true);

  const nextAttempt = {};
  rows.observe('During the next attempt.', 'AssistantMessage', nextAttempt);
  rows.observeRootToolCall('read-report', true);
  await expect(
    rows.authorize('AssistantMessage', 'During the next attempt.'),
  ).resolves.toBeUndefined();

  sessionId = 'session-2';
  rows.observe('A different session.', 'AssistantMessage', nextAttempt);
  rows.observeRootToolCall('read-report', true);
  const next = await rows.authorize('AssistantMessage', 'A different session.');
  expect(next?.isCurrent()).toBe(true);
});

// 【補足】非記録セッションでも、古いライブ行（40 件前の最初の返答）が上限（liveRowLimit = 50,000）内なら
// 翻訳対象のまま残ることを検証する。
it('keeps earlier live rows eligible in non-recorded sessions', async () => {
  const rows = new AcpDisplayTranslationRows({
    getSessionId: () => 'session',
    getChatRecordingService: () => undefined,
  } as unknown as Config);
  for (let index = 0; index < 40; index++) {
    rows.rememberCompleted('AssistantMessage', `Model reply ${index}.`);
  }
  const earliest = await rows.authorize('AssistantMessage', 'Model reply 0.');
  expect(earliest?.isCurrent()).toBe(true);
});

// 【補足】/clear などでセッション ID が変わったら、以前に発行した認可は isCurrent()=false・
// signal 中断済みになり、同じテキストでも再認可されない（別セッションの出力を翻訳に送らない）。
it('drops live translation rows when a session clears without a recorder', async () => {
  let sessionId = 'before-clear';
  const rows = new AcpDisplayTranslationRows({
    getSessionId: () => sessionId,
    getChatRecordingService: () => undefined,
  } as unknown as Config);
  const attempt = {};
  rows.observe('A completed model reply.', 'AssistantMessage', attempt);
  rows.settleAttempt(attempt, true);
  const isAuthorized = await rows.authorize(
    'AssistantMessage',
    'A completed model reply.',
  );
  expect(isAuthorized?.isCurrent()).toBe(true);

  sessionId = 'after-clear';
  expect(isAuthorized?.isCurrent()).toBe(false);
  expect(isAuthorized?.signal.aborted).toBe(true);
  await expect(
    rows.authorize('AssistantMessage', 'A completed model reply.'),
  ).resolves.toBeUndefined();
});

// 【補足】会話の巻き戻し（rewind）でチェックポイント以降の行を認可対象から外すことを検証する。
// 各行・ツール ID・チェックポイントには通し番号（sequence）が振られ、rewindLiveRows('second') は
// 'second' 以降の番号を持つもの（思考行・ツール ID）を削除し、古い世代（generation）の認可を中断する。
// 'second' より前に記憶された返答は残る。削除されたツール ID は新しい分岐で再び「新規」になり行を確定できる。
// 最後に 'first' まで戻すと、その後に記憶された返答も消える。
it('rewinds live row authorization to a checkpoint and aborts the old generation', async () => {
  const rows = new AcpDisplayTranslationRows({
    getSessionId: () => 'session',
    getChatRecordingService: () => undefined,
  } as unknown as Config);
  rows.recordLiveCheckpoint('first');
  rows.rememberCompleted('AssistantMessage', 'Retained reply.');
  rows.recordLiveCheckpoint('second');
  rows.rememberCompleted('AssistantMessage', 'Retained reply.');
  rows.rememberCompleted('Thinking', 'Removed thought.');
  rows.observeRootToolCall('reused-tool', true);
  const removed = await rows.authorize('Thinking', 'Removed thought.');
  expect(removed?.isCurrent()).toBe(true);

  rows.rewindLiveRows('second');
  expect(removed?.isCurrent()).toBe(false);
  expect(removed?.signal.aborted).toBe(true);
  await expect(
    rows.authorize('Thinking', 'Removed thought.'),
  ).resolves.toBeUndefined();
  const retained = await rows.authorize('AssistantMessage', 'Retained reply.');
  expect(retained?.signal.aborted).toBe(false);

  const newAttempt = {};
  rows.observe('New branch reply.', 'AssistantMessage', newAttempt);
  rows.observeRootToolCall('reused-tool', true);
  const replacement = await rows.authorize(
    'AssistantMessage',
    'New branch reply.',
  );
  expect(replacement?.isCurrent()).toBe(true);

  rows.rewindLiveRows('first');
  await expect(
    rows.authorize('AssistantMessage', 'Retained reply.'),
  ).resolves.toBeUndefined();
});

// 【補足】記録ありセッション（recorder あり）の検証。MAX_TOKENS（出力上限）からの回復では、表示行が
// 終わる前に返答の前半（'First half'）だけが永続化されることがある。その前半は受信中の行の接頭辞
// （prefix）なので、続き（' and remainder.'）が届いて行が確定するまで認可しない
// （トランスクリプトの読み込みもしない）。一方、無関係な過去の返答は永続化済みトランスクリプトから認可される。
it('keeps persisted prefixes untranslated until the full live continuation ends', async () => {
  const readActiveTranscriptChain = vi.fn().mockResolvedValue([
    {
      uuid: 'earlier',
      parentUuid: null,
      sessionId: 'session',
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'An earlier reply.' }] },
    },
    {
      uuid: 'prefix',
      parentUuid: 'earlier',
      sessionId: 'session',
      timestamp: '2026-01-01T00:00:01.000Z',
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'First half' }] },
    },
  ]);
  const recorder = {
    getBranchGeneration: () => 1,
    getBranchAbortSignal: () => new AbortController().signal,
    getTranscriptCursor: () => ({ recordId: 'prefix' }),
    readActiveTranscriptChain,
  };
  const rows = new AcpDisplayTranslationRows({
    getSessionId: () => 'session',
    getChatRecordingService: () => recorder,
  } as unknown as Config);
  const attempt = {};
  rows.observe('First half', 'AssistantMessage', attempt);
  await expect(
    rows.authorize('AssistantMessage', 'First half'),
  ).resolves.toBeUndefined();
  expect(readActiveTranscriptChain).not.toHaveBeenCalled();

  const earlier = await rows.authorize('AssistantMessage', 'An earlier reply.');
  expect(earlier?.isCurrent()).toBe(true);
  rows.observe(' and remainder.', 'AssistantMessage', attempt);
  await expect(
    rows.authorize('AssistantMessage', 'First half'),
  ).resolves.toBeUndefined();
  rows.settleAttempt(attempt, true);
  const completed = await rows.authorize(
    'AssistantMessage',
    'First half and remainder.',
  );
  expect(completed?.isCurrent()).toBe(true);
});

describe('AcpModSession', () => {
  afterEach(() => {
    vi.resetAllMocks();
    mocks.host = undefined;
  });

  // 【補足】Mods 有効の設定で ACP セッション ID 'acp-1' の AcpModSession を作るヘルパー。
  // 末尾の `!` は「undefined ではない」と型チェッカーに伝える非 null アサーション（実行時の検査は無い）。
  const create = () => {
    const client = { extNotification: vi.fn().mockResolvedValue(undefined) };
    const mods = AcpModSession.create(config, settings(true), 'acp-1', client)!;
    return { client, mods };
  };

  // 【補足】設定で Mods が無効なら AcpModSession は作られない（undefined、ModSession も生成されない）。
  it('is off unless the settings turn Mods on', () => {
    const client = { extNotification: vi.fn() };
    expect(
      AcpModSession.create(config, settings(false), 'acp-1', client),
    ).toBeUndefined();
    expect(mocks.host).toBeUndefined();
    // The display translation alone starts them.
    // 表示翻訳の設定（general.displayLanguage）だけでも Mods は起動する。
    mocks.initialize.mockResolvedValue();
    expect(
      AcpModSession.create(
        config,
        {
          merged: { general: { displayLanguage: 'en' } },
        } as unknown as LoadedSettings,
        'acp-1',
        client,
      ),
    ).toBeInstanceOf(AcpModSession);
  });

  // 【補足】Mod のログ行は MOD_LOG_NOTIFICATION（ACP 拡張通知）でクライアントへ送られる。
  // admit() で読み込み完了を待つと溜まったログが flush される。行を描画しないクライアントなので surface は null。
  it("sends each log line under the session's ACP id", async () => {
    mocks.initialize.mockResolvedValue();
    const { client, mods } = create();
    await mods.admit(new AbortController().signal);
    expect(mocks.flushLogs).toHaveBeenCalled();
    expect(mocks.host!.surface).toBeNull();
    // A Config id that /clear rotated still reaches the same ACP session.
    // /clear で Config 側のセッション ID が切り替わっても（第 3 引数 'rotated'）、通知は同じ ACP セッション
    // （'acp-1'）に届く。
    mocks.host!.log({ to: 'transcript', text: 'hi' }, 'zh-display', 'rotated');
    expect(client.extNotification).toHaveBeenCalledWith(MOD_LOG_NOTIFICATION, {
      sessionId: 'acp-1',
      plugin: 'zh-display',
      text: 'hi',
    });
  });

  // 【補足】acpModRowSites(): ACP クライアントの能力（capabilities._meta['qwen.modRows']）から、
  // クライアントが描画し Mod が書き換え可能な行サイトを取り出す。配列でなければ空、未知のサイト（'Pane'）は除外。
  // 行を描画するクライアントなら Mods の描画面（surface）は 'desktop' になる。
  it('draws on the desktop for a client that draws reply rows', () => {
    mocks.initialize.mockResolvedValue();
    expect(acpModRowSites(undefined)).toEqual([]);
    expect(acpModRowSites({ _meta: { 'qwen.modRows': 'yes' } })).toEqual([]);
    const sites = acpModRowSites({
      _meta: { 'qwen.modRows': ['Thinking', 'AssistantMessage', 'Pane'] },
    });
    // Rows this host answers, of those the client draws.
    // クライアントが描画する行のうち、このホストが応答できるもの（順序はホスト側の定義順）。
    expect(sites).toEqual(['AssistantMessage', 'Thinking']);
    expect(
      acpModRowSites({ _meta: { 'qwen.modRows': ['AssistantMessage'] } }),
    ).toEqual(['AssistantMessage']);
    const client = { extNotification: vi.fn() };
    AcpModSession.create(config, settings(true), 'acp-1', client, sites);
    expect(mocks.host!.surface).toBe('desktop');
    expect(mocks.host!.sites!()).toEqual(['AssistantMessage', 'Thinking']);
  });

  // 【補足】askRow(): クライアントからの行の問い合わせを検証する。
  //   1. Mods の読み込み（initialize）が終わるまで ModSession.askRow は呼ばれない（finishLoad で解決）
  //   2. 対象外のサイト（'Pane'）は 'unhooked'（どの Mod もフックしていない）を返す
  //   3. コンポーネント名や props の型・余分なキーが不正なら JSON-RPC の invalid params（-32602）で拒否
  // `let finishLoad!: ...` の `!` は「後で必ず代入される」ことを示す確定代入アサーション。
  it('asks the Mods for a row once they loaded, checking what the client sent', async () => {
    let finishLoad!: () => void;
    mocks.initialize.mockReturnValue(
      new Promise<void>((resolve) => (finishLoad = resolve)),
    );
    mocks.askRow.mockResolvedValue({
      status: 'answered',
      props: { text: '译', isFirstOfReply: true },
    });
    const { mods } = create();
    const props = { text: 'Hi', isFirstOfReply: true };
    const asked = mods.askRow('AssistantMessage', props);
    await Promise.resolve();
    expect(mocks.askRow).not.toHaveBeenCalled();
    finishLoad();
    await expect(asked).resolves.toEqual({
      status: 'answered',
      props: { text: '译', isFirstOfReply: true },
    });
    expect(mocks.askRow).toHaveBeenCalledWith(
      'AssistantMessage',
      props,
      expect.any(AbortSignal),
      undefined,
    );
    await expect(mods.askRow('Pane', {})).resolves.toEqual({
      status: 'unhooked',
    });
    await mods.askRow('Thinking', { text: 'Hm' });
    expect(mocks.askRow).toHaveBeenLastCalledWith(
      'Thinking',
      { text: 'Hm' },
      expect.any(AbortSignal),
      undefined,
    );
    for (const [component, bad] of [
      [7, props],
      ['AssistantMessage', null],
      ['AssistantMessage', { text: 'Hi' }],
      ['AssistantMessage', { text: 1, isFirstOfReply: true }],
      ['AssistantMessage', { ...props, extra: true }],
      ['Thinking', props],
      ['Thinking', { text: 1 }],
    ])
      await expect(mods.askRow(component, bad)).rejects.toMatchObject({
        code: -32602,
        data: { errorKind: 'invalid_mod_row' },
      });
    expect(mocks.askRow).toHaveBeenCalledTimes(2);
  });

  // 【補足】Mods の読み込みに失敗した後の行の問い合わせは 'unhooked' を返す（Mod に問い合わせない）。
  it('answers unhooked once the Mods failed to load', async () => {
    mocks.initialize.mockRejectedValue(new Error('Mod broken: bad hook'));
    const { mods } = create();
    await expect(
      mods.askRow('AssistantMessage', { text: 'Hi', isFirstOfReply: true }),
    ).resolves.toEqual({ status: 'unhooked' });
    expect(mocks.askRow).not.toHaveBeenCalled();
  });

  // 【補足】読み込みに失敗したら、以降のプロンプトは何度でも ACP_MODS_FAILED + 失敗理由のエラーで拒否される。
  it('refuses every prompt once the Mods failed to load', async () => {
    mocks.initialize.mockRejectedValue(new Error('Mod broken: bad hook'));
    const { mods } = create();
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(mods.admit(new AbortController().signal)).rejects.toThrow(
        `${ACP_MODS_FAILED} Error: Mod broken: bad hook`,
      );
    expect(mocks.flushLogs).toHaveBeenCalled();
  });

  // 【補足】読み込み待ちのプロンプトがキャンセル（abort）されても admit() は静かに終わり、共有の読み込み処理自体は
  // 止めない。次のプロンプトは同じ読み込み結果（成功/失敗）を受け取り、initialize は 1 回しか呼ばれない。
  it.each([false, true])(
    'cancels a waiting prompt without interrupting the load (failure=%s)',
    async (failure) => {
      let finishLoad!: () => void;
      mocks.initialize.mockReturnValue(
        new Promise<void>((resolve, reject) => {
          finishLoad = () => {
            if (failure) reject(new Error('Mod broken: bad hook'));
            else resolve();
          };
        }),
      );
      const { mods } = create();
      const first = new AbortController();
      const waiting = mods.admit(first.signal);
      first.abort();
      await expect(waiting).resolves.toBeUndefined();

      const next = mods.admit(new AbortController().signal);
      finishLoad();
      if (failure) await expect(next).rejects.toThrow(ACP_MODS_FAILED);
      else await expect(next).resolves.toBeUndefined();
      expect(mocks.initialize).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】旧来（legacy）ループの生ストリームイベント（StreamEvent）を、Mod のターンが受け取る
  // モデルイベント（LlmEventType）へ変換することを検証する（AcpModTurn.sawStream / finishStream）。
  //   - CHUNK: 思考（thought）でないテキストパーツだけを Content として渡す（'Thinking' は除外）
  //   - RETRY: Retry（継続なら isContinuation: true を付ける）
  //   - MODEL_FALLBACK: 応答のやり直しなので Retry 扱い
  //   - finishStream: 使用量（usageMetadata）付きの Finished
  it('reads a legacy stream as the model events a turn hears', async () => {
    mocks.initialize.mockResolvedValue();
    const turn = {
      id: 'turn-1',
      saw: vi.fn(),
      complete: vi.fn().mockResolvedValue(undefined),
    } satisfies ModTurn;
    mocks.startTurn.mockReturnValue(turn);
    const { mods } = create();
    const abort = () => true;
    const signal = new AbortController().signal;
    const running = mods.startTurn('Fix it', signal, abort, 'p-1')!;
    expect(mocks.startTurn).toHaveBeenCalledWith(
      'Fix it',
      signal,
      abort,
      'p-1',
    );
    const chunk = (parts: Array<{ text: string; thought?: boolean }>) =>
      ({
        type: StreamEventType.CHUNK,
        value: {
          candidates: [{ content: { parts } }],
        } as unknown as GenerateContentResponse,
      }) satisfies StreamEvent;
    running.sawStream(
      chunk([{ text: 'Thinking', thought: true }, { text: 'Hel' }]),
    );
    running.sawStream({ type: StreamEventType.RETRY, isContinuation: true });
    running.sawStream(chunk([{ text: 'lo' }]));
    running.sawStream({ type: StreamEventType.RETRY });
    running.sawStream({
      type: StreamEventType.MODEL_FALLBACK,
      info: {} as never,
    });
    const usage = { promptTokenCount: 3 };
    running.finishStream(usage);
    expect(turn.saw.mock.calls.map(([event]) => event)).toEqual([
      { type: LlmEventType.Content, value: 'Hel' },
      { type: LlmEventType.Retry, isContinuation: true },
      { type: LlmEventType.Content, value: 'lo' },
      { type: LlmEventType.Retry },
      { type: LlmEventType.Retry },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: usage },
      },
    ]);
  });

  // 【補足】ターン終了時の結果の決め方: 中断なら 'aborted'、fail() 済みなら 'error'、どちらでもなければ undefined
  // （正常終了）。中断は失敗より優先される。`as const` で各タプルをリテラル型として固定している。
  it.each([
    [false, false, undefined],
    [false, true, 'error'],
    [true, true, 'aborted'],
  ] as const)(
    'ends a turn aborted %s and failed %s as %s',
    async (aborted, failed, ending) => {
      const turn = {
        id: 'turn-1',
        saw: vi.fn(),
        complete: vi.fn().mockResolvedValue(undefined),
      };
      mocks.initialize.mockResolvedValue();
      mocks.startTurn.mockReturnValue(turn);
      const { mods } = create();
      const running = mods.startTurn(
        '',
        new AbortController().signal,
        () => false,
        'p-1',
      )!;
      if (failed) running.fail();
      await running.complete(aborted);
      expect(turn.complete).toHaveBeenCalledWith(ending);
    },
  );
});
