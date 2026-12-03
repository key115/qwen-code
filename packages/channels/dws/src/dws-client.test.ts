/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DwsClient（dws-client.ts）の単体テスト。DwsClient は DingTalk Workspace の
// 公式 CLI `dws` を子プロセスで実行し、その JSON 出力を解析してチャット送受信・履歴取得・文書・ToDo 操作を行う。
// テストでは実プロセスを起動せず、コンストラクタの第 2 引数（DwsCommandRunner: 単発コマンド実行関数）と
// 第 3 引数（DwsEventProcessStarter: イベント購読プロセスの起動関数）にモックを注入して、
// 1. 「どんな引数で dws を呼ぶか」（コマンドライン組み立て。シェルを介さず引数配列で渡すこと）
// 2. 「dws の多様な JSON 形式を共通形式（DwsImMessage 等）にどう正規化するか」
// 3. 「失敗時に送信済みか不明か（再試行してよいか）をどう分類するか」
// を検証している。本番の主な利用者は dws-channel.ts の DwsChannel。
import { describe, expect, it, vi } from 'vitest';
import {
  classifyDwsCommandFailure,
  DwsClient,
  DwsCommandError,
  parseDwsImEvent,
  type DwsCommandRunner,
  type DwsImDispatch,
  type DwsImMessage,
  type DwsImSource,
} from './dws-client.js';
import type {
  DwsEventProcessStarter,
  DwsEventSubscription,
} from './dws-event-stream.js';

// 【補足】モックの stdout として返す JSON 文字列を作る短縮ヘルパー。
function json(value: unknown): string {
  return JSON.stringify(value);
}

// 【補足】ダミーの購読ハンドル。closed は永遠に解決しない Promise で、「購読が継続中」の状態を表す。
function subscription(): DwsEventSubscription {
  return { stop: vi.fn(), closed: new Promise(() => undefined) };
}

