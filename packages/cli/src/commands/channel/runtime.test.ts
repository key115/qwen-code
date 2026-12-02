import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  channelLoopPath,
  daemonChannelLoopPath,
  daemonChannelStateDir,
  daemonObservedContactsPath,
  daemonSessionRoutesPath,
  parseConfiguredChannels,
  registerBackgroundResponseRelay,
  registerPermissionRelay,
  resolveChannelLocale,
  registerSessionCleanup,
  sessionsPath,
} from './runtime.js';

// 【補足】このファイルの役割: runtime.ts（チャネル実行時の共通ヘルパー群）の単体テスト。
// 検証対象は次のとおり:
//   1. resolveChannelLocale: 設定の言語指定を 'zh' / 'en' に正規化する
//   2. daemon*Path / daemonChannelStateDir: デーモン（qwen serve）用の状態ファイルをワークスペースごとに分離する
//   3. parseConfiguredChannels: settings.json の channels 設定を解析し、$VAR 形式の環境変数を展開する
//   4. registerPermissionRelay / registerBackgroundResponseRelay / registerSessionCleanup:
//      エージェントブリッジ（ACP bridge）のイベントをチャネルへ中継する処理
// runtime.ts は start.ts・daemon-worker.ts・managed-channel-command.ts から使われる。

// 【補足】コアパッケージは必要な値だけを残した最小モックに差し替える。
// importOriginal で本物のモジュールを読み、APPROVAL_MODES 等の実体はそのまま使う。
// Storage.getGlobalQwenDir は '/tmp/qwen' に固定し、hashDaemonWorkspace は
// '/workspace' と それ以外 で異なる固定ハッシュを返すことで、パス組み立てを決定的に検証できるようにする。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    APPROVAL_MODES: actual.APPROVAL_MODES,
    isInternalSecretEnvVar: actual.isInternalSecretEnvVar,
    Storage: { getGlobalQwenDir: () => '/tmp/qwen' },
    hashDaemonWorkspace: (workspace: string) =>
      workspace === '/workspace' ? 'workspace-hash' : 'other-hash',
  };
});

// 【補足】設定読み込み・拡張機能・チャネルレジストリもモックにする。レジストリは telegram だけを
// 「token 必須」のプラグインとして返すので、parseConfiguredChannels の必須項目チェックを再現できる。
vi.mock('../../config/settings.js', () => ({
  loadSettings: () => ({ merged: {} }),
}));

vi.mock('../extensions/utils.js', () => ({
  getExtensionManager: async () => ({
    getLoadedExtensions: () => [],
  }),
}));

vi.mock('./channel-registry.js', () => ({
  getPlugin: async (type: string) =>
    type === 'telegram'
      ? { channelType: 'telegram', requiredConfigFields: ['token'] }
      : undefined,
  supportedTypes: async () => ['telegram'],
}));

// 【補足】中国語を表すさまざまな表記（大文字小文字・区切り文字・前後空白・'Chinese'・'中文'）が
// すべて 'zh' になり、それ以外（'auto'・'ja'・未指定を含む）は 'en' に落ちることを表形式で検証する。
// it.each は Java の JUnit @ParameterizedTest に近い。`as const` で各行をタプル型（readonly）として扱う。
describe('resolveChannelLocale', () => {
  it.each([
    ['zh', 'zh'],
    ['zh-CN', 'zh'],
    ['zh_CN', 'zh'],
    ['Chinese', 'zh'],
    ['中文', 'zh'],
    [' zh ', 'zh'],
    ['  zh_CN  ', 'zh'],
    ['ZH-CN', 'zh'],
    ['CHINESE', 'zh'],
    ['en', 'en'],
    ['auto', 'en'],
    ['ja', 'en'],
    [undefined, 'en'],
  ] as const)('maps %s to %s', (value, expected) => {
    expect(resolveChannelLocale(value)).toBe(expected);
  });
});

