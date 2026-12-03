// 【補足】このファイルの役割: hook-statistics-turns.ts の collectHookStatisticsTurns() の単体テスト。
// この関数は会話メッセージ列から「フック（hook）実行統計をどのメッセージの下に表示するか」を決め、
// 表示先メッセージ ID → ターンの識別情報（sessionId / promptId / recordId）の Map を返す
// （呼び出し元は ../MessageList.tsx）。統計はユーザーのプロンプト 1 回（ターン）につき 1 つ、
// そのターンの最後の表示位置（最新のアシスタント応答、応答が無ければエラー/キャンセル行、どちらも無ければプロンプト自体）に付く。
// 各テストは、ストリーミング途中・エラー・バックグラウンド処理・他セッション宛てメッセージなどの
// 紛らわしいメッセージが混ざっても、統計の表示先が正しく決まることを検証する。
import { expect, it } from 'vitest';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
  type DaemonTextTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { transcriptBlocksToDaemonMessages } from '../../adapters/transcriptToMessages';
import type { Message } from '../../adapters/types';
import { collectHookStatisticsTurns } from './hook-statistics-turns';

// 【補足】ターンの起点となるユーザー発言と、それに対するアシスタント応答の共通テストデータ。
// promptId / sourceRecordIds はフック統計をデーモンへ問い合わせるときの識別子として引き継がれる。
const user: Message = {
  id: 'user',
  role: 'user',
  content: 'Question',
  promptId: 'admission',
  sourceRecordIds: ['record'],
};
const answer: Message = { id: 'answer', role: 'assistant', content: 'Answer' };

// 【補足】応答がまだ無いうちはプロンプト自体（'user'）が表示先になり、応答が届くと最新の応答
// （ストリーミング中の 'next' を含む）へ表示先が移ること。表示先が変わっても中身はプロンプトの識別情報のまま。
it('moves the entry from the prompt to the latest main-agent answer', () => {
  expect([...collectHookStatisticsTurns([user], 'session').keys()]).toEqual([
    'user',
  ]);
  const turns = collectHookStatisticsTurns(
    [user, answer, { ...answer, id: 'next', isStreaming: true }],
    'session',
  );
  expect([...turns.keys()]).toEqual(['next']);
  expect(turns.get('next')).toEqual({
    sessionId: 'session',
    promptId: 'admission',
    recordId: 'record',
  });
});

// 【補足】本文がまだ無い（ストリーミング開始直後など）アシスタント発言は表示先にしないこと。
// 空の行の下に統計が出ると見た目がおかしくなるため。
it('ignores assistant frames without text content', () => {
  const streaming = { ...answer, content: undefined } as unknown as Message;
  expect([
    ...collectHookStatisticsTurns([user, streaming], 'session').keys(),
  ]).toEqual(['user']);
});

// 【補足】応答の代わりにターンエラー（turn_error）で終わったターンでは、そのエラー行が表示先になること。
// また、バックグラウンド処理（backgroundTurn 付き）のアシスタント発言はユーザーのターンとは別物なので、
// 表示先を奪わないこと。
it('keeps terminal-only turns accessible and does not attach to background work', () => {
  const failure: Message = {
    id: 'failed',
    role: 'system',
    source: 'turn_error',
    content: 'Blocked',
  };
  const turns = collectHookStatisticsTurns(
    [
      user,
      failure,
      {
        ...answer,
        backgroundTurn: { turnId: 'background', taskId: 'task', kind: 'shell' },
      },
    ],
    'session',
  );
  expect([...turns.keys()]).toEqual(['failed']);
});

// 【補足】ターン途中に差し込まれたユーザー発言（mid_turn_message_injected）は新しいターンの起点にしないこと。
// 一方、本物の次のプロンプト 'next' は別ターンとして独立に扱われ、それぞれ自分の recordId を持つこと。
it('keeps turns independent and ignores injected messages as new turn heads', () => {
  const injected: Message = {
    ...user,
    id: 'injected',
    source: 'mid_turn_message_injected',
  };
  const next: Message = {
    ...user,
    id: 'next',
    promptId: 'next-admission',
    sourceRecordIds: ['next-record'],
  };
  const turns = collectHookStatisticsTurns(
    [user, injected, answer, next],
    'session',
  );
  expect([...turns.keys()]).toEqual(['answer', 'next']);
  expect(turns.get('answer')?.recordId).toBe('record');
  expect(turns.get('next')?.recordId).toBe('next-record');
});

