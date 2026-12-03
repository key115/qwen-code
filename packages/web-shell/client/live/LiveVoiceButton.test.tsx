// @vitest-environment jsdom

// 【補足】このファイルの役割: Live Voice（AI とのリアルタイム音声通話）の起動ボタンと通話ダイアログ
// LiveVoiceButton（live/LiveVoiceButton.tsx）のテスト。
// 通話の「端末（Host）」には 2 種類ある:
// - ネイティブ Host: デスクトップアプリ（macOS 等）がマイク・画面を扱い、Web Shell はリモコン役。
// - ブラウザ Host: この Web Shell のタブ自身がマイク・画面共有を扱う（browserHost）。
//   1 つの通話を担当できるタブは 1 つだけで、デーモンからその権利（lease）を得て接続する。
// 状態とデーモン操作は useLiveVoice() フックが提供するので、ここではそれを丸ごとモックし、
// mocks.result の値（status.state、browserHost.phase など）を書き換えて再描画することで
// 各状態の画面表示と、ボタン操作で呼ばれる関数（start / stop / connect / setMute 等）を検証する。
// 【補足】翻訳 Provider を置いていないため、i18n の既定 Context（t = key をそのまま返す）が使われ、
// 画面には 'live.noFallback' のような翻訳キーがそのまま表示される。テストはそのキーで文言を判定している。
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveVoiceButton } from './LiveVoiceButton';
import type { UseLiveVoiceResult } from './useLiveVoice';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】vi.hoisted() は vi.mock() より前に評価される値を作るための仕組み（vi.mock はファイル先頭に
// 巻き上げられるため、通常の変数はまだ初期化されていない）。useLiveVoice() が返す結果の初期値で、
// 既定は「ネイティブ対応・Host 未接続（host_missing）で通話不可」の状態。
const mocks = vi.hoisted(() => ({
  result: {
    supported: true,
    nativeSupported: true,
    browserSupported: false,
    browserHost: {
      phase: 'idle' as const,
      closeReason: undefined,
      errorMessage: undefined,
      captureMode: undefined,
      inputLevel: { current: { level: 0, at: 0, dropping: false } },
      connect: vi.fn(),
      disconnect: vi.fn(),
      screenShare: {
        supported: false,
        sharing: false,
        label: undefined,
        errorMessage: undefined,
        lastLookAt: undefined,
        requestedWhileIdle: false,
      },
      startSharingScreen: vi.fn(async () => undefined),
      stopSharingScreen: vi.fn(),
      screenFeed: { supported: false, phase: 'idle' },
    },
    status: {
      v: 1 as const,
      available: false,
      state: 'unavailable' as const,
      shortcut: 'Command+Q',
      blocker: 'host_missing' as const,
      requirements: { host: 'missing' as const },
    },
    loading: false,
    mutating: false,
    refresh: vi.fn(async () => undefined),
    begin: vi.fn(),
    cancelPending: vi.fn(),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    setMute: vi.fn(async () => undefined),
  } as UseLiveVoiceResult,
}));

vi.mock('./useLiveVoice', () => ({
  useLiveVoice: () => mocks.result,
}));

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function mount(
  props: ComponentProps<typeof LiveVoiceButton> = {},
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<LiveVoiceButton {...props} />));
  mounted.push({ root, container });
  return container;
}

function click(element: Element): void {
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

// 【補足】表示テキストが name と一致するボタンを探す（見つからなければ例外でテストを失敗させる）。
function buttonNamed(name: string): HTMLButtonElement {
  const button = [...document.querySelectorAll('button')].find(
    (candidate) => candidate.textContent === name,
  );
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`Button ${name} was not rendered`);
  }
  return button;
}

