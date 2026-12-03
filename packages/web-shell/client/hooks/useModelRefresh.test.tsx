// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useModelRefresh } from './useModelRefresh';

// 【補足】このファイルの役割: useModelRefresh フック（daemon に利用可能なモデル一覧の
// 再読み込みを要求し、実行中フラグ refreshing とエラー文言 error を UI に渡す）の単体テスト。
// 被テスト側: client/hooks/useModelRefresh.ts（利用側は ModelRefreshControl.tsx / ChatPane.tsx / App.tsx）。
// 検証観点: 「ホスト同期（beforeRefresh）の有無」「戻り値の参照安定性」「二重クリックの抑止と
// エラー後の再試行」「同値コンテキストでの実行中維持」「セッション切替後の古い失敗の無視」
// 「daemon が機能を公開していない場合の非表示」。

// 【補足】IS_REACT_ACT_ENVIRONMENT=true は「このテスト環境では act() を使う」と React に伝える
// フラグ。設定しないと act 関連の警告が出る。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// 【補足】vi.hoisted() はファイル先頭（vi.mock より前）に巻き上げて評価される。vi.mock の
// ファクトリはモジュール読み込み時に実行されるため、そこで参照するモック状態はこの形で作る。
// actions.refreshModels: daemon への再読み込み要求、connection: 接続状態（各テストで書き換える）、
// guard: セッション所有者ガード（常に「現在の所有者のまま」と答える）。
const mock = vi.hoisted(() => ({
  actions: { refreshModels: vi.fn() },
  connection: {
    status: 'connected',
    sessionId: 'a',
    workspaceCwd: '/a',
    sessionContext: { kind: 'workspace' as const, cwd: '/a' },
    capabilities: { features: ['workspace_model_reload'] },
  },
  guard: { capture: () => ({ isCurrent: () => true }) },
}));
// 【補足】daemon-react-sdk の React フック群を上のモック状態に差し替え、本物の daemon 接続なしで
// フック単体の振る舞いだけを検証できるようにする。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => mock.actions,
  useConnection: () => mock.connection,
  useDaemonSessionOwnerGuard: () => mock.guard,
}));
let root: Root;
let container: HTMLDivElement;
let state: ReturnType<typeof useModelRefresh>;
// 【補足】フックの戻り値を外側の変数 state に書き出すだけのテスト用コンポーネント。
// beforeRefresh は再読み込み前に呼ばれるホスト同期処理（省略可）。
function Host({
  beforeRefresh,
}: {
  beforeRefresh?: Parameters<typeof useModelRefresh>[0];
}) {
  state = useModelRefresh(beforeRefresh);
  return null;
}
// 【補足】各テストの前にモック状態を初期値（接続済み・セッション 'a'・機能公開あり）へ戻し、
// 新しい React ルートに Host を描画する。テスト間で状態が漏れないようにするため。
beforeEach(async () => {
  mock.actions.refreshModels.mockReset();
  mock.connection.sessionId = 'a';
  mock.connection.capabilities.features = ['workspace_model_reload'];
  container = document.createElement('div');
  root = createRoot(container);
  await act(async () => root.render(<Host />));
});
afterEach(async () => {
  await act(async () => root.unmount());
});

