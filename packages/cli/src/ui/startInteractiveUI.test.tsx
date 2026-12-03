// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pins the session-registry wiring in startInteractiveUI: registration
 * arguments, cleanup armed only on success, and failures swallowed.
 * Deleting the import or the registration block keeps every other test
 * green — without this file, interactive sessions could silently stop
 * appearing in `qwen sessions ps` (or never disappear from it).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render as renderDom, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { Config } from '@qwen-code/qwen-code-core';
import { SettingScope, type LoadedSettings } from '../config/settings.js';
import type { InitializationResult } from '../core/initializer.js';

// 【補足】このファイルの役割（上のヘッダー説明の訳を含む）:
// ./startInteractiveUI.tsx の startInteractiveUI() のうち、セッションレジストリ（実行中の qwen
// セッション一覧。`qwen sessions ps` や /peers で使う）への登録まわりの配線を固定する。
// 検証するのは「登録の引数」「後始末（cleanup）は登録が成功した場合にだけ有効になること」
// 「失敗しても例外を飲み込んで起動を止めないこと」。import や登録ブロックを消しても他のテストは
// すべて通ってしまうため、このファイルが無いと対話セッションが `qwen sessions ps` に
// 黙って表示されなくなる（あるいは一覧から消えなくなる）。
// 後半はクロスセッションメッセージング（他の qwen セッションとメッセージをやり取りする受信箱
// ＝peer inbox）の起動条件・設定の受け渡し・失敗表示・終了時の後始末を検証する。
// 方針: Ink の描画・各種 Context Provider・クリーンアップ登録・PeerMessaging などをすべて
// モックし、startInteractiveUI() が依存先に「何を渡したか」だけを確認する。

// 【補足】vi.hoisted() で作るモックは、巻き上げられる vi.mock() ファクトリから参照できる。
// registerSession: セッションレジストリへの登録関数（core パッケージ）のモック。
const registerSession = vi.hoisted(() => vi.fn());

/**
 * What `registerSession` reports for the interactive UI: the record
 * landed, in the one shared slot a single-session process owns.
 *
 * 日本語
 * 対話 UI に対して `registerSession` が返す結果: レコードは書き込まれ、単一セッションの
 * プロセスが所有する 1 つの共有スロット（'shared'）に入った。
 */
const REGISTERED = { registered: true, slot: 'shared' };
// 【補足】registerCleanup: 終了時クリーンアップの登録（呼び出し順と登録された関数を検証する）。
// inkRender: Ink の render に渡された React 要素を記録する（後で jsdom で描画し直して中身を確認）。
// lastPeerInboxFailure: core の getLastPeerInboxFailure() が返す「直近の受信箱バインド失敗」。
// observedPeerInboxFailure: モックした AppContainer 内で usePeerInboxFailure() が見た値。
const registerCleanup = vi.hoisted(() => vi.fn());
const inkRender = vi.hoisted(() => vi.fn());
const lastPeerInboxFailure = vi.hoisted(() => ({ value: null as unknown }));
const observedPeerInboxFailure = vi.hoisted(() => ({
  value: null as unknown,
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    registerSession: (...args: unknown[]) => registerSession(...args),
    getLastPeerInboxFailure: () => lastPeerInboxFailure.value,
  };
});

// 【補足】Ink の render は端末に描画せず、渡された要素を記録するだけにする。
vi.mock('ink', () => ({
  render: (element: ReactElement) => {
    inkRender(element);
    return { unmount: vi.fn() };
  },
}));

// 【補足】巨大なアプリ本体（AppContainer）は、PeerInboxFailure Context の値を記録するだけの
// 空コンポーネントに置き換える。これで「失敗情報が UI まで届いたか」を観測できる。
vi.mock('./AppContainer.js', async () => {
  const React = await import('react');
  const { usePeerInboxFailure } = await import(
    '../peerMessaging/PeerMessagingContext.js'
  );
  return {
    AppContainer: () => {
      observedPeerInboxFailure.value = usePeerInboxFailure();
      return React.createElement('div');
    },
  };
});

