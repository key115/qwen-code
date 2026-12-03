import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// 【補足】このファイルの役割: React Testing Library を使わずに、react-dom/client の createRoot と
// act() で直接コンポーネントをマウント/再描画/破棄するための小さなテストハーネス。
// 主な利用元: client/components/LocalFilesControl.test.tsx、
// client/components/managed/use-managed-session.test.tsx などの .test.tsx。
// 典型的な使い方: mountReact(<Comp />) → 操作 → flushReact() → afterEach で cleanupReact()。

// 【補足】マウント済みの root とコンテナを記録しておき、cleanupReact() でまとめてアンマウントする。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】document.body に div を追加して React ツリーを描画し、その div を返す。
// act() で囲むことで、描画と副作用（useEffect）が戻る前に確定する。
export function mountReact(node: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  mounted.push({ root, container });
  return container;
}

// 【補足】mountReact() で返されたコンテナに、新しい props の要素で再描画する（props 変更のテスト用）。
export function rerenderReact(container: HTMLElement, node: ReactNode): void {
  const entry = mounted.find((candidate) => candidate.container === container);
  if (!entry) throw new Error('rerenderReact: container is not mounted');
  act(() => {
    entry.root.render(node);
  });
}

// 【補足】マウントした全ツリーをアンマウントし DOM から除去する。splice(0) は配列を空にしつつ中身を返す。
// テスト間で DOM や副作用が残らないよう afterEach で呼ぶ想定。
export function cleanupReact(): void {
  for (const { root, container } of mounted.splice(0)) {
    act(() => {
      root.unmount();
    });
    container.remove();
  }
}

// 【補足】保留中の Promise（マイクロタスク）を 2 段分進め、その結果起きた React の状態更新を act 内で反映させる。
// 非同期のデータ取得やイベント処理の後に画面を確定させたいときに await する。
export async function flushReact(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

// 【補足】clipboard.writeText のモック戻り値用。本物の Promise は then のコールバックをマイクロタスクで
// 遅延実行するが、この「thenable」は then() が呼ばれた瞬間に同期でコールバックを実行する。
// これにより「コピー完了」表示などを flush 無しで同期的に検証できる。
export function immediateClipboardWrite(): Promise<void> {
  return {
    then(onFulfilled?: (value: void) => unknown) {
      onFulfilled?.(undefined);
      return Promise.resolve();
    },
  } as Promise<void>;
}
