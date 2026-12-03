/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { useMemo, useRef } from 'react';
import type { KeyEvent } from '@opentui/core';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import { getCachedStringWidth } from '../utils/textUtils.js';
import { OpenTuiApp } from './opentui-app-shell.js';
import { OpenTuiInputPrompt } from './input-prompt.js';
import { useVim, type VimBuffer } from '../hooks/vim.js';
import { createVimBuffer } from './vim-buffer.js';
import {
  VimModeProvider,
  useVimModeState,
} from '../contexts/VimModeContext.js';
import type { OpenTuiComposerHandle } from './input-submission.js';
import type { VoiceStreamCallbacks } from '../voice/voice-stream-session.js';

// 【補足】このファイルの役割: OpenTUI 版 UI の音声入力（voice input）が、Ink 版と同じ挙動になること
// （parity: 同等性）を、本物のシェル（./opentui-app-shell.tsx の OpenTuiApp）と入力欄
// （./input-prompt.tsx の OpenTuiInputPrompt）を通して確認する結合寄りのテスト。
// 音声の状態機械（録音 → 文字起こし → 整形 → 送信）は本物を動かし、マイク・音声認識 API・
// クリップボードなど外部 I/O だけをモックに差し替えている。
// 主な検証観点:
//   1. 空の入力欄で Space を押すと録音開始、もう一度押すと停止して文字起こし結果を送信する（tap モード）。
//   2. Vim モード・Ctrl+R 履歴検索・添付選択・シェルモード（!）・入力済みテキストがある場合など、
//      Space を別の機能が「所有」している状況では録音を始めず、普通の空白として扱う。
//   3. キャンセル（Esc / Ctrl+C）・設定での無効化・入力欄の再マウント後に遅れて届いた文字起こし結果を
//      捨てる（古い結果が新しい下書きに混入しない）。
// 【補足】ファイル先頭の `@jsxImportSource @opentui/react` により JSX は @opentui/react の
// jsx-runtime で変換される。テストではそれを下の buildJsxRuntime() で DOM 要素に置き換え、
// jsdom 上で @testing-library/react を使って検証できるようにしている。

// 【補足】vi.hoisted() はモック定義を vi.mock() より先（ファイル先頭）に評価させるための仕組み。
// vi.mock() のファクトリはモジュール読み込み時に実行されるため、そこで参照する変数は hoisted で作る必要がある。
// handlers: useKeyboard() に登録されたキーハンドラー（pressKey() が全員に配る）。
// start/stop/transcribe など: 録音器・文字起こし・整形の各処理のモック。
// state: テスト中に観察したい値（入力バッファ・ダイアログを閉じる関数・端末サイズ）。
const mocks = vi.hoisted(() => {
  const handlers = new Set<(key: KeyEvent) => void>();
  const start = vi.fn<() => Promise<void>>();
  const stop = vi.fn();
  const warmup = vi.fn();
  const microphoneStatus = vi.fn();
  const transcribe = vi.fn();
  const refine = vi.fn();
  const fastModel = vi.fn();
  const audioLevel = vi.fn();
  const drain = vi.fn();
  const stream = vi.fn();
  const streamConfig = vi.fn();
  const networkAllowed = vi.fn();
  const clipboardHasImage = vi.fn();
  const saveClipboardImage = vi.fn();
  const state = {
    buffer: null as TextBuffer | null,
    closeDialog: null as (() => void) | null,
    dimensions: { width: 80, height: 24 },
  };
  const renderer = {
    widthMethod: 'unicode',
    addInputHandler: vi.fn(),
    removeInputHandler: vi.fn(),
    keyInput: { on: vi.fn(), off: vi.fn() },
  };

  // 【補足】@opentui/react の jsx-runtime の代替を作る。
  //   - 'textarea' は、OpenTUI のエディタ API（plainText, setText, setCursor など）の最小限を持つ
  //     偽コンポーネント FakeTextarea に置き換え、ref 経由で入力欄のコードから操作できるようにする。
  //   - 'text' は <span>、その他の組み込み要素（box など）は <div> にし、props は捨てて子要素だけ描く。
  //   - それ以外（関数コンポーネント等）は通常どおり React.createElement する。
  async function buildJsxRuntime() {
    const React = await import('react');
    const FakeTextarea = React.forwardRef(
      (_props: Record<string, unknown>, ref: React.Ref<unknown>) => {
        const editor = React.useMemo(() => {
          let text = '';
          let cursor = { row: 0, col: 0, offset: 0 };
          return {
            width: 78,
            get plainText() {
              return text;
            },
            get logicalCursor() {
              return cursor;
            },
            get cursorOffset() {
              return cursor.offset;
            },
            setText(value: string) {
              text = value;
            },
            setCursor(row: number, col: number) {
              cursor = { row, col, offset: col };
            },
            getSelection: () => null,
            clearSelection: vi.fn(),
            editBuffer: {
              getTextRange: (from: number, to: number) => text.slice(from, to),
            },
            scrollY: 0,
            visualCursor: { visualRow: 0 },
            editorView: { getTotalVirtualLineCount: () => 1 },
          };
        }, []);
        React.useImperativeHandle(ref, () => editor, [editor]);
        return null;
      },
    );
    FakeTextarea.displayName = 'VoiceTestTextarea';
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      if (type === 'textarea') return React.createElement(FakeTextarea, config);
      if (typeof type === 'string')
        return React.createElement(
          type === 'text' ? 'span' : 'div',
          key === undefined ? null : { key },
          config?.children as React.ReactNode,
        );
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        config?.children as React.ReactNode,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return {
    handlers,
    start,
    stop,
    warmup,
    microphoneStatus,
    transcribe,
    refine,
    fastModel,
    audioLevel,
    drain,
    stream,
    streamConfig,
    networkAllowed,
    clipboardHasImage,
    saveClipboardImage,
    state,
    renderer,
    buildJsxRuntime,
  };
});

// 【補足】@opentui/react のフックを差し替える。useKeyboard は handler を mocks.handlers に登録するだけにし、
// テストから pressKey() で任意のキーイベントを流し込めるようにする。
vi.mock('@opentui/react', async () => {
  const { useLayoutEffect } = await import('react');
  return {
    useKeyboard: (handler: (key: KeyEvent) => void) => {
      useLayoutEffect(() => {
        mocks.handlers.add(handler);
        return () => {
          mocks.handlers.delete(handler);
        };
      }, [handler]);
    },
    useRenderer: () => mocks.renderer,
    useTerminalDimensions: () => mocks.state.dimensions,
  };
});
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
// 【補足】ネイティブライブラリ（resolveRenderLib）を使う文字幅計算を、JS 実装の getCachedStringWidth に置き換える。
vi.mock('@opentui/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@opentui/core')>();
  return {
    ...actual,
    resolveRenderLib: () => ({
      encodeUnicode: (text: string) => ({
        data: [{ width: getCachedStringWidth(text) }],
      }),
      freeUnicode: vi.fn(),
    }),
  };
});
// 【補足】本物の useTextBuffer をそのまま使いつつ、生成されたバッファを mocks.state.buffer に記録する。
// これでテストから入力欄の現在の文字列（buffer.text）やカーソル位置を直接確認できる。
vi.mock('../components/shared/text-buffer.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../components/shared/text-buffer.js')
    >();
  return {
    ...actual,
    useTextBuffer: (options: Parameters<typeof actual.useTextBuffer>[0]) => {
      const buffer = actual.useTextBuffer(options);
      mocks.state.buffer = buffer;
      return buffer;
    },
  };
});

