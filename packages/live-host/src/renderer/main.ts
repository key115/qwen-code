// 【補足】このファイルの役割: メインオーバーレイウィンドウ（renderer/index.html）のレンダラー側エントリーポイント。
// preload（src/preload/index.ts）が公開した window.qwenLiveHost を使って LiveView（src/renderer/live-view.ts）を生成し、
// メインプロセスからの状態（HostPublicState）とマイク入力レベルを購読して画面に反映する。
import type { LiveHostApi } from '../shared/host-api.ts';
import { LiveView } from './live-view.ts';

// 【補足】`declare global` で Window 型に qwenLiveHost プロパティを追加宣言する（型だけの宣言で実行時コードは無い）。
// 実体は preload の contextBridge.exposeInMainWorld('qwenLiveHost', ...) が注入する。
declare global {
  interface Window {
    qwenLiveHost: LiveHostApi;
  }
}

const app = document.querySelector<HTMLElement>('#app');
if (!app) throw new Error('Missing Live Host root');
const view = new LiveView(app, window.qwenLiveHost);
// 【補足】初期状態の取得（getState）と状態 push（onState）は競合しうる。先に push が届いていれば
// getState の（より古いかもしれない）結果で上書きしないよう receivedState で判定する。
let receivedState = false;
const unsubscribe = window.qwenLiveHost.onState((state) => {
  receivedState = true;
  view.update(state);
});
const unsubscribeLevel = window.qwenLiveHost.onInputLevel((level) =>
  view.setInputLevel(level),
);
void window.qwenLiveHost.getState().then((state) => {
  if (!receivedState) view.update(state);
});
window.addEventListener('beforeunload', () => {
  unsubscribe();
  unsubscribeLevel();
  view.dispose();
});
