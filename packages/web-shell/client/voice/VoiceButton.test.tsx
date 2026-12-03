// @vitest-environment jsdom

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceButton, type VoiceButtonHandle } from './VoiceButton';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import type {
  UseVoiceCaptureOptions,
  UseVoiceCaptureReturn,
} from './useVoiceCapture';
import type { VoiceWorkspaceTarget } from './voice-workspace-target';

// 【補足】このファイルの役割: voice/VoiceButton.tsx（入力欄のマイクボタン）のテスト。
// VoiceButton は components/ChatEditor.tsx に組み込まれ、音声入力（ディクテーション）の開始・停止、
// エラー/お知らせの表示、デーモンへの音声設定問い合わせ（有効か・hold/tap どちらのモードか）を担当する。
// 実際のマイク取得や WebSocket 通信は useVoiceCapture フックが行うが、ここではそれをモックに置き換え、
// mocks.capture.status を書き換えて再描画することで「録音中」「接続中」「エラー」等の状態を擬似的に作る。
// 主な検証観点:
//   1. 表示可否: デーモンが音声機能を持ち、ワークスペース設定で有効なときだけボタンを出す
//   2. 古い応答・別所有者（セッション/ワークスペース）の結果で状態を壊さない
//   3. 操作モード: hold（押している間だけ録音）と tap（クリックで開始/停止の切り替え）
//   4. エラー・「音声が検出されません」通知の多言語表示と消去
//   5. 親（ChatEditor）が ref 経由で呼ぶ flush()（送信時に文字起こしを確定させる）

// 【補足】React に act() 対応のテスト環境であることを知らせるフラグ（未設定だと警告が出る）。
// globalThis を型アサーションで拡張した型として扱い、プロパティを代入している。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】モック間で共有する可変の状態。vi.mock() はファイル先頭に巻き上げられるため、
// そのファクトリから参照する値は vi.hoisted() 内で作る必要がある。
// - settingsVersion: 設定変更の通知回数。増やすと VoiceButton が音声状態を再取得する
// - connection / workspace: デーモン接続の偽物。workspaceVoice が legacy ルートの状態取得、
//   workspaceById(...).workspaceVoice（= qualifiedWorkspaceVoice）が secondary ワークスペース用の状態取得
// - onFinal / captureOptions: VoiceButton が useVoiceCapture に渡したコールバック・オプションを捕まえておき、
//   テストから直接呼んで「文字起こし完了」「予期しない切断」などを発生させるために使う
// - capture: useVoiceCapture の戻り値の偽物（status を書き換えて録音状態を再現する）
const mocks = vi.hoisted(() => ({
  settingsVersion: 0,
  connection: {
    sessionId: 'session-1',
    workspaceCwd: '/tmp/workspace',
  },
  workspaceVoice: vi.fn(),
  onFinal: undefined as UseVoiceCaptureOptions['onFinal'] | undefined,
  qualifiedWorkspaceVoice: vi.fn(),
  workspaceById: vi.fn(),
  captureOptions: undefined as UseVoiceCaptureOptions | undefined,
  workspace: {
    baseUrl: 'http://127.0.0.1:1234',
    token: undefined as string | undefined,
    capabilities: { features: ['voice_transcribe'] },
    refreshCapabilities: vi.fn(),
    client: {
      workspaceVoice: vi.fn(),
      workspaceById: vi.fn(),
    },
  },
  capture: {
    status: 'idle' as UseVoiceCaptureReturn['status'],
    interimText: '',
    audioLevel: 0,
    errorMessage: undefined as string | undefined,
    start: vi.fn(),
    stop: vi.fn(),
    abort: vi.fn(),
    flush: vi.fn(async () => ''),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => mocks.connection,
  useWorkspace: () => mocks.workspace,
  useWorkspaceEventSignals: () => ({
    settingsVersion: mocks.settingsVersion,
  }),
}));

// 【補足】useVoiceCapture をモック化。呼ばれるたびに渡されたオプションを mocks に記録し、
// 固定の mocks.capture を返す（実際のマイク・WebSocket は一切使わない）。
vi.mock('./useVoiceCapture', () => ({
  useVoiceCapture: (options: UseVoiceCaptureOptions): UseVoiceCaptureReturn => {
    mocks.onFinal = options.onFinal;
    mocks.captureOptions = options;
    return mocks.capture as unknown as UseVoiceCaptureReturn;
  },
}));

// 【補足】マウントした React ルートの記録。afterEach でまとめてアンマウントする。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】デーモンの音声状態 API（workspaceVoice）の応答を作るヘルパー。
// enabled: 音声入力が有効か / workspaceCwd: 応答元ワークスペース / mode: 'hold'（押下中のみ録音）か 'tap'（切り替え）か。
function voiceStatus(
  enabled: boolean,
  workspaceCwd = '/tmp/workspace',
  mode: 'hold' | 'tap' = 'hold',
) {
  return {
    v: 1 as const,
    workspaceCwd,
    enabled,
    mode,
    language: 'en',
    voiceModel: null,
    availableVoiceModels: [],
  };
}

// 【補足】VoiceButton を新しいコンテナに描画するヘルパー（I18nProvider 無しなので、
// 翻訳関数 t() は翻訳キーをそのまま返す点に注意。キー文字列を期待値にしているテストがある）。
// target の既定値 legacyTarget は下で const 定義されているが、関数が呼ばれる時点では初期化済みなので問題ない。
function mount(
  disabled: boolean,
  target: VoiceWorkspaceTarget | undefined = legacyTarget,
  onActiveChange?: (active: boolean) => void,
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <VoiceButton
        disabled={disabled}
        onInsert={() => {}}
        target={target}
        onActiveChange={onActiveChange}
      />,
    );
  });
  mounted.push({ root, container });
  return { root, container };
}

