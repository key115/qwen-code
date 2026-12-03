// @vitest-environment jsdom
// 【補足】このファイルの役割: useSessionSources.ts（セッションに添付した参考資料「ソース」の一覧取得・
// 追加・削除フック）のテスト。daemon との通信部分（@qwen-code/web-shell/daemon-react-sdk）を
// vi.mock で差し替え、取得失敗・古い revision・セッション所有者の交代・機能非対応といった
// 競合／異常系で、画面に出す状態（sources / revision / error / hydrated）が正しく保たれるかを確認する。
// 上の `@vitest-environment jsdom` は、このファイルだけブラウザ相当の DOM 環境で実行する指定。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSessionSources } from './useSessionSources';
import type { SessionSource } from '@qwen-code/sdk/daemon';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// 【補足】React に「act() で囲んだテスト環境である」と知らせるフラグ。無いと act 警告が出る。
// sdk はモックの共有状態。vi.hoisted() で定義するのは、vi.mock() のファクトリがファイル先頭へ
// 巻き上げ（hoist）られて import より前に実行されるため、通常の const だと未初期化になるから。
// - owner: セッション所有者の世代番号。増やすと「別セッションに切り替わった」ことを表す。
// - version: daemon の変更通知（sourcesVersion）。増やすと再取得のきっかけになる。
// - guard.capture: 本物の useDaemonSessionOwnerGuard を模し、捕捉時点の owner と現在値を比べる isCurrent() を返す。
// - connection: 接続済み・'session_sources' 機能ありの状態が既定。
const sdk = vi.hoisted(() => ({
  owner: 0,
  version: 0,
  guard: { capture: vi.fn() },
  actions: {
    listSources: vi.fn(),
    upsertSource: vi.fn(),
    removeSource: vi.fn(),
  },
  connection: {
    status: 'connected',
    sessionId: 'session-a',
    capabilities: { features: ['session_sources'] },
  },
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => sdk.actions,
  useConnection: () => sdk.connection,
  useDaemonSessionOwnerGuard: () => sdk.guard,
  useWorkspaceEventSignals: () => ({ sourcesVersion: sdk.version }),
}));
// 【補足】フックはコンポーネント内でしか呼べないため、空の Host コンポーネントで useSessionSources() を
// 呼び、最新の戻り値を外側の変数 state に書き出してテストから参照する（renderHook の簡易版）。
let root: Root;
let container: HTMLDivElement;
let state: ReturnType<typeof useSessionSources>;
function Host() {
  state = useSessionSources();
  return null;
}
const source: SessionSource = {
  id: 'source-a',
  title: 'Guide',
  kind: 'link',
  locator: { type: 'url', url: 'https://example.com' },
  createdAt: '2026-09-07T00:00:00Z',
  updatedAt: '2026-09-07T00:00:00Z',
};
// 【補足】act() 内で描画し、useEffect とその中の非同期処理（Promise）の完了まで待つ。
// 2 回目以降の呼び出しは同じ root への再描画になり、モックの状態変化をフックに反映させる。
async function render() {
  await act(async () => {
    root.render(<Host />);
  });
}
// 【補足】各テストの前にモックと DOM を初期化する。mockReset() で前テストの mockResolvedValueOnce 等の
// 予約も消える。afterEach ではアンマウントして DOM を片付ける。
beforeEach(() => {
  sdk.owner = 0;
  sdk.version = 0;
  sdk.connection.capabilities.features = ['session_sources'];
  sdk.guard.capture.mockImplementation(() => {
    const owner = sdk.owner;
    return { isCurrent: () => owner === sdk.owner };
  });
  Object.values(sdk.actions).forEach((fn) => fn.mockReset());
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('useSessionSources', () => {
  // 【補足】(1) 初回取得の失敗は「空一覧」と区別できること（hydrated=false のまま error を出す）。
  // (2) 一度取得に成功した後、同じ所有者で再取得が失敗しても、表示中の一覧を消さずに error だけ更新すること。
  // オフライン時に一覧が突然消えるのを防ぐための仕様。
  it('distinguishes initial failure from empty and preserves the same-owner list on refresh failure', async () => {
    sdk.actions.listSources.mockRejectedValueOnce(new Error('unavailable'));
    await render();
    expect(state.hydrated).toBe(false);
    expect(state.error).toBe('unavailable');
    sdk.actions.listSources.mockResolvedValueOnce({
      revision: 1,
      sources: [source],
    });
    await act(async () => {
      await state.refresh();
    });
    sdk.actions.listSources.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await state.refresh();
    });
    expect(state.sources).toEqual([source]);
    expect(state.error).toBe('offline');
    expect(state.hydrated).toBe(true);
  });
  // 【補足】revision=2 を取得済みの状態で、変更通知（version+1）による再取得が古い revision=1 を返しても
  // 上書きしないこと。daemon 側の応答順序が前後しても新しい状態が巻き戻らないことの確認。
  it('ignores an older revision and refreshes after an invalidation', async () => {
    sdk.actions.listSources.mockResolvedValueOnce({
      revision: 2,
      sources: [source],
    });
    await render();
    sdk.actions.listSources.mockResolvedValueOnce({ revision: 1, sources: [] });
    sdk.version += 1;
    await render();
    expect(state.sources).toEqual([source]);
    expect(state.revision).toBe(2);
  });
  // 【補足】1 回目の取得を保留（resolve を手動で呼ぶまで完了しない Promise）にしたまま所有者を交代させ、
  // 新所有者の取得（空一覧）が終わった後に古い応答（revision=10）が届いても捨てられること。
  // revision が大きくても別セッションの結果は採用しない、という owner 判定の優先度を確かめている。
  // `let resolve!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  it('discards a stale response after owner replacement', async () => {
    let resolve!: (result: {
      revision: number;
      sources: SessionSource[];
    }) => void;
    sdk.actions.listSources.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    await render();
    sdk.owner += 1;
    sdk.actions.listSources.mockResolvedValueOnce({ revision: 0, sources: [] });
    await render();
    await act(async () => {
      resolve({ revision: 10, sources: [source] });
    });
    expect(state.sources).toEqual([]);
    expect(state.revision).toBe(0);
  });
  // 【補足】削除 API が成功（removed: true, revision=2）した後の再取得が失敗しても、
  // 削除結果は手元の一覧に反映され、error も表示されること。daemon が受理した操作を UI が取りこぼさない確認。
  it('applies an acknowledged removal even when the refresh fails', async () => {
    sdk.actions.listSources.mockResolvedValueOnce({
      revision: 1,
      sources: [source],
    });
    await render();
    sdk.actions.removeSource.mockResolvedValueOnce({
      revision: 2,
      removed: true,
    });
    sdk.actions.listSources.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await state.remove(source.id);
    });
    expect(state.sources).toEqual([]);
    expect(state.revision).toBe(2);
    expect(state.error).toBe('offline');
  });
  // 【補足】daemon が 'session_sources' 機能を広告していない（古い daemon 等）場合は supported=false とし、
  // 一覧取得リクエストを一切送らないこと。存在しない API を叩いてエラーを出さないため。
  it('hides the capability without sending a request', async () => {
    sdk.connection.capabilities.features = [];
    await render();
    expect(state.supported).toBe(false);
    expect(sdk.actions.listSources).not.toHaveBeenCalled();
  });
});