// 【補足】デーモン用のセッションルート保存先が ~/.qwen/channels/daemon/<ワークスペースハッシュ>/routes.json
// になり、ワークスペースごとに別ファイル、かつ単独起動（qwen channel start）用の sessions.json とも
// 別ファイルであることを検証する。共有するとワークスペース間で会話の対応付けが混ざってしまう。
it('isolates daemon route stores by workspace hash', () => {
  expect(daemonSessionRoutesPath('/workspace')).toBe(
    path.join(
      '/tmp/qwen',
      'channels',
      'daemon',
      'workspace-hash',
      'routes.json',
    ),
  );
  expect(daemonSessionRoutesPath('/other')).toBe(
    path.join('/tmp/qwen', 'channels', 'daemon', 'other-hash', 'routes.json'),
  );
  expect(daemonSessionRoutesPath('/workspace')).not.toBe(sessionsPath());
});

// 【補足】観測した連絡先（observed-contacts.json）もルートと同じワークスペース別ディレクトリに置かれることを検証する。
it('isolates observed contact stores beside daemon routes', () => {
  expect(daemonObservedContactsPath('/workspace')).toBe(
    path.join(
      '/tmp/qwen',
      'channels',
      'daemon',
      'workspace-hash',
      'observed-contacts.json',
    ),
  );
  expect(daemonObservedContactsPath('/other')).toBe(
    path.join(
      '/tmp/qwen',
      'channels',
      'daemon',
      'other-hash',
      'observed-contacts.json',
    ),
  );
  expect(daemonObservedContactsPath('/workspace')).not.toBe(sessionsPath());
});

// 【補足】定期実行（loop / cron）の保存先 cron.json も、デーモン用はワークスペース別になり、
// 単独起動用の channelLoopPath() とは別ファイルであることを検証する。
it('isolates daemon loop stores by workspace hash', () => {
  expect(daemonChannelLoopPath('/workspace')).toBe(
    path.join('/tmp/qwen', 'channels', 'daemon', 'workspace-hash', 'cron.json'),
  );
  expect(daemonChannelLoopPath('/other')).toBe(
    path.join('/tmp/qwen', 'channels', 'daemon', 'other-hash', 'cron.json'),
  );
  expect(daemonChannelLoopPath('/workspace')).not.toBe(channelLoopPath());
  expect(daemonChannelLoopPath('/workspace')).not.toBe(sessionsPath());
});

// 【補足】チャネルインスタンス名に '/' や '..' が含まれていても、ディレクトリ名は安全な文字に置換された
// ラベル + 16 桁ハッシュになり、パストラバーサル（'/../' で上位ディレクトリへ抜けること）が起きないことを検証する。
// あわせて、同じ名前なら同じパス（決定的）、置換後のラベルが同じでも元の名前が違えばハッシュで区別される
// （'team/../bot' と 'team:../bot'）、ワークスペースが違えば別パス、という性質も確認する。
it('isolates daemon channel state by workspace and safe instance key', () => {
  const stateDir = daemonChannelStateDir('/workspace', 'team/../bot');

  expect(stateDir.replaceAll(path.sep, '/')).toMatch(
    /^\/tmp\/qwen\/channels\/daemon\/workspace-hash\/instances\/team_\.\._bot-[0-9a-f]{16}$/,
  );
  expect(stateDir.replaceAll(path.sep, '/')).not.toContain('/../');
  expect(daemonChannelStateDir('/workspace', 'team/../bot')).toBe(stateDir);
  expect(daemonChannelStateDir('/workspace', 'team:../bot')).not.toBe(stateDir);
  expect(daemonChannelStateDir('/other', 'team/../bot')).not.toBe(stateDir);
});