// 【補足】以下の各 Provider は子要素をそのまま返すだけのダミー（React.Fragment）に置き換え、
// 本物の初期化処理（キー入力の購読など）を走らせないようにする。
vi.mock('./contexts/KeypressContext.js', async () => {
  const React = await import('react');
  return {
    KeypressProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };
});

vi.mock('./contexts/SessionContext.js', async () => {
  const React = await import('react');
  return {
    SessionStatsProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };
});

vi.mock('./contexts/VimModeContext.js', async () => {
  const React = await import('react');
  return {
    VimModeProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };
});

vi.mock('./contexts/AgentViewContext.js', async () => {
  const React = await import('react');
  return {
    AgentViewProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };
});

vi.mock('./contexts/BackgroundTaskViewContext.js', async () => {
  const React = await import('react');
  return {
    BackgroundTaskViewProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };
});

vi.mock('./hooks/useKittyKeyboardProtocol.js', () => ({
  useKittyKeyboardProtocol: () => ({ enabled: false }),
}));

vi.mock('./components/shared/ErrorBoundary.js', async () => {
  const React = await import('react');
  return {
    ErrorBoundary: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
    consumeLastRenderError: () => null,
  };
});

vi.mock('../utils/cleanup.js', () => ({
  registerCleanup: (...args: unknown[]) => registerCleanup(...args),
  runExitCleanup: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../utils/version.js', () => ({
  getCliVersion: vi.fn(() => Promise.resolve('9.9.9')),
}));

vi.mock('../startup/startup-prefetch.js', () => ({
  startPostRenderPrefetches: vi.fn(),
}));

vi.mock('../utils/earlyInputCapture.js', () => ({
  stopAndGetCapturedInput: vi.fn(() => ''),
}));

// 【補足】PeerMessaging.start（受信箱の起動）のモック。渡されたオプション（コールバック群）を
// mock.calls から取り出して、正しく配線されているかを検証する。
const peerMessagingStart = vi.hoisted(() => vi.fn());

vi.mock('../peerMessaging/peer-messaging.js', () => ({
  PeerMessaging: {
    start: (...args: unknown[]) => peerMessagingStart(...args),
  },
}));

// 【補足】トップレベル await による動的 import。すべての vi.mock() が適用された後で
// テスト対象を読み込むことを明示している（ESM ではトップレベル await が使える）。
const { startInteractiveUI } = await import('./startInteractiveUI.js');

// 【補足】Config に、テストで vi.fn() として検証したいメソッドの型を交差型（&）で足したもの。
type TestConfig = Config & {
  trackSessionRegistration: ReturnType<typeof vi.fn>;
  unregisterSessionRegistry: ReturnType<typeof vi.fn>;
  whenSessionRegistered: ReturnType<typeof vi.fn>;
  updateSessionRegistryIpcPath: ReturnType<typeof vi.fn>;
};

// The gate reads the two session-level suppressions off the Config, so the
// double models them. Neither is in force unless a case says so: the
// settings argument these suites pass is what the gate otherwise defers to.
// ゲート（メッセージングを有効にするかの判定）は、セッション単位の 2 つの抑止
// （safe mode と bare mode）を Config から読むので、このテストダブルもそれを模倣する。
// テストケースが指定しない限りどちらも無効で、その場合ゲートは各スイートが渡す settings 引数に従う。
// 【補足】trackSessionRegistration は登録 Promise を受け取るだけ。`.catch(() => undefined)` で
// 失敗時の未処理 Promise 拒否（unhandled rejection）警告を防いでいる。
function makeConfig(
  suppression: { isSafeMode?: boolean; getBareMode?: boolean } = {},
): TestConfig {
  const trackSessionRegistration = vi.fn((registration: Promise<unknown>) => {
    void registration.catch(() => undefined);
  });
  return {
    getSessionId: () => 'session-123',
    getTargetDir: () => '/work/app',
    getScreenReader: () => false,
    getChatRecordingService: () => undefined,
    isTelemetryInitializationDeferred: () => false,
    getApprovalMode: () => 'default',
    isSafeMode: () => suppression.isSafeMode === true,
    getBareMode: () => suppression.getBareMode === true,
    trackSessionRegistration,
    whenSessionRegistered: vi.fn().mockResolvedValue(true),
    updateSessionRegistryIpcPath: vi.fn().mockResolvedValue(undefined),
    unregisterSessionRegistry: vi.fn().mockResolvedValue(undefined),
  } as unknown as TestConfig;
}

