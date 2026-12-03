// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanupReact, mountReact } from '../test/reactHarness';
import {
  DaemonTargetProvider,
  useDaemonTarget,
  useInterceptHostLinks,
  type DaemonTargetController,
} from './daemon-target';

// 【補足】このファイルの役割: ./daemon-target.tsx の DaemonTargetProvider（どの daemon ホストに
// 「フォーカス」しているかを管理する React Context）を検証する。
// Web Shell は 1 つのページから複数ホストの daemon を扱える（ファンアウト fan-out）。URL の
// ?daemon= がフォーカス中のホスト、?fanout= が同じページから到達できる（coversOrigin）ホスト群を表す。
// 観点:
// 1. 起動 URL からフォーカス先と到達可能なホスト群を読み取ること
// 2. ホスト切り替え（focusHost）はページ遷移せず URL を書き換えるだけで、古いセッション情報を捨てること
// 3. 到達できないホストへの切り替えは拒否すること
// 4. 到達可能なホストへのリンククリックをアプリ内の切り替えに変換すること（useInterceptHostLinks）
// 5. 切り替え先へ渡す意図（handoff、例: このセッションを開く）を一度だけ受け渡すこと

// 【補足】起動時の URL。フォーカス先 focus.example、ファンアウト先 2 つ、context=standalone を含む。
const ORIGINAL_HREF = window.location.href;
const BOOT_URL =
  '/?daemon=https%3A%2F%2Ffocus.example' +
  '&fanout=https%3A%2F%2Falpha.example' +
  '&fanout=http%3A%2F%2F10.0.0.2%3A4170' +
  '&context=standalone';

// 【補足】Provider の中に Probe コンポーネントを描画し、フックの戻り値（コントローラー）を ref に
// 取り出してテストから操作できるようにするヘルパー。React のフックはコンポーネント内でしか呼べない
// ため、このような「プローブ」コンポーネントを使うのが定番の手法。
function mountController(): { current: DaemonTargetController | undefined } {
  const ref: { current: DaemonTargetController | undefined } = {
    current: undefined,
  };
  function Probe() {
    ref.current = useDaemonTarget();
    useInterceptHostLinks();
    return null;
  }
  mountReact(
    <DaemonTargetProvider>
      <Probe />
    </DaemonTargetProvider>,
  );
  return ref;
}

