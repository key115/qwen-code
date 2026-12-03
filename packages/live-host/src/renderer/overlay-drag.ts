// 【補足】このファイルの役割: オーバーレイ UI の要素（オーブやパネルのヘッダー）をドラッグでウィンドウごと
// 移動できるようにする。ウィンドウ移動はレンダラーからはできないため、画面座標（screenX/Y）を
// api.dragOverlay('start'|'move'|'end', x, y) → IPC 'live:drag-overlay' でメイン（src/main/index.ts）に送り、
// メインがウィンドウ位置を更新する。src/renderer/live-view.ts と settings-panel.ts から呼ばれる。
import type { LiveHostApi } from '../shared/host-api.ts';

// 【補足】処理の流れ（Pointer Events を使用）:
// 1. pointerdown（左ボタンのみ）: ボタン・入力欄など操作要素上なら無視。それ以外は開始位置を記録しポインターをキャプチャ
// 2. pointermove: 5px 以上動いたら初めてドラッグ開始とみなし 'start' を送り、以後 'move' を送る（クリックとの区別）
// 3. pointerup / pointercancel / lostpointercapture: ドラッグ中なら 'end' を送る（cancel 系は最後の位置を使う）
// 4. click（キャプチャフェーズ）: ドラッグ直後のクリックを打ち消し、オーブのクリック動作が誤発火しないようにする
// data-live-drag 属性は preload の pointer-interactivity 判定でクリック透過を解除する目印にもなる。
// 引数型 Pick<LiveHostApi, 'dragOverlay'> は API のうち dragOverlay だけを要求する（テストでモックしやすい）。
export function makeOverlayDraggable(
  element: HTMLElement,
  api: Pick<LiveHostApi, 'dragOverlay'>,
): void {
  element.dataset.liveDrag = '';
  let start: { x: number; y: number; id: number } | undefined;
  let last = { x: 0, y: 0 };
  let dragging = false;
  element.addEventListener('pointerdown', (event) => {
    const target =
      event.target instanceof element.ownerDocument.defaultView!.Element
        ? event.target.closest(
            'button, input, select, textarea, a, [contenteditable]',
          )
        : null;
    if (event.button !== 0) return;
    if (target && target !== element) {
      dragging = false;
      return;
    }
    start = { x: event.screenX, y: event.screenY, id: event.pointerId };
    last = { x: event.screenX, y: event.screenY };
    dragging = false;
    element.setPointerCapture?.(event.pointerId);
  });
  element.addEventListener('pointermove', (event) => {
    if (!start || event.pointerId !== start.id) return;
    last = { x: event.screenX, y: event.screenY };
    if (
      !dragging &&
      Math.hypot(event.screenX - start.x, event.screenY - start.y) < 5
    )
      return;
    if (!dragging) {
      dragging = true;
      api.dragOverlay('start', start.x, start.y);
    }
    api.dragOverlay('move', event.screenX, event.screenY);
  });
  const end = (event: PointerEvent) => {
    if (!start || event.pointerId !== start.id) return;
    start = undefined;
    if (dragging) {
      const position =
        event.type === 'pointerup'
          ? { x: event.screenX, y: event.screenY }
          : last;
      api.dragOverlay('end', position.x, position.y);
    }
    if (element.hasPointerCapture?.(event.pointerId))
      element.releasePointerCapture(event.pointerId);
  };
  element.addEventListener('pointerup', end);
  element.addEventListener('pointercancel', end);
  element.addEventListener('lostpointercapture', end);
  element.addEventListener(
    'click',
    (event) => {
      if (dragging) {
        event.preventDefault();
        event.stopImmediatePropagation();
        dragging = false;
      }
    },
    true,
  );
}
