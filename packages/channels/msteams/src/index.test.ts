import type { ChannelAgentBridge } from '@qwen-code/channel-base';
import { SessionRouter } from '@qwen-code/channel-base';
import { describe, expect, it, vi } from 'vitest';
import { plugin } from './index.js';

// 【補足】このファイルの役割: msteams/src/index.ts が公開する `plugin`（ChannelPlugin 記述子）の
// 既定値を検証するテスト。特に defaultSessionScope が 'chat_thread' であること、つまり
// 「同じチャット・同じスレッドなら送信者が違っても同じエージェントセッションを共有し、
// スレッドが違えば別セッションになる」ことを、実物の SessionRouter（channel-base）を使って確かめる。
// この既定値が変わると、Teams のスレッド内の会話文脈が送信者ごとに分断されてしまう。

// 【補足】ChannelAgentBridge（チャネルとエージェント本体をつなぐ橋渡しインターフェース）の
// 最小限のモック。newSession() は呼ばれるたびに session-1, session-2… と別 ID を返すので、
// 同じ ID が返れば「既存セッションが再利用された」と判定できる。他のメソッドは
// このテストでは使わないため vi.fn() の空実装で型を満たしているだけ。
function bridge(): ChannelAgentBridge {
  let sessions = 0;
  return {
    newSession: vi.fn(async () => `session-${++sessions}`),
    loadSession: vi.fn(async (sessionId: string) => sessionId),
    on: vi.fn(),
    off: vi.fn(),
    availableCommands: [],
    prompt: vi.fn(async () => ''),
    cancelSession: vi.fn(async () => {}),
  };
}

describe('Microsoft Teams channel plugin', () => {
  it('defaults to thread-isolated shared sessions', async () => {
    expect(plugin.channelType).toBe('msteams');
    expect(plugin.defaultSessionScope).toBe('chat_thread');

    // 【補足】resolve(チャネル名, 送信者ID, チャットID, スレッドID) はルーティングキーに対応する
    // セッション ID を返す（無ければ newSession() で作る）。alice と bob が同じ chat-1/root-1 なら
    // 同一セッション、root-2 なら別セッションになることを確認する。

    const router = new SessionRouter(
      bridge(),
      '/tmp',
      plugin.defaultSessionScope,
    );
    const first = await router.resolve('teams', 'alice', 'chat-1', 'root-1');
    const sameThread = await router.resolve('teams', 'bob', 'chat-1', 'root-1');
    const otherThread = await router.resolve(
      'teams',
      'alice',
      'chat-1',
      'root-2',
    );
    expect(first).toBe(sameThread);
    expect(first).not.toBe(otherThread);
  });
});
