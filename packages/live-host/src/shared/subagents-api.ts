// 【補足】このファイルの役割: サブエージェント一覧窓（Live オーバーレイの横に出る小窓）の
// レンダラー API と状態型を定義する（型のみ）。
// 実装は src/preload/subagents.ts が contextBridge で window.qwenLiveSubagents として公開し、
// メイン側は src/main/subagents-windows.ts が IPC（'live:subagents:*'）を処理する。
// 画面側は src/renderer/subagents-main.ts / subagents-view.ts が使う。
// サブエージェントのデータ型そのものは @qwen-code/qwen-live/subagents パッケージで定義されている。
import type { LiveLanguage } from '@qwen-code/qwen-live/i18n';
import type {
  SubagentsControlErrorCode,
  SubagentsControlRequest,
  SubagentsControlResult,
  SubagentsPage,
  SubagentsSnapshot,
} from '@qwen-code/qwen-live/subagents';
import type { LiveTheme, ResolvedTheme } from './theme.ts';

// 【補足】サブエージェント窓に 'live:subagents:state' で配信される状態。
//   - snapshot: 実行中サブエージェントの要約。page: 一覧/詳細のページデータ。
//   - controlsAvailable: 停止などの操作がデーモン側でサポートされているか。
//   - mode: 'summary'（ピーク表示）→ 'list'（展開一覧）→ 'detail'（selectedId の詳細）の 3 段階。
//   - pageError: ページ取得失敗時のエラーコード。
export type SubagentsWindowState = {
  theme?: LiveTheme;
  resolvedTheme?: ResolvedTheme;
  language: LiveLanguage;
  connected: boolean;
  snapshot?: SubagentsSnapshot;
  instanceId?: string;
  controlsAvailable?: boolean;
  page?: SubagentsPage;
  loading?: boolean;
  pageError?: SubagentsControlErrorCode;
  mode: 'summary' | 'list' | 'detail';
  selectedId?: string;
};

// 【補足】window.qwenLiveSubagents の操作群。setHover / setKeyboardHeld はホバー・キー押下中は
// 窓を閉じないための通知、back / expand / openDetail は mode の遷移、
// control はサブエージェントへの制御要求（停止など）をデーモンに転送して結果を返す。
export type SubagentsWindowApi = {
  getState: () => Promise<SubagentsWindowState>;
  onState: (listener: (state: SubagentsWindowState) => void) => () => void;
  setHover: (hovered: boolean) => void;
  setKeyboardHeld?: (held: boolean) => void;
  back: () => Promise<void>;
  expand: () => Promise<void>;
  close: () => void;
  openDetail: (id: string) => Promise<void>;
  control: (
    instanceId: string,
    request: SubagentsControlRequest,
  ) => Promise<SubagentsControlResult>;
};