describe('DaemonTargetProvider (#13727)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState(null, '', BOOT_URL);
  });

  afterEach(() => {
    cleanupReact();
    window.history.replaceState(null, '', ORIGINAL_HREF);
  });

  // 【補足】ページ自身のオリジン・daemon・fanout の各オリジンは到達可能、それ以外は不可。
  it('focuses the boot daemon and covers page + daemon + fanout origins', () => {
    const ref = mountController();
    expect(ref.current?.activeOrigin).toBe('https://focus.example');
    expect(ref.current?.coversOrigin(window.location.origin)).toBe(true);
    expect(ref.current?.coversOrigin('https://alpha.example')).toBe(true);
    expect(ref.current?.coversOrigin('http://10.0.0.2:4170')).toBe(true);
    expect(ref.current?.coversOrigin('https://stranger.example')).toBe(false);
  });

  // 【補足】到達可能なホストへの切り替えは、ページを再読み込みせず URL を書き換えるだけで行う。
  // act() は React の状態更新を確定させてから検証するためのラッパー。
  it('rewrites the URL in place on a covered focus switch, without a navigation', () => {
    const ref = mountController();
    act(() => {
      ref.current?.focusHost({
        origin: 'https://alpha.example',
        workspaceId: 'ws-9',
      });
    });
    expect(ref.current?.activeOrigin).toBe('https://alpha.example');
    const url = new URL(window.location.href);
    expect(url.searchParams.get('daemon')).toBe('https://alpha.example');
    expect(url.searchParams.get('workspace')).toBe('ws-9');
    // A switch always drops the previous host's session surface…
    // 切り替え時は前のホストのセッション表示（context）を必ず捨てる…
    expect(url.searchParams.get('context')).toBeNull();
    // …but keeps every other fanout host covered for the next switch.
    // …ただし次の切り替えのために、他のファンアウトホストはすべて到達可能のまま残す。
    expect(url.searchParams.getAll('fanout')).toEqual([
      'https://alpha.example',
      'http://10.0.0.2:4170',
    ]);
  });

  // 【補足】/session/<id> のパスは前のホストのセッションを指すので、切り替え先に対応するセッションが
  // 無ければパスを / に戻し、workspace と context も消すことを確認。
  it('clears the session route when a focused switch has no session of its own', () => {
    const ref = mountController();
    window.history.replaceState(
      null,
      '',
      '/session/local-s?daemon=' +
        encodeURIComponent('https://focus.example') +
        '&fanout=https%3A%2F%2Falpha.example',
    );
    act(() => {
      ref.current?.focusHost({ origin: 'https://alpha.example' });
    });
    const url = new URL(window.location.href);
    // A stale session from the old host must not be loaded on the new one.
    // 古いホストの古いセッションを新しいホスト上で読み込んではならない。
    expect(url.pathname).toBe('/');
    expect(url.searchParams.get('daemon')).toBe('https://alpha.example');
    expect(url.searchParams.get('workspace')).toBeNull();
    expect(url.searchParams.get('context')).toBeNull();
  });

  // 【補足】既にフォーカス中のホストを選んでも URL（開いているセッション等）を一切変えない。
  it('is a no-op when clicking the already-focused host', () => {
    const ref = mountController();
    window.history.replaceState(
      null,
      '',
      '/session/s-7?daemon=' +
        encodeURIComponent('https://focus.example') +
        '&workspace=ws-7&fanout=https%3A%2F%2Falpha.example',
    );
    const before = window.location.href;
    act(() => {
      ref.current?.focusHost({ origin: 'https://focus.example' });
    });
    expect(window.location.href).toBe(before);
    expect(ref.current?.activeOrigin).toBe('https://focus.example');
  });

  // 【補足】ページ自身のオリジン（このコンピューター）にフォーカスするときは ?daemon= 自体を消す。
  it('drops the daemon param when focusing the page origin', () => {
    const ref = mountController();
    act(() => {
      ref.current?.focusHost({ origin: window.location.origin });
    });
    expect(ref.current?.activeOrigin).toBe(window.location.origin);
    expect(new URL(window.location.href).searchParams.get('daemon')).toBeNull();
  });

  // 【補足】到達できないオリジンへの切り替えは例外で拒否し、状態も URL も変えない。
  it('refuses to focus an origin the document cannot reach', () => {
    const ref = mountController();
    expect(() =>
      act(() => {
        ref.current?.focusHost({ origin: 'https://stranger.example' });
      }),
    ).toThrow(/cannot reach/);
    expect(ref.current?.activeOrigin).toBe('https://focus.example');
    expect(new URL(window.location.href).searchParams.get('daemon')).toBe(
      'https://focus.example',
    );
  });

  // 【補足】到達可能な別ホストのセッションへのリンク（<a>）をクリックすると、通常のページ遷移を
  // preventDefault で止め、アプリ内でそのホストにフォーカスし、「セッション s-123 を開く」という
  // 引き継ぎ（pendingHandoff）を用意することを確認。
  it('turns a covered-host anchor click into an in-app focus of that session', () => {
    const ref = mountController();
    const anchor = document.createElement('a');
    anchor.href =
      '/session/s-123?daemon=' + encodeURIComponent('https://alpha.example');
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    act(() => {
      document.body.appendChild(anchor);
      anchor.dispatchEvent(click);
    });
    expect(click.defaultPrevented).toBe(true);
    expect(ref.current?.activeOrigin).toBe('https://alpha.example');
    expect(ref.current?.pendingHandoff).toEqual({
      kind: 'open',
      origin: 'https://alpha.example',
      sessionId: 's-123',
    });
    anchor.remove();
  });

  // 【補足】以下のリンクは横取りせずブラウザの通常動作に任せる:
  // 別オリジンのページ / 到達不可能な daemon / 既にフォーカス中の daemon / daemon 指定なし。
  it('leaves uncovered, off-origin, and same-daemon links alone', () => {
    mountController();
    for (const href of [
      'https://other.example/session/s-1?daemon=https%3A%2F%2Falpha.example',
      '/session/s-2?daemon=https%3A%2F%2Fstranger.example',
      '/session/s-3?daemon=https%3A%2F%2Ffocus.example',
      '/session/s-4',
    ]) {
      const anchor = document.createElement('a');
      anchor.href = href;
      const click = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        document.body.appendChild(anchor);
        anchor.dispatchEvent(click);
      });
      expect(click.defaultPrevented).toBe(false);
      anchor.remove();
    }
  });

  // 【補足】focusHostWithHandoff で渡した意図は、切り替え先で takePendingHandoff() により一度だけ
  // 取り出され、その後は undefined になる。二重に処理（セッションを 2 回開く等）しないため。
  it('hands an intent across a focus switch exactly once', () => {
    const ref = mountController();
    act(() => {
      ref.current?.focusHostWithHandoff(
        { origin: 'https://alpha.example' },
        {
          kind: 'open',
          origin: 'https://alpha.example',
          sessionId: 'session-7',
        },
      );
    });
    expect(ref.current?.pendingHandoff).toEqual({
      kind: 'open',
      origin: 'https://alpha.example',
      sessionId: 'session-7',
    });
    let taken: unknown;
    act(() => {
      taken = ref.current?.takePendingHandoff();
    });
    expect(taken).toEqual({
      kind: 'open',
      origin: 'https://alpha.example',
      sessionId: 'session-7',
    });
    expect(ref.current?.pendingHandoff).toBeUndefined();
  });
});
