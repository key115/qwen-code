// 【補足】このファイルの役割: サブエージェントウィンドウ（renderer/subagents.html）のレンダラー側エントリーポイント。
// preload（src/preload/subagents.ts）が公開した window.qwenLiveSubagents を使って SubagentsView
// （src/renderer/subagents-view.ts）を生成し、メイン（src/main/subagents-windows.ts）からの状態を購読して描画する。
import type { SubagentsWindowApi } from '../shared/subagents-api.ts';
import { SubagentsView } from './subagents-view.ts';

// 【補足】Window 型に qwenLiveSubagents を追加する型宣言（実体は preload が注入）。
declare global {
  interface Window {
    qwenLiveSubagents: SubagentsWindowApi;
  }
}

const app = document.querySelector<HTMLElement>('#app');
if (!app) throw new Error('Missing Subagents root');
const api = window.qwenLiveSubagents;
const view = new SubagentsView(app, api);
// 【補足】receivedState: push 済みの状態を初期取得結果で上書きしないためのフラグ。
// disposed: アンロード後に Promise が解決しても破棄済みビューに触らないためのフラグ。
// 初期取得に失敗し、かつ push もまだ来ていなければ読み込み失敗表示にする。
let receivedState = false;
let disposed = false;
const unsubscribe = api.onState((state) => {
  receivedState = true;
  view.update(state);
});
void api.getState().then(
  (state) => {
    if (!disposed && !receivedState) view.update(state);
  },
  () => {
    if (!disposed && !receivedState) view.showLoadFailure();
  },
);
window.addEventListener('beforeunload', () => {
  disposed = true;
  unsubscribe();
  view.dispose();
});