// 【補足】@メンション等で他セッションへ送ったメッセージ（agentMessage.sentTo あり）は、見た目はユーザー発言でも
// このセッションのターンではないので、起点にしないこと。
it('does not take a message sent to another session as a turn', () => {
  const sent: Message = {
    ...user,
    id: 'sent',
    agentMessage: {
      kind: 'agent_mention',
      sentTo: { sessionId: 'target', workspaceCwd: '/work/b' },
    },
  };
  expect([
    ...collectHookStatisticsTurns([user, answer, sent], 'session').keys(),
  ]).toEqual(['answer']);
});

// 【補足】デーモンのトランスクリプトブロック（transcript block）から transcriptBlocksToDaemonMessages() で
// 実際の変換経路を通して Message を作り、他セッションへの送信（sent）と、その結果を中継する
// バックグラウンドの通知ターン（relay）が混ざっても、統計がプロンプトへの応答 'prompt-answer' に
// 付いたままになることを検証する。送信が応答の前か後か（false / true）の両方の順序で確認する。
it.each([false, true])(
  'keeps hook statistics on the prompt answer after a cross-session relay (sent before answer: %s)',
  (sentBeforeAnswer) => {
    // 【補足】テキストのトランスクリプトブロックを作るヘルパー。本文は id と同じ文字列にしている。
    const textBlock = (
      id: string,
      kind: 'user' | 'assistant',
      promptId: string,
    ): DaemonTextTranscriptBlock => ({
      id,
      kind,
      text: id,
      promptId,
      streaming: false,
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    const sent: DaemonTextTranscriptBlock = {
      ...textBlock('sent', 'user', 'send-record'),
      meta: {
        source: 'agent_mention',
        qwenAgentMessage: {
          kind: 'agent_mention',
          sentTo: { sessionId: 'target', workspaceCwd: '/work/b' },
        },
      },
    };
    const promptAnswer = textBlock('prompt-answer', 'assistant', 'admission');
    const messages = transcriptBlocksToDaemonMessages([
      textBlock('prompt', 'user', 'admission'),
      ...(sentBeforeAnswer ? [sent, promptAnswer] : [promptAnswer, sent]),
      {
        ...textBlock('relay', 'assistant', 'notification'),
        backgroundTurn: {
          turnId: 'notification',
          taskId: 'send-task',
          kind: 'agent',
          startedAt: 2,
        },
      },
    ]);
    expect([...collectHookStatisticsTurns(messages, 'session')]).toEqual([
      [
        'prompt-answer',
        expect.objectContaining({
          promptId: 'admission',
          sessionId: 'session',
        }),
      ],
    ]);
  },
);

// 【補足】ローカルで送ったプロンプトより先に、バックグラウンド通知ターンが開始・キャンセルされた場合の検証。
// 手順:
// 1. normalizeDaemonEvent() でデーモンの生イベント（session_update / prompt_cancelled）を正規化する。
// 2. reduceDaemonTranscriptEvents() でトランスクリプトの状態に畳み込み、Message 列に変換する。
// 3. バックグラウンドターンのキャンセル行（prompt_cancelled）は自分のターンのものではないので、
//    表示先は応答が無ければローカルのプロンプト、応答（answered: true）があればその応答になることを確認する。
it.each([false, true])(
  'keeps tracking the local prompt when a background turn starts first (answered: %s)',
  (answered) => {
    const backgroundTurn = {
      turnId: 'background',
      taskId: 'task',
      kind: 'shell' as const,
      startedAt: 2,
    };
    const localPrompt: DaemonTextTranscriptBlock = {
      id: 'local-prompt',
      kind: 'user',
      text: 'Question',
      promptId: 'admission',
      clientReceivedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const events = [
      ...normalizeDaemonEvent({
        v: 1,
        type: 'session_update',
        promptId: backgroundTurn.turnId,
        data: {
          sessionId: 'session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Processing a background result' },
            _meta: {
              source: 'background_notification_turn_started',
              backgroundTurn,
            },
          },
        },
      }),
      ...normalizeDaemonEvent({
        v: 1,
        type: 'prompt_cancelled',
        promptId: backgroundTurn.turnId,
        data: { sessionId: 'session' },
      }),
      ...(answered
        ? [
            {
              type: 'assistant.text.delta' as const,
              text: 'Answer',
              promptId: 'admission',
            },
          ]
        : []),
    ];
    const { blocks } = reduceDaemonTranscriptEvents(
      { ...createDaemonTranscriptState(), blocks: [localPrompt] },
      events,
    );
    const messages = transcriptBlocksToDaemonMessages(blocks);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'prompt_cancelled' }),
      ]),
    );
    const target = answered
      ? messages.find((message) => message.role === 'assistant')?.id
      : localPrompt.id;
    expect(target).toBeDefined();
    expect([...collectHookStatisticsTurns(messages, 'session').keys()]).toEqual(
      [target],
    );
  },
);