// 【補足】モックはテスト間で共有されるので、毎回初期状態に戻し、呼び出し回数もクリアする。
beforeEach(() => {
  mocks.result.supported = true;
  mocks.result.nativeSupported = true;
  mocks.result.browserSupported = false;
  mocks.result.status = {
    v: 1,
    available: false,
    state: 'unavailable',
    shortcut: 'Command+Q',
    blocker: 'host_missing',
    requirements: { host: 'missing' },
  };
  mocks.result.loading = false;
  mocks.result.mutating = false;
  mocks.result.refresh.mockClear();
  mocks.result.begin.mockClear();
  mocks.result.cancelPending.mockClear();
  mocks.result.start.mockClear();
  mocks.result.stop.mockClear();
  mocks.result.setMute.mockClear();
  mocks.result.browserHost.connect.mockClear();
  mocks.result.browserHost.disconnect.mockClear();
  const getUserMedia = navigator.mediaDevices?.getUserMedia;
  if (getUserMedia && vi.isMockFunction(getUserMedia)) {
    getUserMedia.mockClear();
  }
});

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  document.body.replaceChildren();
});

describe('LiveVoiceButton', () => {
  // 【補足】portalContainer を渡すと起動ボタンをサイドバー等の別の場所に描画する（React Portal）。
  // 置き場所を移したり戻したりしても、通話を勝手に開始・終了しないこと、通話中のミュート操作が
  // 引き続き効くことを検証。
  it('moves its trigger into the sidebar without starting or interrupting a call', () => {
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const container = mount({
      portalContainer: slot,
      hideInactiveTrigger: true,
    });
    expect(slot.querySelector('button')).not.toBeNull();
    expect(container.querySelector('button')).toBeNull();
    expect(mocks.result.begin).not.toHaveBeenCalled();
    expect(mocks.result.browserHost.connect).not.toHaveBeenCalled();
    expect(mocks.result.start).not.toHaveBeenCalled();

    mocks.result.status = {
      ...mocks.result.status!,
      available: true,
      state: 'listening',
    };
    act(() =>
      mounted.at(-1)!.root.render(<LiveVoiceButton portalContainer={slot} />),
    );
    click(slot.querySelector('button')!);
    expect(document.querySelector('[data-live-mute-input]')).not.toBeNull();
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    expect(slot.querySelector('button')).toBeNull();
    expect(container.querySelector('button')).not.toBeNull();
    expect(document.querySelector('[data-live-mute-input]')).not.toBeNull();
    expect(mocks.result.stop).not.toHaveBeenCalled();
    expect(mocks.result.browserHost.disconnect).not.toHaveBeenCalled();
    click(document.querySelector('[data-live-mute-input]')!);
    expect(mocks.result.setMute).toHaveBeenCalledWith({ inputMuted: true });
  });

  // 【補足】デーモンが realtime_voice 機能を持たなければボタン自体を出さない。
  it('stays absent when the daemon lacks realtime_voice', () => {
    mocks.result.supported = false;
    const container = mount();

    expect(container.querySelector('button')).toBeNull();
  });

  // 【補足】ダイアログを開いたら最新の状態をデーモンから取り直す（古い状態で判断しないため）。
  it('refreshes Live status when the dialog opens', () => {
    const container = mount();
    const trigger = container.querySelector('button');
    if (!trigger) throw new Error('Live trigger was not rendered');

    click(trigger);

    expect(mocks.result.refresh).toHaveBeenCalledOnce();
  });

  // 【補足】ブラウザ Host の接続準備中にダイアログを閉じたら、取得途中のマイクを解放し、
  // 保留中の開始要求も取り消す（マイク使用中ランプが点きっぱなしにならないように）。
  it('releases the pending browser microphone when setup is dismissed', () => {
    mocks.result.browserSupported = true;
    mocks.result.nativeSupported = false;
    const container = mount();
    click(container.querySelector('button')!);
    expect(document.querySelector('[data-live-establishing]')).not.toBeNull();

    click(document.querySelector('[data-slot="dialog-close"]')!);

    expect(mocks.result.browserHost.disconnect).toHaveBeenCalledOnce();
    expect(mocks.result.cancelPending).toHaveBeenCalledOnce();
  });

  // 【補足】ブラウザ Host が使えない環境で Host も未接続なら、通話を開始せず「代替手段なし」の
  // 案内と再確認（refresh）ボタンだけを出す。
  it('shows the hard gate and refuses start while Host is missing', () => {
    const container = mount();
    const trigger = container.querySelector('button');
    if (!trigger) throw new Error('Live trigger was not rendered');
    click(trigger);

    expect(document.body.textContent).toContain('live.noFallback');
    expect(document.body.textContent).not.toContain('live.startOrResume');
    expect(document.body.textContent).not.toContain('live.newConversation');
    click(buttonNamed('live.refresh'));
    expect(mocks.result.refresh).toHaveBeenCalledTimes(2);
    expect(mocks.result.start).not.toHaveBeenCalled();
  });

  // 【補足】準備完了（idle）ならダイアログを開いた瞬間に新しい会話で通話を開始し、接続中表示
  // （data-live-establishing）を出す。listening になれば接続中表示は消え、その後 idle に戻っても
  // 勝手に再開始しない（start は 1 回だけ）。
  it('starts a new conversation as soon as the dialog opens while ready', () => {
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: 'Command+Q',
      requirements: {
        host: 'ready',
        microphone: 'ready',
        accessibility: 'ready',
        screenRecording: 'ready',
        provider: 'ready',
      },
    };
    const container = mount();
    const trigger = container.querySelector('button');
    if (!trigger) throw new Error('Live trigger was not rendered');
    click(trigger);

    expect(mocks.result.start).toHaveBeenCalledOnce();
    expect(mocks.result.start).toHaveBeenCalledWith('new');
    expect(mocks.result.begin).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-live-establishing]')).not.toBeNull();
    expect(document.querySelector('[data-live-screen-share]')).toBeNull();
    expect(document.querySelector('[data-live-hangup]')).toBeNull();
    expect(document.querySelector('[data-live-more]')).toBeNull();
    expect(document.querySelector('[data-live-captions]')).toBeNull();

    mocks.result.status = { ...mocks.result.status, state: 'listening' };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    expect(document.querySelector('[data-live-establishing]')).toBeNull();
    mocks.result.status = { ...mocks.result.status, state: 'idle' };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    expect(mocks.result.start).toHaveBeenCalledOnce();
  });

  // 【補足】一度閉じてから再び開くと、もう一度新しい会話を開始する。
  it('opens a new conversation again after the previous one stopped', () => {
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: '',
    };
    const container = mount();
    click(container.querySelector('button')!);
    expect(mocks.result.start).toHaveBeenCalledTimes(1);
    click(document.querySelector('[data-slot="dialog-close"]')!);
    click(container.querySelector('button')!);
    expect(mocks.result.start).toHaveBeenCalledTimes(2);
    expect(mocks.result.start).toHaveBeenNthCalledWith(2, 'new');
  });

  it.each([false, true])(
    // 【補足】通話中にダイアログを開いた（操作するため）後、別の場所で通話が止められて idle に
    // なっても、勝手に再開始しない。controlled は open を親が管理する（制御コンポーネント）場合。
    'does not restart an externally stopped call when opened to manage it (controlled: %s)',
    (controlled) => {
      mocks.result.status = {
        v: 1,
        available: true,
        state: 'listening',
        shortcut: 'Command+Q',
      };
      const props = controlled ? { open: true } : {};
      const container = mount(props);
      if (!controlled) click(container.querySelector('button')!);
      expect(mocks.result.start).not.toHaveBeenCalled();

      mocks.result.status = { ...mocks.result.status, state: 'idle' };
      act(() => mounted.at(-1)!.root.render(<LiveVoiceButton {...props} />));

      expect(mocks.result.start).not.toHaveBeenCalled();
      expect(mocks.result.begin).not.toHaveBeenCalled();
    },
  );

  // 【補足】ネイティブ Host の通話をリモコンとして操作する場合、ブラウザのマイク（getUserMedia）は
  // 使わずにミュート・停止ができる。会話の文字起こし（transcript / caption）はこのダイアログには出さない。
  it('lets an active call mute or stop without browser audio capture', () => {
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: 'Command+Q',
      inputMuted: false,
      outputMuted: false,
      transcript: '看看当前页面',
      caption: '当前页面是文档编辑器。',
      statusText: 'Reading screen…',
    };
    const container = mount();
    const trigger = container.querySelector('button');
    if (!trigger) throw new Error('Live trigger was not rendered');
    click(trigger);

    expect(buttonNamed('live.muteInput').getAttribute('aria-label')).toBe(
      'live.muteInput',
    );
    expect(buttonNamed('live.muteInput').getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(buttonNamed('live.muteOutput').getAttribute('title')).toBe(
      'live.muteOutput',
    );
    click(buttonNamed('live.muteInput'));
    click(buttonNamed('live.muteOutput'));
    click(buttonNamed('live.stop'));

    expect(mocks.result.setMute).toHaveBeenCalledWith({ inputMuted: true });
    expect(mocks.result.setMute).toHaveBeenCalledWith({ outputMuted: true });
    expect(document.body.textContent).not.toContain('看看当前页面');
    expect(document.body.textContent).not.toContain('当前页面是文档编辑器。');
    expect(mocks.result.stop).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-web-shell-live-dialog]')).toBeNull();
    expect(document.body.textContent).not.toContain('live.newConversation');
    expect(mocks.result.start).not.toHaveBeenCalled();
    expect(navigator.mediaDevices?.getUserMedia).not.toHaveBeenCalled();
  });
});

