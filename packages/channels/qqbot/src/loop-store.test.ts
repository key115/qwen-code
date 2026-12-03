// 【補足】このファイルの役割: QQ チャネルの「ループ（定期実行ジョブ）」機能を、モックではなく
// 本物の ChannelLoopStore（@qwen-code/channel-base、JSON ファイルに永続化するストア）と
// 本物の SessionRouter を使って結合テストする。
// ループとは、エージェントのツール呼び出し（create / list / cancel）で登録される
// 「cron 式に従って定期的にプロンプトを送るジョブ」のこと（例: 5 分ごとに「水を飲んで」）。
// QQChannel は ChannelLoopToolHandler をブリッジに登録し、エージェントからの操作を受ける。
// モック中心の詳細なテストは同じディレクトリの loop.test.ts にあり、こちらは
// 「ファイルに実際に書かれ、読み戻せるか」という永続化の経路だけを確認する。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelLoopStore, SessionRouter } from '@qwen-code/channel-base';
import type {
  ChannelAgentBridge,
  ChannelLoopController,
  ChannelLoopToolHandler,
} from '@qwen-code/channel-base';
import { nextFireTime } from '@qwen-code/qwen-code-core/utils/cronParser.js';

// 【補足】ACP ブリッジ（エージェント本体との通信路）の newSession / prompt をモック関数にする。
// vi.hoisted() で作るのは、他のテストファイルと同じ書き方に揃えるため【推測】。
const { mockNewSession, mockPrompt } = vi.hoisted(() => ({
  mockNewSession: vi.fn(),
  mockPrompt: vi.fn(),
}));

// 【補足】トップレベル await による動的 import。ESM ではモジュール直下で await が使える。
// QQChannel.ts は重い依存を持つため、モック設定の後に読み込む形にしている【推測】。
const { QQChannel } = await import('./QQChannel.js');

const CHAT_ID = 'group-openid-store';
const SENDER_ID = 'member-store';
const SESSION_ID = 'session-store-1';

// 【補足】ChannelLoopStore を ChannelLoopController インターフェースに適合させる薄いアダプタ。
// 本番では channel 基盤（デーモン側）が同様のコントローラを QQChannel に渡す。
// validateCron は「5 フィールドの cron 式か」だけを簡易チェックし、nextFireTime は
// core の cronParser で「最後に実行した時刻（未実行なら作成時刻）」以降の次回実行時刻を計算する。
// `job.lastFiredAt ?? job.createdAt` の `??` は null/undefined のときだけ右辺を使う演算子。
function makeController(store: ChannelLoopStore): ChannelLoopController {
  return {
    create: (input) => store.create(input),
    createForTarget: (input, maxEnabledLoops) =>
      store.createForTarget(input, maxEnabledLoops),
    listForTarget: (channelName, target) =>
      store.listForTarget(channelName, target),
    disable: (id) => store.disable(id),
    validateCron: (cron) => {
      if (cron.trim().split(/\s+/u).length !== 5) {
        throw new Error('expected a five-field cron expression');
      }
    },
    nextFireTime: (job) =>
      nextFireTime(job.cron, new Date(job.lastFiredAt ?? job.createdAt)),
  };
}

// 【補足】テスト用の QQChannel と SessionRouter を組み立てる。
//  - bridge: エージェントとの通信路のモック。registerChannelLoopToolHandler が呼ばれたら
//    渡されたハンドラを loopHandler に保存し、テストから getLoopHandler() で取り出せるようにする。
//  - router: 本物の SessionRouter（送信者・チャット ID → セッション ID の対応表を persistPath に保存）。
//  - QQChannel の第 4 引数で loopController と router を注入し、registerBridgeEvents: false で
//    ブリッジのイベント購読を省略する（テストでは不要なため）。
// `as unknown as ChannelAgentBridge` は型を強制変換する TypeScript のイディオム（Java のキャストより緩く、実行時チェックはない）。
function makeChannel(
  controller: ChannelLoopController,
  persistPath: string,
): {
  ch: InstanceType<typeof QQChannel>;
  router: SessionRouter;
  getLoopHandler: () => ChannelLoopToolHandler | undefined;
} {
  let loopHandler: ChannelLoopToolHandler | undefined;
  const bridge = {
    newSession: mockNewSession,
    prompt: mockPrompt,
    on: vi.fn(),
    off: vi.fn(),
    registerChannelLoopToolHandler: vi.fn((handler: ChannelLoopToolHandler) => {
      loopHandler = handler;
    }),
  };
  const router = new SessionRouter(
    bridge as unknown as ChannelAgentBridge,
    '/tmp',
    'user',
    persistPath,
  );
  const ch = new QQChannel(
    'store-bot',
    {
      type: 'qq',
      token: '',
      senderPolicy: 'open' as const,
      allowedUsers: [],
      sessionScope: 'user' as const,
      cwd: '/tmp',
      groupPolicy: 'open' as const,
      groups: {},
      dmPolicy: 'open' as const,
      appID: 'store-app-id',
      appSecret: 'store-secret',
    },
    bridge as unknown as ChannelAgentBridge,
    { loopController: controller, registerBridgeEvents: false, router },
  );
  // The inbound group message that created this session records the chat type
  // too; the proactive gate requires a learned type for a group target.
  // 日本語
  // このセッションを作った受信グループメッセージは、チャット種別（c2c/group）も記録している。
  // プロアクティブ送信（ユーザー発言なしに bot から送ること）のゲートは、グループ宛ての場合
  // 学習済みの種別を必要とするため、ここで手動で 'group' を登録しておく。
  // 【補足】chatTypeMap は private フィールドなので、unknown 経由で型を付け直してテストから書き込んでいる。
  const raw = ch as unknown as {
    chatTypeMap: Map<string, 'c2c' | 'group'>;
  };
  raw.chatTypeMap.set(CHAT_ID, 'group');
  return { ch, router, getLoopHandler: () => loopHandler };
}

