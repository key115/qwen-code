// 【補足】このファイルの役割: Qwen Live ホストのメインオーバーレイウィンドウ用 preload スクリプト。
// src/main/index.ts の BrowserWindow 作成時に webPreferences.preload（ビルド後 preload.cjs）として読み込まれる。
// 役割は 3 つ:
// 1. contextBridge で window.qwenLiveHost（LiveHostApi、src/shared/host-api.ts）をレンダラーへ公開する。
//    レンダラー（src/renderer/main.ts / live-view.ts）は Node/Electron API に直接触れず、この API だけを使う。
// 2. HostAudioEngine / HostCameraEngine を生成し、メインからの 'live:audio:*' / 'live:camera:*' 命令を中継する。
// 3. マウス位置の要素がインタラクティブかを監視し、'live:pointer-interactivity' でメインに通知する
//    （透明オーバーレイのクリック透過の切り替えに使われる）。
// 【補足】preload はレンダラープロセス内で、ページのスクリプトとは隔離されたコンテキスト（contextIsolation）で動く。
// Java で言えば、UI 層に公開する Facade とネイティブ連携を兼ねる層。
import { contextBridge, ipcRenderer } from 'electron';
import type {
  HostPublicPermissions,
  HostPublicState,
  LiveHostApi,
  OverlayOffset,
} from '../shared/host-api.ts';
import { isLiveHostDiagnosticsEnabled } from '../shared/diagnostics.ts';
import type { MemoryState } from '../shared/protocol.ts';
import { HostAudioEngine } from './audio-engine.ts';
import { HostCameraEngine } from './camera-engine.ts';

// 【補足】inputLevelListeners: マイク入力レベル（メーター表示用）の購読者。音声エンジンから同期的に配信する。
// diagnosticsEnabled: 起動引数/環境変数で診断ログが有効なときだけ、音声・カメラの診断イベントをメインへ送る。
const inputLevelListeners = new Set<(level: number) => void>();
const diagnosticsEnabled = isLiveHostDiagnosticsEnabled(
  process.argv,
  process.env,
);
const audio = new HostAudioEngine(
  (level) => {
    for (const listener of inputLevelListeners) listener(level);
  },
  (event, details) => {
    if (diagnosticsEnabled) {
      ipcRenderer.send('live:audio:diagnostic', { event, details });
    }
  },
  (identity) => {
    ipcRenderer.send('live:audio:playback-started', identity);
  },
  (identity) => {
    ipcRenderer.send('live:audio:playback-completed', identity);
  },
);
const camera = new HostCameraEngine(
  (frame) => ipcRenderer.send('live:camera:frame', frame),
  (epoch) => ipcRenderer.send('live:camera:ready', epoch),
  (code) => ipcRenderer.send('live:camera:capture-error', { code }),
  (event, details) => {
    if (diagnosticsEnabled) {
      ipcRenderer.send('live:camera:diagnostic', { event, details });
    }
  },
);

// 【補足】ipcRenderer.invoke（メインの ipcMain.handle と対になる、応答を Promise で待つ IPC）の薄いラッパー。
// 対して ipcRenderer.send は応答を待たない一方向通知（ipcMain.on で受ける）。
const invoke = (channel: string, ...args: unknown[]): Promise<void> =>
  ipcRenderer.invoke(channel, ...args) as Promise<void>;

