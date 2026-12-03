// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createToolRevealStore,
  ToolRevealProvider,
  useToolRevealRequest,
  type ToolRevealStore,
} from './toolRevealContext';

// 【補足】このファイルの役割: client/toolRevealContext.tsx の「ツール呼び出し行を開く要求（reveal request）」の
// 仕組みを検証する。例えばサイドバーやタイムラインから特定のツール呼び出し（callId）へジャンプしたとき、
// メッセージ一覧（client/components/MessageList.tsx）がそこへスクロールし、該当するツールグループ
// （client/components/messages/ToolGroup.tsx）が useToolRevealRequest で要求を受け取って自分を展開する。
// メッセージ一覧は仮想化（画面外の行を DOM から外す）されているため、要求時点で行が存在しない・
// スクロール直後に再マウントされる、といった状況を時間（TTL / 猶予期間）で扱う。それらの境界をテストしている。

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】テスト用の最小の行コンポーネント。自分の callId 宛ての要求を受けたら open 状態になり、
// 'open' / 'closed' のテキストで状態を外から確認できるようにしている。
function Row({ callId }: { callId: string }) {
  const [open, setOpen] = useState(false);
  useToolRevealRequest(
    (requested) => requested === callId,
    () => setOpen(true),
  );
  return <div data-call={callId}>{open ? 'open' : 'closed'}</div>;
}

describe('tool reveal requests', () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: ToolRevealStore;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    store = createToolRevealStore();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】render は指定した callId の行だけを描画する（配列から消すと「仮想リストで行が外れた」状態を再現できる）。
  // state は行の現在の表示（'open' / 'closed'）を返す。
  const render = (callIds: string[]) =>
    act(() => {
      root.render(
        <ToolRevealProvider store={store}>
          {callIds.map((callId) => (
            <Row key={callId} callId={callId} />
          ))}
        </ToolRevealProvider>,
      );
    });
  const state = (callId: string) =>
    container.querySelector(`[data-call="${callId}"]`)?.textContent;

  it('opens only the mounted row the request names', () => {
    render(['a', 'b']);

    act(() => store.request('b'));

    expect(state('a')).toBe('closed');
    expect(state('b')).toBe('open');
  });

  // 【補足】要求時点で未マウントの行でも、TTL（5 秒）以内にマウントされれば開くことを確認する。
  it('waits for a row that mounts after the request (virtualized lists)', () => {
    render(['a']);
    act(() => store.request('later'));

    render(['a', 'later']);

    expect(state('later')).toBe('open');
  });

  it('opens a row that remounts right after it was revealed', () => {
    // Scrolling to the row can make the virtualized list remount it at once.
    // 行へスクロールすると、仮想リストがその行を即座に再マウントすることがある。
    // 【補足】createToolRevealStore に時計関数を注入し、時間を手動で進める。初回表示から 50ms 後の再マウントは
    // 猶予期間（REVEAL_REMOUNT_GRACE_MS = 1 秒）内なので、新しいインスタンスも開いた状態になるべき。
    let now = 1_000;
    store = createToolRevealStore(() => now);
    render(['a']);
    act(() => store.request('a'));
    expect(state('a')).toBe('open');

    now += 50;
    render([]);
    render(['a']);

    expect(state('a')).toBe('open');
  });

  // 【補足】猶予期間を過ぎた（3 秒後の）再マウントはユーザー自身がスクロールで戻ってきたものとみなし、
  // 要求は再適用せず行本来の状態（closed）のままにする。
  it('leaves a row the user scrolls back to later in its own state', () => {
    let now = 1_000;
    store = createToolRevealStore(() => now);
    render(['a']);
    act(() => store.request('a'));
    expect(state('a')).toBe('open');

    now += 3_000;
    render([]);
    render(['a']);

    expect(state('a')).toBe('closed');
  });

  // 【補足】TTL を大きく超えて（60 秒後に）マウントされた行には古い要求を適用しない。
  it('drops a request whose group never mounted in time', () => {
    let now = 1_000;
    store = createToolRevealStore(() => now);
    act(() => store.request('a'));
    now += 60_000;

    render(['a']);

    expect(state('a')).toBe('closed');
  });

  // 【補足】cancel()（スクロール失敗時などに呼ばれる）で取り消された要求は、後でマウントされた行にも適用されない。
  it('drops a cancelled request', () => {
    act(() => store.request('a'));
    act(() => store.cancel('a'));

    render(['a']);

    expect(state('a')).toBe('closed');
  });
});