// The real voice state machine runs; audio devices and transcription never do.
// 音声の状態機械は本物を動かすが、オーディオデバイスと文字起こしは決して実際には動かさない。
vi.mock('../voice/voice-recorder.js', () => ({
  createVoiceRecorder: () => ({
    start: mocks.start,
    stop: mocks.stop,
    warmup: mocks.warmup,
    microphoneStatus: mocks.microphoneStatus,
    audioLevel: mocks.audioLevel,
    supportsStreaming: () => true,
    drain: mocks.drain,
  }),
}));
vi.mock('../voice/voice-transcriber.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../voice/voice-transcriber.js')>()),
  transcribeVoiceAudio: mocks.transcribe,
  resolveVoiceStreamConfig: mocks.streamConfig,
  assertVoiceBaseUrlNetworkAllowed: mocks.networkAllowed,
}));
vi.mock('../voice/voice-refine.js', () => ({
  refineVoiceTranscript: mocks.refine,
}));
vi.mock('../utils/clipboardUtils.js', () => ({
  clipboardHasImage: mocks.clipboardHasImage,
  saveClipboardImage: mocks.saveClipboardImage,
  readClipboardText: async () => null,
  cleanupOldClipboardImages: async () => {},
  writeOsc52: () => {
    throw new Error('Unexpected clipboard write');
  },
}));
// 【補足】汎用ストリーミング経路は使われない想定なので、呼ばれたら例外で即失敗させる（意図しない経路の検出）。
// Qwen ASR リアルタイム経路（openQwenAsrRealtimeStream）だけは mocks.stream で個別テストが制御する。
vi.mock('../voice/voice-stream-session.js', () => ({
  openVoiceStream: () => {
    throw new Error('Unexpected streaming transport in batch voice test');
  },
}));
vi.mock('../voice/qwen-asr-realtime-session.js', () => ({
  openQwenAsrRealtimeStream: mocks.stream,
}));
// 【補足】以下は音声入力と無関係な周辺機能（履歴・ファイル検索・補完・スラッシュコマンド・承認ダイアログ・
// ヘッダー/フッター・テーマ）を最小限のスタブにするモック。ただし OpenTuiSlashDispatcher は
// `/theme` だけを本物風に扱い、ダイアログを開いて入力欄が再マウントされるケースを再現できるようにしている。
vi.mock('../hooks/useShellHistory.js', () => {
  const history: string[] = [];
  return {
    useShellHistory: () => ({
      history,
      addCommandToHistory: vi.fn(),
      getPreviousCommand: () => null,
      getNextCommand: () => null,
      resetHistoryPosition: vi.fn(),
    }),
  };
});
vi.mock('@qwen-code/qwen-code-core/utils/filesearch/fileSearch.js', () => ({
  FileSearchFactory: {
    create: () => ({
      initialize: async () => {},
      search: async () => [],
      dispose: vi.fn(),
    }),
  },
}));
vi.mock('../hooks/session-completion.js', () => ({
  getSessionSuggestions: async () => [],
}));
vi.mock('../hooks/extension-mention-ref.js', () => ({
  getExtensionSuggestions: () => [],
}));
vi.mock('./slash-dispatch.js', () => ({
  loadInteractiveCommands: async () => [],
}));
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn = () => false;
    onChange = () => () => {};
  },
}));
vi.mock('./commands-dispatch.js', () => ({
  OpenTuiSlashDispatcher: class {
    commands = [];
    async loadCommands() {}
    async mustDeferDuringStreaming() {
      return false;
    }
    takesAsSlashCommand(text: string) {
      return text.trim() === '/theme';
    }
    async handle(text: string) {
      return text.trim() === '/theme'
        ? { kind: 'open_dialog', request: { dialog: 'theme' } }
        : false;
    }
    dispose() {}
    cancel() {}
  },
}));
vi.mock('../hooks/useMcpApproval.js', () => ({
  useMcpApproval: () => ({
    isMcpApprovalDialogOpen: false,
    pendingMcpApprovals: [],
  }),
}));
vi.mock('../hooks/use-project-hooks-approval.js', () => ({
  useProjectHooksApproval: () => ({
    isProjectHooksApprovalDialogOpen: false,
  }),
}));
vi.mock('../hooks/useWorktreeSession.js', () => ({
  useWorktreeSession: () => null,
}));
vi.mock('../hooks/useGitBranchName.js', () => ({
  useGitBranchName: () => null,
}));
vi.mock('../hooks/useStatusLine.js', () => ({
  useStatusLineState: () => ({ lines: [] }),
}));
vi.mock('./opentui-header.js', () => ({ OpenTuiBanner: () => null }));
vi.mock('./opentui-footer.js', () => ({
  OpenTuiFooter: () => null,
  OpenTuiLoadingIndicator: () => null,
}));
vi.mock('./opentui-dialog-mount.js', () => ({
  OpenTuiDialogMount: ({ onClose }: { onClose: () => void }) => {
    mocks.state.closeDialog = onClose;
    return 'owned-theme-dialog';
  },
}));
vi.mock('./dialogs-confirm.js', () => ({
  OpenTuiToolConfirmation: () => null,
  OpenTuiShellConfirmation: () => null,
  OpenTuiActionConfirmation: () => null,
  OpenTuiMcpApprovalDialog: () => null,
  OpenTuiProjectHooksApprovalDialog: () => null,
}));
vi.mock('./theme.js', () => ({ C: new Proxy({}, { get: () => '#ffffff' }) }));