// 【補足】このタブ自身が通話端末（ブラウザ Host）になる場合のテスト群。
// browserHost.phase: 'idle'（未接続）→ 'connected'（lease 取得済み）/ 'error'（closeReason に理由）。
// status.host.kind === 'browser' は「どこかのブラウザタブが Host になっている」ことを示し、
// このタブが phase='connected' でなければ「別タブが担当中」と判断される。
describe('LiveVoiceButton as a browser Host', () => {
  function openDialog(): void {
    const trigger = mount().querySelector('button');
    if (!trigger) throw new Error('Live trigger was not rendered');
    click(trigger);
  }

  beforeEach(() => {
    mocks.result.nativeSupported = false;
    mocks.result.browserSupported = true;
    mocks.result.status = {
      v: 1,
      available: false,
      state: 'unavailable',
      shortcut: '',
      blocker: 'host_missing',
      message: 'Qwen Live Host is not connected.',
      requirements: { host: 'missing' },
    };
    mocks.result.browserHost = {
      phase: 'idle',
      closeReason: undefined,
      errorMessage: undefined,
      captureMode: undefined,
      inputLevel: { current: { level: 0, at: 0, dropping: false } },
      connect: vi.fn(),
      disconnect: vi.fn(),
      screenShare: {
        supported: false,
        sharing: false,
        label: undefined,
        errorMessage: undefined,
        lastLookAt: undefined,
        requestedWhileIdle: false,
      },
      startSharingScreen: vi.fn(async () => undefined),
      stopSharingScreen: vi.fn(),
      screenFeed: { supported: false, phase: 'idle' },
    };
  });

  afterEach(() => {
    mocks.result.nativeSupported = true;
    mocks.result.browserSupported = false;
  });

  // 【補足】ブラウザ Host が使えるなら、設定案内で止めずに最初のクリックでこのタブを接続する。
  it('connects this tab on the first click instead of showing a setup gate', () => {
    openDialog();

    expect(document.body.textContent).not.toContain('live.noFallback');
    expect(document.body.textContent).toContain(
      'live.browser.setupDescription',
    );
    // The daemon's "Qwen Live Host is not connected" is about the native app.
    // （訳）デーモンの「Qwen Live Host is not connected」はネイティブアプリについての文言なので、ここでは出さない。
    expect(document.body.textContent).not.toContain('Qwen Live Host');
    expect(mocks.result.browserHost.connect).toHaveBeenCalledOnce();
    expect(mocks.result.browserHost.connect).toHaveBeenCalledWith();
  });

  // 【補足】このタブが lease を得ていれば、通話を開始する。
  it('drives the call from this tab once it holds the lease', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: 'Command+Q',
      host: { version: 'web-shell', protocolVersion: 9, kind: 'browser' },
    };
    openDialog();

    expect(document.body.textContent).toContain(
      'live.browser.readyDescription',
    );
    // A page has no global shortcut to advertise.
    // （訳）Web ページにはグローバルショートカットが無いので、その案内は出さない。
    expect(document.body.textContent).not.toContain('live.shortcutHint');
    expect(mocks.result.start).toHaveBeenCalledWith('new');
    expect(document.querySelector('[data-live-browser-connect]')).toBeNull();
  });

  // 【補足】接続（lease 取得）を待ってから通話を開始し、通話終了（live.stop）時には
  // stop に加えて disconnect でマイクも解放し、ダイアログを閉じることを検証。
  it('starts after the browser lease arrives and releases the microphone on hangup', async () => {
    openDialog();
    expect(mocks.result.browserHost.connect).toHaveBeenCalledOnce();
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: '',
      host: { kind: 'browser' },
    };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    expect(mocks.result.start).toHaveBeenCalledOnce();
    expect(mocks.result.start).toHaveBeenCalledWith('new');

    mocks.result.status = { ...mocks.result.status, state: 'listening' };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    click(buttonNamed('live.stop'));
    await act(async () => Promise.resolve());
    expect(mocks.result.stop).toHaveBeenCalledOnce();
    expect(mocks.result.browserHost.disconnect).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-web-shell-live-dialog]')).toBeNull();
  });

  // 【補足】終了直後にすぐ開き直した場合、前の通話の stop（Promise）が完了してマイクが閉じるまで
  // 次の通話を開始しない。完了後に改めて connect → start の順で進むことを検証。
  // finishStop で stop の完了タイミングをテスト側から制御している。
  it('waits for the old browser microphone to close before a quick restart', async () => {
    let finishStop!: () => void;
    mocks.result.stop.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishStop = resolve)),
    );
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    const container = mount();
    click(container.querySelector('button')!);
    click(buttonNamed('live.stop'));
    click(container.querySelector('button')!);
    mocks.result.status = { ...mocks.result.status, state: 'idle' };
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    expect(mocks.result.start).not.toHaveBeenCalled();

    await act(async () => finishStop());
    expect(mocks.result.browserHost.disconnect).toHaveBeenCalledOnce();
    mocks.result.browserHost.phase = 'idle';
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    expect(mocks.result.browserHost.connect).toHaveBeenCalledOnce();
    mocks.result.browserHost.phase = 'connected';
    act(() => mounted.at(-1)!.root.render(<LiveVoiceButton />));
    expect(mocks.result.start).toHaveBeenCalledOnce();
    expect(mocks.result.start).toHaveBeenCalledWith('new');
  });

  // 【補足】このタブが通話端末のときだけ音量メーター（LiveLevelMeter）を出し、ミュート状態を反映する。
  it('shows the microphone level only while this tab is the endpoint', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();
    expect(document.querySelector('[data-live-level-meter]')).not.toBeNull();
    expect(
      document
        .querySelector('[data-live-level-meter]')
        ?.getAttribute('data-muted'),
    ).toBe('false');
  });

  it('marks the meter muted when input is muted', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      inputMuted: true,
      host: { kind: 'browser' },
    };
    openDialog();
    expect(
      document
        .querySelector('[data-live-level-meter]')
        ?.getAttribute('data-muted'),
    ).toBe('true');
  });

  // 【補足】画面共有ボタンは、このタブが通話端末で、かつ画面共有に対応している場合だけ出す。
  it('offers the screen only where this tab is the endpoint and can share', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.browserHost.screenShare = {
      ...mocks.result.browserHost.screenShare,
      supported: true,
    };
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();

    const toggle = document.querySelector('[data-live-screen-share-toggle]');
    expect(toggle?.textContent).toBe('live.browser.startScreenShare');
    act(() => {
      (toggle as HTMLButtonElement).click();
    });
    // Called straight from the click: getDisplayMedia needs the gesture.
    // （訳）クリック処理の中から直接呼ぶ。getDisplayMedia はユーザー操作（gesture）の中でしか許可されないため。
    expect(mocks.result.browserHost.startSharingScreen).toHaveBeenCalledOnce();
  });

  // 【補足】画面フィード（共有画面の定期送信）の状態は表示だけで、入力欄や開始ボタンは置かない。
  it('shows passive live feed status with no extra input or start control', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.browserHost.screenShare.supported = true;
    mocks.result.browserHost.screenShare.sharing = true;
    mocks.result.browserHost.screenFeed = {
      supported: true,
      phase: 'streaming',
    };
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();
    const panel = document.querySelector('[data-live-screen-feed]')!;
    expect(panel.textContent).toContain('live.feed.streaming');
    expect(panel.querySelector('input')).toBeNull();
    expect(panel.querySelector('button')).toBeNull();
  });

  // 【補足】ネイティブ Host のリモコン表示では、ブラウザの画面共有 UI を出さない。
  it('keeps the screen out of the native remote-control form', () => {
    mocks.result.browserHost.screenShare = {
      ...mocks.result.browserHost.screenShare,
      supported: true,
    };
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: {},
    };
    openDialog();

    expect(document.querySelector('[data-live-screen-share]')).toBeNull();
  });

  // 【補足】共有中の対象名と、モデルが画面を見た（lastLookAt）ことを示す表示を検証。
  it('names what is shared and announces each look', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.browserHost.screenShare = {
      supported: true,
      sharing: true,
      label: 'Terminal',
      errorMessage: undefined,
      lastLookAt: 1234,
      requestedWhileIdle: false,
    };
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'thinking',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();

    expect(
      document.querySelector('[data-live-screen-share-label]')?.textContent,
    ).toBe('live.browser.sharingNamed');
    expect(
      document.querySelector('[data-live-screen-share-toggle]')?.textContent,
    ).toBe('live.browser.stopScreenShare');
    // A look leaves no other trace: the transcript shows the reply, not what
    // was read to produce it.
    // （訳）画面を見たことは他に痕跡を残さない。会話記録には応答が残るだけで、応答のために
    // 何を読んだかは残らないため、ここで知らせる。
    expect(document.querySelector('[data-live-looked]')?.textContent).toBe(
      'live.browser.lookedAtScreen',
    );
  });

  // 【補足】モデルが画面を見たがったのに何も共有していない場合（requestedWhileIdle）、共有ボタンへ誘導する。
  it('points at the share button when the model asked and nothing is shared', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.browserHost.screenShare = {
      supported: true,
      sharing: false,
      label: undefined,
      errorMessage: undefined,
      lastLookAt: undefined,
      requestedWhileIdle: true,
    };
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();

    expect(
      document.querySelector('[data-live-screen-share-requested]')?.textContent,
    ).toBe('live.browser.screenRequested');
    expect(document.querySelector('[data-live-looked]')?.textContent).toBe('');
  });

  // 【補足】どの音声キャプチャ方式（AudioWorklet 等）で動いているかを data 属性に残す（不具合調査用）。
  it('records which capture path is live, for support', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.browserHost.captureMode = 'worklet';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();
    expect(
      document
        .querySelector('[data-live-capture]')
        ?.getAttribute('data-live-capture'),
    ).toBe('worklet');
  });

  it('has a status region ready, and empty, while this tab is the endpoint', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();

    // Mounted before it has anything to say: a live region that appears
    // together with its text is not announced.
    // （訳）伝える内容が無いうちから配置しておく。ライブリージョン（role="status"、スクリーンリーダーが
    // 変化を読み上げる領域）は、テキストと同時に出現すると読み上げられないため。
    const region = document.querySelector('[data-live-input-dropping]');
    expect(region?.getAttribute('role')).toBe('status');
    expect(region?.textContent).toBe('');
    expect(region?.getAttribute('data-live-input-dropping')).toBe('false');
  });

  // 【補足】別タブ（別端末）が担当している通話では、このタブに音量メーターを出さない。
  it('shows no meter for a call another endpoint is carrying', () => {
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();
    expect(document.querySelector('[data-live-level-meter]')).toBeNull();
  });

  // 【補足】通話中は「マイクだけ切断」ボタンを出さず、通話終了ボタンで終える。
  it('keeps the microphone while a call is running', () => {
    mocks.result.browserHost.phase = 'connected';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();

    expect(document.querySelector('[data-live-browser-disconnect]')).toBeNull();
    expect(buttonNamed('live.stop')).toBeTruthy();
  });

  // 【補足】別タブが通話中なら勝手に奪わず、「こちらに切り替える」ボタン（takeover）を押したときだけ
  // connect({ takeover: true }) で担当を引き継ぐ。
  it('asks before taking the call over from another tab', () => {
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      host: { kind: 'browser' },
    };
    openDialog();

    expect(document.body.textContent).toContain(
      'live.browser.otherTabDescription',
    );
    click(buttonNamed('live.browser.takeOver'));
    expect(mocks.result.browserHost.connect).toHaveBeenCalledWith({
      takeover: true,
    });
  });

  it.each([false, true])(
    // 【補足】別タブが Host で通話は待機中（idle）の場合も、引き継ぎを確認してから開始する。
    'offers takeover of an idle browser host before starting (controlled: %s)',
    (controlled) => {
      mocks.result.status = {
        v: 1,
        available: true,
        state: 'idle',
        shortcut: '',
        host: { kind: 'browser' },
      };
      const props = controlled ? { open: true } : {};
      const container = mount(props);
      if (!controlled) click(container.querySelector('button')!);

      expect(document.querySelector('[data-live-establishing]')).toBeNull();
      expect(mocks.result.browserHost.connect).not.toHaveBeenCalled();
      expect(mocks.result.start).not.toHaveBeenCalled();
      click(buttonNamed('live.browser.takeOver'));
      expect(mocks.result.browserHost.connect).toHaveBeenCalledWith({
        takeover: true,
      });

      mocks.result.browserHost.phase = 'connected';
      act(() => mounted.at(-1)!.root.render(<LiveVoiceButton {...props} />));
      expect(mocks.result.start).toHaveBeenCalledExactlyOnceWith('new');
    },
  );

  // 【補足】lease を断られた（occupied: 他が使用中）場合は、エラーで終わらせず引き継ぎを提案する。
  it('turns a refused lease into a takeover offer', () => {
    mocks.result.browserHost.phase = 'error';
    mocks.result.browserHost.closeReason = 'occupied';
    openDialog();

    expect(document.body.textContent).toContain('live.browser.closed.occupied');
    click(buttonNamed('live.browser.takeOver'));
    expect(mocks.result.browserHost.connect).toHaveBeenCalledWith({
      takeover: true,
    });
  });

  // 【補足】ネイティブ Host が通話を引き取った（superseded-native）ことを利用者に知らせる。
  it('says so when the native Host took the call away', () => {
    mocks.result.browserHost.phase = 'error';
    mocks.result.browserHost.closeReason = 'superseded-native';
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: 'Command+Q',
      host: { version: '1.0.0', protocolVersion: 9 },
    };
    openDialog();

    expect(document.body.textContent).toContain(
      'live.browser.closed.supersededNative',
    );
  });

  // 【補足】マイク取得エラーはブラウザのメッセージをそのまま表示する（原因が分かるように）。
  it('shows the browser microphone error verbatim', () => {
    mocks.result.browserHost.phase = 'error';
    mocks.result.browserHost.closeReason = 'microphone';
    mocks.result.browserHost.errorMessage = 'No microphone found.';
    openDialog();

    expect(document.body.textContent).toContain('No microphone found.');
  });

  // 【補足】ネイティブ Host が接続済みなら、ブラウザ Host の UI を一切出さず単なるリモコンとして振る舞う。
  it('stays a plain remote control while a native Host is attached', () => {
    mocks.result.nativeSupported = true;
    mocks.result.status = {
      v: 1,
      available: true,
      state: 'idle',
      shortcut: 'Command+Q',
      host: { version: '1.0.0', protocolVersion: 9 },
    };
    openDialog();

    expect(document.querySelector('[data-live-browser-connect]')).toBeNull();
    expect(document.body.textContent).toContain('live.readyDescription');
    expect(mocks.result.start).toHaveBeenCalledWith('new');
    expect(document.body.textContent).not.toContain('live.browser.');
  });

  // 【補足】ネイティブ対応環境（macOS）でもネイティブ Host が未接続なら、すぐブラウザ Host を使う。
  it('uses the browser immediately on macOS when no native Host is attached', () => {
    mocks.result.nativeSupported = true;
    mocks.result.status = { ...mocks.result.status!, shortcut: 'Command+Q' };
    openDialog();

    expect(document.body.textContent).toContain(
      'live.browser.setupDescription',
    );
    expect(document.body.textContent).not.toContain('live.noFallback');
    expect(mocks.result.browserHost.connect).toHaveBeenCalledOnce();
  });
});

