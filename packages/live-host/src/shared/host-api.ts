// 【補足】このファイルの役割: Live オーバーレイ窓のレンダラー（画面側 JS）から使える API と、
// レンダラーに配信される状態（state）の型を定義する。実行コードは無く、型だけのファイル。
// Electron ではレンダラーは Node API に直接触れられないため、プリロード
// （src/preload/index.ts）が contextBridge.exposeInMainWorld('qwenLiveHost', api) で
// この LiveHostApi を window.qwenLiveHost として公開し、各メソッドは ipcRenderer 経由で
// メインプロセス（src/main/index.ts の ipcMain.handle('live:...')）に転送される。
// レンダラー側は src/renderer/main.ts / live-view.ts / settings-panel.ts などが利用する。
// `import type` は型だけを取り込む ESM 構文で、コンパイル後の JS には残らない。
import type {
  HostPermissions,
  HostSelfChecks,
  LiveStatus,
  MemoryAction,
  MemoryState,
  VisualInput,
  VisualMode,
  VisualSource,
} from './protocol.ts';
import type { OverlayLayout } from './overlay-geometry.ts';
import type { LiveLanguage } from '@qwen-code/qwen-live/i18n';
import type { SubagentsSnapshot } from '@qwen-code/qwen-live/subagents';
import type { LiveTheme, ResolvedTheme } from './theme.ts';

// 【補足】レンダラーに公開する macOS 権限状態（マイク・アクセシビリティ・画面収録・カメラ）。
// 現状は protocol.ts の HostPermissions そのままの別名（type alias）。
export type HostPublicPermissions = HostPermissions;

// 【補足】音声入力デバイス（マイク）の一覧要素。設定パネルのデバイス選択に使う。

export type AudioInputDevice = {
  deviceId: string;
  label: string;
  selected: boolean;
};

// 【補足】画面共有（visual source = screen）で選べるディスプレイ情報。primary は主ディスプレイか。
export type ScreenDisplay = {
  id: string;
  name: string;
  width: number;
  height: number;
  primary: boolean;
};

// 【補足】要求したオーバーレイ窓座標と OS（macOS）が実際に置いた座標の差。レンダラーはこの分だけ
// 描画をずらして見た目の位置を保つ（main/index.ts の overlayOffset、renderer/live-view.ts の applyOverlayOffset）。
export type OverlayOffset = { x: number; y: number };

// 【補足】メインプロセスからレンダラーへ 'live:state' IPC で送られる画面状態のスナップショット。
// 主なフィールド:
//   - connection: デーモン（Qwen Code 側 Live サーバー）との接続状態。'incompatible' はプロトコル版不一致。
//   - quitState: 終了処理中（pending）/ 失敗（failed）。
//   - visualInput / screenDisplays: カメラ・画面共有の設定と選択肢。
//   - memory: Live 用メモリ機能の状態。subagentsV1: サブエージェント一覧の要約。
//   - live: 通話状態（protocol.ts の LiveStatus）。permissions / selfChecks: 準備状況。
// `?:` はオプショナル（undefined 可）なプロパティ。値が無いときはまだ取得していないことを表す。

export type HostPublicState = {
  theme?: LiveTheme;
  resolvedTheme?: ResolvedTheme;
  language?: LiveLanguage;
  connection:
    | 'disconnected'
    | 'connecting'
    | 'ready'
    | 'incompatible'
    | 'error';
  connectionError?: string;
  canOpenConfig?: boolean;
  quitState?: 'pending' | 'failed';
  overlayOffset?: OverlayOffset;
  visualInput?: VisualInput;
  screenDisplays?: ScreenDisplay[];
  canSelectScreenDisplay?: boolean;
  screenDisplaysError?: string;
  visualSettingsError?: string;
  memory?: MemoryState;
  subagentsV1?: SubagentsSnapshot;
  live: LiveStatus;
  permissions: HostPublicPermissions;
  selfChecks: HostSelfChecks;
  visualReady: boolean;
  visualError?: string;
};

// 【補足】window.qwenLiveHost として公開される操作群（実装は src/preload/index.ts）。
//   - Promise<void> を返すものは ipcRenderer.invoke（要求-応答型 IPC）で、メイン側の処理完了を待てる。
//   - void を返すもの（setOverlayLayout / dragOverlay など）は ipcRenderer.send（送りっぱなし）。
//   - onXxx(listener) は購読関数で、戻り値の関数を呼ぶと購読解除（unsubscribe）される。
//   - 末尾の `?:` 付きメソッドは古いプリロードとの互換のため省略可能になっている【推測】。
// listInputDevices / setInputDevice / onInputLevel / attachCameraPreview は IPC ではなく
// プリロード内の音声・カメラエンジン（preload/audio-engine.ts, camera-engine.ts）が直接処理する。
export type LiveHostApi = {
  toggle: () => Promise<void>;
  newConversation: () => Promise<void>;
  stop: () => Promise<void>;
  openWebShellForPermission: () => Promise<void>;
  setInputMuted: (muted: boolean) => Promise<void>;
  setOutputMuted: (muted: boolean) => Promise<void>;
  setVisualSource: (source: VisualSource) => Promise<void>;
  setVisualMode: (mode: VisualMode) => Promise<void>;
  setScreenDisplay: (id: string) => Promise<void>;
  memoryAction: (action: MemoryAction) => Promise<MemoryState>;
  setLanguage: (language: LiveLanguage) => Promise<void>;
  setTheme: (theme: LiveTheme) => Promise<void>;
  setSettingsOpen: (open: boolean) => Promise<void>;
  openConfig: () => Promise<void>;
  setOverlayLayout: (layout: OverlayLayout) => void;
  onSettingsDismiss: (listener: () => void) => () => void;
  onOverlayOffset: (listener: (offset: OverlayOffset) => void) => () => void;
  dragOverlay: (phase: 'start' | 'move' | 'end', x: number, y: number) => void;
  quit: () => Promise<void>;
  attachCameraPreview: () => void;
  requestPermission: (permission: keyof HostPublicPermissions) => Promise<void>;
  listInputDevices: () => Promise<AudioInputDevice[]>;
  setInputDevice: (deviceId?: string) => Promise<void>;
  onInputLevel: (listener: (level: number) => void) => () => void;
  getState: () => Promise<HostPublicState>;
  onState: (listener: (state: HostPublicState) => void) => () => void;
  setSubagentsHover?: (hovered: boolean) => void;
  setSubagentsKeyboardHeld?: (held: boolean) => void;
};