// 【補足】OpenTuiApp が参照する Config の最小限のスタブ。`as unknown as Config` は
// 型を強制的に合わせるキャスト（Java の無検査キャストに近い）で、テストで必要なメソッドだけを実装している。
const extensionManager = {
  setRequestConsent: vi.fn(),
  setRequestSetting: vi.fn(),
  setRequestChoicePlugin: vi.fn(),
};
const config = {
  getAuthType: () => 'openai',
  getResumedSessionData: () => undefined,
  getExtensionManager: () => extensionManager,
  getSessionId: () => 'owned-voice-session',
  getContextFilePaths: () => [],
  getAccessibility: () => ({}),
  getTargetDir: () => '/owned-voice-workspace',
  getModel: () => 'owned-chat-model',
  getFastModel: mocks.fastModel,
  onModelChange: () => () => {},
  setSubscriptionPlan: () => {},
} as unknown as Config;
const getSessionStats = () => ({}) as SessionStatsState;

// 【補足】音声入力の設定を作るヘルパー。mode は 'tap'（Space で開始/停止を切り替え、停止後に自動送信）
// または 'hold'（Space を押している間だけ録音し、離すと入力欄に挿入するだけで送信しない）。
function voiceSettings(enabled = true, mode: 'tap' | 'hold' = 'tap') {
  return {
    merged: {
      voiceModel: 'qwen3-asr-flash',
      general: { voice: { enabled, mode, refineTranscript: false } },
    },
  } as unknown as LoadedSettings;
}

// 【補足】本物のアプリシェル OpenTuiApp を描画するヘルパー。送信（onSubmitPrompt）と
// トランスクリプトへのイベント通知（onTranscriptEvent）をモック関数で受け取り、
// updateSettings() で設定だけ差し替えた再描画もできる。
function renderVoiceApp(
  enabled = true,
  overrides: Partial<Parameters<typeof OpenTuiApp>[0]> = {},
) {
  const submit = vi.fn<(text: unknown) => boolean>(() => true);
  const transcript =
    vi.fn<NonNullable<Parameters<typeof OpenTuiApp>[0]['onTranscriptEvent']>>();
  const props = {
    config,
    settings: voiceSettings(enabled),
    logger: null,
    commands: [],
    getSessionStats,
    onSubmitPrompt: submit,
    onTranscriptEvent: transcript,
    ...overrides,
  };
  const view = render(<OpenTuiApp {...props} />);
  return {
    ...view,
    submit,
    transcript,
    updateSettings: (settings: LoadedSettings) =>
      view.rerender(<OpenTuiApp {...props} settings={settings} />),
  };
}