describe('DwsClient', () => {
  // 【補足】dws の出力が 2 万段の入れ子 JSON でも、再帰でキーを探してスタックオーバーフローを起こさないことを検証する。
  // DwsClient は版ごとに揺れる JSON から入れ子を総当たりでキーを探すため、深い入れ子への耐性が必要。
  // vi.fn<DwsCommandRunner>() のジェネリクス指定でモック関数に正しい型を付けている。
  it('handles deeply nested command responses without overflowing the stack', async () => {
    const depth = 20_000;
    const runner = vi.fn<DwsCommandRunner>().mockResolvedValue({
      stdout: `${'{"nested":'.repeat(depth)}{"version":"1.0.57"}${'}'.repeat(depth)}`,
      stderr: '',
    });

    await expect(
      new DwsClient({ executable: '/opt/dws' }, runner).assertCompatible(),
    ).resolves.toBeUndefined();
  });

  // 【補足】assertCompatible() が dws のバージョンを確認し、最低バージョン 1.0.57 未満
  // （全メッセージ購読イベントが無い古い版）を拒否することを検証する。'v1.0.52.1' のような接頭辞付きも比較できる。
  it('requires a DWS release with all-message event streams', async () => {
    const compatibleRunner = vi.fn<DwsCommandRunner>().mockResolvedValue({
      stdout: json({ version: '1.0.57' }),
      stderr: '',
    });
    await expect(
      new DwsClient({ executable: 'dws' }, compatibleRunner).assertCompatible(),
    ).resolves.toBeUndefined();

    const oldRunner = vi.fn<DwsCommandRunner>().mockResolvedValue({
      stdout: json({ version: 'v1.0.52.1' }),
      stderr: '',
    });
    await expect(
      new DwsClient({ executable: 'dws' }, oldRunner).assertCompatible(),
    ).rejects.toThrow('1.0.57 or newer');
  });

  // 【補足】ログイン状態の確認（assertAuthenticated）の基本フロー。
  // 1. `dws profile list` で指定プロファイル（corp:user）の存在を確認する（isCurrent=false でも明示指定なら可）。
  // 2. `dws --profile corp:user auth status` でログイン済みかを確認する。
  // auth status に openDingTalkId が含まれていれば、それをボット自身の送信者 ID（selfSenderIds）として返す
  // （DwsChannel が自分自身の発言に反応しないために使う）。
  it('checks the selected profile without depending on account user metadata', async () => {
    const runner = vi
      .fn<DwsCommandRunner>()
      .mockResolvedValueOnce({
        stdout: json({
          profiles: [{ profile: 'corp:user', isCurrent: false }],
        }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: json({
          authenticated: true,
          userId: 'user-1',
          openDingTalkId: 'open-user-1',
        }),
        stderr: '',
      });
    const client = new DwsClient(
      { executable: '/opt/dws', profile: 'corp:user' },
      runner,
    );

    await expect(client.assertAuthenticated()).resolves.toEqual({
      profile: 'corp:user',
      selfSenderIds: ['open-user-1'],
    });
    expect(runner).toHaveBeenNthCalledWith(1, '/opt/dws', [
      'profile',
      'list',
      '--format',
      'json',
    ]);
    expect(runner).toHaveBeenNthCalledWith(2, '/opt/dws', [
      '--profile',
      'corp:user',
      'auth',
      'status',
      '--format',
      'json',
    ]);
  });

  // 【補足】auth status に openDingTalkId が無く userId（AI574）と名前だけある場合は、
  // `dws contact user search --query <名前>` で連絡先を検索し、userId が完全一致するエントリの
  // openDingTalkId を採用することを検証する（同名の別人を誤って自分扱いしないため完全一致で選ぶ）。
  it('resolves the current openDingTalkId from an exact contact match', async () => {
    const runner = vi
      .fn<DwsCommandRunner>()
      .mockResolvedValueOnce({
        stdout: json({ profiles: [{ profile: 'corp:bot', isCurrent: true }] }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: json({
          authenticated: true,
          user_id: 'AI574',
          user_name: 'QwenBot',
        }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: json({
          result: [
            {
              userId: 'someone-else',
              openDingTalkId: 'open-someone-else',
            },
            { userId: 'AI574', openDingTalkId: 'open-qwen-bot' },
          ],
        }),
        stderr: '',
      });
    const client = new DwsClient(
      { executable: '/opt/dws', profile: 'corp:bot' },
      runner,
    );

    await expect(client.assertAuthenticated()).resolves.toEqual({
      profile: 'corp:bot',
      selfSenderIds: ['open-qwen-bot'],
    });
    expect(runner).toHaveBeenNthCalledWith(3, '/opt/dws', [
      '--profile',
      'corp:bot',
      'contact',
      'user',
      'search',
      '--query',
      'QwenBot',
      '--format',
      'json',
    ]);
  });

  // 【補足】連絡先検索が失敗しても認証自体は成功扱いにし、selfSenderIds を省略して返すことを検証する
  // （自分の ID 解決は補助情報なので、それが取れないだけでチャンネルを起動不能にしない）。
  it('returns no self sender identity when contact lookup fails', async () => {
    const runner = vi
      .fn<DwsCommandRunner>()
      .mockResolvedValueOnce({
        stdout: json({ profiles: [{ profile: 'corp:bot', isCurrent: true }] }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: json({
          authenticated: true,
          user_id: 'AI574',
          user_name: 'QwenBot',
        }),
        stderr: '',
      })
      .mockRejectedValueOnce(new Error('contact unavailable'));
    const client = new DwsClient(
      { executable: '/opt/dws', profile: 'corp:bot' },
      runner,
    );

    await expect(client.assertAuthenticated()).resolves.toEqual({
      profile: 'corp:bot',
    });
  });

  // 【補足】同じ userId に異なる openDingTalkId が複数見つかった場合は、どちらが正しいか判断できないので採用しない。
  it('does not select conflicting openDingTalkIds for the current user', async () => {
    const runner = vi
      .fn<DwsCommandRunner>()
      .mockResolvedValueOnce({
        stdout: json({ profiles: [{ profile: 'corp:bot', isCurrent: true }] }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: json({
          authenticated: true,
          user_id: 'AI574',
          user_name: 'QwenBot',
        }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: json({
          result: [
            { userId: 'AI574', openDingTalkId: 'open-one' },
            { userId: 'AI574', openDingTalkId: 'open-two' },
          ],
        }),
        stderr: '',
      });
    const client = new DwsClient(
      { executable: '/opt/dws', profile: 'corp:bot' },
      runner,
    );

    await expect(client.assertAuthenticated()).resolves.toEqual({
      profile: 'corp:bot',
    });
  });

  // 【補足】連絡先検索中に中断シグナル（AbortSignal）が発火した場合は、上の「失敗しても成功扱い」とは異なり
  // 中断エラー（'aborted'）として呼び出し元に伝えることを検証する。シャットダウン時に処理を確実に止めるため。
  it('propagates cancellation during contact identity lookup', async () => {
    const abortController = new AbortController();
    const runner = vi
      .fn<DwsCommandRunner>()
      .mockResolvedValueOnce({
        stdout: json({ profiles: [{ profile: 'corp:bot', isCurrent: true }] }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: json({
          authenticated: true,
          user_id: 'AI574',
          user_name: 'QwenBot',
        }),
        stderr: '',
      })
      .mockImplementationOnce(async () => {
        abortController.abort();
        throw new Error('contact lookup cancelled');
      });
    const client = new DwsClient(
      { executable: '/opt/dws', profile: 'corp:bot' },
      runner,
    );

    await expect(
      client.assertAuthenticated(abortController.signal),
    ).rejects.toThrow('aborted');
  });

  // 【補足】auth status が authenticated=false ならエラー（DWS is not authenticated）にする。
  it('rejects an unauthenticated DWS profile', async () => {
    const runner = vi
      .fn<DwsCommandRunner>()
      .mockResolvedValueOnce({
        stdout: json({ profiles: [{ profile: 'corp:user' }] }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: json({ authenticated: false }),
        stderr: '',
      });
    const client = new DwsClient(
      { executable: 'dws', profile: 'corp:user' },
      runner,
    );

    await expect(client.assertAuthenticated()).rejects.toThrow(
      'DWS is not authenticated',
    );
  });

  // 【補足】profile list のエントリに profile 名が無く corpId（組織 ID）しかない場合は corpId をプロファイル名として使う。
  // auth status の user_id はあるが名前が無いので連絡先検索は行わず、dws の呼び出しは 2 回で終わる。
  // 返り値に userId などのアカウント情報を含めない（不要な個人情報を外へ出さない）ことも確認している。
  it('uses corpId as a profile without exposing account user metadata', async () => {
    const runner = vi
      .fn<DwsCommandRunner>()
      .mockResolvedValueOnce({
        stdout: json({
          profiles: [{ corpId: 'corp', userId: 'user-1', isCurrent: true }],
        }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: json({ authenticated: true, user_id: 'user-1' }),
        stderr: '',
      });
    const client = new DwsClient({ executable: 'dws' }, runner);

    await expect(client.assertAuthenticated()).resolves.toEqual({
      profile: 'corp',
    });
    expect(runner).toHaveBeenCalledTimes(2);
  });

  // 【補足】user ID 情報が全く無ければ連絡先検索は呼ばない（呼び出し 2 回のみ）。
  it('does not query self identity when profile metadata omits user IDs', async () => {
    const runner = vi
      .fn<DwsCommandRunner>()
      .mockResolvedValueOnce({
        stdout: json({
          profiles: [{ corpId: 'corp', isCurrent: true }],
        }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: json({ authenticated: true }),
        stderr: '',
      });
    const client = new DwsClient({ executable: 'dws' }, runner);

    await expect(client.assertAuthenticated()).resolves.toEqual({
      profile: 'corp',
    });
    expect(runner).toHaveBeenCalledTimes(2);
  });

  // 【補足】自分の ID 情報が無くても、ログイン済みであればプロファイルとして使えることを確認する。
  it('keeps an authenticated profile usable without self metadata', async () => {
    const runner = vi
      .fn<DwsCommandRunner>()
      .mockResolvedValueOnce({
        stdout: json({ profiles: [{ profile: 'corp', isCurrent: true }] }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: json({ authenticated: true }),
        stderr: '',
      });
    const client = new DwsClient({ executable: 'dws' }, runner);

    await expect(client.assertAuthenticated()).resolves.toEqual({
      profile: 'corp',
    });
    expect(runner).toHaveBeenCalledTimes(2);
  });

  // 【補足】プロファイル指定の曖昧さを拒否することを検証する。
  // - カンマ区切りで複数指定 → コンストラクタ時点で例外。
  // - 'corp' のような部分一致しかしない指定 → profile list のエントリと完全一致しないため assertAuthenticated で例外。
  // 別アカウントで誤って発言してしまう事故を防ぐため、プロファイルはちょうど 1 つに一致する必要がある。
  it('rejects ambiguous or multi-profile selectors', async () => {
    expect(
      () =>
        new DwsClient({
          executable: 'dws',
          profile: 'corp:user-1,corp:user-2',
        }),
    ).toThrow('exactly one login profile');

    const runner = vi.fn<DwsCommandRunner>().mockResolvedValue({
      stdout: json({
        profiles: [{ profile: 'corp:user-1', isCurrent: true }],
      }),
      stderr: '',
    });
    const client = new DwsClient(
      { executable: 'dws', profile: 'corp' },
      runner,
    );

    await expect(client.assertAuthenticated()).rejects.toThrow(
      'exactly match one entry',
    );
  });

  // 【補足】@メンション購読の基本動作。
  // 1. subscribeToIm({kind:'at'}) が `dws --profile corp:user event consume user_im_message_receive_at --format compact`
  //    でイベント購読プロセスを起動することを確認する。
  // 2. モックの起動関数から行ハンドラー（onLine）を取り出し、スネークケースの compact 形式イベント JSON を流し込む。
  // 3. onMessage に共通形式 DwsImMessage（キャメルケース、sender_open_dingtalk_id → senderId 等）で渡ることを確認する。
  it('subscribes to @ messages and normalizes compact events', async () => {
    let onLine!: (line: string) => void | Promise<void>;
    const eventStarter = vi.fn<DwsEventProcessStarter>(
      async (_executable, _args, lineHandler) => {
        onLine = lineHandler;
        return subscription();
      },
    );
    const client = new DwsClient(
      { executable: '/opt/dws', profile: 'corp:user' },
      vi.fn(),
      eventStarter,
    );
    const onMessage = vi.fn();

    await client.subscribeToIm({ kind: 'at' }, onMessage, vi.fn());
    await onLine(
      json({
        type: 'user_im_message_receive_at',
        event_id: 'event-1',
        message_id: 'message-1',
        conversation_id: 'cid-1',
        content: 'check this',
        sender_open_dingtalk_id: 'open-alice',
        sender: 'Alice',
        event_time: 1_725_000_000_000,
      }),
    );

    expect(eventStarter).toHaveBeenCalledWith(
      '/opt/dws',
      [
        '--profile',
        'corp:user',
        'event',
        'consume',
        'user_im_message_receive_at',
        '--format',
        'compact',
      ],
      expect.any(Function),
      expect.any(Function),
    );
    expect(onMessage).toHaveBeenCalledWith({
      type: 'user_im_message_receive_at',
      eventId: 'event-1',
      messageId: 'message-1',
      conversationId: 'cid-1',
      content: 'check this',
      senderId: 'open-alice',
      senderName: 'Alice',
      eventTime: 1_725_000_000_000,
    });
  });

  // 【補足】@ / 特定グループ / 全グループの各購読で、onLine（イベント行の読み取り）が
  // メッセージ処理の完了（completed）を待たずに返ることを検証する。
  // onMessage は { admitted, completed } を返し、admitted（受付）は即解決・completed（エージェント処理）は保留にしておく。
  // setImmediate 1 回分待った時点で onLine の Promise が解決済みなら、処理中でも次のイベントを読めることになる。
  // これが無いと 1 件の長いエージェント処理中に他のメッセージを一切受信できなくなる。
  // `$label` はテストタイトルにオブジェクトのプロパティ値を埋め込む it.each の書式。
  it.each<{
    label: string;
    source: DwsImSource;
    type: DwsImMessage['type'];
  }>([
    {
      label: '@',
      source: { kind: 'at' },
      type: 'user_im_message_receive_at',
    },
    {
      label: 'explicit group',
      source: { kind: 'group', conversationId: 'conversation-a' },
      type: 'user_im_message_receive_group',
    },
    {
      label: 'all-group',
      source: { kind: 'group-all' },
      type: 'user_im_message_receive_group_all',
    },
  ])(
    'does not make the $label event reader wait for message processing',
    async ({ source, type }) => {
      let onLine!: (line: string) => void | Promise<void>;
      const eventStarter = vi.fn<DwsEventProcessStarter>(
        async (_executable, _args, lineHandler) => {
          onLine = lineHandler;
          return subscription();
        },
      );
      const client = new DwsClient(
        { executable: '/opt/dws' },
        vi.fn(),
        eventStarter,
      );
      let releaseTurn!: () => void;
      const turn = new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
      const onMessage = vi.fn(
        (): DwsImDispatch => ({
          admitted: Promise.resolve(),
          completed: turn,
        }),
      );

      await client.subscribeToIm(source, onMessage, vi.fn());
      let lineSettled = false;
      const delivery = Promise.resolve(
        onLine(
          json({
            type,
            event_id: 'event-a',
            message_id: 'message-a',
            conversation_id: 'conversation-a',
            content: '@QwenBot first request',
            sender_open_dingtalk_id: 'user-a',
            sender: 'User A',
          }),
        ),
      ).then(() => {
        lineSettled = true;
      });

      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(lineSettled).toBe(true);
      } finally {
        releaseTurn();
        await delivery;
      }
    },
  );

  // 【補足】個人チャット購読は特定ユーザーで絞らず、`user_im_message_receive_o2o_all`（全個人メッセージ）を購読する。
  // profile 未指定なら `--profile` 引数を付けない。event_time が無いイベントでは eventTime を省略する。
  it('subscribes to all ordinary direct messages without a user filter', async () => {
    let onLine!: (line: string) => void | Promise<void>;
    const eventStarter = vi.fn<DwsEventProcessStarter>(
      async (_executable, _args, lineHandler) => {
        onLine = lineHandler;
        return subscription();
      },
    );
    const client = new DwsClient(
      { executable: '/opt/dws' },
      vi.fn(),
      eventStarter,
    );
    const onMessage = vi.fn();

    await client.subscribeToIm({ kind: 'direct' }, onMessage, vi.fn());
    await onLine(
      json({
        type: 'user_im_message_receive_o2o_all',
        event_id: 'event-1',
        message_id: 'message-1',
        conversation_id: 'cid-1',
        content: 'check this',
        sender_open_dingtalk_id: 'open-alice',
        sender: 'Alice',
      }),
    );

    expect(eventStarter).toHaveBeenCalledWith(
      '/opt/dws',
      [
        'event',
        'consume',
        'user_im_message_receive_o2o_all',
        '--format',
        'compact',
      ],
      expect.any(Function),
      expect.any(Function),
    );
    expect(onMessage).toHaveBeenCalledWith({
      type: 'user_im_message_receive_o2o_all',
      eventId: 'event-1',
      messageId: 'message-1',
      conversationId: 'cid-1',
      content: 'check this',
      senderId: 'open-alice',
      senderName: 'Alice',
    });
  });

  // 【補足】個人チャットでも同様に、1 件目（conversation-a）の処理が止まっていても 2 件目（conversation-b）を受け付けて
  // 先に完了できることを検証する。最終的に両方が完了し、完了順は b → a になる（会話ごとに独立して並行処理される）。
  it('does not make the direct event reader wait for message processing', async () => {
    let onLine!: (line: string) => void | Promise<void>;
    const eventStarter = vi.fn<DwsEventProcessStarter>(
      async (_executable, _args, lineHandler) => {
        onLine = lineHandler;
        return subscription();
      },
    );
    const client = new DwsClient(
      { executable: '/opt/dws' },
      vi.fn(),
      eventStarter,
    );
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const completed: string[] = [];
    const onMessage = vi.fn((message: DwsImMessage): DwsImDispatch => {
      const processing = (async () => {
        if (message.conversationId === 'conversation-a') await firstBlocked;
        completed.push(message.conversationId);
      })();
      return { admitted: Promise.resolve(), completed: processing };
    });

    await client.subscribeToIm({ kind: 'direct' }, onMessage, vi.fn());
    await onLine(
      json({
        type: 'user_im_message_receive_o2o_all',
        event_id: 'event-a',
        message_id: 'message-a',
        conversation_id: 'conversation-a',
        content: 'first request',
        sender_open_dingtalk_id: 'user-a',
        sender: 'User A',
      }),
    );
    await onLine(
      json({
        type: 'user_im_message_receive_o2o_all',
        event_id: 'event-b',
        message_id: 'message-b',
        conversation_id: 'conversation-b',
        content: 'second request',
        sender_open_dingtalk_id: 'user-b',
        sender: 'User B',
      }),
    );

    expect(onMessage).toHaveBeenCalledTimes(2);
    expect(completed).toEqual(['conversation-b']);
    releaseFirst();
    await vi.waitFor(() =>
      expect(completed).toEqual(['conversation-b', 'conversation-a']),
    );
  });

  // 【補足】受付後に切り離して（detached）進む処理が失敗した場合、onLine の呼び出し元にはもう返せないので
  // onError へ報告されることを検証する。報告されないとエラーが黙って消える（未処理の Promise 拒否にもなる）。
  it('reports a detached direct-message processing failure', async () => {
    let onLine!: (line: string) => void | Promise<void>;
    const eventStarter = vi.fn<DwsEventProcessStarter>(
      async (_executable, _args, lineHandler) => {
        onLine = lineHandler;
        return subscription();
      },
    );
    const client = new DwsClient(
      { executable: '/opt/dws' },
      vi.fn(),
      eventStarter,
    );
    const onError = vi.fn();

    await client.subscribeToIm(
      { kind: 'direct' },
      vi.fn(
        (): DwsImDispatch => ({
          admitted: Promise.resolve(),
          completed: Promise.reject(new Error('turn failed')),
        }),
      ),
      onError,
    );
    await onLine(
      json({
        type: 'user_im_message_receive_o2o_all',
        event_id: 'event-1',
        message_id: 'message-1',
        conversation_id: 'conversation-a',
        content: 'request',
        sender_open_dingtalk_id: 'user-a',
        sender: 'User A',
      }),
    );

    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'turn failed' }),
      ),
    );
  });

  // 【補足】受付（admitted）自体が失敗した場合は onLine がそのエラーで reject し（イベント読み取り側が扱う）、
  // completed の失敗は onError に二重報告しないことを検証する。
  // setTimeout(0) を待つのは、遅れて onError が呼ばれないことをイベントループ 1 周後に確認するため。
  it('does not report completion after direct admission fails', async () => {
    let onLine!: (line: string) => void | Promise<void>;
    const eventStarter = vi.fn<DwsEventProcessStarter>(
      async (_executable, _args, lineHandler) => {
        onLine = lineHandler;
        return subscription();
      },
    );
    const client = new DwsClient(
      { executable: '/opt/dws' },
      vi.fn(),
      eventStarter,
    );
    const onError = vi.fn();

    await client.subscribeToIm(
      { kind: 'direct' },
      vi.fn(
        (): DwsImDispatch => ({
          admitted: Promise.reject(new Error('admission failed')),
          completed: Promise.reject(new Error('completion failed')),
        }),
      ),
      onError,
    );

    await expect(
      onLine(
        json({
          type: 'user_im_message_receive_o2o_all',
          event_id: 'event-1',
          message_id: 'message-1',
          conversation_id: 'conversation-a',
          content: 'request',
          sender_open_dingtalk_id: 'user-a',
          sender: 'User A',
        }),
      ),
    ).rejects.toThrow('admission failed');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】受付がまだ保留中に completed が先に失敗した場合の順序を検証する。
  // 1. この時点では受付が成功するか不明なので onError はまだ呼ばない（ただし拒否は内部で捕捉し unhandled にしない）。
  // 2. 受付が成功（releaseAdmission）した後で、保留していた completed の失敗を onError に報告する。
  it('observes completion failure while direct admission is pending', async () => {
    let onLine!: (line: string) => void | Promise<void>;
    const eventStarter = vi.fn<DwsEventProcessStarter>(
      async (_executable, _args, lineHandler) => {
        onLine = lineHandler;
        return subscription();
      },
    );
    const client = new DwsClient(
      { executable: '/opt/dws' },
      vi.fn(),
      eventStarter,
    );
    let releaseAdmission!: () => void;
    const admitted = new Promise<void>((resolve) => {
      releaseAdmission = resolve;
    });
    let rejectCompletion!: (error: Error) => void;
    const completed = new Promise<void>((_resolve, reject) => {
      rejectCompletion = reject;
    });
    const onError = vi.fn();

    await client.subscribeToIm(
      { kind: 'direct' },
      vi.fn((): DwsImDispatch => ({ admitted, completed })),
      onError,
    );
    const reading = Promise.resolve(
      onLine(
        json({
          type: 'user_im_message_receive_o2o_all',
          event_id: 'event-1',
          message_id: 'message-1',
          conversation_id: 'conversation-a',
          content: 'request',
          sender_open_dingtalk_id: 'user-a',
          sender: 'User A',
        }),
      ),
    );
    rejectCompletion(new Error('turn failed'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onError).not.toHaveBeenCalled();

    releaseAdmission();
    await reading;
    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'turn failed' }),
      ),
    );
  });

  // 【補足】全グループ購読（group-all）は `user_im_message_receive_group_all` をグループ指定なしで購読する。
  it('subscribes to all ordinary group messages without a group filter', async () => {
    const eventStarter = vi.fn<DwsEventProcessStarter>(async () =>
      subscription(),
    );
    const client = new DwsClient(
      { executable: '/opt/dws', profile: 'corp:user' },
      vi.fn(),
      eventStarter,
    );

    await client.subscribeToIm({ kind: 'group-all' }, vi.fn(), vi.fn());

    expect(eventStarter).toHaveBeenCalledWith(
      '/opt/dws',
      [
        '--profile',
        'corp:user',
        'event',
        'consume',
        'user_im_message_receive_group_all',
        '--format',
        'compact',
      ],
      expect.any(Function),
      expect.any(Function),
    );
  });

  // 【補足】parseDwsImEvent() 単体のテスト群。ここでは既定（非 compact）形式で、イベント本体が
  // `{ "data": "<JSON 文字列>" }` のように文字列化されて包まれている場合も中身を取り出せることを検証する。
  // event_id が無いときは message_id を eventId として流用する。
  it('parses the NDJSON envelope emitted by the default event format', () => {
    expect(
      parseDwsImEvent(
        json({
          data: json({
            type: 'user_im_message_receive_at',
            message_id: 'message-1',
            conversation_id: 'cid-1',
            content: 'help me',
            sender_open_dingtalk_id: 'open-alice',
            sender: 'Alice',
          }),
        }),
      ),
    ).toMatchObject({
      type: 'user_im_message_receive_at',
      eventId: 'message-1',
      content: 'help me',
    });
  });

  // 【補足】ユーザーが送った本文そのものが JSON 風の文字列（'{"content":...}'）でも、それを解析して
  // 中身を取り出したりせず、そのまま本文として保持することを検証する（本文の改変を防ぐ）。
  it('preserves literal JSON text in a normalized live event', () => {
    const content = '{"content":"review this JSON"}';

    expect(
      parseDwsImEvent(
        json({
          type: 'user_im_message_receive_o2o_all',
          message_id: 'message-1',
          conversation_id: 'cid-1',
          content,
          sender_open_dingtalk_id: 'open-alice',
        }),
      ).content,
    ).toBe(content);
  });

  // 【補足】引用返信（quoted_message）の本文が referencedText として取り出されることを検証する。
  // エージェントが「何について聞かれているか」の文脈として使う。
  it('preserves quoted message text in a normalized live event', () => {
    expect(
      parseDwsImEvent(
        json({
          type: 'user_im_message_receive_at',
          message_id: 'message-1',
          conversation_id: 'cid-1',
          content: '@QwenBot help with this',
          quoted_message: {
            content: 'Qwen Code is slow after connecting over SSH.',
          },
          sender_open_dingtalk_id: 'open-alice',
        }),
      ),
    ).toMatchObject({
      referencedText: 'Qwen Code is slow after connecting over SSH.',
    });
  });

  // 【補足】quoted_message が null・文字列・空オブジェクト・空白のみ・数値などの不正値なら
  // referencedText を付けない（undefined のまま）ことを検証する。%j は値を JSON 形式でタイトルに埋め込む書式。
  it.each([null, 'quoted text', {}, { content: '   ' }, { content: 42 }])(
    'ignores invalid or empty quoted message payloads: %j',
    (quotedMessage) => {
      expect(
        parseDwsImEvent(
          json({
            type: 'user_im_message_receive_at',
            message_id: 'message-1',
            conversation_id: 'cid-1',
            content: '@QwenBot help with this',
            quoted_message: quotedMessage,
            sender_open_dingtalk_id: 'open-alice',
          }),
        ).referencedText,
      ).toBeUndefined();
    },
  );

  // 【補足】別形式のイベント: data の中の payload.body にキャメルケース（openMessageId 等）で入っている場合。
  // このとき body.content は `{"content":"..."}` 形式の JSON 文字列で、こちらは DingTalk 側の形式なので
  // 中身（'check this'）を取り出す。ユーザー本文として届いた JSON 風文字列（上のテスト）とは扱いが異なる点に注意。
  it('extracts message identity from the nested DWS payload body', () => {
    expect(
      parseDwsImEvent(
        json({
          data: json({
            type: 'user_im_message_receive_at',
            event_id: 'event-1',
            payload: {
              body: {
                openMessageId: 'message-1',
                openConversationId: 'cid-1',
                content: '{"content":"check this"}',
                quotedMessage: {
                  content: 'Original message from the nested payload.',
                },
                senderOpenDingTalkId: 'open-alice',
                sender: 'Alice',
              },
            },
          }),
        }),
      ),
    ).toEqual({
      type: 'user_im_message_receive_at',
      eventId: 'event-1',
      messageId: 'message-1',
      conversationId: 'cid-1',
      content: 'check this',
      senderId: 'open-alice',
      senderName: 'Alice',
      referencedText: 'Original message from the nested payload.',
    });
  });

  // 【補足】特定グループ購読では `--group <会話ID>` を付けて購読し、@メンション無しの通常発言（ambient message）も
  // 共通形式に正規化されて届くことを検証する。
  it('subscribes to a selected group and normalizes ambient messages', async () => {
    let onLine!: (line: string) => void | Promise<void>;
    const eventStarter = vi.fn<DwsEventProcessStarter>(
      async (_executable, _args, lineHandler) => {
        onLine = lineHandler;
        return subscription();
      },
    );
    const client = new DwsClient(
      { executable: '/opt/dws', profile: 'corp:user' },
      vi.fn(),
      eventStarter,
    );
    const onMessage = vi.fn();

    await client.subscribeToIm(
      { kind: 'group', conversationId: 'cid-1' },
      onMessage,
      vi.fn(),
    );
    await onLine(
      json({
        type: 'user_im_message_receive_group',
        event_id: 'event-1',
        message_id: 'message-1',
        conversation_id: 'cid-1',
        content: 'check this',
        sender_open_dingtalk_id: 'open-alice',
        sender: 'Alice',
      }),
    );

    expect(eventStarter).toHaveBeenCalledWith(
      '/opt/dws',
      [
        '--profile',
        'corp:user',
        'event',
        'consume',
        'user_im_message_receive_group',
        '--format',
        'compact',
        '--group',
        'cid-1',
      ],
      expect.any(Function),
      expect.any(Function),
    );
    expect(onMessage).toHaveBeenCalledWith({
      type: 'user_im_message_receive_group',
      eventId: 'event-1',
      messageId: 'message-1',
      conversationId: 'cid-1',
      content: 'check this',
      senderId: 'open-alice',
      senderName: 'Alice',
    });
  });

  // 【補足】メッセージ送信・返信で、呼び出し側が渡した冪等キー（idempotency key）を `--uuid` として dws に渡すことを検証する。
  // 再試行で同じ UUID を使えば DingTalk 側で重複送信が防がれる。
  // 本文 'hello $(id)' がそのまま 1 つの引数として渡ることも確認しており、シェルを経由しない
  // （コマンドインジェクションが起きない）ことの検証も兼ねている。
  it('uses DWS idempotency keys for message sends and replies', async () => {
    const runner = vi.fn<DwsCommandRunner>().mockResolvedValue({
      stdout: json({ success: true }),
      stderr: '',
    });
    const client = new DwsClient({ executable: '/opt/dws' }, runner);

    await client.sendImMessage(
      { kind: 'group', conversationId: 'cid-1' },
      'hello $(id)',
      'uuid-send',
    );
    await client.replyToImMessage(
      'cid-1',
      'message-1',
      'open-alice',
      'done',
      'uuid-reply',
    );

    expect(runner.mock.calls[0]).toEqual([
      '/opt/dws',
      [
        'chat',
        'message',
        'send',
        '--group',
        'cid-1',
        '--text',
        'hello $(id)',
        '--uuid',
        'uuid-send',
        '--format',
        'json',
      ],
    ]);
    expect(runner.mock.calls[1]?.[1]).toEqual([
      'chat',
      'message',
      'reply',
      '--conversation-id',
      'cid-1',
      '--ref-msg-id',
      'message-1',
      '--ref-sender',
      'open-alice',
      '--text',
      'done',
      '--uuid',
      'uuid-reply',
      '--format',
      'json',
    ]);
  });

  // 【補足】処理中を示すリアクション（例: '暗中观察' = こっそり見ている、という DingTalk の絵文字名）の
  // 付与 `add-emoji` と削除 `remove-emoji` のコマンド引数を検証する。
  it('adds and removes the working reaction from an IM message', async () => {
    const runner = vi.fn<DwsCommandRunner>().mockResolvedValue({
      stdout: json({ success: true }),
      stderr: '',
    });
    const client = new DwsClient({ executable: '/opt/dws' }, runner);

    await client.addImReaction('cid-1', 'message-1', '暗中观察');
    await client.removeImReaction('cid-1', 'message-1', '暗中观察');

    expect(runner.mock.calls.map((call) => call[1])).toEqual([
      [
        'chat',
        'message',
        'add-emoji',
        '--conversation-id',
        'cid-1',
        '--msg-id',
        'message-1',
        '--emoji',
        '暗中观察',
        '--format',
        'json',
      ],
      [
        'chat',
        'message',
        'remove-emoji',
        '--conversation-id',
        'cid-1',
        '--msg-id',
        'message-1',
        '--emoji',
        '暗中观察',
        '--format',
        'json',
      ],
    ]);
  });

  // 【補足】@メンション履歴の取得（listMentionedMessages）。イベント購読の取りこぼしを補う「履歴フォールバック」用。
  // - 開始・終了時刻（ミリ秒）はローカル時刻の 'YYYY-MM-DD HH:mm:ss' 文字列に変換して `--start/--end` に渡す。
  // - 1 ページ 50 件、最初のカーソルは '0'。
  // - 応答の createTime（ローカル時刻文字列）はミリ秒に戻して eventTime に入れ、引用本文も referencedText に入る。
  // new Date(2026, 7, 17, ...) の月は 0 始まり（7 = 8 月）なので注意（Java の旧 Date/Calendar と同じ）。
  it('lists mentioned group messages for history fallback', async () => {
    const runner = vi.fn<DwsCommandRunner>().mockResolvedValue({
      stdout: json({
        result: {
          conversationMessagesList: [
            {
              singleChat: false,
              messages: [
                {
                  content: '@QwenBot hi',
                  createTime: '2026-08-17 12:56:28',
                  openConversationId: 'external-group',
                  openMessageId: 'mention-1',
                  quotedMessage: {
                    content: 'Qwen Code is slow after connecting over SSH.',
                  },
                  sender: 'Alice',
                  senderOpenDingTalkId: 'open-alice',
                },
              ],
            },
          ],
          hasMore: false,
        },
        success: true,
      }),
      stderr: '',
    });
    const client = new DwsClient(
      { executable: '/opt/dws', profile: 'corp:bot' },
      runner,
    );

    const startTime = new Date(2026, 0, 2, 3, 4, 5).getTime();
    const endTime = new Date(2026, 0, 2, 3, 4, 6).getTime();
    await expect(
      client.listMentionedMessages(startTime, endTime),
    ).resolves.toEqual({
      messages: [
        {
          type: 'user_im_message_receive_at',
          eventId: 'mention-1',
          messageId: 'mention-1',
          conversationId: 'external-group',
          content: '@QwenBot hi',
          senderId: 'open-alice',
          senderName: 'Alice',
          referencedText: 'Qwen Code is slow after connecting over SSH.',
          eventTime: new Date(2026, 7, 17, 12, 56, 28).getTime(),
        },
      ],
    });
    expect(runner).toHaveBeenCalledWith('/opt/dws', [
      '--profile',
      'corp:bot',
      'chat',
      'message',
      'list-mentions',
      '--start',
      '2026-01-02 03:04:05',
      '--end',
      '2026-01-02 03:04:06',
      '--limit',
      '50',
      '--cursor',
      '0',
      '--format',
      'json',
    ]);
  });

  // 【補足】conversationMessagesList が無くても success であれば「0 件」として扱う（エラーにしない）。
  it('treats a successful mention-history response without conversations as empty', async () => {
    const runner = vi.fn<DwsCommandRunner>().mockResolvedValue({
      stdout: json({
        result: { hasMore: false, nextCursor: 'unused' },
        success: true,
      }),
      stderr: '',
    });

    await expect(
      new DwsClient({ executable: '/opt/dws' }, runner).listMentionedMessages(
        1,
        2,
      ),
    ).resolves.toEqual({ messages: [] });
  });

  // 【補足】hasMore=true なのに次ページのカーソルが今回と同じ（'page-1'）場合は、同じページを無限に取り続けて
  // しまうのでエラー（'next cursor'）にすることを検証する。
  it('rejects an invalid next cursor when mention history has more pages', async () => {
    const runner = vi.fn<DwsCommandRunner>().mockResolvedValue({
      stdout: json({
        result: {
          conversationMessagesList: [],
          hasMore: true,
          nextCursor: 'page-1',
        },
        success: true,
      }),
      stderr: '',
    });

    await expect(
      new DwsClient({ executable: '/opt/dws' }, runner).listMentionedMessages(
        1,
        2,
        undefined,
        'page-1',
      ),
    ).rejects.toThrow('next cursor');
  });

  // 【補足】個人チャット履歴（listDirectMessages）のページング取得。
  // - `chat message list-all` で全会話を取得し、singleChat=true（個人チャット）のメッセージだけを残す（グループ分は捨てる）。
  // - hasMore=true の間は nextCursor で次ページを取得し、2 ページ分を時系列順に連結して返す。
  // モックは引数に 'page-2' が含まれるかで 1 ページ目/2 ページ目の応答を切り替えている。
  it('paginates recent direct-message history for notification fallback', async () => {
    const runner = vi.fn<DwsCommandRunner>(async (_executable, args) => ({
      stdout: json({
        result: {
          conversationMessagesList: [
            {
              singleChat: true,
              messages: [
                {
                  content: args.includes('page-2') ? 'second' : 'first',
                  createTime: args.includes('page-2')
                    ? '2026-08-13 10:55:02'
                    : '2026-08-13 10:55:01',
                  openConversationId: 'cid-1',
                  openMessageId: args.includes('page-2')
                    ? 'message-2'
                    : 'message-1',
                  sender: 'Alice',
                  senderOpenDingTalkId: 'open-alice',
                },
              ],
            },
            {
              singleChat: false,
              messages: [
                {
                  content: 'ignore group history',
                  openConversationId: 'group-1',
                  openMessageId: 'group-message',
                  senderOpenDingTalkId: 'open-bob',
                },
              ],
            },
          ],
          hasMore: !args.includes('page-2'),
          nextCursor: args.includes('page-2') ? '' : 'page-2',
        },
        success: true,
      }),
      stderr: '',
    }));
    const client = new DwsClient(
      { executable: '/opt/dws', profile: 'corp:user' },
      runner,
    );

    const page = await client.listDirectMessages(
      new Date(2026, 7, 13, 10, 55, 0).getTime(),
      new Date(2026, 7, 13, 10, 56, 0).getTime(),
    );

    expect(
      page.messages.map(({ messageId, content }) => ({ messageId, content })),
    ).toEqual([
      { messageId: 'message-1', content: 'first' },
      { messageId: 'message-2', content: 'second' },
    ]);
    expect(runner.mock.calls.map((call) => call[1])).toEqual([
      [
        '--profile',
        'corp:user',
        'chat',
        'message',
        'list-all',
        '--start',
        '2026-08-13 10:55:00',
        '--end',
        '2026-08-13 10:56:00',
        '--limit',
        '50',
        '--cursor',
        '0',
        '--format',
        'json',
      ],
      expect.arrayContaining(['--cursor', 'page-2']),
    ]);
  });

  // 【補足】履歴でも、ユーザー本文が JSON 風文字列ならそのまま保持する（ライブイベントと同じ方針）。
  it('preserves literal JSON text in direct-message history', async () => {
    const content = '{"text":"review this JSON"}';
    const runner = vi.fn<DwsCommandRunner>().mockResolvedValue({
      stdout: json({
        result: {
          conversationMessagesList: [
            {
              singleChat: true,
              messages: [
                {
                  content,
                  openConversationId: 'cid-1',
                  openMessageId: 'message-1',
                  senderOpenDingTalkId: 'open-alice',
                },
              ],
            },
          ],
          hasMore: false,
        },
      }),
      stderr: '',
    });

    const page = await new DwsClient(
      { executable: '/opt/dws' },
      runner,
    ).listDirectMessages(1, 2);

    expect(page.messages[0]?.content).toBe(content);
  });

  // 【補足】1 回の呼び出しで読むページ数には上限（dws-client.ts の MAX_MESSAGE_PAGES = 100）があることを検証する。
  // モックはカーソル 0〜99 では常に「続きあり」を返す。
  // 1. 1 回目: カーソル 0〜99 の 100 ページを読んだところで打ち切り、続きのカーソル '100' を返す。
  // 2. 2 回目: カーソル '100' から再開し、そのページで hasMore=false になり nextCursor 無しで終わる。
  // 合計 101 回 dws が呼ばれる。上限が無いと 1 回のポーリングが際限なく長引く。
  it('returns a continuation after a bounded history batch', async () => {
    const runner = vi.fn<DwsCommandRunner>(async (_executable, args) => {
      const cursorIndex = args.indexOf('--cursor');
      const cursor = Number(args[cursorIndex + 1]);
      return {
        stdout: json({
          result: {
            conversationMessagesList: [],
            hasMore: cursor < 100,
            nextCursor: cursor < 100 ? String(cursor + 1) : '',
          },
          success: true,
        }),
        stderr: '',
      };
    });
    const client = new DwsClient({ executable: '/opt/dws' }, runner);

    const first = await client.listDirectMessages(1, 2);
    const second = await client.listDirectMessages(
      1,
      2,
      undefined,
      first.nextCursor,
    );

    expect(first).toEqual({ messages: [], nextCursor: '100' });
    expect(second).toEqual({ messages: [] });
    expect(runner).toHaveBeenCalledTimes(101);
  });

  // 【補足】文書の Markdown 読み込み（`result.data.markdown` を取り出す）と、文書コメントへの返信を検証する。
  // ノード ID 'doc;one-arg' や本文 'done $(id)' のようなシェルの特殊文字を含む値も、1 つの引数のまま
  // 渡る（シェル展開・インジェクションされない）ことを確認している。
  it('reads document Markdown and replies without shell interpolation', async () => {
    const runner = vi
      .fn<DwsCommandRunner>()
      .mockResolvedValueOnce({
        stdout: json({ result: { data: { markdown: '# Decision' } } }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: json({ success: true }),
        stderr: '',
      });
    const client = new DwsClient({ executable: '/opt/dws' }, runner);

    await expect(client.readDocument('doc-1')).resolves.toBe('# Decision');
    await client.replyToComment('doc;one-arg', 'comment-1', 'done $(id)');

    expect(runner.mock.calls[1]).toEqual([
      '/opt/dws',
      [
        'doc',
        'comment',
        'reply',
        '--node',
        'doc;one-arg',
        '--comment-key',
        'comment-1',
        '--content',
        'done $(id)',
        '--format',
        'json',
      ],
    ]);
  });

  // 【補足】ToDo 一覧（listTodoTasks）: 自分が実行者（executor）の未完了タスク（--status false）を 1 ページ 20 件で
  // 全ページ取得することを検証する。作成者は { userId, name } オブジェクトでも、ID 文字列 + 別フィールドの
  // creatorName でも、同じ creatorId / creatorName に正規化される。
  // モックは引数に '2'（ページ番号 2）が含まれるかでページを切り替えている。
  it('lists pending executor todos across pages and parses creator identity', async () => {
    const runner = vi
      .fn<DwsCommandRunner>()
      .mockImplementation(async (_executable, args) => ({
        stdout: json({
          result: {
            todoCards: [
              {
                taskId: args.includes('2') ? 'task-2' : 'task-1',
                subject: args.includes('2') ? 'Second task' : 'First task',
                creator: args.includes('2')
                  ? 'bob'
                  : { userId: 'alice', name: 'Alice' },
                creatorName: args.includes('2') ? 'Bob' : undefined,
              },
            ],
            hasMore: !args.includes('2'),
          },
          success: true,
        }),
        stderr: '',
      }));
    const client = new DwsClient(
      { executable: '/opt/dws', profile: 'corp:user' },
      runner,
    );

    await expect(client.listTodoTasks()).resolves.toEqual([
      expect.objectContaining({
        taskId: 'task-1',
        title: 'First task',
        creatorId: 'alice',
        creatorName: 'Alice',
      }),
      expect.objectContaining({
        taskId: 'task-2',
        title: 'Second task',
        creatorId: 'bob',
        creatorName: 'Bob',
      }),
    ]);
    expect(runner.mock.calls.map((call) => call[1])).toEqual([
      [
        '--profile',
        'corp:user',
        'todo',
        'task',
        'list',
        '--page',
        '1',
        '--size',
        '20',
        '--status',
        'false',
        '--role-types',
        'executor',
        '--format',
        'json',
      ],
      expect.arrayContaining(['--page', '2']),
    ]);
  });

  // 【補足】ToDo の詳細取得（result.todoDetailModel から読み取る）と、エージェントの最終回答を
  // ToDo のコメントとして追加するコマンド（`todo comment add`）の引数を検証する。
  it('reads todo details and adds the final response as a comment', async () => {
    const runner = vi
      .fn<DwsCommandRunner>()
      .mockResolvedValueOnce({
        stdout: json({
          result: {
            todoDetailModel: {
              taskId: 'task-1',
              subject: 'Investigate the failure',
              creatorId: 'alice',
            },
          },
        }),
        stderr: '',
      })
      .mockResolvedValueOnce({
        stdout: json({ success: true }),
        stderr: '',
      });
    const client = new DwsClient(
      { executable: '/opt/dws', profile: 'corp:user' },
      runner,
    );

    await expect(client.getTodoTask('task-1')).resolves.toMatchObject({
      taskId: 'task-1',
      title: 'Investigate the failure',
      creatorId: 'alice',
    });
    await client.addTodoComment('task-1', 'Completed safely');

    expect(runner.mock.calls[1]).toEqual([
      '/opt/dws',
      [
        '--profile',
        'corp:user',
        'todo',
        'comment',
        'add',
        '--task-id',
        'task-1',
        '--content',
        'Completed safely',
        '--format',
        'json',
      ],
    ]);
  });

  // 【補足】存在しない実行ファイルを指定した場合（runner を注入しないので実際に execFile を呼ぶ）、
  // プロセスが起動すらしていないので「未送信（not_sent）」と分類されることを検証する。
  // not_sent なら安全に再試行でき、unknown（送信されたかもしれない）なら重複を避けるため再試行しない、
  // という判断に dws-channel.ts が使う。
  it('classifies a local executable spawn failure as not sent', async () => {
    const client = new DwsClient({
      executable: '/definitely-missing-qwen-dws',
    });

    const error = await client
      .replyToComment('doc-1', 'comment-1', 'answer')
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DwsCommandError);
    expect(error).toMatchObject({ outcome: 'not_sent' });
  });

  // 【補足】classifyDwsCommandFailure() 単体: 子プロセスの起動（spawn）段階で失敗したことを示す
  // errno コードはすべて not_sent（dws は動いていない＝何も送っていない）に分類されることを検証する。
  it.each([
    'E2BIG',
    'EACCES',
    'EAGAIN',
    'EBUSY',
    'EFAULT',
    'EIO',
    'EISDIR',
    'ELOOP',
    'EMFILE',
    'ENAMETOOLONG',
    'ENFILE',
    'ENOENT',
    'ENOEXEC',
    'ENOMEM',
    'ENOSYS',
    'ENOTDIR',
    'EPERM',
    'ETXTBSY',
  ])('classifies the spawn failure %s as not sent', (code) => {
    // The resource errnos (EMFILE/ENFILE/ENOMEM/EAGAIN) are the ones that were
    // missing: under fd or memory exhaustion `uv_spawn` fails before `dws`
    // runs, so nothing was sent — but classified `unknown`, the todo and
    // document reply paths in dws-channel.ts swallow the failure and the
    // user's answer is dropped for good instead of being retried.
    //
    // 日本語
    // リソース系の errno（EMFILE/ENFILE/ENOMEM/EAGAIN）がこれまで漏れていたもの。ファイルディスクリプタや
    // メモリが枯渇すると `uv_spawn`（libuv のプロセス起動）は `dws` 実行前に失敗するので何も送られていない。
    // ところが `unknown` と分類されると、dws-channel.ts の ToDo・文書返信の経路がその失敗を握りつぶし、
    // ユーザーへの回答が再試行されずに永久に失われてしまう。
    expect(classifyDwsCommandFailure(code)).toBe('not_sent');
  });

  it.each([
    // A timeout kill: the child ran, `code` is null and `signal` carries SIGTERM.
    // タイムアウトによる強制終了: 子プロセスは動いていた。`code` は null で `signal` に SIGTERM が入る。
    [null, 'a timeout kill'],
    // An abort through the AbortSignal.
    // AbortSignal による中断。
    ['ABORT_ERR', 'an abort'],
    // stdout past maxBuffer — the command ran and may well have sent.
    // stdout が maxBuffer を超えた: コマンドは実行済みで、送信まで済んでいる可能性が十分ある。
    ['ERR_CHILD_PROCESS_STDIO_MAXBUFFER', 'a maxBuffer overrun'],
    // A non-zero exit: execFile reports the exit status as a NUMBER.
    // 0 以外の終了コード: execFile は終了ステータスを「数値」で報告する（errno は文字列なので区別できる）。
    [1, 'a non-zero exit'],
    [127, 'a shell not-found exit'],
    [undefined, 'a codeless error'],
  ])('leaves %j (%s) unknown', (code) => {
    // Each of these happened with a child already running, so a retry could
    // duplicate a delivery the first attempt made.
    // いずれも子プロセスが既に動いていた後に起きたものなので、再試行すると
    // 1 回目の試行で済んでいた送信を重複させる恐れがある（だから unknown）。
    expect(classifyDwsCommandFailure(code)).toBe('unknown');
  });

  // 【補足】dws が成功（終了コード 0）で終わったのに出力が空や JSON でない場合も、実際に送信されたかは
  // 判断できないので unknown に分類することを検証する。
  it.each(['', 'not-json'])(
    'classifies an unusable successful command response as unknown: %j',
    async (stdout) => {
      const runner = vi.fn<DwsCommandRunner>().mockResolvedValue({
        stdout,
        stderr: '',
      });
      const client = new DwsClient({ executable: '/opt/dws' }, runner);

      const error = await client
        .replyToComment('doc-1', 'comment-1', 'answer')
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(DwsCommandError);
      expect(error).toMatchObject({ outcome: 'unknown' });
    },
  );
});
