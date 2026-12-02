import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ChannelLoopStore } from '@qwen-code/channel-base';
import type {
  ChannelLoop,
  ChannelLoopController,
  ChannelLoopInput,
  SessionTarget,
} from '@qwen-code/channel-base';
import { createChannelLoopController } from './loop-runtime.js';

// 【補足】このファイルの役割: loop-runtime.ts の createChannelLoopController() が提供する
// listForChat()（チャネル名と chatId でループ＝定期実行プロンプトを絞り込む）の単体テスト。
// モックではなく実際の ChannelLoopStore を一時ディレクトリの cron.json に作って使う。
// listForChat はチャットの /loop 一覧表示などで使われ、他チャネル・他チャットのループが
// 混ざると別グループの予約が見えてしまうため、絞り込み条件を固定する。

// 【補足】2 つの別チャネル名。同じ chatId でもチャネルが違えば別物として扱われることを確かめるのに使う。

const CHANNEL_A = 'qq-a';
const CHANNEL_B = 'qq-b';

// 【補足】グループチャット（isGroup: true）の配信先を作るヘルパー。
function loopTarget(
  channelName: string,
  chatId: string,
  senderId = 'member-1',
): SessionTarget {
  return { channelName, senderId, chatId, isGroup: true };
}

// 【補足】listForChat は ChannelLoopController インターフェース上ではオプショナルなメソッド（`listForChat?`）なので、
// 未実装ならテストを明示的に失敗させてから呼ぶ。
async function listForChat(
  controller: ChannelLoopController,
  channelName: string,
  chatId: string,
): Promise<ChannelLoop[]> {
  if (!controller.listForChat) {
    throw new Error('createChannelLoopController does not provide listForChat');
  }
  return controller.listForChat(channelName, chatId);
}

describe('createChannelLoopController listForChat', () => {
  let tempDir: string | undefined;

  // 【補足】テストごとに作った一時ディレクトリを削除する。
  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  // 【補足】4 件のループを登録して返す初期データ作成関数:
  //   match（チャネル A / chat-1 / member-1）、otherSender（同じチャットの別送信者）、
  //   otherChat（チャネル A の chat-2）、otherChannel（チャネル B の chat-1）。
  async function seedLoops(): Promise<{
    controller: ChannelLoopController;
    match: ChannelLoop;
    otherSender: ChannelLoop;
    otherChat: ChannelLoop;
    otherChannel: ChannelLoop;
  }> {
    tempDir = mkdtempSync(join(tmpdir(), 'qwen-loop-runtime-'));
    const store = new ChannelLoopStore({
      filePath: join(tempDir, 'cron.json'),
    });
    const controller = createChannelLoopController(store);
    const seed = (
      channelName: string,
      chatId: string,
      prompt: string,
      senderId = 'member-1',
    ): Promise<ChannelLoop> => {
      const input: ChannelLoopInput = {
        channelName,
        target: loopTarget(channelName, chatId, senderId),
        cwd: '/workspace',
        cron: '*/5 * * * *',
        prompt,
        label: prompt,
        recurring: true,
        createdBy: senderId,
      };
      return controller.create(input);
    };
    const match = await seed(CHANNEL_A, 'chat-1', 'match');
    const otherSender = await seed(
      CHANNEL_A,
      'chat-1',
      'same chat, other sender',
      'member-2',
    );
    const otherChat = await seed(CHANNEL_A, 'chat-2', 'other chat');
    const otherChannel = await seed(CHANNEL_B, 'chat-1', 'other channel');
    return { controller, match, otherSender, otherChat, otherChannel };
  }

  // 【補足】チャネル A の chat-1 を指定すると、別チャット・別チャネルのループは含まれないことを検証する。
  it('returns only the jobs of the given channel and chat', async () => {
    const { controller, match, otherSender } = await seedLoops();

    const jobs = await listForChat(controller, CHANNEL_A, 'chat-1');

    expect(jobs.map((job) => job.id).sort()).toEqual(
      [match.id, otherSender.id].sort(),
    );
  });

  // 【補足】絞り込みは送信者単位ではなくチャット全体であること（作成者が違っても同じチャットなら含む）を検証する。
  // 送信者単位の listForTarget との違いを固定する。
  it('is chat-wide: matches every sender in the chat, not just the creator', async () => {
    const { controller, match, otherSender } = await seedLoops();

    const jobs = await listForChat(controller, CHANNEL_A, 'chat-1');

    expect(jobs.map((job) => job.createdBy).sort()).toEqual(
      [match.createdBy, otherSender.createdBy].sort(),
    );
  });
});