// 【補足】各テスト前にモックをリセットし、newSession が常に固定のセッション ID を返すようにする。
beforeEach(() => {
  vi.clearAllMocks();
  mockNewSession.mockResolvedValue(SESSION_ID);
});

describe('QQ channel loop store integration', () => {
  // 【補足】ループの作成 → 一覧 → キャンセルを実際のファイル（loops.json）を介して行い、
  // 各段階でファイル内容が期待どおりかを確認する。
  // 手順:
  //  1. 一時ディレクトリを作り、QWEN_HOME をそこに向ける（実ユーザーのホームを汚さないため）。
  //  2. ID と現在時刻を固定した ChannelLoopStore を作る（結果を決定的にするため）。
  //  3. router.resolve() でセッションを作り、そのセッション ID でハンドラを操作する。
  //  4. create 後: ファイルに enabled: true のジョブが 1 件。
  //  5. list: ID・状態・次回実行時刻（00:02:30 の次の */5 は 00:05:00）が表示される。
  //  6. cancel 後: ジョブは削除されず enabled: false になって残る（履歴として保持）。
  // finally で環境変数と一時ディレクトリを必ず元に戻す。
  it('persists create, list, and cancel through a real ChannelLoopStore', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qq-loop-store-'));
    const storePath = join(dir, 'loops.json');
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = dir;
    try {
      const store = new ChannelLoopStore({
        filePath: storePath,
        idFactory: () => 'store-job-1',
        now: () => new Date('2026-01-01T00:02:30.000Z'),
      });
      const { router, getLoopHandler } = makeChannel(
        makeController(store),
        join(dir, 'sessions.json'),
      );
      // 【補足】QQChannel の生成時に QWEN_HOME 配下へ channels ディレクトリが作られることも確認する。
      expect(existsSync(join(dir, 'channels'))).toBe(true);
      // 【補足】resolve の引数: チャネル名, 送信者 ID, チャット ID, スレッド ID, 作業ディレクトリ,
      // 最後の true は isGroup（グループチャットからの発言として扱う）。
      const sessionId = await router.resolve(
        'store-bot',
        SENDER_ID,
        CHAT_ID,
        undefined,
        '/tmp',
        true,
      );
      const handler = getLoopHandler();
      expect(handler).toBeDefined();

      const created = await handler!.create(sessionId, {
        cron: '*/5 * * * *',
        prompt: 'drink water',
      });
      expect(created).toBe('Loop store-job-1: */5 * * * *');
      const afterCreate = JSON.parse(readFileSync(storePath, 'utf8'));
      expect(afterCreate).toHaveLength(1);
      expect(afterCreate[0]).toMatchObject({
        id: 'store-job-1',
        enabled: true,
      });

      const listed = await handler!.list(sessionId);
      expect(listed).toContain('store-job-1');
      expect(listed).toContain('enabled');
      expect(listed).toContain('next=2026-01-01T00:05:00.000Z');

      await expect(handler!.cancel(sessionId, 'store-job-1')).resolves.toBe(
        'Cancelled loop store-job-1.',
      );
      const afterCancel = JSON.parse(readFileSync(storePath, 'utf8'));
      expect(afterCancel).toHaveLength(1);
      expect(afterCancel[0]).toMatchObject({
        id: 'store-job-1',
        enabled: false,
      });
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