// 【補足】レンダラーに公開する API の実体。各メソッドは IPC チャネルへの対応付けで、実処理はメイン側
// （src/main/index.ts の ipcMain.handle/on）にある。音声デバイス一覧・選択とカメラプレビューだけは
// preload 内のエンジンで直接処理する。on* 系は購読解除関数を返す（removeListener を呼ぶクロージャ）。
const api: LiveHostApi = {
  setSubagentsHover: (hovered) =>
    ipcRenderer.send('live:subagents:orb-hover', hovered),
  setSubagentsKeyboardHeld: (held) =>
    ipcRenderer.send('live:subagents:orb-keyboard', held),
  toggle: () => invoke('live:toggle'),
  newConversation: () => invoke('live:new-conversation'),
  stop: () => invoke('live:stop'),
  openWebShellForPermission: () => invoke('live:open-web-shell-permission'),
  setInputMuted: (muted) => invoke('live:set-input-muted', muted),
  setOutputMuted: (muted) => invoke('live:set-output-muted', muted),
  setVisualSource: (source) => invoke('live:set-visual-source', source),
  setVisualMode: (mode) => invoke('live:set-visual-mode', mode),
  setScreenDisplay: (id) => invoke('live:set-screen-display', id),
  memoryAction: (action) =>
    ipcRenderer.invoke('live:memory-action', action) as Promise<MemoryState>,
  setLanguage: (language) => invoke('live:set-language', language),
  setTheme: (theme) => invoke('live:set-theme', theme),
  setSettingsOpen: (open) => invoke('live:settings-open', open),
  openConfig: () => invoke('live:open-config'),
  setOverlayLayout: (layout) => ipcRenderer.send('live:overlay-layout', layout),
  onSettingsDismiss: (listener) => {
    const handler = () => listener();
    ipcRenderer.on('live:settings-dismiss', handler);
    return () => ipcRenderer.removeListener('live:settings-dismiss', handler);
  },
  onOverlayOffset: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      offset: OverlayOffset,
    ) => listener(offset);
    ipcRenderer.on('live:overlay-offset', handler);
    return () => ipcRenderer.removeListener('live:overlay-offset', handler);
  },
  dragOverlay: (phase, x, y) =>
    ipcRenderer.send('live:drag-overlay', phase, x, y),
  quit: () => invoke('live:quit'),
  attachCameraPreview: () => camera.attachPreview(),
  requestPermission: (permission: keyof HostPublicPermissions) =>
    invoke('live:request-permission', permission),
  listInputDevices: () => audio.listInputDevices(),
  setInputDevice: (deviceId) => audio.setInputDevice(deviceId),
  onInputLevel: (listener) => {
    inputLevelListeners.add(listener);
    return () => inputLevelListeners.delete(listener);
  },
  getState: () =>
    ipcRenderer.invoke('live:get-state') as Promise<HostPublicState>,
  onState: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      state: HostPublicState,
    ) => {
      listener(state);
    };
    ipcRenderer.on('live:state', handler);
    return () => ipcRenderer.removeListener('live:state', handler);
  },
};

contextBridge.exposeInMainWorld('qwenLiveHost', api);

// 【補足】ここからはメインプロセス → preload の命令受信。src/main/index.ts の sendRendererCommand() が送る。
// エンジンの非同期処理の結果は、必要に応じて別チャネル（capture-ready / capture-error / output-error /
// snapshot-result など）でメインへ返す。エラーは DOMException なら name、それ以外は固定コードに正規化する。
ipcRenderer.on(
  'live:audio:initialize',
  (_event, microphoneAllowed: boolean) => {
    void audio.initialize(microphoneAllowed);
  },
);
ipcRenderer.on('live:audio:deactivate', () => {
  void audio.dispose();
});
ipcRenderer.on('live:audio:recheck', (_event, reason: string) => {
  void audio.recheck(reason);
});
ipcRenderer.on(
  'live:audio:set-capture',
  (_event, value: { enabled: boolean; muted: boolean; epoch?: number }) => {
    void audio
      .setCapture(value.enabled, value.muted, value.epoch)
      .then(() => {
        if (value.enabled) {
          ipcRenderer.send('live:audio:capture-ready', { epoch: value.epoch });
        }
      })
      .catch((error: unknown) => {
        ipcRenderer.send('live:audio:capture-error', {
          code:
            error instanceof DOMException
              ? error.name
              : 'audio_input_unavailable',
        });
      });
  },
);
ipcRenderer.on('live:audio:set-output-muted', (_event, muted: boolean) => {
  audio.setOutputMuted(muted);
});
ipcRenderer.on(
  'live:audio:set-output-end-marker-mode',
  (_event, enabled: boolean) => {
    audio.setOutputEndMarkerMode(enabled);
  },
);
ipcRenderer.on(
  'live:audio:play',
  (_event, payload: { audio: Uint8Array; epoch: number; outputId: number }) => {
    void audio
      .play(payload.audio, {
        epoch: payload.epoch,
        outputId: payload.outputId,
      })
      .catch(() => {
        audio.clearOutput();
        ipcRenderer.send('live:audio:output-error', {
          code: 'audio_output_unavailable',
        });
      });
  },
);
ipcRenderer.on(
  'live:audio:output-finished',
  (_event, identity: { epoch: number; outputId: number }) => {
    void audio.finishOutputAudio(identity);
  },
);
ipcRenderer.on('live:audio:clear', () => audio.clearOutput());
ipcRenderer.on(
  'live:camera:set-capture',
  (
    _event,
    value: {
      enabled: boolean;
      settings?: Parameters<HostCameraEngine['setCapture']>[1];
    },
  ) => {
    void camera
      .setCapture(value.enabled, value.settings)
      .catch((error: unknown) => {
        ipcRenderer.send('live:camera:capture-error', {
          code:
            error instanceof DOMException ? error.name : 'camera_unavailable',
        });
      });
  },
);
// 【補足】on-demand カメラ撮影要求。requestId で要求と結果を対応付け、成功時はフレーム内容を、
// 失敗時はエラーコード（Error メッセージは最大 128 文字に切り詰め）を 'live:camera:snapshot-result' で返す。
ipcRenderer.on(
  'live:camera:capture-once',
  async (
    _event,
    value: { requestId: string } & NonNullable<
      Parameters<HostCameraEngine['captureSnapshot']>[0]
    >,
  ) => {
    try {
      const frame = await camera.captureSnapshot(value);
      ipcRenderer.send('live:camera:snapshot-result', {
        requestId: value.requestId,
        success: true,
        ...frame,
      });
    } catch (error) {
      ipcRenderer.send('live:camera:snapshot-result', {
        requestId: value.requestId,
        success: false,
        error:
          error instanceof DOMException
            ? error.name
            : error instanceof Error
              ? error.message.slice(0, 128)
              : 'camera_snapshot_failed',
      });
    }
  },
);
ipcRenderer.on('live:camera:deactivate', () => camera.dispose());