describe('model refresh controls', () => {
  // 【補足】refreshLocal()（ローカルだけの再読み込み）では beforeRefresh を渡さず、
  // refresh()（明示的な再読み込み）では渡すことを検証する。モックの refreshModels は
  // 受け取ったコールバックを実際に呼ぶので、「呼ばれたか」で受け渡しの有無が分かる。
  it('skips host sync for local refresh but keeps it on explicit refresh', async () => {
    const beforeRefresh = vi.fn().mockResolvedValue(undefined);
    await act(async () => root.render(<Host beforeRefresh={beforeRefresh} />));
    mock.actions.refreshModels.mockImplementation(
      async (callback?: typeof beforeRefresh) => {
        await callback?.({ workspaceCwd: '/a', sessionId: 'a' });
      },
    );

    await act(async () => {
      await state.refreshLocal!();
    });
    expect(beforeRefresh).not.toHaveBeenCalled();
    expect(mock.actions.refreshModels).toHaveBeenLastCalledWith(undefined);

    await act(async () => {
      await state.refresh!();
    });
    expect(beforeRefresh).toHaveBeenCalledOnce();
    expect(mock.actions.refreshModels).toHaveBeenLastCalledWith(beforeRefresh);
  });

  // 【補足】無関係な再描画で戻り値オブジェクトの参照が変わらない（useMemo が効いている）ことを
  // 検証する。参照が変わると、これを props として受け取る入力欄（composer）が無駄に再描画される。
  it('keeps composer props stable across unrelated parent renders', async () => {
    const before = state;
    await act(async () => root.render(<Host />));
    expect(state).toBe(before);
  });

  // 【補足】二重クリックで要求が 1 回にまとめられること、失敗時に error が設定され refreshing が
  // false に戻ること、再試行に成功すると error が消えることを検証する。
  // reject を外に取り出しておき、Promise の失敗タイミングをテスト側で制御している。
  it('coalesces duplicate clicks and exposes a retryable error', async () => {
    let reject!: (error: Error) => void;
    mock.actions.refreshModels.mockImplementation(
      () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail;
        }),
    );
    let first!: Promise<void>;
    await act(async () => {
      first = state.refresh!();
      void state.refresh!();
    });
    expect(state.refreshing).toBe(true);
    expect(mock.actions.refreshModels).toHaveBeenCalledOnce();
    await act(async () => {
      reject(new Error('offline'));
      await first;
    });
    expect(state.error).toBe('offline');
    expect(state.refreshing).toBe(false);
    mock.actions.refreshModels.mockResolvedValue(undefined);
    await act(async () => {
      await state.refresh!();
    });
    expect(state.error).toBeUndefined();
    expect(mock.actions.refreshModels).toHaveBeenCalledTimes(2);
  });

  // 【補足】sessionContext が「別オブジェクトだが中身は同じ」に置き換わっても、実行中の要求が
  // リセットされないことを検証する。フックはオブジェクト参照ではなく sessionContextKey()
  // による文字列キーで変化を判定しているため、refreshing は true のまま・追加要求も発生しない。
  it('keeps an in-flight refresh pending across equivalent context objects', async () => {
    const completions: Array<() => void> = [];
    mock.actions.refreshModels.mockImplementation(
      () =>
        new Promise<void>((done) => {
          completions.push(done);
        }),
    );
    let first!: Promise<void>;
    await act(async () => {
      first = state.refresh!();
    });
    mock.connection.sessionContext = { kind: 'workspace', cwd: '/a' };
    await act(async () => root.render(<Host />));
    const stayedPending = state.refreshing;
    await act(async () => {
      void state.refresh!();
    });
    const calls = mock.actions.refreshModels.mock.calls.length;
    await act(async () => {
      completions.forEach((done) => done());
    });
    expect(stayedPending).toBe(true);
    expect(calls).toBe(1);
    await first;
  });

  // 【補足】要求中にセッションが 'a' → 'b' に切り替わった後、古い要求が失敗しても新しい
  // セッションの画面にエラーが出ないことを検証する（世代番号 generation による古い応答の破棄）。
  it('ignores an old request failure after changing sessions', async () => {
    let reject!: (error: Error) => void;
    mock.actions.refreshModels.mockImplementation(
      () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail;
        }),
    );
    let pending!: Promise<void>;
    await act(async () => {
      pending = state.refresh!();
    });
    mock.connection.sessionId = 'b';
    await act(async () => root.render(<Host />));
    await act(async () => {
      reject(new Error('old failure'));
      await pending;
    });
    expect(state.error).toBeUndefined();
    expect(state.refreshing).toBe(false);
  });

  // 【補足】daemon が capabilities.features に 'workspace_model_reload' を含めていない場合、
  // refresh が undefined になる（UI がボタンを隠せる）ことを検証する。
  it('hides refresh when the daemon has not advertised it', async () => {
    mock.connection.capabilities.features = [];
    await act(async () => root.render(<Host />));
    expect(state.refresh).toBeUndefined();
  });
});
