// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from './managed-agent-provider';
import {
  useManagedUserMessages,
  type ManagedUserMessageSnapshot,
} from './use-managed-user-messages';

// 【補足】このファイルの役割: ./use-managed-user-messages.ts の useManagedUserMessages フック
// （実行中に送ったユーザーメッセージのキューを 1 秒ごとにポーリングする）を jsdom 上で検証する。
// ファイル名の `.dom.test.tsx` は DOM 環境が必要なテストであることを示す。検証するのは「応答の競合」で、
// 遅いポーリングを重ねないこと、新しい結果を古い結果で上書きしないこと、provider（スコープ）が
// 変わった後に古い provider の応答を反映しないこと、の 3 点。実際の呼び出し元は ManagedSessionsPage.tsx。
// 【補足】React に「act() で包んで更新するテスト環境である」と知らせるグローバルフラグ。
// これが無いと act 関連の警告が出る。globalThis を型付きオブジェクトとしてキャストして代入している。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
// 【補足】Harness が描画のたびにフックの戻り値を latest に書き出し、テストはそれを検証する。
let latest: ReturnType<typeof useManagedUserMessages>;
let root: Root;
let container: HTMLDivElement;
function Harness({ provider }: { provider: ManagedAgentProvider }) {
  latest = useManagedUserMessages(provider, 'session');
  return null;
}
// 【補足】query（スナップショット取得）だけを差し替えた最小限の provider モックを作るヘルパー。
function provider(query: () => Promise<ManagedUserMessageSnapshot>) {
  return {
    storageKey: 'scope',
    userMessages: { query, command: vi.fn() },
  } as unknown as ManagedAgentProvider;
}
// 【補足】外から resolve できる Promise（deferred）を作るヘルパー。応答の到着タイミングを
// テスト側で自由に制御し、「古い応答が後から届く」といった競合を再現するために使う。
function deferred() {
  let resolve!: (value: ManagedUserMessageSnapshot) => void;
  const promise = new Promise<ManagedUserMessageSnapshot>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
// 【補足】キューが空で動作中（paused=false）と、停止中（paused=true）のスナップショット。
const empty: ManagedUserMessageSnapshot = { paused: false, messages: [] };
const paused: ManagedUserMessageSnapshot = { paused: true, messages: [] };
// 【補足】ポーリング間隔を即時に進めるため偽タイマーを使い、描画先の div を document に追加する。
beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});
describe('useManagedUserMessages', () => {
  // 【補足】1 回目の query が終わらない間は 3.5 秒進めても 2 回目を送らない（要求を重ねない）。
  // 応答が届くと supported=true（この機能を利用可能）になる。
  it('does not overlap slow polling requests', async () => {
    const pending = deferred();
    const query = vi.fn(() => pending.promise);
    act(() => root.render(<Harness provider={provider(query)} />));
    await act(async () => vi.advanceTimersByTimeAsync(3500));
    expect(query).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(empty));
    expect(latest.supported).toBe(true);
  });
  // 【補足】初回ポーリング（first）の応答待ち中に明示的な refresh()（second）を行い、second が先に届いた後で
  // first が遅れて届くケース。新しい方（paused=true）が残り、古い応答で上書きされないことを確認する。
  it('ignores an older snapshot after a newer explicit refresh', async () => {
    const first = deferred();
    const second = deferred();
    const query = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    act(() => root.render(<Harness provider={provider(query)} />));
    let refresh!: Promise<void>;
    act(() => {
      refresh = latest.refresh();
    });
    await act(async () => {
      second.resolve(paused);
      await refresh;
    });
    await act(async () => first.resolve(empty));
    expect(latest.snapshot?.paused).toBe(true);
  });
  // 【補足】同じセッション ID でも provider（＝スコープ、例えば別アカウント）が変わったら、古い provider の
  // 遅れた応答（empty）を反映せず、新しい provider の結果（paused）を維持することを確認する。
  it('does not apply an old provider response to the same Session in another scope', async () => {
    const old = deferred();
    act(() => root.render(<Harness provider={provider(() => old.promise)} />));
    await act(async () =>
      root.render(<Harness provider={provider(async () => paused)} />),
    );
    await act(async () => old.resolve(empty));
    expect(latest.snapshot?.paused).toBe(true);
  });
});