// Messaging is on by default, and on it adds its own teardown entry; these
// suites count the registry pair alone, so they turn it off explicitly.
// The cross-session suite below is where "unset" is exercised.
// メッセージングは既定で有効で、有効だと独自の後始末エントリが 1 つ増える。この設定を使う
// スイートはレジストリ関連の 2 つ（端末後始末 + 登録解除）だけを数えたいので、明示的にオフにする。
// 「未設定」の場合の挙動は下のクロスセッションのスイートで検証する。
const settings = {
  merged: {
    ui: { hideWindowTitle: true },
    agents: { crossSessionMessaging: false },
  },
} as unknown as LoadedSettings;

// 【補足】agents.crossSessionMessaging キーそのものが無い設定（既定値＝有効として扱われるべき）。
const settingsWithoutTheKey = {
  merged: { ui: { hideWindowTitle: true } },
} as unknown as LoadedSettings;

const initializationResult = {
  authError: null,
  themeError: null,
  shouldOpenAuthDialog: false,
  memoryFileCount: 0,
} as InitializationResult;

// 【補足】startInteractiveUI() を既定の引数で呼ぶヘルパー。
async function start(
  config: Config = makeConfig(),
  used: LoadedSettings = settings,
): Promise<void> {
  await startInteractiveUI(config, used, [], '/work/app', initializationResult);
}

describe('startInteractiveUI session registration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('registers the session with its id, target dir, CLI version, and kind', async () => {
    registerSession.mockResolvedValue(REGISTERED);
    const config = makeConfig();

    await start(config);

    // `kind` is stated rather than left to the default: this is the one
    // registrant a listing describes as someone sitting at a terminal,
    // and it is the only place that claim is made.
    // `kind` は既定値任せにせず明示する。一覧で「端末の前に人が座っている」と表示される
    // 登録者はこれだけで、その主張をしているのはここだけだからである。
    // 【補足】'tui' 以外（ヘッドレス実行や ACP 経由など）は別の kind で登録される【推測】。
    expect(registerSession).toHaveBeenCalledWith({
      sessionId: 'session-123',
      cwd: '/work/app',
      qwenVersion: '9.9.9',
      kind: 'tui',
    });
    expect(config.trackSessionRegistration).toHaveBeenCalledTimes(1);
    await expect(
      config.trackSessionRegistration.mock.calls[0]?.[0],
    ).resolves.toEqual(REGISTERED);
  });

  // 【補足】クリーンアップの登録順の確認。1 つ目は端末の後始末（Ink のアンマウント等）、
  // 2 つ目がレジストリからの登録解除（unregisterSessionRegistry）。登録順に実行されるので、
  // 端末の復元が登録解除（HOME への書き込みで詰まる可能性がある）に先行する。
  it('arms teardown before serialized registry cleanup', async () => {
    registerSession.mockResolvedValue(REGISTERED);
    const config = makeConfig();
    await start(config);

    expect(registerCleanup).toHaveBeenCalledTimes(2);
    const armUnregister = registerCleanup.mock
      .calls[1]?.[0] as () => Promise<void> | void;
    await armUnregister();
    expect(config.unregisterSessionRegistry).toHaveBeenCalledTimes(1);
  });

  // 【補足】登録が永遠に終わらない（resolve されない Promise）場合でも、startInteractiveUI() は
  // 待たずに戻ることを、50ms のタイムアウトとの Promise.race で確認する。
  // HOME が遅いネットワークドライブ等でも UI の起動を止めないため。
  it('does not await a stalled registration before returning startup', async () => {
    registerSession.mockReturnValue(new Promise(() => undefined));
    const config = makeConfig();

    const result = await Promise.race([
      start(config).then(() => 'started'),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve('timed-out'), 50),
      ),
    ]);

    expect(result).toBe('started');
    expect(registerCleanup).toHaveBeenCalledTimes(2);
  });

  // 【補足】登録が失敗（例: HOME が読み取り専用）しても起動は正常に完了する。
  it('tracks a registration rejection without aborting startup', async () => {
    registerSession.mockRejectedValue(new Error('read-only home'));
    const config = makeConfig();

    await expect(start(config)).resolves.toBeUndefined();
    expect(config.trackSessionRegistration).toHaveBeenCalledTimes(1);
  });
});

