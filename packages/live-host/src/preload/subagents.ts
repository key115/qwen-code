// 【補足】このファイルの役割: サブエージェント（バックグラウンドで動く子エージェント）一覧／詳細ウィンドウ用の
// preload スクリプト。src/main/subagents-windows.ts が BrowserWindow 作成時に subagents-preload.cjs として読み込む。
// contextBridge で window.qwenLiveSubagents（SubagentsWindowApi、src/shared/subagents-api.ts）を公開し、
// レンダラー（src/renderer/subagents-main.ts / subagents-view.ts）はこの API 経由でのみメインと通信する。
// 各メソッドは 'live:subagents:*' IPC チャネルに対応し、受け側は src/main/subagents-windows.ts。
import { contextBridge, ipcRenderer } from 'electron';
import type { SubagentsControlResult } from '@qwen-code/qwen-live/subagents';
import type {
  SubagentsWindowApi,
  SubagentsWindowState,
} from '../shared/subagents-api.ts';

// 【補足】getState/back/expand/openDetail/control は invoke（応答待ち）、hover/keyboard/close は send（一方向通知）。
// onState はメインからの状態 push を購読し、購読解除関数を返す。
// control はサブエージェントへの操作（停止など）を送り、結果 SubagentsControlResult を受け取る。
const api: SubagentsWindowApi = {
  getState: () =>
    ipcRenderer.invoke(
      'live:subagents:get-state',
    ) as Promise<SubagentsWindowState>,
  onState: (listener) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      state: SubagentsWindowState,
    ) => listener(state);
    ipcRenderer.on('live:subagents:state', handler);
    return () => ipcRenderer.removeListener('live:subagents:state', handler);
  },
  setHover: (hovered) => ipcRenderer.send('live:subagents:hover', hovered),
  setKeyboardHeld: (held) => ipcRenderer.send('live:subagents:keyboard', held),
  back: () => ipcRenderer.invoke('live:subagents:back') as Promise<void>,
  expand: () => ipcRenderer.invoke('live:subagents:expand') as Promise<void>,
  close: () => ipcRenderer.send('live:subagents:close'),
  openDetail: (id) =>
    ipcRenderer.invoke('live:subagents:detail', id) as Promise<void>,
  control: (instanceId, request) =>
    ipcRenderer.invoke(
      'live:subagents:control',
      instanceId,
      request,
    ) as Promise<SubagentsControlResult>,
};
contextBridge.exposeInMainWorld('qwenLiveSubagents', api);