// 【補足】クリック透過の制御。オーバーレイは透明な全面ウィンドウのため、普段はマウスイベントを下のアプリへ
// 透過させ、カーソルがボタン等（[data-live-interactive] / [data-live-drag]）の上にあるときだけ受け付けたい。
// そのため、マウス位置の要素を調べて状態が変わったときだけ 'live:pointer-interactivity' を送る
// （メインは setIgnoreMouseEvents を切り替える）。
// requestAnimationFrame で 1 フレームに 1 回へ間引き、DOM 変化（MutationObserver）でも再判定する。
let lastPointerInteractive: boolean | undefined;
let pointerRafPending = false;
let pointerX = 0;
let pointerY = 0;
let pointerPresent = false;
function refreshPointerInteractivity(): void {
  if (pointerRafPending) return;
  pointerRafPending = true;
  requestAnimationFrame(() => {
    pointerRafPending = false;
    const element = pointerPresent
      ? document.elementFromPoint(pointerX, pointerY)
      : null;
    const interactive = Boolean(
      element?.closest('[data-live-interactive], [data-live-drag]'),
    );
    if (interactive === lastPointerInteractive) return;
    lastPointerInteractive = interactive;
    ipcRenderer.send('live:pointer-interactivity', interactive);
  });
}
window.addEventListener('mousemove', (event) => {
  pointerX = event.clientX;
  pointerY = event.clientY;
  pointerPresent = true;
  refreshPointerInteractivity();
});
window.addEventListener('mouseleave', () => {
  pointerPresent = false;
  refreshPointerInteractivity();
});
window.addEventListener('blur', () => {
  pointerPresent = false;
  lastPointerInteractive = undefined;
  refreshPointerInteractivity();
});
// 【補足】要素の追加削除や表示状態（class/style/hidden/disabled 等）の変化で、カーソル下の要素の
// インタラクティブ性が変わりうるため監視する。
const pointerObserver = new MutationObserver(refreshPointerInteractivity);
pointerObserver.observe(document, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: [
    'class',
    'style',
    'hidden',
    'disabled',
    'inert',
    'data-live-interactive',
    'data-live-drag',
  ],
});
// 【補足】ページのアンロード（リロード・ウィンドウ破棄）時にカメラとマイクを確実に解放する。
window.addEventListener('beforeunload', () => {
  pointerObserver.disconnect();
  camera.dispose();
  void audio.dispose();
});