// 【補足】primary ワークスペース向け（legacy ルート）の音声送信先。多くのテストの既定の宛先。
const legacyTarget = {
  route: 'legacy-primary' as const,
  cwd: '/tmp/workspace',
  workspaceKey: 'primary',
  ownerKey: 'primary:session-1',
  sessionId: 'session-1',
  streamPath: 'voice/stream' as const,
};

// 【補足】保留中の Promise（音声状態の取得など）を 1 ステップ進めて、結果を描画に反映させる。
// （VoiceButton の flush() メソッドとは別物。テスト用の「マイクロタスクを流す」処理）
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

async function render(disabled: boolean): Promise<HTMLButtonElement> {
  const { container } = mount(disabled);
  await flush();
  const button = container.querySelector('button');
  if (!button) throw new Error('VoiceButton did not render');
  return button;
}

// 【補足】クリックイベントを発火する。detail はクリック回数で、マウス/タッチでのクリックは 1 以上、
// キーボード（Enter/Space）でボタンを押したときは 0 になる。VoiceButton はこれで入力手段を見分けている。
const click = (button: HTMLButtonElement, detail = 1) => {
  act(() => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
  });
};

// 【補足】ポインターイベント（pointerdown / pointerup / pointercancel）を発火する。
// jsdom には PointerEvent が無い場合があるため MouseEvent で代用し、pointerId と timeStamp を
// Object.defineProperty で後付けしている（読み取り専用プロパティを上書きするため）。
// - pointerId: どの指/ポインターの操作か（マルチタッチ時の区別に使う）
// - mouseButton: 0 が主ボタン（左クリック）、2 は右クリック
// - timeStamp: 押下時間の計算用。VoiceButton は 250ms（HOLD_THRESHOLD_MS）未満の短い押下を tap とみなす
const pointer = (
  button: HTMLButtonElement,
  type: 'pointerdown' | 'pointerup' | 'pointercancel',
  pointerId = 1,
  mouseButton = 0,
  timeStamp?: number,
) => {
  const event = new MouseEvent(type, {
    bubbles: true,
    button: mouseButton,
  });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  if (timeStamp !== undefined) {
    Object.defineProperty(event, 'timeStamp', { value: timeStamp });
  }
  act(() => {
    button.dispatchEvent(event);
  });
};

// 【補足】各テストの初期状態: 'voice_transcribe' 対応デーモン、音声有効（hold モード）、キャプチャは idle。
// モックの呼び出し履歴と戻り値をすべて初期化し、テスト間の干渉を防ぐ。
beforeEach(() => {
  mocks.settingsVersion = 0;
  mocks.connection.sessionId = 'session-1';
  mocks.connection.workspaceCwd = '/tmp/workspace';
  mocks.workspace.capabilities.features = ['voice_transcribe'];
  mocks.workspace.refreshCapabilities.mockReset();
  mocks.workspace.refreshCapabilities.mockResolvedValue(undefined);
  mocks.workspace.client = {
    workspaceVoice: mocks.workspaceVoice,
    workspaceById: mocks.workspaceById,
  };
  mocks.workspaceVoice.mockReset();
  mocks.workspaceVoice.mockResolvedValue(voiceStatus(true));
  mocks.onFinal = undefined;
  mocks.qualifiedWorkspaceVoice.mockReset();
  mocks.qualifiedWorkspaceVoice.mockResolvedValue(
    voiceStatus(true, '/tmp/secondary'),
  );
  mocks.workspaceById.mockReset();
  mocks.workspaceById.mockReturnValue({
    workspaceVoice: mocks.qualifiedWorkspaceVoice,
  });
  mocks.captureOptions = undefined;
  mocks.capture.status = 'idle';
  mocks.capture.interimText = '';
  mocks.capture.audioLevel = 0;
  mocks.capture.errorMessage = undefined;
  mocks.capture.start.mockReset();
  mocks.capture.stop.mockReset();
  mocks.capture.abort.mockReset();
  mocks.capture.flush.mockReset().mockResolvedValue('');
});

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.useRealTimers();
});