// 【補足】モバイル表示用の入口のテスト群。モバイルでは通常のボタンを隠し（hideInactiveTrigger）、
// 親が open / onOpenChange でダイアログの開閉を制御する（制御コンポーネント）。
// onSupportedChange は「Live が使えるか」を親に知らせ、親はメニュー項目の表示を切り替える。
describe('mobile Live voice entry', () => {
  it('opens from a controlled secondary entry while keeping the idle trigger hidden', () => {
    const onSupportedChange = vi.fn();
    const container = mount({
      hideInactiveTrigger: true,
      open: true,
      onOpenChange: vi.fn(),
      onSupportedChange,
    });
    expect(container.querySelector('button')).toBeNull();
    expect(
      document.querySelector('[data-web-shell-live-dialog]'),
    ).not.toBeNull();
    expect(onSupportedChange).toHaveBeenCalledWith(true);
    expect(mocks.result.refresh).toHaveBeenCalledOnce();
  });
  // 【補足】デーモンの対応状況が変わるたびに onSupportedChange で通知する（同じマウントのまま）。
  it('reports capability arrival and removal on the same mounted root', () => {
    mocks.result.supported = false;
    const onSupportedChange = vi.fn();
    mount({ onSupportedChange });
    expect(onSupportedChange).toHaveBeenLastCalledWith(false);
    for (const supported of [true, false]) {
      mocks.result.supported = supported;
      act(() =>
        mounted
          .at(-1)!
          .root.render(
            <LiveVoiceButton onSupportedChange={onSupportedChange} />,
          ),
      );
      expect(onSupportedChange).toHaveBeenLastCalledWith(supported);
    }
    expect(onSupportedChange).toHaveBeenCalledTimes(3);
  });

  // 【補足】制御モードでは、ボタンや閉じるボタンを押しても自分では開閉せず onOpenChange で
  // 親に依頼し、親が open を変えたときに初めてダイアログが開閉することを検証。
  it('forwards controlled trigger opening and closing through the parent', () => {
    const onOpenChange = vi.fn();
    const container = mount({ open: false, onOpenChange });
    click(container.querySelector('button')!);
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    expect(document.querySelector('[data-web-shell-live-dialog]')).toBeNull();
    act(() =>
      mounted
        .at(-1)!
        .root.render(<LiveVoiceButton open onOpenChange={onOpenChange} />),
    );
    expect(
      document.querySelector('[data-web-shell-live-dialog]'),
    ).not.toBeNull();
    expect(mocks.result.refresh).toHaveBeenCalledOnce();
    click(
      document.querySelector(
        '[data-web-shell-live-dialog] [data-slot="dialog-close"]',
      )!,
    );
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('shows the pending Voice entry when a controlled mobile entry opens', () => {
    mocks.result.browserSupported = true;
    mocks.result.nativeSupported = false;
    mount({ hideInactiveTrigger: true, open: true });

    expect(mocks.result.begin).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-live-establishing]')).not.toBeNull();
  });

  // 【補足】ボタンが隠れている場合、ダイアログを閉じた後のフォーカス戻り先が無いので、
  // onRequestFocusFallback で親が用意した要素にフォーカスを戻す（キーボード操作・アクセシビリティ対策）。
  it('returns focus to the supplied mobile entry when the hidden-trigger dialog closes', async () => {
    const fallback = document.createElement('button');
    document.body.append(fallback);
    const onRequestFocusFallback = () => fallback.focus();
    mount({ hideInactiveTrigger: true, open: true, onRequestFocusFallback });
    await act(async () => {
      mounted
        .at(-1)!
        .root.render(
          <LiveVoiceButton
            hideInactiveTrigger
            open={false}
            onRequestFocusFallback={onRequestFocusFallback}
          />,
        );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(document.activeElement).toBe(fallback);
  });

  // 【補足】hideInactiveTrigger でも、通話中は起動ボタンを表示したままにする（通話に戻れるように）。
  it('keeps the toolbar trigger available during an active call', () => {
    mocks.result.status = {
      ...mocks.result.status!,
      available: true,
      state: 'listening',
    };
    const container = mount({ hideInactiveTrigger: true });
    expect(container.querySelector('[data-active="true"]')).not.toBeNull();
  });
});