// 【補足】クロスセッションメッセージング（他の qwen セッションからメッセージを受け取る受信箱）の
// 起動条件と、PeerMessaging.start() に渡すコールバックの配線を検証するスイート。
describe('startInteractiveUI cross-session messaging', () => {
  // Turned on by hand: the user scope wrote it, so the merged value is
  // true and the opt-in reader sees it too.
  // ユーザーが手で有効にした状態: ユーザースコープの設定に書かれているので、マージ後の値も true で、
  // 「明示的にオプトインしたか」を判定する処理からも見える。
  const enabledSettings = {
    merged: {
      ui: { hideWindowTitle: true },
      agents: { crossSessionMessaging: true },
    },
    user: { settings: { agents: { crossSessionMessaging: true } } },
  } as unknown as LoadedSettings;

  beforeEach(() => {
    vi.clearAllMocks();
    lastPeerInboxFailure.value = null;
    observedPeerInboxFailure.value = null;
    registerSession.mockResolvedValue(REGISTERED);
    peerMessagingStart.mockResolvedValue({
      close: vi.fn().mockResolvedValue(undefined),
    });
  });

  it('wires the session-id pin and the misaddressed self-heal', async () => {
    // The only production wiring of either: the gate reads getSessionId to
    // judge a frame's pin, and answers a misaddressed one by reasserting
    // the registry record. Asserting PeerMessaging.start was called says
    // nothing about the two callbacks, so either could be dropped without
    // a test noticing.
    // どちらも本番コードで配線しているのはここだけ。ゲートは getSessionId を読んで受信フレームの
    // 宛先固定（pin）を判定し、宛先違いのフレームにはレジストリレコードを再主張して応える。
    // PeerMessaging.start が呼ばれたことを確認するだけでは 2 つのコールバックについて何も分からず、
    // どちらかが消えてもテストは気付かない。
    const reassertSessionRegistryRecord = vi.fn().mockResolvedValue(undefined);
    const config = Object.assign(makeConfig(), {
      reassertSessionRegistryRecord,
    });

    await start(config, enabledSettings);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());

    const options = peerMessagingStart.mock.calls[0]?.[0] as {
      getSessionId: () => string;
      reassertSessionRecord: () => Promise<void>;
    };
    expect(options.getSessionId()).toBe('session-123');
    await options.reassertSessionRecord();
    expect(reassertSessionRegistryRecord).toHaveBeenCalledTimes(1);
  });

  it('wires the hold lifetime setting into the gate', async () => {
    // The only production wiring of the setting. Dropping the property
    // type-checks -- it is optional -- and the gate then falls into its
    // `undefined` -> default branch, so a user who sets `never` (the
    // documented escape hatch) or `1m` silently gets five minutes and
    // messages dropped on a schedule they cannot change.
    // この設定を本番で配線しているのはここだけ。プロパティを消しても任意項目なので型検査は通り、
    // ゲートは `undefined` → 既定値の分岐に入る。すると `never`（ドキュメント記載の回避策）や `1m` を
    // 設定したユーザーが、黙って 5 分の既定値にされ、変更できないスケジュールでメッセージが破棄される。
    // 【補足】crossSessionHeldExpiry は「保留したメッセージの有効期限」。'1m' → 60000ms、'never' → null。
    const settingsWith = (crossSessionHeldExpiry: string) =>
      ({
        merged: {
          ui: { hideWindowTitle: true },
          agents: { crossSessionMessaging: true, crossSessionHeldExpiry },
        },
      }) as unknown as LoadedSettings;

    await start(makeConfig(), settingsWith('1m'));
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());
    const minute = peerMessagingStart.mock.calls[0]?.[0] as {
      getHeldExpiryMs: () => number | null;
    };
    expect(minute.getHeldExpiryMs()).toBe(60_000);

    vi.clearAllMocks();
    peerMessagingStart.mockResolvedValue({
      close: vi.fn().mockResolvedValue(undefined),
    });

    await start(makeConfig(), settingsWith('never'));
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());
    const never = peerMessagingStart.mock.calls[0]?.[0] as {
      getHeldExpiryMs: () => number | null;
    };
    expect(never.getHeldExpiryMs()).toBeNull();
  });

  // 【補足】受信ポリシー（crossSessionInbound: 自動受理か保留か）が、どの設定スコープ
  // （ユーザー / ワークスペース等）から来たかをゲートに伝えることを確認する。ここでは信頼済み
  // ワークスペースの設定に 'hold' が書かれているので 'workspace' になる。
  it('wires the effective inbound-policy scope into the gate', async () => {
    const settings = {
      merged: {
        ui: { hideWindowTitle: true },
        agents: {
          crossSessionMessaging: true,
          crossSessionInbound: 'hold',
        },
      },
      isTrusted: true,
      workspaceSettingsActive: true,
      forScope: (scope: SettingScope) => ({
        settings:
          scope === SettingScope.Workspace
            ? { agents: { crossSessionInbound: 'hold' } }
            : {},
      }),
    } as unknown as LoadedSettings;

    await start(makeConfig(), settings);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());
    const options = peerMessagingStart.mock.calls[0]?.[0] as {
      getPolicyScope: () => string | undefined;
    };
    expect(options.getPolicyScope()).toBe('workspace');
  });

  it('forwards the inbox token, not only the address, into the record', async () => {
    // Regressing this callback to `(ipcPath) => …(ipcPath)` type-checks —
    // fewer parameters is assignable — and every record would then
    // advertise an address with no token: peers resolve it, fail to
    // authenticate, and every send is dropped while still reporting 'sent'.
    // このコールバックを `(ipcPath) => …(ipcPath)` に退行させても型検査は通る（引数が少ない関数は
    // 代入可能なため）。そうなるとすべてのレコードがトークンなしのアドレスを公開し、相手はアドレスを
    // 解決できても認証に失敗し、送信は 'sent' と報告されながらすべて破棄される。
    // 【補足】TypeScript では引数の少ない関数を、引数の多い関数型の変数に代入できる（Java のメソッド
    // シグネチャ一致より緩い）ため、型だけでは検出できない。
    const config = makeConfig();

    await start(config, enabledSettings);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());

    const options = peerMessagingStart.mock.calls[0]?.[0] as {
      updateSessionRegistryIpcPath: (
        ipcPath: string | undefined,
        ipcToken?: string,
      ) => Promise<void>;
    };
    await options.updateSessionRegistryIpcPath('/run/self.sock', 'tok-abc');
    expect(config.updateSessionRegistryIpcPath).toHaveBeenCalledWith(
      '/run/self.sock',
      'tok-abc',
    );
  });

  it('reads the session id live, so /clear moves the pin with the session', async () => {
    // `startNewSession` reassigns Config's session id in place, so /clear,
    // /new and /resume all leave the same Config answering with a new id.
    // A callback that captured the id at startup would keep judging frames
    // against the session the user just left: envelopes addressed to the
    // successor read as misaddressed, and stale ones aimed at the dead id
    // are admitted. Asserting a single call cannot tell the two wirings
    // apart — only a second call after the id moves can.
    //
    // 日本語
    // `startNewSession` は Config のセッション ID をその場で書き換えるので、/clear・/new・/resume の
    // 後も同じ Config が新しい ID を返す。起動時の ID をキャプチャしたコールバックは、ユーザーが
    // 離れたセッションを基準にフレームを判定し続けてしまう: 後継セッション宛ての封筒は宛先違いと
    // 判定され、終了したセッション ID 宛ての古いものは受理される。1 回呼ぶだけでは 2 つの配線の
    // 違いは分からず、ID が変わった後にもう一度呼んで初めて区別できる。
    let sessionId = 'session-before-clear';
    const config = Object.assign(makeConfig(), {
      getSessionId: () => sessionId,
      reassertSessionRegistryRecord: vi.fn().mockResolvedValue(undefined),
    });

    await start(config, enabledSettings);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());

    const options = peerMessagingStart.mock.calls[0]?.[0] as {
      getSessionId: () => string;
    };
    expect(options.getSessionId()).toBe('session-before-clear');

    sessionId = 'session-after-clear';
    expect(options.getSessionId()).toBe('session-after-clear');
  });

  // 【補足】設定で明示的にオフ（crossSessionMessaging: false）なら受信箱を作らない。
  it('does not bind an inbox when the setting is off', async () => {
    const config = makeConfig();

    await start(config);
    await vi.waitFor(() =>
      expect(config.trackSessionRegistration).toHaveBeenCalled(),
    );

    expect(config.whenSessionRegistered).not.toHaveBeenCalled();
    expect(peerMessagingStart).not.toHaveBeenCalled();
    // No inbox, no extra teardown: the registry pair is still all there is.
    // 受信箱がないので追加の後始末もない。クリーンアップはレジストリ関連の 2 つだけ。
    expect(registerCleanup).toHaveBeenCalledTimes(2);
  });

  it('binds an inbox when nothing set the key: on is the default', async () => {
    // Merged settings carry only what a scope wrote, so the schema default
    // never reaches this code as a value. An unset key has to mean on here,
    // or the default would be on in the docs and off in practice.
    // マージ済み設定にはいずれかのスコープが書いた値しか入らないので、スキーマの既定値は
    // 値としてこのコードに届かない。ここで未設定のキーを「オン」と解釈しないと、ドキュメント上は
    // 既定オンなのに実際はオフになってしまう。
    const config = makeConfig();

    await start(config, settingsWithoutTheKey);

    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalledTimes(1));
  });

  it('waits for registration to be queued before binding', async () => {
    // The inbox advertises itself by patching the session's registry
    // record, and a patch against a record that does not exist yet is
    // dropped silently. Binding before registration is queued would
    // therefore leave the session unreachable with no error anywhere.
    // 受信箱はセッションのレジストリレコードを書き換えて自分を公開するが、まだ存在しない
    // レコードへの書き換えは黙って捨てられる。登録がキューに積まれる前にバインドすると、
    // どこにもエラーが出ないままセッションに到達できなくなる。
    // 【補足】whenSessionRegistered が呼ばれた時点で trackSessionRegistration が呼ばれ済みかを記録する。
    const config = makeConfig();
    let trackedFirst = false;
    config.whenSessionRegistered.mockImplementation(async () => {
      trackedFirst = config.trackSessionRegistration.mock.calls.length > 0;
      return true;
    });

    await start(config, enabledSettings);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalledTimes(1));

    expect(trackedFirst).toBe(true);
  });

  // 【補足】登録自体が失敗した（whenSessionRegistered が false）なら、公開先がないので受信箱を作らない。
  it('skips the inbox when the session never registered', async () => {
    const config = makeConfig();
    config.whenSessionRegistered.mockResolvedValue(false);

    await start(config, enabledSettings);
    await vi.waitFor(() =>
      expect(config.whenSessionRegistered).toHaveBeenCalled(),
    );

    expect(peerMessagingStart).not.toHaveBeenCalled();
  });

  // 【補足】受信箱の起動に失敗（start が null を返す）した場合、core が記録した失敗理由
  // （権限不足など）が PeerInboxFailure Context 経由で UI に届くことを確認する。
  // 手順: Ink の render に渡された要素ツリーを取り出し、jsdom 上で描画し直して、
  // モックの AppContainer が観測した値を検証する。
  it('provides the recorded bind failure when inbox startup fails', async () => {
    const failure = {
      cause: 'permission',
      socketPath: '/run/user/1000/qwen-socks/1.sock',
      detail: 'EACCES',
      hint: 'Choose a directory you own.',
      attempts: 3,
    };
    lastPeerInboxFailure.value = failure;
    peerMessagingStart.mockResolvedValue(null);

    await start(makeConfig(), enabledSettings);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());
    const appTree = inkRender.mock.calls[0]?.[0] as ReactElement;
    const mounted = renderDom(appTree);
    try {
      await waitFor(() =>
        expect(observedPeerInboxFailure.value).toEqual(failure),
      );
    } finally {
      mounted.unmount();
    }
  });

  // 【補足】起動 → 要素ツリーを jsdom で描画 → 20ms 待ってから、UI が受け取った失敗情報を返すヘルパー。
  async function observeFailureAfterStart(
    used: LoadedSettings,
  ): Promise<unknown> {
    await start(makeConfig(), used);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());
    const appTree = inkRender.mock.calls[0]?.[0] as ReactElement;
    const mounted = renderDom(appTree);
    try {
      // Give the provider a turn to publish whatever it decided to.
      // Provider が決めた値を公開するまで、1 回分の待ち時間を与える。
      await new Promise((resolve) => setTimeout(resolve, 20));
      return observedPeerInboxFailure.value;
    } finally {
      mounted.unmount();
    }
  }

  // 【補足】Windows など、受信箱の自動パスに対応していないプラットフォームでの失敗情報。
  const unsupportedPlatform = {
    cause: 'unsupported_platform',
    socketPath: 'C:\\Users\\me\\qwen-socks\\1.sock',
    detail: 'automatic peer inbox paths are not supported on Windows',
    hint: 'Disable cross-session messaging for this session.',
    attempts: 1,
  };

  it('keeps an unsupported platform quiet when nothing set the key', async () => {
    // On by default means every user of a platform without a transport
    // would otherwise be greeted with a failure about a feature they
    // never asked for.
    // 既定でオンなので、黙らせないと、通信手段のないプラットフォームの全ユーザーが、
    // 頼んでもいない機能の失敗メッセージを見せられることになる。
    lastPeerInboxFailure.value = unsupportedPlatform;
    peerMessagingStart.mockResolvedValue(null);

    expect(await observeFailureAfterStart(settingsWithoutTheKey)).toBeNull();
  });

  // 【補足】ユーザー自身が明示的に有効にした場合は、未対応プラットフォームであることを伝える。
  it('says an unsupported platform to a user who turned the switch on', async () => {
    lastPeerInboxFailure.value = unsupportedPlatform;
    peerMessagingStart.mockResolvedValue(null);

    expect(await observeFailureAfterStart(enabledSettings)).toEqual(
      unsupportedPlatform,
    );
  });

  it('keeps an unsupported platform quiet when only an operator default turned the switch on', async () => {
    // The merged value is true, but nobody at this session wrote it: a
    // fleet's system-defaults file is not an opt-in by hand.
    // マージ後の値は true だが、このセッションの誰かが書いたわけではない。組織が配布する
    // system-defaults ファイルは、手動でのオプトインではない。
    lastPeerInboxFailure.value = unsupportedPlatform;
    peerMessagingStart.mockResolvedValue(null);
    const operatorOn = {
      merged: {
        ui: { hideWindowTitle: true },
        agents: { crossSessionMessaging: true },
      },
      systemDefaults: {
        settings: { agents: { crossSessionMessaging: true } },
      },
    } as unknown as LoadedSettings;

    expect(await observeFailureAfterStart(operatorOn)).toBeNull();
  });

  it('says a real bind failure even when nothing set the key', async () => {
    // Unreachable is unreachable whoever asked for the inbox: this line
    // is the only place the user learns their session cannot be messaged.
    // 誰が受信箱を求めたかに関わらず、到達不能は到達不能である。この表示は、ユーザーが自分の
    // セッションにメッセージを送れないと知る唯一の手段である。
    // 【補足】権限不足など「本当の」失敗は、設定が未設定（既定オン）でも表示する。
    const failure = {
      cause: 'permission',
      socketPath: '/run/user/1000/qwen-socks/1.sock',
      detail: 'EACCES',
      hint: 'Choose a directory you own.',
      attempts: 3,
    };
    lastPeerInboxFailure.value = failure;
    peerMessagingStart.mockResolvedValue(null);

    expect(await observeFailureAfterStart(settingsWithoutTheKey)).toEqual(
      failure,
    );
  });

  // 【補足】受信箱が有効ならクリーンアップは 3 つ（端末後始末、受信箱の close、登録解除）になり、
  // 2 つ目（calls[1]）を実行すると受信箱が閉じられる（ソケットファイルを残さないため）。
  it('closes the inbox from exit cleanup', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    peerMessagingStart.mockResolvedValue({ close });
    const config = makeConfig();

    await start(config, enabledSettings);
    await vi.waitFor(() => expect(peerMessagingStart).toHaveBeenCalled());

    expect(registerCleanup).toHaveBeenCalledTimes(3);
    const closeInbox = registerCleanup.mock
      .calls[1]?.[0] as () => Promise<void> | void;
    await closeInbox();
    expect(close).toHaveBeenCalledTimes(1);
  });

  // 【補足】競合状態のテスト: 登録完了を待っている間に終了処理が始まった場合、その後で
  // 登録が完了しても受信箱を起動しないこと。finishRegistration に resolve 関数を取り出しておき、
  // 「終了開始 → 登録完了」の順をテストから制御している。
  it('does not start an inbox after exit cleanup begins', async () => {
    let finishRegistration!: (registered: boolean) => void;
    const config = makeConfig();
    config.whenSessionRegistered.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finishRegistration = resolve;
        }),
    );

    await start(config, enabledSettings);
    await vi.waitFor(() =>
      expect(config.whenSessionRegistered).toHaveBeenCalled(),
    );

    const closeInbox = registerCleanup.mock
      .calls[1]?.[0] as () => Promise<void> | void;
    const cleanup = Promise.resolve(closeInbox());
    finishRegistration(true);
    await cleanup;

    expect(peerMessagingStart).not.toHaveBeenCalled();
  });

  // Both suppressions rather than one: a gate answering only for safe mode
  // would leave `--bare` binding an inbox and publishing its socket path, in
  // the mode documented as skipping implicit startup work.
  // 抑止は 1 つではなく両方を検証する。safe mode にしか反応しないゲートだと、暗黙の起動処理を
  // 省くとドキュメントに書かれた `--bare` モードで、受信箱をバインドしてソケットパスを公開してしまう。
  it.each([
    ['safe mode', { isSafeMode: true }],
    ['bare mode', { getBareMode: true }],
  ])(
    'does not bind when the session runs in %s whatever the setting says',
    async (_label, suppression) => {
      const config = makeConfig(suppression);

      await start(config, enabledSettings);

      expect(config.whenSessionRegistered).not.toHaveBeenCalled();
      expect(peerMessagingStart).not.toHaveBeenCalled();
    },
  );

  it('does not explain a bind failure for an inbox a suppressed session never asked for', async () => {
    // The null a suppressed session publishes is deliberate, not a failure.
    // Gating this branch on the setting alone would hand the user a cause
    // that never happened — the same invented-cause defect `/peers` had,
    // one file over. A leftover failure from an earlier bind is what makes
    // that reachable rather than theoretical.
    //
    // 日本語
    // 抑止されたセッションが公開する null は意図的なもので、失敗ではない。この分岐を設定値だけで
    // 判定すると、起きてもいない原因をユーザーに見せることになる — 隣のファイルの `/peers` に
    // あったのと同じ「でっち上げの原因」の不具合である。以前のバインドで残った失敗情報があるため、
    // これは理論上の話ではなく実際に起こりうる。
    lastPeerInboxFailure.value = {
      cause: 'permission',
      socketPath: '/run/user/1000/qwen-socks/1.sock',
      detail: 'EACCES',
      hint: 'Choose a directory you own.',
      attempts: 3,
    };
    const config = makeConfig({ isSafeMode: true });

    await start(config, enabledSettings);
    await vi.waitFor(() =>
      expect(config.trackSessionRegistration).toHaveBeenCalled(),
    );
    const appTree = inkRender.mock.calls[0]?.[0] as ReactElement;
    const mounted = renderDom(appTree);
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(observedPeerInboxFailure.value).toBeNull();
    } finally {
      mounted.unmount();
    }
  });
});