// 【補足】キーイベントを組み立て、登録済みの全キーハンドラーに act() 内で配る。
// act() は React の状態更新を確定させてから検証に進むためのラッパー。
async function pressKey(overrides: Partial<KeyEvent>) {
  const key = {
    name: '',
    sequence: '',
    ctrl: false,
    meta: false,
    shift: false,
    eventType: 'press',
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...overrides,
  } as unknown as KeyEvent;
  await act(async () => {
    for (const handler of [...mocks.handlers]) handler(key);
  });
  return key;
}

async function space() {
  await pressKey({ name: 'space', sequence: ' ' });
}

async function typeText(text: string) {
  for (const char of text) await pressKey({ name: char, sequence: char });
}

// 【補足】`/theme` を入力して Enter → テーマダイアログを開く（入力欄はアンマウントされる）。
// closeThemeDialog() で閉じると入力欄が新しいバッファで再マウントされる。
async function openThemeDialog() {
  await typeText('/theme');
  await pressKey({ name: 'return', sequence: '\r' });
  await waitFor(() =>
    expect(screen.getByText('owned-theme-dialog')).toBeTruthy(),
  );
}

async function closeThemeDialog() {
  await act(async () => mocks.state.closeDialog!());
  expect(screen.queryByText('owned-theme-dialog')).toBeNull();
}

// 【補足】外から resolve できる Promise を作るヘルパー。文字起こしなどの非同期処理を
// 「保留中」のまま止めておき、任意のタイミングで完了させるために使う。
// `let resolve!:` の `!` は「代入前に使わない」とコンパイラに伝える明確な代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// 【補足】各テスト前にモックを初期状態に戻す。既定では録音・停止・文字起こしは成功し
// （文字起こし結果は 'VOICE_甲🙂_OWNED'）、整形・ストリーミング・ネットワーク判定は呼ばれたら例外にする。
// 例外にしておくことで、テストが想定していない経路を通った場合にすぐ気付ける。
beforeEach(() => {
  mocks.handlers.clear();
  mocks.state.buffer = null;
  mocks.state.closeDialog = null;
  mocks.state.dimensions = { width: 80, height: 24 };
  mocks.start.mockReset().mockResolvedValue(undefined);
  mocks.stop.mockReset().mockResolvedValue({
    data: new Uint8Array([1, 2, 3]),
    mimeType: 'audio/wav',
  });
  mocks.warmup.mockReset().mockResolvedValue(undefined);
  mocks.microphoneStatus.mockReset().mockResolvedValue('granted');
  mocks.transcribe.mockReset().mockResolvedValue('VOICE_甲🙂_OWNED');
  mocks.fastModel.mockReset().mockReturnValue(null);
  mocks.refine.mockReset().mockImplementation(() => {
    throw new Error('Unexpected refinement');
  });
  mocks.audioLevel.mockReset().mockReturnValue(0);
  mocks.drain.mockReset().mockReturnValue(new Uint8Array());
  mocks.stream.mockReset().mockImplementation(() => {
    throw new Error('Unexpected realtime transport');
  });
  mocks.streamConfig.mockReset().mockImplementation(() => {
    throw new Error('Unexpected streaming config');
  });
  mocks.networkAllowed.mockReset().mockImplementation(() => {
    throw new Error('Unexpected network policy');
  });
  mocks.clipboardHasImage.mockReset().mockResolvedValue(false);
  mocks.saveClipboardImage.mockReset().mockResolvedValue(null);
});