describe('VoiceButton', () => {
  // 【補足】指定言語の I18nProvider で包んだ VoiceButton を返す。表示言語切り替えのテストで再描画に使う。
  const localizedVoice = (language: WebShellLanguage, disabled = false) => (
    <I18nProvider language={language}>
      <VoiceButton
        disabled={disabled}
        onInsert={() => {}}
        target={legacyTarget}
      />
    </I18nProvider>
  );

  // 【補足】エラー発生時、翻訳されたメッセージが 3 か所（role="status" の吹き出し、ボタンの title、
  // aria-label）に表示されることを英語・中国語で確認する。さらに閉じる（Dismiss）ボタンを押すと
  // abort() でキャプチャをリセットし、録音を再開せずにマイクボタンが通常表示に戻ることを確認する。
  // 入力欄が disabled（応答生成中など）でも、エラーを閉じる操作は可能でなければならない。
  it.each(['en', 'zh-CN'] as const)(
    'localizes error feedback and restores the microphone on dismissal in %s',
    async (language) => {
      const { root, container } = mount(true);
      await flush();
      mocks.capture.status = 'error';
      mocks.capture.errorMessage =
        'No voice model is configured for this workspace.';
      act(() => root.render(localizedVoice(language, true)));
      await flush();
      const message =
        language === 'en'
          ? 'No voice model is configured for this workspace.'
          : '当前工作区未配置语音模型。';
      const microphone = container.querySelector('button')!;
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        message,
      );
      expect(microphone.title).toBe(message);
      expect(microphone.getAttribute('aria-label')).toContain(message);
      expect(microphone.className).toContain('error');

      const dismiss = container.querySelector<HTMLButtonElement>(
        '[data-slot="button"]',
      )!;
      expect(dismiss.getAttribute('aria-label')).toBe(
        language === 'en' ? 'Dismiss voice message' : '关闭语音提示',
      );
      expect(dismiss.disabled).toBe(false);
      mocks.capture.abort.mockImplementation(() => {
        mocks.capture.status = 'idle';
        mocks.capture.errorMessage = undefined;
        root.render(localizedVoice(language, true));
      });
      click(dismiss);

      expect(mocks.capture.abort).toHaveBeenCalledOnce();
      expect(mocks.capture.start).not.toHaveBeenCalled();
      expect(container.querySelector('[role="status"]')).toBeNull();
      expect(microphone.className).not.toContain('error');
      expect(microphone.title).toBe(
        language === 'en' ? 'Start voice dictation' : '开始语音输入',
      );
    },
  );

  // 【補足】エラー表示中に UI 言語を切り替えると、3 か所すべての表示が新しい言語に更新されることを確認する。
  // エラー文字列は英語のまま保持し、描画時に翻訳しているため、言語変更だけで録音が中断（abort）されてはならない。
  it('updates a visible error in all three presentation sites when language changes', async () => {
    const { root, container } = mount(false);
    await flush();
    mocks.capture.status = 'error';
    mocks.capture.errorMessage = 'Transcription timed out.';
    act(() => root.render(localizedVoice('en')));
    await flush();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Transcription timed out.',
    );

    act(() => root.render(localizedVoice('zh-CN')));
    const microphone = container.querySelector('button')!;
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      '语音转写超时，请重试。',
    );
    expect(microphone.title).toBe('语音转写超时，请重试。');
    expect(microphone.getAttribute('aria-label')).toBe(
      '语音错误 — 点击重试：语音转写超时，请重试。',
    );
    expect(mocks.capture.abort).not.toHaveBeenCalled();
  });

  // 【補足】文字起こし結果が空（onFinal('')）のとき「No speech detected.」通知が出る。
  // 言語切り替えで通知も翻訳され、閉じるとフォーカスがマイクボタンに戻ること、
  // 通知はエラーではないので閉じても abort() / start() を呼ばないことを確認する。
  it('updates a visible no-speech notice on language change and dismisses without aborting', async () => {
    const { root, container } = mount(false);
    await flush();
    act(() => root.render(localizedVoice('en')));
    await flush();
    act(() => mocks.onFinal?.(''));
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'No speech detected.',
    );

    act(() => root.render(localizedVoice('zh-CN')));
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      '未检测到语音。',
    );
    expect(container.querySelector('button')?.title).toBe('未检测到语音。');
    click(container.querySelector<HTMLButtonElement>('[data-slot="button"]')!);

    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.querySelector('button')?.title).toBe('开始语音输入');
    expect(document.activeElement).toBe(container.querySelector('button'));
    expect(mocks.capture.abort).not.toHaveBeenCalled();
    expect(mocks.capture.start).not.toHaveBeenCalled();
  });

  // 【補足】録音中の途中経過（interim）の文字起こしは role="status" に表示されるが、
  // お知らせではないので閉じるボタンは付かないことを確認する。
  it('keeps live interim transcripts as recording content', async () => {
    mocks.capture.status = 'recording';
    mocks.capture.interimText = 'Dictated words';
    const { container } = mount(false);
    await flush();

    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Dictated words',
    );
    expect(container.querySelector('[data-slot="button"]')).toBeNull();
  });

  // 【補足】デーモンが返すワークスペースの音声設定が enabled: false ならボタン自体を描画しない。
  it('renders only when workspace voice is enabled', async () => {
    expect(await render(false)).not.toBeNull();

    mocks.workspaceVoice.mockResolvedValue(voiceStatus(false));
    const { container } = mount(false);
    await flush();

    expect(container.querySelector('button')).toBeNull();
  });

  // 【補足】音声状態の取得が完了するまで、また取得に失敗した場合もボタンは隠したまま（fail closed）。
  // 失敗時は console.warn にログを出す。vi.spyOn で console.warn を差し替え、出力内容を検証しつつテスト出力を汚さない。
  it('stays hidden while the workspace voice request is pending or fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let rejectVoice: (reason?: unknown) => void = () => undefined;
    mocks.workspaceVoice.mockReturnValue(
      new Promise((_, reject) => {
        rejectVoice = reject;
      }),
    );
    const { container } = mount(false);

    expect(container.querySelector('button')).toBeNull();

    await act(async () => {
      rejectVoice(new Error('voice status unavailable'));
      await Promise.resolve();
    });
    expect(container.querySelector('button')).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      '[web-shell] Voice status probe failed:',
      expect.any(Error),
    );
    warn.mockRestore();
  });

  // 【補足】デーモンが音声機能（'voice_transcribe'）を宣言していなければ、状態 API すら呼ばない
  // （古いデーモンに存在しない API を叩いてエラーにしないため）。
  it('does not request workspace voice without the daemon capability', async () => {
    mocks.workspace.capabilities.features = [];
    const { container } = mount(false);
    await flush();

    expect(container.querySelector('button')).toBeNull();
    expect(mocks.workspaceVoice).not.toHaveBeenCalled();
  });

  // 【補足】secondary ワークスペース宛て（'workspace-qualified'）では、'workspace_qualified_voice' だけで動作し、
  // 状態取得は workspaceById(id) 経由、useVoiceCapture には ownerKey と ワークスペース付きの streamPath が渡される。
  // legacy の workspaceVoice は呼ばれない（primary の設定を誤って使わない）。
  it('uses the qualified status and stream path without legacy capability tags', async () => {
    mocks.workspace.capabilities.features = ['workspace_qualified_voice'];
    const target: VoiceWorkspaceTarget = {
      route: 'workspace-qualified',
      cwd: '/tmp/secondary',
      workspaceKey: 'secondary',
      ownerKey: 'secondary:session-2',
      sessionId: 'session-2',
      selector: { kind: 'id', value: 'secondary-id' },
      streamPath: 'workspaces/secondary-id/voice/stream',
    };
    mocks.connection.sessionId = 'session-2';
    mocks.connection.workspaceCwd = '/tmp/secondary';

    const { container } = mount(false, target);
    await flush();

    expect(container.querySelector('button')).not.toBeNull();
    expect(mocks.workspaceById).toHaveBeenCalledWith('secondary-id');
    expect(mocks.qualifiedWorkspaceVoice).toHaveBeenCalledOnce();
    expect(mocks.workspaceVoice).not.toHaveBeenCalled();
    expect(mocks.captureOptions?.target).toEqual({
      ownerKey: target.ownerKey,
      streamPath: target.streamPath,
    });
  });

  // 【補足】設定変更通知（settingsVersion の増加）のたびに音声状態を再取得することを確認する。
  // 再取得中はボタンを一旦隠し、結果（有効→表示 / 無効→非表示）に従って表示を更新する。
  it('reloads workspace voice when settings change', async () => {
    mocks.workspaceVoice.mockResolvedValue(voiceStatus(false));
    const { root, container } = mount(false);
    await flush();
    expect(container.querySelector('button')).toBeNull();

    mocks.settingsVersion = 1;
    mocks.workspaceVoice.mockResolvedValue(voiceStatus(true));
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    expect(container.querySelector('button')).toBeNull();
    await flush();
    expect(container.querySelector('button')).not.toBeNull();

    mocks.settingsVersion = 2;
    mocks.workspaceVoice.mockResolvedValue(voiceStatus(false));
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    expect(container.querySelector('button')).toBeNull();
    await flush();
    expect(container.querySelector('button')).toBeNull();
  });

  // 【補足】1 回目の取得（有効）が遅れて、2 回目の取得（無効）より後に届いた場合でも、
  // 古い 1 回目の結果を無視して非表示のままにすることを確認する（競合状態の防止）。
  it('ignores a stale workspace voice response', async () => {
    let resolveFirst: (value: ReturnType<typeof voiceStatus>) => void = () =>
      undefined;
    mocks.workspaceVoice.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
    );
    const { root, container } = mount(false);

    mocks.settingsVersion = 1;
    mocks.workspaceVoice.mockResolvedValueOnce(voiceStatus(false));
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    await flush();

    await act(async () => {
      resolveFirst(voiceStatus(true));
      await Promise.resolve();
    });
    expect(container.querySelector('button')).toBeNull();
  });

  // 【補足】デーモンクライアント（workspace.client）が差し替わった（再接続など）場合、
  // 前のクライアントで得た結果を流用せず、新しいクライアントで状態を取り直すまでボタンを隠すことを確認する。
  it('waits for the current workspace client voice status', async () => {
    const { root, container } = mount(false);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();

    let resolveNext: (value: ReturnType<typeof voiceStatus>) => void = () =>
      undefined;
    const workspaceVoice = vi.fn(
      () =>
        new Promise<ReturnType<typeof voiceStatus>>((resolve) => {
          resolveNext = resolve;
        }),
    );
    mocks.workspace.client = { workspaceVoice };
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });

    expect(container.querySelector('button')).toBeNull();
    expect(workspaceVoice).toHaveBeenCalledOnce();

    await act(async () => {
      resolveNext(voiceStatus(true));
      await Promise.resolve();
    });
    expect(container.querySelector('button')).not.toBeNull();
  });

  // 【補足】録音中に設定変更で音声状態の再検証が始まったら、録音を abort() することを確認する
  // （音声が無効化されたかもしれない状態で録音を続けないため）。単なる再描画では abort しない。
  // useVoiceCapture に渡す宛先（ownerKey / streamPath）は変わらないことも確認している。
  it('aborts active capture when the voice gate reloads', async () => {
    const { root, container } = mount(false);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    expect(mocks.capture.abort).not.toHaveBeenCalled();

    mocks.settingsVersion = 1;
    mocks.workspaceVoice.mockReturnValue(new Promise(() => undefined));
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });

    expect(container.querySelector('button')).toBeNull();
    expect(mocks.capture.abort).toHaveBeenCalledOnce();
    expect(mocks.captureOptions?.target).toEqual({
      ownerKey: legacyTarget.ownerKey,
      streamPath: legacyTarget.streamPath,
    });
  });

  // 【補足】親が宛先オブジェクトを同じ内容で作り直した（{ ...legacyTarget }、参照だけ変わる）場合は、
  // 状態の再取得も録音中断もしないことを確認する。React では props のオブジェクトが毎回新しくなりがちなため。
  it('keeps recording when an equivalent target object is rebuilt', async () => {
    const { root, container } = mount(false);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={{ ...legacyTarget }}
        />,
      );
    });

    expect(container.querySelector('button')).not.toBeNull();
    expect(mocks.workspaceVoice).toHaveBeenCalledOnce();
    expect(mocks.capture.abort).not.toHaveBeenCalled();
  });

  // 【補足】WebSocket が予期せず切断（code 1006 = 異常切断）されたら音声状態を再検証する（その間ボタンは非表示）。
  // ただし useVoiceCapture に渡す宛先（所有者）は変えないことを確認する。
  it('keeps the capture owner while an unexpected close revalidates status', async () => {
    const { container } = mount(false);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();
    mocks.workspaceVoice.mockReturnValue(new Promise(() => undefined));

    act(() => {
      mocks.captureOptions?.onUnexpectedClose?.({
        code: 1006,
        reason: 'network',
      });
    });

    expect(container.querySelector('button')).toBeNull();
    expect(mocks.captureOptions?.target).toEqual({
      ownerKey: legacyTarget.ownerKey,
      streamPath: legacyTarget.streamPath,
    });
  });

  // 【補足】code 1013（Try Again Later = サーバーの容量不足）での切断は、設定が変わったわけではないので
  // 再検証せず、ボタンとエラー表示（クリックで再試行できる）をそのまま残すことを確認する。
  it('keeps the status gate and retry visible after a capacity close', async () => {
    mocks.capture.status = 'error';
    mocks.capture.errorMessage = 'Voice is busy';
    const { container } = mount(false);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();
    expect(mocks.workspaceVoice).toHaveBeenCalledOnce();

    act(() => {
      mocks.captureOptions?.onUnexpectedClose?.({
        code: 1013,
        reason: 'capacity',
      });
    });

    expect(container.querySelector('button')).not.toBeNull();
    expect(mocks.workspaceVoice).toHaveBeenCalledOnce();
    expect(mocks.captureOptions?.target).toEqual({
      ownerKey: legacyTarget.ownerKey,
      streamPath: legacyTarget.streamPath,
    });
  });

  // 【補足】code 1012（Service Restart。ワークスペース削除やデーモン再起動など）の切断では
  // デーモンの能力情報（capabilities）を再取得する。その再取得中に宛先が A → B に切り替わった場合、
  // 後から完了した A 由来の再取得結果で B の録音を中断したり状態を取り直したりしないことを確認する。
  // 手順:
  // 1. A で表示 → 1012 切断で refreshCapabilities 開始（resolveRefresh で完了を手動制御）
  // 2. 宛先を B に切り替えて表示し、B で録音中にする
  // 3. A の再取得を完了させても、B は表示・録音を継続し、状態 API の追加呼び出しも無い
  it('ignores a completed capability refresh from a previous owner', async () => {
    mocks.workspace.capabilities.features = ['workspace_qualified_voice'];
    mocks.qualifiedWorkspaceVoice.mockResolvedValue(
      voiceStatus(true, '/tmp/secondary-a'),
    );
    let resolveRefresh: () => void = () => undefined;
    mocks.workspace.refreshCapabilities.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    const targetA: VoiceWorkspaceTarget = {
      route: 'workspace-qualified',
      cwd: '/tmp/secondary-a',
      workspaceKey: 'secondary-a',
      ownerKey: 'secondary-a:session-a',
      sessionId: 'session-a',
      selector: { kind: 'id', value: 'secondary-a' },
      streamPath: 'workspaces/secondary-a/voice/stream',
    };
    const targetB: VoiceWorkspaceTarget = {
      route: 'workspace-qualified',
      cwd: '/tmp/secondary-b',
      workspaceKey: 'secondary-b',
      ownerKey: 'secondary-b:session-b',
      sessionId: 'session-b',
      selector: { kind: 'id', value: 'secondary-b' },
      streamPath: 'workspaces/secondary-b/voice/stream',
    };
    const { root, container } = mount(false, targetA);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();

    act(() => {
      mocks.captureOptions?.onUnexpectedClose?.({
        code: 1012,
        reason: 'workspace removed',
      });
    });
    expect(mocks.workspace.refreshCapabilities).toHaveBeenCalledOnce();

    mocks.connection.sessionId = 'session-b';
    mocks.connection.workspaceCwd = '/tmp/secondary-b';
    mocks.qualifiedWorkspaceVoice.mockResolvedValue(
      voiceStatus(true, '/tmp/secondary-b'),
    );
    act(() => {
      root.render(
        <VoiceButton disabled={false} onInsert={() => {}} target={targetB} />,
      );
    });
    await flush();
    expect(container.querySelector('button')).not.toBeNull();

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton disabled={false} onInsert={() => {}} target={targetB} />,
      );
    });
    mocks.capture.abort.mockClear();
    const statusRequestCount = mocks.qualifiedWorkspaceVoice.mock.calls.length;

    await act(async () => {
      resolveRefresh();
      await Promise.resolve();
    });

    expect(container.querySelector('button')).not.toBeNull();
    expect(mocks.capture.abort).not.toHaveBeenCalled();
    expect(mocks.qualifiedWorkspaceVoice).toHaveBeenCalledTimes(
      statusRequestCount,
    );
    expect(mocks.captureOptions?.target).toEqual({
      ownerKey: targetB.ownerKey,
      streamPath: targetB.streamPath,
    });
  });

  // 【補足】同じ所有者のまま 1012 切断 → 能力情報の再取得が成功した場合、音声状態をもう一度取得し、
  // その結果（ここでは無効）に従ってボタンを隠すことを確認する。
  it('revalidates the same owner after a successful 1012 refresh', async () => {
    const { container } = mount(false);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();
    mocks.workspaceVoice.mockResolvedValue(voiceStatus(false));

    act(() => {
      mocks.captureOptions?.onUnexpectedClose?.({
        code: 1012,
        reason: 'daemon restart',
      });
    });
    await flush();

    expect(mocks.workspace.refreshCapabilities).toHaveBeenCalledOnce();
    expect(mocks.workspaceVoice).toHaveBeenCalledTimes(2);
    expect(container.querySelector('button')).toBeNull();
  });

  // 【補足】1012 切断後の能力情報の再取得が失敗しても、音声状態の再取得は行う（失敗ならボタン非表示）。
  // その後、設定変更通知が来れば再度取得して復帰できる（失敗状態に固まらない）ことも確認する。
  it('revalidates the same owner when a 1012 refresh fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.workspace.refreshCapabilities.mockRejectedValue(
      new Error('refresh failed'),
    );
    const { root, container } = mount(false);
    await flush();
    expect(container.querySelector('button')).not.toBeNull();
    mocks.workspaceVoice.mockRejectedValueOnce(
      new Error('voice status still unavailable'),
    );

    act(() => {
      mocks.captureOptions?.onUnexpectedClose?.({
        code: 1012,
        reason: 'workspace removed',
      });
    });
    await flush();

    expect(mocks.workspace.refreshCapabilities).toHaveBeenCalledOnce();
    expect(mocks.workspaceVoice).toHaveBeenCalledTimes(2);
    expect(container.querySelector('button')).toBeNull();

    mocks.settingsVersion += 1;
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    await flush();

    expect(mocks.workspaceVoice).toHaveBeenCalledTimes(3);
    expect(container.querySelector('button')).not.toBeNull();
    expect(mocks.captureOptions?.target).toEqual({
      ownerKey: legacyTarget.ownerKey,
      streamPath: legacyTarget.streamPath,
    });
    warn.mockRestore();
  });

  // 【補足】入力欄（composer）が disabled（AI の応答生成中など）でも、録音中ならボタンは押せて停止（stop）できる。
  // 新しい録音の開始だけを禁止し、進行中の録音を止められなくなる事態を防ぐ。
  it('lets a disabled composer stop active dictation', async () => {
    mocks.workspaceVoice.mockResolvedValue(
      voiceStatus(true, '/tmp/workspace', 'tap'),
    );
    mocks.capture.status = 'recording';
    const button = await render(true);

    expect(button.disabled).toBe(false);
    click(button);

    expect(mocks.capture.stop).toHaveBeenCalledOnce();
  });

  // 【補足】同様に、接続中（connecting）のときは disabled でもクリックで abort（接続取り消し）できる。
  it('lets a disabled composer abort a connecting dictation', async () => {
    mocks.workspaceVoice.mockResolvedValue(
      voiceStatus(true, '/tmp/workspace', 'tap'),
    );
    mocks.capture.status = 'connecting';
    const button = await render(true);
    mocks.capture.abort.mockClear();

    expect(button.disabled).toBe(false);
    click(button);

    expect(mocks.capture.abort).toHaveBeenCalledOnce();
  });

  // 【補足】hold モードの基本動作: pointerdown で録音開始、250ms 以上押した後の pointerup で停止。
  // pointerup に続いて発生する click は無視される（二重に stop/start しない）。
  it('holds to start and releases to stop dictation', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    const heldButton = button;

    pointer(button, 'pointerdown', 1, 0, 1_000);
    expect(mocks.capture.start).toHaveBeenCalledOnce();

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    // The recording pill reuses the icon button's DOM node, so the pointer
    // capture set on pointerdown survives the status change and the release
    // still lands on this element.
    //
    // 日本語
    // 録音中の表示（pill 型）はアイコンボタンと同じ DOM ノードを再利用している。そのため
    // pointerdown 時に設定したポインターキャプチャ（setPointerCapture）が状態変化後も有効で、
    // 指を離したときの pointerup もこの要素に届く。
    expect(button).toBe(heldButton);
    pointer(button, 'pointerup', 1, 0, 1_500);
    click(button);

    expect(mocks.capture.stop).toHaveBeenCalledOnce();
  });

  // 【補足】押下中に別のポインター（pointerId 2、例: 2 本目の指）が押されても、それは接続中のため無視され、
  // 最初のポインターに対する「次の click を無視する」フラグがリセットされないことを確認する。
  // フラグが消えると、離した後の click が abort と解釈されて録音が取り消されてしまう。
  it('keeps the hold click suppressed after a rejected pointerdown', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');

    pointer(button, 'pointerdown', 1, 0, 1_000);
    mocks.capture.status = 'connecting';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown', 2, 0, 1_100);
    pointer(button, 'pointerup', 1, 0, 1_500);
    click(button);

    expect(mocks.capture.stop).toHaveBeenCalledOnce();
    expect(mocks.capture.abort).not.toHaveBeenCalled();
  });

  // 【補足】hold モードでも 250ms 未満の短い押下（1000→1100ms）は「タップ」とみなし、離しても録音を続ける。
  // 続くクリックは無視され、次の明示的なクリックで停止する（短押しで即終了して何も録れない事態を防ぐ）。
  it('keeps a quick hold active as a tap', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown', 1, 0, 1_000);

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerup', 1, 0, 1_100);
    click(button);

    expect(mocks.capture.stop).not.toHaveBeenCalled();
    expect(mocks.capture.abort).not.toHaveBeenCalled();
    click(button);
    expect(mocks.capture.stop).toHaveBeenCalledOnce();
  });

  // 【補足】短い押下をボタン外で離した後でも、次のボタンクリックで停止できることを確認する回帰テスト。
  it('honours a stop click after a quick hold released outside', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown', 1, 0, 1_000);

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    // Release outside: pointer capture delivers pointerup to the button, but
    // the trailing click lands elsewhere — ignoreNextClickRef leaks.
    //
    // 日本語
    // ボタンの外で指を離すケース: ポインターキャプチャにより pointerup はボタンに届くが、
    // 続く click は別の場所で発生する。そのため「次の click を無視する」フラグ（ignoreNextClickRef）が
    // 消費されずに残ってしまう。
    mocks.capture.stop.mockClear();
    pointer(button, 'pointerup', 1, 0, 1_100);
    const outside = document.createElement('button');
    click(outside);

    // A real click on the button must still stop the recording.
    // それでも、その後ボタンを実際にクリックすれば録音は停止しなければならない
    // （新しい pointerdown でフラグがリセットされることを検証している）。
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown', 1, 0, 2_000);
    click(button);
    expect(mocks.capture.stop).toHaveBeenCalledOnce();
  });

  // 【補足】pointercancel（OS のジェスチャーやスクロールにポインターが奪われた等）が起きたら、
  // 接続中・録音中のどちらでも録音を abort（結果を破棄）する。次の 2 つのテストで両方の状態を確認する。
  it('aborts a hold when the pointer is cancelled', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown');

    mocks.capture.status = 'connecting';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointercancel');

    expect(mocks.capture.abort).toHaveBeenCalledOnce();
  });

  it('aborts a hold cancelled during recording', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown');

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointercancel');

    expect(mocks.capture.abort).toHaveBeenCalledOnce();
  });

  // 【補足】押し始めたポインター（pointerId 1）以外の pointerup / pointercancel は無視する。
  // マルチタッチで別の指が離れただけで録音が止まらないようにするため。
  it('ignores a pointerup from a different pointer', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown', 1);

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerup', 2);

    expect(mocks.capture.stop).not.toHaveBeenCalled();
  });

  it('ignores a pointercancel from a different pointer', async () => {
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointerdown', 1);

    mocks.capture.status = 'connecting';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    pointer(button, 'pointercancel', 2);

    expect(mocks.capture.abort).not.toHaveBeenCalled();
  });

  // 【補足】tap モード: 1 回目のクリックで開始、録音中のクリックで停止（トグル動作）。
  it('keeps click-to-toggle behavior in tap mode', async () => {
    mocks.workspaceVoice.mockResolvedValue(
      voiceStatus(true, '/tmp/workspace', 'tap'),
    );
    const { root, container } = mount(false);
    await flush();
    let button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');

    click(button);
    expect(mocks.capture.start).toHaveBeenCalledOnce();

    mocks.capture.status = 'recording';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
        />,
      );
    });
    button = container.querySelector('button');
    if (!button) throw new Error('VoiceButton did not render');
    click(button);

    expect(mocks.capture.stop).toHaveBeenCalledOnce();
  });

  // 【補足】tap モードでは pointerdown だけでは録音を開始しない（開始は click で行う）。
  it('ignores pointer hold in tap mode', async () => {
    mocks.workspaceVoice.mockResolvedValue(
      voiceStatus(true, '/tmp/workspace', 'tap'),
    );
    const button = await render(false);
    pointer(button, 'pointerdown');
    expect(mocks.capture.start).not.toHaveBeenCalled();
  });

  // 【補足】hold モードでは、マウスでのクリック（detail=1）単体では開始しない（開始は pointerdown で行う）。
  it('ignores mouse click in hold mode', async () => {
    const button = await render(false);

    click(button); // detail defaults to 1 (real pointer click) （detail の既定値は 1 = 実際のポインターによるクリック）

    expect(mocks.capture.start).not.toHaveBeenCalled();
  });

  // 【補足】hold モードでも、キーボード操作（detail=0 のクリック）では開始できる。
  // キーボードでは「押し続ける」操作ができないため、アクセシビリティ確保のためにトグルとして扱う。
  it('allows keyboard activation in hold mode', async () => {
    const button = await render(false);

    click(button, 0);

    expect(mocks.capture.start).toHaveBeenCalledOnce();
  });

  // 【補足】主ボタン以外（mouseButton=2 = 右クリック）での pointerdown では録音を開始しない。
  it('ignores a non-primary pointer in hold mode', async () => {
    const button = await render(false);
    pointer(button, 'pointerdown', 1, 2);
    expect(mocks.capture.start).not.toHaveBeenCalled();
  });

  // 【補足】onActiveChange コールバックで「音声入力中か（connecting/recording/transcribing）」を親に通知する。
  // 親（ChatEditor）はこれを使って入力欄の状態などを切り替える。
  it('reports whether voice capture is active', async () => {
    const onActiveChange = vi.fn();
    const { root } = mount(false, legacyTarget, onActiveChange);
    await flush();
    expect(onActiveChange).toHaveBeenLastCalledWith(false);

    mocks.capture.status = 'connecting';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
          onActiveChange={onActiveChange}
        />,
      );
    });
    expect(onActiveChange).toHaveBeenLastCalledWith(true);

    mocks.capture.status = 'idle';
    act(() => {
      root.render(
        <VoiceButton
          disabled={false}
          onInsert={() => {}}
          target={legacyTarget}
          onActiveChange={onActiveChange}
        />,
      );
    });
    expect(onActiveChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】「Cannot reach the service.」エラーが専用の翻訳キーに対応付けられることを確認する。
  // I18nProvider 無しで描画しているため、t() はキー文字列（'daemon.connection.unavailable'）をそのまま返す。
  it('preserves the unavailable-service reason from capture', async () => {
    mocks.capture.status = 'error';
    mocks.capture.errorMessage = 'Cannot reach the service.';
    const { container } = mount(false);
    await flush();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'daemon.connection.unavailable',
    );
  });

  // 【補足】「音声が検出されません」通知は 2 秒後に自動で消える。
  // vi.useFakeTimers() で setTimeout を偽の時計に置き換え、advanceTimersByTime で時間を即座に進めて検証する
  // （afterEach の vi.useRealTimers() で元に戻す）。
  it('clears the no-speech notice after two seconds', async () => {
    vi.useFakeTimers();
    const { container } = mount(false);
    await flush();

    act(() => {
      mocks.onFinal?.('');
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'voice.noSpeech',
    );

    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  // 【補足】入力欄が disabled で録音していない（idle）ときは、ボタン自体が無効になり開始できない。
  it('keeps disabled idle dictation from starting', async () => {
    const button = await render(true);

    expect(button.disabled).toBe(true);

    expect(mocks.capture.start).not.toHaveBeenCalled();
  });

  // 【補足】ref 経由で公開される flush() のテスト。
  // forwardRef + useImperativeHandle により、親コンポーネントは ref.current.flush() を呼べる
  // （Java でいえば、子オブジェクトの公開メソッドへの参照を親が持つイメージ）。
  // ChatEditor は送信時にこれを呼び、録音中の文字起こしを確定させてからメッセージに含める。
  it('exposes capture flush through the imperative handle', async () => {
    mocks.capture.flush.mockResolvedValue('final transcript');
    const ref = createRef<VoiceButtonHandle>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <VoiceButton
            ref={ref}
            disabled={false}
            onInsert={() => {}}
            target={legacyTarget}
          />
        </I18nProvider>,
      );
    });
    await flush();

    expect(ref.current).not.toBeNull();
    expect(await ref.current!.flush()).toBe('final transcript');
    expect(mocks.capture.flush).toHaveBeenCalledOnce();
  });

  // 【補足】録音中に送信して flush() の結果が空だった場合も「No speech detected.」を表示する。
  // flush 経由の確定では onFinal が呼ばれないため、flush 側で通知を出す必要がある。
  it('surfaces the no-speech notice when a send finalizes an empty transcript', async () => {
    mocks.capture.status = 'recording';
    mocks.capture.flush.mockResolvedValue('');
    const ref = createRef<VoiceButtonHandle>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <VoiceButton
            ref={ref}
            disabled={false}
            onInsert={() => {}}
            target={legacyTarget}
          />
        </I18nProvider>,
      );
    });
    await flush();

    await act(async () => {
      expect(await ref.current!.flush()).toBe('');
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'No speech detected.',
    );
  });

  // 【補足】録音していない（idle）ときの flush() は空文字を返すのが当然なので、通知は出さない。
  it('does not show the no-speech notice for a flush while idle', async () => {
    mocks.capture.flush.mockResolvedValue('');
    const ref = createRef<VoiceButtonHandle>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <VoiceButton
            ref={ref}
            disabled={false}
            onInsert={() => {}}
            target={legacyTarget}
          />
        </I18nProvider>,
      );
    });
    await flush();

    await act(async () => {
      expect(await ref.current!.flush()).toBe('');
    });
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  // 【補足】flush() の完了待ち中に所有者（セッション）が切り替わった場合、空の結果は
  // ユーザーが黙っていたのではなく録音が破棄されたためなので、通知を出さないことを確認する。
  it('does not raise the no-speech notice when the owner changes mid-flush', async () => {
    mocks.capture.status = 'recording';
    let resolveFlush!: (text: string) => void;
    mocks.capture.flush.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveFlush = resolve;
        }),
    );
    const ref = createRef<VoiceButtonHandle>();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <VoiceButton
            ref={ref}
            disabled={false}
            onInsert={() => {}}
            target={legacyTarget}
          />
        </I18nProvider>,
      );
    });
    await flush();

    let pending!: Promise<string>;
    act(() => {
      pending = ref.current!.flush();
    });
    // Session switch mid-flush: the app tears the capture down (abort
    // settles ''), so the empty result is not the user's silence.
    // flush 中のセッション切り替え: アプリがキャプチャを破棄する（abort は '' で完了する）ので、
    // 空の結果はユーザーが無言だったことを意味しない。
    act(() => {
      root.render(
        <I18nProvider language="en">
          <VoiceButton
            ref={ref}
            disabled={false}
            onInsert={() => {}}
            target={{
              ...legacyTarget,
              ownerKey: 'primary:session-2',
              sessionId: 'session-2',
            }}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      resolveFlush('');
      expect(await pending).toBe('');
    });
    expect(container.querySelector('[role="status"]')).toBeNull();
  });
});