// 【補足】settings.json の channels 設定の解析を検証する。テスト間で環境変数が漏れないよう、
// 前後で使う環境変数を削除している。
describe('parseConfiguredChannels', () => {
  beforeEach(() => {
    delete process.env['TOKEN_LITERAL_VALUE'];
  });

  afterEach(() => {
    delete process.env['TEST_CHANNEL_TOKEN'];
    delete process.env['TOKEN_LITERAL_VALUE'];
  });

  // 【補足】起動対象に指定したチャネルが設定に無いとき、どこに何を書けばよいかを示すエラーになることを検証する。
  it('throws a clear error when a selected channel is missing config', async () => {
    await expect(
      parseConfiguredChannels({}, ['telegram'], { defaultCwd: '/workspace' }),
    ).rejects.toThrow(
      'Error in channel "telegram": channel is not configured. Add a "telegram" entry under "channels" in settings.json.',
    );
  });

  // 【補足】正常系: 設定がそのまま config に入り、cwd 未指定なら defaultCwd（絶対パス化）が補われることを検証する。
  it('parses configured channels', async () => {
    const parsed = await parseConfiguredChannels(
      {
        telegram: {
          type: 'telegram',
          token: 'secret',
        },
      },
      ['telegram'],
      { defaultCwd: '/workspace' },
    );

    expect(parsed).toEqual([
      expect.objectContaining({
        name: 'telegram',
        config: expect.objectContaining({
          type: 'telegram',
          token: 'secret',
          cwd: path.resolve('/workspace'),
        }),
      }),
    ]);
  });

  // 【補足】'$VAR' 形式で参照した環境変数が未設定なら、'$VAR' という文字列をトークンとして使わずに
  // 対処方法付きのエラーにすることを検証する（誤った認証情報で接続しようとするのを防ぐ）。
  it('rejects unresolved credential env vars', async () => {
    await expect(
      parseConfiguredChannels(
        {
          telegram: {
            type: 'telegram',
            token: '$TOKEN_LITERAL_VALUE',
          },
        },
        ['telegram'],
        { defaultCwd: '/workspace' },
      ),
    ).rejects.toThrow(
      'Error in channel "telegram": Environment variable TOKEN_LITERAL_VALUE is not set (referenced as $TOKEN_LITERAL_VALUE). Set the variable or remove the $ prefix to use a literal value.',
    );
  });

  // 【補足】環境変数は設定読み込みの時点ではなく解析時に展開されるので、settings 読み込み後に
  // （例: .env の読み込みで）設定された値でも使えることを検証する。
  it('resolves channel credentials from environment loaded after settings', async () => {
    process.env['TEST_CHANNEL_TOKEN'] = 'token-from-env';

    const parsed = await parseConfiguredChannels(
      {
        telegram: {
          type: 'telegram',
          token: '$TEST_CHANNEL_TOKEN',
        },
      },
      ['telegram'],
      { defaultCwd: '/workspace' },
    );

    expect(parsed[0]?.config.token).toBe('token-from-env');
  });
});

