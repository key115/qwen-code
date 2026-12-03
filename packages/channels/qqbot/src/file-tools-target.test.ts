import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionRouter } from '@qwen-code/channel-base';
import { QQChannel } from './QQChannel.js';

// 【補足】このファイルの役割: QQ ボットの「ファイル送信ツール」（qq_send_file。file-tools.ts が定義し、
// QQChannel が registerChannelTool で AI エージェントに公開する Tool Calling 用ツール）が、
// 送信先チャットを正しく決めるかを検証する回帰テスト。
// - 送信先は「セッション作成時に固定されたルーター（SessionRouter）の宛先」ではなく、
//   「いま処理中のターン（onPromptStart で記録されたチャット）」でなければならない。
// - 実際の送信（sendQQMedia）はモックに差し替え、QQ API には一切通信しない。
// 関連: QQChannel.ts の onPromptStart / onPromptEnd、file-tools.ts、moderation-tools.ts（同じ不変条件を持つ）。

// The outbound media tools must bind to the chat of the turn in progress, not
// to the router target frozen at session creation: under a shared
// `sessionScope` one session serves every chat, so the target is whichever chat
// created it and a file would be delivered somewhere the caller never asked
// about. Same invariant the moderation tools already pin.
//
// 日本語
// 外向きのメディア送信ツールは、セッション作成時に固定されたルーターの宛先ではなく、
// 進行中のターンのチャットに紐づかなければならない。`sessionScope` を共有する設定では
// 1 つのセッションが全チャットを担当するため、ルーターの宛先は「最初にセッションを作ったチャット」になり、
// そのままだと呼び出し元が意図していない別チャットへファイルが届いてしまう。
// モデレーション系ツールで既に固定済みの不変条件（invariant）と同じもの。
describe('outbound media tools resolve the turn chat', () => {
  // 【補足】登録されたツールのうち、テストで使う部分だけを表すローカル型。
  // handler は文字列か { text, isError } を返す（ツール結果の 2 形式）。
  type FileTool = {
    name: string;
    handler: (
      args: Record<string, unknown>,
      context: { sessionId: string },
    ) => Promise<string | { text: string; isError?: boolean }>;
  };

  let workspace: string;

  beforeEach(() => {
    workspace = realpathSync(mkdtempSync(join(tmpdir(), 'qq-file-tool-')));
    // Constructing a real QQChannel creates the shared channel state directory
    // under the global Qwen home; keep it inside this test's workspace so the
    // suite never touches the developer's ~/.qwen.
    // 実物の QQChannel を生成すると、グローバルな Qwen ホーム配下に共有のチャネル状態ディレクトリが
    // 作られる。それをこのテストの作業ディレクトリ内に閉じ込め、開発者の ~/.qwen に触れないようにする。
    vi.stubEnv('QWEN_HOME', join(workspace, 'qwen-home'));
    // 【補足】送信対象のダミーファイル。中身は画像でなくてよい（送信処理自体はモックするため）。
    writeFileSync(join(workspace, 'chart.png'), Buffer.from('not-an-image'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  });

  // 【補足】テスト用の QQChannel を組み立てるヘルパー。
  // 1. 実物の SessionRouter を作り、getTarget（セッション作成時に固定された宛先）を routerTarget に差し替える。
  // 2. fileTools: true で QQChannel を生成し、registerChannelTool 経由で登録されたツールを収集する。
  // 3. qq_send_file ツールを取り出し、実送信メソッド sendQQMedia をモック（vi.fn）に置き換える。
  // 戻り値の sendMedia の呼び出し引数を見ることで「どの chatId に送ろうとしたか」を検証できる。
  // `as never` / `as unknown as {...}` は型チェックを回避するテスト用のキャスト（Java の強制キャストに近い）。
  function makeChannel(
    configOverrides: Record<string, unknown>,
    routerTarget: { channelName: string; chatId: string } | undefined,
  ): { ch: QQChannel; tool: FileTool; sendMedia: ReturnType<typeof vi.fn> } {
    const registered: FileTool[] = [];
    const router = new SessionRouter(
      {} as never,
      workspace,
      (configOverrides['sessionScope'] as never) ?? 'single',
    );
    vi.spyOn(router, 'getTarget').mockReturnValue(routerTarget as never);
    vi.spyOn(router, 'getSessionCwd').mockReturnValue(workspace);
    const ch = new QQChannel(
      'test-bot',
      {
        type: 'qq',
        token: '',
        senderPolicy: 'open',
        allowedUsers: [],
        sessionScope: 'single',
        cwd: workspace,
        groupPolicy: 'disabled',
        groups: {},
        appID: 'test-app-id',
        appSecret: 'test-secret',
        groupAllPolicy: 'log',
        keywordTriggers: [],
        fileTools: true,
        ...configOverrides,
      } as never,
      {
        on: vi.fn(),
        off: vi.fn(),
        registerChannelTool: (tool: FileTool) => registered.push(tool),
      } as never,
      { router },
    );
    const tool = registered.find((entry) => entry.name === 'qq_send_file');
    if (!tool) throw new Error('qq_send_file was not registered');
    const sendMedia = vi.fn().mockResolvedValue({ ok: true });
    (ch as unknown as { sendQQMedia: unknown }).sendQQMedia = sendMedia;
    return { ch, tool, sendMedia };
  }

  // 【補足】ツールを呼び出し、文字列/オブジェクトどちらの戻り値も { text, isError } に正規化するヘルパー。
  async function call(
    tool: FileTool,
    sessionId: string,
  ): Promise<{ text: string; isError: boolean }> {
    const result = await tool.handler(
      { path: join(workspace, 'chart.png') },
      { sessionId },
    );
    return typeof result === 'string'
      ? { text: result, isError: false }
      : { text: result.text, isError: result.isError === true };
  }

  // 【補足】ルーターの固定宛先は GROUP_A だが、ターンは GROUP_B で開始された。
  // ファイルは GROUP_B に送られるべき（GROUP_A に送られたら回帰バグ）。
  it('sends into the turn chat, not the frozen router target', async () => {
    const { ch, tool, sendMedia } = makeChannel(
      {},
      {
        channelName: 'test-bot',
        chatId: 'GROUP_A',
      },
    );

    (
      ch as unknown as {
        onPromptStart: (chatId: string, sessionId: string) => void;
      }
    ).onPromptStart('GROUP_B', 'session-1');

    const result = await call(tool, 'session-1');

    expect(result.isError).toBe(false);
    expect(sendMedia).toHaveBeenCalledTimes(1);
    expect(sendMedia.mock.calls[0]![0]).toMatchObject({ chatId: 'GROUP_B' });
    // The frozen target is a different chat: this is the regression.
    // 固定された宛先は別のチャット。ここに送られることこそが今回の回帰（regression）。
    expect(sendMedia.mock.calls[0]![0]).not.toMatchObject({
      chatId: 'GROUP_A',
    });
  });

  // 【補足】同じセッションでターンが B → C と切り替わったら、送信先も毎回追従することを確認する
  // （最初のターンのチャットを覚えっぱなしにしない）。
  it('rebinds to each new turn chat instead of keeping the first one', async () => {
    const { ch, tool, sendMedia } = makeChannel(
      {},
      {
        channelName: 'test-bot',
        chatId: 'GROUP_A',
      },
    );
    const raw = ch as unknown as {
      onPromptStart: (chatId: string, sessionId: string) => void;
      onPromptEnd: (chatId: string, sessionId: string) => void;
    };

    raw.onPromptStart('GROUP_B', 'session-1');
    await call(tool, 'session-1');
    raw.onPromptEnd('GROUP_B', 'session-1');
    raw.onPromptStart('GROUP_C', 'session-1');
    await call(tool, 'session-1');

    expect(sendMedia.mock.calls.map((c) => c[0].chatId)).toEqual([
      'GROUP_B',
      'GROUP_C',
    ]);
  });

  // 【補足】sessionScope が 'single'（全チャット共有）でターン外から呼ばれた場合、
  // どのチャットか判断できないので送信せずエラーを返す（fail closed: 安全側に倒す）。
  it('fails closed for a single-scope session outside a turn', async () => {
    const { tool, sendMedia } = makeChannel(
      {},
      {
        channelName: 'test-bot',
        chatId: 'GROUP_A',
      },
    );

    const result = await call(tool, 'session-1');

    expect(result.isError).toBe(true);
    expect(result.text).toContain('No QQ chat is bound');
    expect(sendMedia).not.toHaveBeenCalled();
  });

  // 【補足】sessionScope が 'user' のようにチャットごとにセッションが分かれる場合は、
  // ルーターの宛先が一意に正しいので、ターン外でもそれにフォールバックしてよい。
  it('still falls back to the routed target for a per-chat scope', async () => {
    const { tool, sendMedia } = makeChannel(
      { sessionScope: 'user' },
      {
        channelName: 'test-bot',
        chatId: 'USER_A',
      },
    );

    const result = await call(tool, 'session-1');

    expect(result.isError).toBe(false);
    expect(sendMedia.mock.calls[0]![0]).toMatchObject({ chatId: 'USER_A' });
  });

  // 【補足】ルーターの宛先が別チャネル（other-bot）のものなら、このボットから送ってはいけない。
  it('does not send through another channel target', async () => {
    const { tool, sendMedia } = makeChannel(
      { sessionScope: 'user' },
      {
        channelName: 'other-bot',
        chatId: 'OTHER_CHAT',
      },
    );

    const result = await call(tool, 'session-1');

    expect(result.isError).toBe(true);
    expect(result.text).toContain('No QQ chat is bound');
    expect(sendMedia).not.toHaveBeenCalled();
  });
});