describe('OpenTUI voice input through the real shell and composer', () => {
  // 【補足】録音中の入力欄の枠線（ボーダー）が、極端に狭い端末幅（1/5/6 桁）でも
  // はみ出さずちょうど端末幅に収まること。幅 6 以上では中央に「…」が入る。
  it.each([
    { width: 1, expected: '─' },
    { width: 5, expected: '─────' },
    { width: 6, expected: '─ … ──' },
  ])(
    'keeps the active voice border within $width columns',
    async ({ width, expected }) => {
      mocks.state.dimensions = { width, height: 24 };
      const submit = vi.fn(() => true);
      const { container } = render(
        <OpenTuiInputPrompt
          config={config}
          userMessages={[]}
          onSubmit={submit}
          voice={{ settings: voiceSettings() }}
        />,
      );
      await space();
      await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
      const root = container.firstElementChild;
      const borders = Array.from(root?.children ?? []).filter(
        (node) => node.tagName === 'SPAN',
      );
      expect(borders).toHaveLength(1);
      expect(borders[0]?.textContent).toBe(expected);
      expect(getCachedStringWidth(borders[0]?.textContent ?? '')).toBe(width);
      expect(mocks.state.buffer?.text).toBe('');
      expect(mocks.stop).not.toHaveBeenCalled();
      expect(mocks.transcribe).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
    },
  );

  // 【補足】入力欄にフォーカスがないときは Space で録音を始めず、フォーカスを得てから始めること。
  it('respects actual composer focus before starting the shared voice hook', async () => {
    const props = {
      config,
      userMessages: [],
      onSubmit: vi.fn(() => true),
      voice: { settings: voiceSettings() },
    };
    const view = render(<OpenTuiInputPrompt {...props} focus={false} />);
    await space();
    expect(mocks.state.buffer?.text).toBe('');
    expect(mocks.start).not.toHaveBeenCalled();
    view.rerender(<OpenTuiInputPrompt {...props} focus />);
    await space();
    await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Voice: recording', { exact: false })).toBeTruthy();
    expect(props.onSubmit).not.toHaveBeenCalled();
  });

  // 【補足】Vim モードでは Space は Vim のもの。NORMAL モードでは Vim のコマンドとして消費され、
  // INSERT モードでは空白として入力される。どちらでも録音は始まらない。
  it('keeps Space owned by real Vim NORMAL and INSERT input before voice', async () => {
    const settings = {
      merged: { general: { vimMode: true } },
      setValue: vi.fn(),
    } as unknown as LoadedSettings;
    const voice = { settings: voiceSettings() };
    const submit = vi.fn(() => true);
    const userMessages: string[] = [];
    function VimOwner() {
      const liveBuffer = useRef<VimBuffer | null>(null);
      const composer = useRef<OpenTuiComposerHandle | null>(null);
      const buffer = useMemo(
        () => createVimBuffer(() => liveBuffer.current!),
        [],
      );
      const { handleInput, vimModeEnabled } = useVim(buffer, (text) => {
        void composer.current?.submitDraft?.(text);
      });
      const { vimMode } = useVimModeState();
      return (
        <>
          <span>{`actual-mode:${vimMode}`}</span>
          <OpenTuiInputPrompt
            config={config}
            userMessages={userMessages}
            onSubmit={submit}
            voice={voice}
            composerHandle={composer}
            vim={{ buffer: liveBuffer, handleInput, enabled: vimModeEnabled }}
          />
        </>
      );
    }
    render(
      <VimModeProvider settings={settings}>
        <VimOwner />
      </VimModeProvider>,
    );
    expect(screen.getByText('actual-mode:NORMAL')).toBeTruthy();
    await space();
    expect(mocks.state.buffer?.text).toBe('');
    expect(mocks.start).not.toHaveBeenCalled();
    await typeText('i');
    expect(screen.getByText('actual-mode:INSERT')).toBeTruthy();
    await space();
    expect(mocks.state.buffer?.text).toBe(' ');
    expect(mocks.start).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  // 【補足】Ctrl+R の履歴検索中は Space は検索クエリへの入力になり録音しない。
  // Esc で検索を抜けて入力欄が空に戻れば、Space で録音が始まる。
  it('enters actual CtrlR search and edits the search query instead of recording', async () => {
    const submit = vi.fn(() => true);
    render(
      <OpenTuiInputPrompt
        config={config}
        userMessages={['HISTORY_OWNED']}
        onSubmit={submit}
        voice={{ settings: voiceSettings() }}
      />,
    );
    await pressKey({ name: 'r', sequence: '\x12', ctrl: true });
    await waitFor(() => expect(screen.getByText('(r:)')).toBeTruthy());
    expect(screen.getByText('HISTORY_OWNED')).toBeTruthy();
    await space();
    expect(mocks.state.buffer?.text).toBe(' ');
    expect(screen.getByText('(r:)')).toBeTruthy();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    await pressKey({ name: 'escape', sequence: '\x1b' });
    expect(mocks.state.buffer?.text).toBe('');
    await space();
    await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
  });

  // 【補足】Ctrl+V でクリップボード画像を添付し、↑ で添付を選択した状態では、
  // Space は入力欄（添付の操作側）のものとして扱われ録音しないこと。
  it('selects an actual clipboard attachment and leaves Space with its composer owner', async () => {
    mocks.clipboardHasImage.mockResolvedValue(true);
    mocks.saveClipboardImage.mockResolvedValue(
      '/owned-clipboard/VOICE_IMAGE.png',
    );
    const { submit } = renderVoiceApp();
    await pressKey({ name: 'v', sequence: '\x16', ctrl: true });
    await waitFor(() =>
      expect(screen.getByText('📎 VOICE_IMAGE.png')).toBeTruthy(),
    );
    expect(mocks.state.buffer?.text).toBe('');
    await pressKey({ name: 'up', sequence: '\x1b[A' });
    expect(screen.getByText('> VOICE_IMAGE.png')).toBeTruthy();
    await space();
    expect(mocks.state.buffer?.text).toBe(' ');
    expect(screen.getByText('📎 VOICE_IMAGE.png')).toBeTruthy();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  // 【補足】refineTranscript=true の場合の順序: 文字起こし完了を待つ → 高速モデル（fast model）で
  // 整形（refine）→ 整形結果だけをちょうど 1 回送信する。途中の生テキストは入力欄にも送信にも出ない。
  it('waits for real hook transcription then configured refinement before one exact submission', async () => {
    const transcription = deferred<string>();
    const refinement = deferred<string>();
    mocks.fastModel.mockReturnValue('owned-fast-model');
    mocks.transcribe.mockReturnValue(transcription.promise);
    mocks.refine.mockReturnValue(refinement.promise);
    const settings = {
      merged: {
        voiceModel: 'qwen3-asr-flash',
        general: {
          voice: { enabled: true, mode: 'tap', refineTranscript: true },
        },
      },
    } as unknown as LoadedSettings;
    const { submit } = renderVoiceApp(true, { settings });
    await space();
    await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
    await space();
    expect(
      screen.getByText('Voice: transcribing', { exact: false }),
    ).toBeTruthy();
    expect(mocks.refine).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    await act(async () => transcription.resolve('RAW_甲🙂'));
    await waitFor(() =>
      expect(
        screen.getByText('Voice: refining', { exact: false }),
      ).toBeTruthy(),
    );
    expect(mocks.refine).toHaveBeenCalledWith(
      config,
      'RAW_甲🙂',
      expect.any(AbortSignal),
    );
    expect(mocks.state.buffer?.text).toBe('');
    expect(submit).not.toHaveBeenCalled();
    await act(async () => refinement.resolve('REFINED_甲🙂'));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]?.[0]).toBe('REFINED_甲🙂');
    expect(mocks.stop).toHaveBeenCalledTimes(1);
    expect(mocks.transcribe).toHaveBeenCalledTimes(1);
    expect(mocks.state.buffer?.text).toBe('');
  });

  // 【補足】録音中は録音器の音量（audioLevel）を定期的に取得してレベルメーターを描くが、
  // 入力欄の内容は変えないこと。
  it('polls the actual recorder meter and projects its level without changing the prompt', async () => {
    const { submit } = renderVoiceApp();
    await space();
    await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
    expect(screen.getByText('░░░░░░░░░░░░░░░░')).toBeTruthy();
    mocks.audioLevel.mockReturnValue(1 / 24);
    await waitFor(() =>
      expect(screen.getByText('████████░░░░░░░░')).toBeTruthy(),
    );
    expect(mocks.audioLevel).toHaveBeenCalled();
    expect(mocks.state.buffer?.text).toBe('');
    expect(mocks.stop).not.toHaveBeenCalled();
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  // 【補足】リアルタイム（ストリーミング）音声認識の経路:
  //   1. 設定解決とネットワーク許可チェックを経て Qwen ASR リアルタイムセッションを開く。
  //   2. 途中結果（interim）は画面に表示するだけ。制御文字 \x1b はエスケープ表示され端末に生で出ない。
  //   3. 録音データ（drain() の結果）は pushAudio() でセッションへ送られる。
  //   4. Space で停止すると finish() の最終結果だけが送信され、バッチ文字起こしは呼ばれない。
  it('connects the real streaming hook to interim rendering and final-only submission', async () => {
    let callbacks: VoiceStreamCallbacks | undefined;
    const session = {
      pushAudio: vi.fn(),
      finish: vi.fn().mockResolvedValue('STREAM_FINAL_甲🙂'),
      abort: vi.fn(),
    };
    const streamConfig = {
      transport: 'qwen-asr-realtime',
      baseUrl: 'https://owned.invalid',
      model: 'qwen3-asr-flash-realtime',
    };
    mocks.streamConfig.mockReturnValue(streamConfig);
    mocks.networkAllowed.mockResolvedValue(undefined);
    mocks.stream.mockImplementation(
      async (_config, supplied: VoiceStreamCallbacks) => {
        callbacks = supplied;
        return session;
      },
    );
    mocks.drain.mockReturnValueOnce(new Uint8Array([7, 8]));
    const settings = {
      merged: {
        voiceModel: 'qwen3-asr-flash-realtime',
        general: {
          voice: { enabled: true, mode: 'tap', refineTranscript: false },
        },
      },
    } as unknown as LoadedSettings;
    const { submit } = renderVoiceApp(true, { settings });
    await space();
    await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
    expect(mocks.streamConfig).toHaveBeenCalledWith({
      config,
      settings,
      voiceModel: 'qwen3-asr-flash-realtime',
    });
    expect(mocks.networkAllowed).toHaveBeenCalledWith(streamConfig);
    expect(callbacks?.onInterim).toBeTypeOf('function');
    await act(async () => callbacks!.onInterim!('INTERIM_甲🙂\x1b[31m'));
    expect(screen.getByText('INTERIM_甲🙂\\u001b[31m')).toBeTruthy();
    expect(document.body.textContent).not.toContain('\x1b');
    expect(mocks.state.buffer?.text).toBe('');
    expect(submit).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(session.pushAudio).toHaveBeenCalledWith(new Uint8Array([7, 8])),
    );
    await space();
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]?.[0]).toBe('STREAM_FINAL_甲🙂');
    expect(session.finish).toHaveBeenCalledTimes(1);
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(mocks.state.buffer?.text).toBe('');
  });

  // 【補足】基本経路（tap モード）: 空の入力欄で Space → 無音検出付きで録音開始、
  // もう一度 Space → 停止して音声データを文字起こしし、結果をそのまま送信する。
  it('starts tap recording on empty-prompt Space, then submits the exact transcription', async () => {
    const { submit } = renderVoiceApp();
    expect(mocks.state.buffer?.text).toBe('');
    expect(mocks.handlers.size).toBeGreaterThanOrEqual(2);
    await space();
    await waitFor(() =>
      expect(
        mocks.start,
        `Space must record rather than enter the composer: ${JSON.stringify(mocks.state.buffer?.text)}`,
      ).toHaveBeenCalledTimes(1),
    );
    expect(mocks.start).toHaveBeenCalledWith({
      silenceDetection: true,
      onAutoStop: expect.any(Function),
    });
    expect(mocks.state.buffer?.text).toBe('');
    expect(submit).not.toHaveBeenCalled();
    expect(screen.getByText('Voice: recording', { exact: false })).toBeTruthy();
    await space();
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(mocks.stop).toHaveBeenCalledTimes(1);
    expect(mocks.transcribe).toHaveBeenCalledWith(
      { data: new Uint8Array([1, 2, 3]), mimeType: 'audio/wav' },
      { config, settings: expect.anything(), voiceModel: 'qwen3-asr-flash' },
    );
    expect(submit.mock.calls[0]?.[0]).toBe('VOICE_甲🙂_OWNED');
    expect(mocks.state.buffer?.text).toBe('');
  });

  // 【補足】音声入力が無効なら Space は普通の空白。
  it('keeps ordinary Space when voice is disabled', async () => {
    const { submit } = renderVoiceApp(false);
    await space();
    expect(mocks.state.buffer?.text).toBe(' ');
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  // 【補足】入力欄に既に文字がある場合も Space は普通の空白（録音は空の入力欄でだけ始まる）。
  it('keeps ordinary Space after existing prompt text', async () => {
    const { submit } = renderVoiceApp();
    await act(async () => {
      mocks.state.buffer!.setText('hello');
    });
    await space();
    expect(mocks.state.buffer?.text).toBe('hello ');
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  // 【補足】録音中に Shift/Ctrl/Meta+Enter を押すと下書きに改行が入るだけで、
  // 録音の停止や送信は起こらないこと。
  it.each([
    { modifier: 'Shift', key: { shift: true } },
    { modifier: 'Ctrl', key: { ctrl: true } },
    { modifier: 'Meta', key: { meta: true } },
  ])(
    'keeps $modifier+Return in the logical draft while recording',
    async ({ key }) => {
      const { submit } = renderVoiceApp();
      await space();
      await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
      for (const char of 'VOICE_DRAFT') {
        await pressKey({ name: char, sequence: char });
      }
      expect(mocks.state.buffer?.text).toBe('VOICE_DRAFT');
      const newline = await pressKey({
        name: 'return',
        sequence: '\r',
        ...key,
      });
      expect(mocks.state.buffer?.text).toBe('VOICE_DRAFT\n');
      expect(mocks.state.buffer?.cursor).toEqual([1, 0]);
      expect(newline.preventDefault).toHaveBeenCalled();
      expect(mocks.start).toHaveBeenCalledTimes(1);
      expect(mocks.stop).not.toHaveBeenCalled();
      expect(mocks.transcribe).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      expect(
        screen.getByText('Voice: recording', { exact: false }),
      ).toBeTruthy();
    },
  );

  // 【補足】文字起こし中に Esc / Ctrl+C でキャンセルした後、遅れて届いた文字起こし結果は
  // 捨てられ（入力欄にも送信にも出ない）、次の Space で再び録音できること。
  it.each([
    { key: 'Escape', event: { name: 'escape', sequence: '\x1b' } },
    { key: 'Ctrl+C', event: { name: 'c', sequence: '\x03', ctrl: true } },
  ])(
    'drops a late transcript after $key cancels the actual composer',
    async ({ event }) => {
      const pending = deferred<string>();
      mocks.transcribe.mockImplementation(() => pending.promise);
      const { submit } = renderVoiceApp();
      await space();
      await space();
      await waitFor(() =>
        expect(
          screen.getByText('Voice: transcribing', { exact: false }),
        ).toBeTruthy(),
      );
      const cancel = await pressKey(event);
      await waitFor(() =>
        expect(
          screen.queryByText('Voice: transcribing', { exact: false }),
        ).toBeNull(),
      );
      expect(cancel.preventDefault).toHaveBeenCalled();
      await act(async () => {
        pending.resolve('LATE_CANCELLED_TRANSCRIPT');
        await pending.promise;
      });
      expect(mocks.state.buffer?.text).toBe('');
      expect(submit).not.toHaveBeenCalled();
      await space();
      await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(2));
      expect(
        screen.getByText('Voice: recording', { exact: false }),
      ).toBeTruthy();
    },
  );

  // 【補足】文字起こし中に設定で音声入力が無効化されたら処理をキャンセルし、遅れた結果は捨てる。
  // 以後の Space は普通の空白になる。
  it('cancels pending transcription when loaded voice settings are disabled', async () => {
    const pending = deferred<string>();
    mocks.transcribe.mockImplementation(() => pending.promise);
    const { submit, updateSettings } = renderVoiceApp();
    await space();
    await space();
    await waitFor(() =>
      expect(
        screen.getByText('Voice: transcribing', { exact: false }),
      ).toBeTruthy(),
    );
    expect(mocks.stop).toHaveBeenCalledTimes(1);
    updateSettings(voiceSettings(false));
    await waitFor(() =>
      expect(
        screen.queryByText('Voice: transcribing', { exact: false }),
      ).toBeNull(),
    );
    await act(async () => {
      pending.resolve('LATE_DISABLED_TRANSCRIPT');
      await pending.promise;
    });
    expect(mocks.state.buffer?.text).toBe('');
    expect(submit).not.toHaveBeenCalled();
    await space();
    expect(mocks.state.buffer?.text).toBe(' ');
    expect(mocks.start).toHaveBeenCalledTimes(1);
    expect(mocks.stop).toHaveBeenCalledTimes(2);
  });

  // 【補足】録音中に入力欄がアンマウントされたらマイクを止める（文字起こしはしない）。
  // これがないとマイクが開きっぱなしになる。
  it('stops capture when the actual composer unmounts without transcribing', async () => {
    const { unmount, submit } = renderVoiceApp();
    await space();
    await waitFor(() => expect(mocks.start).toHaveBeenCalledTimes(1));
    unmount();
    await waitFor(() => expect(mocks.stop).toHaveBeenCalledTimes(1));
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  // 【補足】文字起こし中にダイアログを開閉して入力欄が再マウントされた場合、
  // 古い入力欄向けの結果が新しい入力欄の下書き（FRESH_DRAFT）を上書きしないこと。
  it('does not write an old transcript into the composer remounted after a dialog', async () => {
    const pending = deferred<string>();
    mocks.transcribe.mockImplementation(() => pending.promise);
    const { submit } = renderVoiceApp();
    await space();
    await space();
    await waitFor(() =>
      expect(
        screen.getByText('Voice: transcribing', { exact: false }),
      ).toBeTruthy(),
    );
    expect(mocks.stop).toHaveBeenCalledTimes(1);
    const oldBuffer = mocks.state.buffer;
    await openThemeDialog();
    await closeThemeDialog();
    expect(mocks.state.buffer).not.toBe(oldBuffer);
    await typeText('FRESH_DRAFT');
    await act(async () => {
      pending.resolve('LATE_OLD_COMPOSER_TRANSCRIPT');
      await pending.promise;
    });
    expect(mocks.state.buffer?.text).toBe('FRESH_DRAFT');
    expect(submit).not.toHaveBeenCalled();
    expect(mocks.stop).toHaveBeenCalledTimes(2);
  });

  // 【補足】hold モード: 無音検出なしで録音し、キーが離されたと判断されたら（偽タイマーで 800ms 進める）
  // 文字起こし結果を入力欄に挿入するだけで送信はしない。
  // 端末はキーを離したイベント（key-up）を送らないため、../hooks/use-voice-input.ts は
  // キーリピートが途切れた時間で「離した」と推定する（初回押下後は HOLD_FIRST_PRESS_RELEASE_MS = 800ms）。
  it('uses loaded hold mode to insert released dictation without submitting', async () => {
    vi.useFakeTimers();
    try {
      const { submit } = renderVoiceApp(true, {
        settings: voiceSettings(true, 'hold'),
      });
      await space();
      expect(mocks.start).toHaveBeenCalledWith({
        silenceDetection: false,
        onAutoStop: expect.any(Function),
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(800);
      });
      expect(mocks.state.buffer?.text).toBe('VOICE_甲🙂_OWNED');
      expect(mocks.stop).toHaveBeenCalledTimes(1);
      expect(mocks.transcribe).toHaveBeenCalledTimes(1);
      expect(submit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】マイク権限の案内（'prompt' 状態）や拒否エラー（'denied'）は、入力欄が再マウントされても
  // セッション全体で 1 回だけトランスクリプトに出すこと（何度も同じ通知が並ばないように）。
  it('keeps permission notices session-owned across composer remounts', async () => {
    mocks.microphoneStatus.mockResolvedValue('prompt');
    const { transcript } = renderVoiceApp();
    expect(mocks.microphoneStatus).not.toHaveBeenCalled();
    expect(transcript).not.toHaveBeenCalled();
    await space();
    await waitFor(() =>
      expect(transcript).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'info',
          text: expect.stringContaining('needs microphone access'),
        }),
      ),
    );
    await pressKey({ name: 'escape', sequence: '\x1b' });
    await openThemeDialog();
    await closeThemeDialog();
    await space();
    await waitFor(() =>
      expect(mocks.microphoneStatus).toHaveBeenCalledTimes(2),
    );
    expect(
      transcript.mock.calls.filter(([event]) =>
        JSON.stringify(event).includes('needs microphone access'),
      ),
    ).toHaveLength(1);
    await pressKey({ name: 'escape', sequence: '\x1b' });
    mocks.microphoneStatus.mockResolvedValue('denied');
    await space();
    await waitFor(() =>
      expect(transcript).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          text: expect.stringContaining('Microphone access is denied'),
        }),
      ),
    );
    expect(
      transcript.mock.calls.filter(([event]) =>
        JSON.stringify(event).includes('Microphone access is denied'),
      ),
    ).toHaveLength(1);
  });

  // 【補足】'!' でシェルモードに入った後の Space はシェルコマンド入力の空白で、録音しない。
  it('leaves Space with shell input instead of starting voice capture', async () => {
    const { submit } = renderVoiceApp();
    await typeText('!');
    expect(screen.getByText('!')).toBeTruthy();
    await space();
    expect(mocks.state.buffer?.text).toBe(' ');
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });
});