// 【補足】ツール実行の権限要求（permissionRequest）をチャネルへ中継する処理を検証する。
// 中継できない場合は必ず 'cancelled' で応答し、エージェントが承認待ちで止まらないことが要点。
describe('registerPermissionRelay', () => {
  // 【補足】本物のブリッジの代わりに EventEmitter に必要なメソッドのモックを足した偽物を作る。
  // Object.assign はオブジェクトにプロパティを追加して同じオブジェクトを返す（emit/on はそのまま使える）。
  function createBridge() {
    const emitter = new EventEmitter();
    return Object.assign(emitter, {
      availableCommands: [],
      newSession: vi.fn(),
      loadSession: vi.fn(),
      prompt: vi.fn(),
      cancelSession: vi.fn(),
      respondToPermission: vi.fn().mockResolvedValue(true),
    });
  }

  // 【補足】セッションに対応するチャネル（ルート）が無い場合、ログを出して権限要求をキャンセルすることを検証する。
  // stderr への書き込みは spyOn で横取りし、finally で元に戻す。キャンセルは非同期なので vi.waitFor で待つ。
  it('cancels permission requests when no route exists', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = createBridge();
    const router = { getTarget: vi.fn() };

    try {
      registerPermissionRelay(bridge, router as never, new Map());
      bridge.emit('permissionRequest', {
        requestId: 'req-1',
        sessionId: 'missing-session',
        request: {
          toolCall: {
            toolCallId: 'tool-1',
            kind: 'shell',
            title: 'Run command',
          },
          options: [],
        },
      });

      await vi.waitFor(() =>
        expect(bridge.respondToPermission).toHaveBeenCalledWith('req-1', {
          outcome: { outcome: 'cancelled' },
        }),
      );
      expect(stderr.mock.calls.join('')).toContain(
        'No route for session missing-session; cancelling permission req-1',
      );
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】ブリッジが respondToPermission を持たない（任意メソッド）場合でも、キャンセル処理が
  // 例外を投げずにログだけ出すことを検証する。
  it('does not crash cancelling permission requests without a responder', () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = createBridge();
    delete (bridge as { respondToPermission?: unknown }).respondToPermission;
    const router = { getTarget: vi.fn() };

    try {
      registerPermissionRelay(bridge, router as never, new Map());

      expect(() =>
        bridge.emit('permissionRequest', {
          requestId: 'req-1',
          sessionId: 'missing-session',
          request: {
            toolCall: {
              toolCallId: 'tool-1',
              kind: 'shell',
              title: 'Run command',
            },
            options: [],
          },
        }),
      ).not.toThrow();
      expect(stderr.mock.calls.join('')).toContain(
        'No route for session missing-session; cancelling permission req-1',
      );
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】チャネルへの送信（dispatchPermissionRequest）が失敗（Promise が reject）した場合もキャンセルすることを検証する。
  it('cancels permission requests when channel dispatch fails', async () => {
    const bridge = createBridge();
    const router = {
      getTarget: vi.fn(() => ({ channelName: 'telegram', chatId: 'chat1' })),
    };
    const channel = {
      dispatchPermissionRequest: vi
        .fn()
        .mockRejectedValue(new Error('send failed')),
      dispatchPermissionResolved: vi.fn(),
    };

    registerPermissionRelay(
      bridge,
      router as never,
      new Map([['telegram', channel as never]]),
    );
    bridge.emit('permissionRequest', {
      requestId: 'req-1',
      sessionId: 'session-1',
      request: {
        toolCall: {
          toolCallId: 'tool-1',
          kind: 'shell',
          title: 'Run command',
        },
        options: [],
      },
    });

    await vi.waitFor(() =>
      expect(bridge.respondToPermission).toHaveBeenCalledWith('req-1', {
        outcome: { outcome: 'cancelled' },
      }),
    );
  });

  // 【補足】ルートはあるが、ルートが指すチャネル名が起動中のチャネル一覧に無い場合、
  // チャネル名入りのログを出してキャンセルすることを検証する。
  it('logs before cancelling permission requests with no channel', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = createBridge();
    const router = {
      getTarget: vi.fn(() => ({ channelName: 'telegram', chatId: 'chat1' })),
    };

    try {
      registerPermissionRelay(bridge, router as never, new Map());
      bridge.emit('permissionRequest', {
        requestId: 'req-1',
        sessionId: 'session-1',
        request: {
          toolCall: {
            toolCallId: 'tool-1',
            kind: 'shell',
            title: 'Run command',
          },
          options: [],
        },
      });

      await vi.waitFor(() =>
        expect(bridge.respondToPermission).toHaveBeenCalledWith('req-1', {
          outcome: { outcome: 'cancelled' },
        }),
      );
      expect(stderr.mock.calls.join('')).toContain(
        'No channel "telegram" for session session-1; cancelling permission req-1',
      );
    } finally {
      stderr.mockRestore();
    }
  });

  // 【補足】権限要求が解決した（permissionResolved）通知は、ルートに関係なく全チャネルへ配られることを検証する。
  it('broadcasts resolved permission requests to channels', () => {
    const bridge = createBridge();
    const channel = {
      dispatchPermissionResolved: vi.fn(),
    };

    registerPermissionRelay(
      bridge,
      { getTarget: vi.fn() } as never,
      new Map([['telegram', channel as never]]),
    );
    bridge.emit('permissionResolved', {
      requestId: 'req-1',
      outcome: { outcome: 'cancelled' },
    });

    expect(channel.dispatchPermissionResolved).toHaveBeenCalledWith({
      requestId: 'req-1',
      outcome: { outcome: 'cancelled' },
    });
  });
});

// 【補足】バックグラウンドタスク（サブエージェント等）の最終応答（backgroundResponse イベント）を、
// セッションに紐づくチャネルへ中継する処理を検証する。
describe('registerBackgroundResponseRelay', () => {
  // 【補足】正常系: セッション ID・本文・コンテキスト（タスク ID・状態等）がそのまま
  // dispatchBackgroundResponse に渡されることを検証する。実行中のプロンプト応答には混ぜず、別経路で届ける。
  it('routes the final background response without joining the active prompt', async () => {
    const bridge = new EventEmitter();
    const router = {
      getTarget: vi.fn(() => ({
        channelName: 'telegram',
        chatId: 'chat1',
      })),
    };
    const channel = {
      dispatchBackgroundResponse: vi.fn().mockResolvedValue(undefined),
    };

    registerBackgroundResponseRelay(
      bridge as never,
      router as never,
      new Map([['telegram', channel as never]]),
    );
    const context = {
      taskId: 'agent-1',
      status: 'completed',
      kind: 'agent',
      turnComplete: true,
    };
    bridge.emit(
      'backgroundResponse',
      'session-1',
      'Background final answer.',
      context,
    );

    await vi.waitFor(() => {
      expect(channel.dispatchBackgroundResponse).toHaveBeenCalledWith(
        'session-1',
        'Background final answer.',
        context,
      );
    });
  });

  // 【補足】以下 3 件は異常系: ルート無し・チャネル無し・送信失敗のそれぞれで、例外にせずログを出すことを検証する。
  it('logs when no route exists for the background response', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new EventEmitter();
    const router = { getTarget: vi.fn() };

    try {
      registerBackgroundResponseRelay(
        bridge as never,
        router as never,
        new Map(),
      );
      bridge.emit(
        'backgroundResponse',
        'session-1',
        'Background final answer.',
      );

      await vi.waitFor(() => {
        expect(stderr.mock.calls.join('')).toContain(
          'No route for background response from session session-1',
        );
      });
    } finally {
      stderr.mockRestore();
    }
  });

  it('logs when the channel is not found for the background response', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new EventEmitter();
    const router = {
      getTarget: vi.fn(() => ({
        channelName: 'telegram',
        chatId: 'chat1',
      })),
    };

    try {
      registerBackgroundResponseRelay(
        bridge as never,
        router as never,
        new Map(),
      );
      bridge.emit(
        'backgroundResponse',
        'session-1',
        'Background final answer.',
      );

      await vi.waitFor(() => {
        expect(stderr.mock.calls.join('')).toContain(
          'No channel "telegram" for background response from session session-1',
        );
      });
    } finally {
      stderr.mockRestore();
    }
  });

  it('logs when dispatchBackgroundResponse rejects', async () => {
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const bridge = new EventEmitter();
    const router = {
      getTarget: vi.fn(() => ({
        channelName: 'telegram',
        chatId: 'chat1',
      })),
    };
    const channel = {
      dispatchBackgroundResponse: vi
        .fn()
        .mockRejectedValue(new Error('network down')),
    };

    try {
      registerBackgroundResponseRelay(
        bridge as never,
        router as never,
        new Map([['telegram', channel as never]]),
      );
      bridge.emit(
        'backgroundResponse',
        'session-1',
        'Background final answer.',
      );

      await vi.waitFor(() => {
        expect(stderr.mock.calls.join('')).toContain(
          'Background response relay failed for session session-1',
        );
      });
    } finally {
      stderr.mockRestore();
    }
  });
});

// 【補足】エージェントのセッションが終了（sessionDied）したときの後始末を検証する。
describe('registerSessionCleanup', () => {
  // 【補足】該当チャネルが見つからない場合でも、ルーター自身の handleSessionDied を 1 回だけ呼んで
  // ルーティング状態（会話とセッションの対応）を更新することを検証する。
  it('updates routing state when no channel matches the dead session', () => {
    const bridge = new EventEmitter();
    const router = {
      getTarget: vi.fn(),
      handleSessionDied: vi.fn(),
    };

    registerSessionCleanup(bridge as never, router as never, new Map());
    bridge.emit('sessionDied', { sessionId: 'session-1' });

    expect(router.handleSessionDied).toHaveBeenCalledTimes(1);
    expect(router.handleSessionDied).toHaveBeenCalledWith('session-1');
  });
});
