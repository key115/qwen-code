// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// client/index.html に埋め込まれた「起動監視（boot watchdog）」インラインスクリプトのテスト。
// watchdog は React アプリ本体（main.tsx など）が起動できなかったときに、真っ白な画面のままに
// せず「読み込み失敗」パネル（data-boot-fallback）と Reload ボタンを表示する仕組み。
// 検証する観点:
// 1. スクリプト／CSS の読み込み失敗は即座にパネル表示（favicon やインラインスクリプトの実行時エラーは除く）
// 2. パネル表示前に捕まえたエラー・未処理の Promise reject を最大 5 件まで一覧表示
// 3. 猶予タイマー（15 秒）内にアプリがマウントされなければパネル表示、マウントされたら沈黙
// 4. 役目を終えたら（マウント成功 or パネル表示）リスナー・タイマー・MutationObserver を解放
// 実物のスクリプトは test/indexHtmlTestUtils の extractInlineScript で index.html から取り出して実行する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractInlineScript } from './test/indexHtmlTestUtils';

/**
 * Run the shipped watchdog exactly as the browser does: the inline script
 * executes while `#root` is still unparsed. Tests that need the element call
 * {@link parseRoot} afterwards — never before, or they would exercise a
 * document order this page does not have.
 *
 * 日本語
 * 出荷される watchdog をブラウザと全く同じ条件で実行する: インラインスクリプトは `#root` が
 * まだパース（解析）されていない時点で動く。要素が必要なテストは、この後で {@link parseRoot} を
 * 呼ぶこと。先に呼ぶと、このページには存在しない文書順序を検証してしまう。
 * 【補足】`new Function(src)()` は文字列のソースを関数化して即実行する（eval に近い）。
 */
function installBootWatchdog(): void {
  expect(document.getElementById('root')).toBeNull();
  new Function(extractInlineScript('data-boot-fallback'))();
}

/** Finish parsing the document: `#root` appears, then DOMContentLoaded. */
// 【補足】（訳）文書のパースを完了させる: `#root` が現れ、その後 DOMContentLoaded が発火する。
function parseRoot(): HTMLElement {
  document.body.insertAdjacentHTML('beforeend', '<div id="root"></div>');
  document.dispatchEvent(new Event('DOMContentLoaded'));
  return document.getElementById('root') as HTMLElement;
}

// 【補足】React アプリがマウントされた状態を模擬する（#root の中に data-app 要素を追加）。
// watchdog は MutationObserver で #root の子要素を監視し、これを「起動成功」とみなす。
function mountApp(): HTMLElement {
  const app = document.createElement('div');
  app.setAttribute('data-app', '');
  document.getElementById('root')?.appendChild(app);
  return app;
}

// 【補足】表示された失敗パネル（data-boot-fallback 属性を持つ要素）を取得する。無ければ null。
function fallback(): Element | null {
  return document.querySelector('[data-boot-fallback]');
}

// 【補足】以下 *ErrorEvent 関数群は、各種リソースの読み込み失敗・実行時エラーをブラウザと同じ形で発生させる。
function resourceErrorEvent(url: string, message?: string): void {
  const script = document.createElement('script');
  script.src = url;
  document.body.appendChild(script);
  // Real resource-load failures fire a bare, non-bubbling Event; the
  // watchdog listens in the capture phase precisely so it still sees them.
  // 実際のリソース読み込み失敗は、バブリングしない素の Event を発火する。watchdog が
  // キャプチャフェーズ（capture phase）で待ち受けているのは、まさにそれを拾うため。
  script.dispatchEvent(
    message ? new ErrorEvent('error', { message }) : new Event('error'),
  );
}

function stylesheetErrorEvent(url: string): void {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = url;
  document.body.appendChild(link);
  link.dispatchEvent(new Event('error'));
}

function faviconErrorEvent(url: string): void {
  const link = document.createElement('link');
  link.rel = 'icon';
  link.href = url;
  document.body.appendChild(link);
  link.dispatchEvent(new Event('error'));
}

function inlineScriptErrorEvent(message: string): void {
  const script = document.createElement('script');
  script.textContent = 'void 0;';
  document.body.appendChild(script);
  script.dispatchEvent(new ErrorEvent('error', { message }));
}

// 【補足】未処理の Promise reject（unhandledrejection）イベントを模擬する。reason は読み取り専用なので
// Object.defineProperty で後付けする。
function rejectionEvent(reason: unknown): void {
  const event = new Event('unhandledrejection');
  Object.defineProperty(event, 'reason', { value: reason });
  window.dispatchEvent(event);
}

/** Let jsdom deliver MutationObserver records (queued as microtasks). */
// 【補足】（訳）jsdom に MutationObserver の通知（マイクロタスクとして積まれる）を配送させる。
// await を数回挟んでマイクロタスクキューを消化させるための待ち。
async function flushObservers(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('boot watchdog', () => {
  beforeEach(() => {
    // 【補足】偽タイマー（fake timers）で 15 秒の猶予タイマーを即座に進められるようにし、DOM を初期化する。
    vi.useFakeTimers();
    document.body.innerHTML = '';
    document.documentElement.className = 'theme-dark';
  });

  afterEach(() => {
    // Drive any watchdog left mid-flight to its terminal state, so a stale
    // capture-phase listener cannot render fallbacks in a later test.
    // 途中状態のまま残った watchdog を終了状態まで進め、古いキャプチャフェーズのリスナーが
    // 後のテストでパネルを描画できないようにする。
    // 【補足】data-app 入りの #root を置いてから時間を進め、「マウント成功」として解放させている。
    document.body.innerHTML = '<div id="root"><div data-app></div></div>';
    vi.advanceTimersByTime(60_000);
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  // 【補足】読み込み失敗は待たずに即パネル表示すべき（起動不能が確定するため）ことを検証するグループ。
  describe('immediate resource failures', () => {
    it('shows the fallback when a module script fails to load', () => {
      installBootWatchdog();
      parseRoot();

      resourceErrorEvent(
        'http://localhost:5173/main.tsx',
        'Failed to load resource: 504 (Outdated Optimize Dep)',
      );

      const box = fallback();
      expect(box).not.toBeNull();
      expect(box?.textContent).toContain('Web Shell 加载失败');
      expect(box?.textContent).toContain('504 (Outdated Optimize Dep)');
      expect(box?.textContent).toContain('http://localhost:5173/main.tsx');
      expect(box?.querySelector('button')?.textContent).toContain('Reload');
    });

    it('shows the fallback for a message-less resource error', () => {
      installBootWatchdog();
      parseRoot();

      resourceErrorEvent('http://localhost:5173/main.tsx');

      expect(fallback()?.textContent).toContain(
        'http://localhost:5173/main.tsx',
      );
    });

    it('shows the fallback when a stylesheet fails to load', () => {
      installBootWatchdog();
      parseRoot();

      stylesheetErrorEvent('http://localhost:5173/assets/index.css');

      expect(fallback()?.textContent).toContain(
        'http://localhost:5173/assets/index.css',
      );
    });

    it('does not treat a failing favicon as proof that boot is impossible', () => {
      installBootWatchdog();
      parseRoot();

      // A white-label deployment points the favicon at an operator-supplied
      // data URI that index.html's pre-paint brand script swaps in. A logo the
      // browser refuses to decode is cosmetic and must not raise the terminal
      // panel: the panel asks the user to reload, and the cached URI survives
      // the reload, so it would be an unrecoverable dead end. The stylesheet
      // case above is what keeps this from passing by disabling the whole
      // LINK branch.
      //
      // 日本語
      // ホワイトラベル（white-label）配備では、favicon を運用者が用意した data URI に向け、
      // index.html の描画前ブランドスクリプトが差し替える。ブラウザがデコードを拒否したロゴは
      // 見た目だけの問題であり、終端パネルを出してはならない。パネルはユーザーに再読み込みを促すが、
      // キャッシュされた URI は再読み込み後も残るため、抜け出せない行き止まりになってしまう。
      // 上の stylesheet のテストがあるので、LINK 分岐全体を無効化してこのテストを通すことはできない。
      faviconErrorEvent('data:image/svg+xml,%3Csvg%3E');

      expect(fallback()).toBeNull();

      // The error must stay out of the panel's list too: a bare Event on the
      // icon carries no message, so recording it would add a content-free
      // 'unknown error' entry that consumes one of the five MAX_ERRORS slots
      // and points the operator at nothing. The timer has to run past
      // GRACE_MS for the panel — and therefore the list — to exist at all.
      //
      // 日本語
      // このエラーはパネルの一覧にも入れてはならない。icon 上の素の Event にはメッセージが無いため、
      // 記録すると中身の無い 'unknown error' 項目が MAX_ERRORS の 5 枠の 1 つを消費し、運用者に
      // 何の手がかりも与えない。パネル（＝一覧）を存在させるには、タイマーを GRACE_MS より先に進める必要がある。
      vi.advanceTimersByTime(15_001);

      expect(fallback()).not.toBeNull();
      expect(fallback()?.querySelector('pre')).toBeNull();
    });

    it('defers an inline-script runtime error to the grace timer', () => {
      installBootWatchdog();
      parseRoot();

      // An inline <script> that throws also targets a SCRIPT element. It is
      // a runtime error, not a failed fetch, so it must not short-circuit to
      // the fallback — boot may still succeed.
      // 例外を投げるインライン <script> も SCRIPT 要素が対象になる。これは取得失敗ではなく
      // 実行時エラーなので、即パネル表示に短絡してはならない（起動はまだ成功しうる）。
      inlineScriptErrorEvent('inline boom');
      expect(fallback()).toBeNull();

      vi.advanceTimersByTime(15_001);

      expect(fallback()?.textContent).toContain('did not start');
      expect(fallback()?.querySelector('pre')?.textContent).toContain(
        'inline boom',
      );
    });
  });

  // 【補足】パネル表示前に発生したエラーを記録し、パネル内の <pre> に表示する機能のテスト群。
  // 開発者が原因を特定できるようにするため。
  describe('captured error panel', () => {
    it('captures pre-fallback errors and rejections', () => {
      installBootWatchdog();
      parseRoot();

      window.dispatchEvent(new ErrorEvent('error', { message: 'boot threw' }));
      rejectionEvent(new Error('rejection reason'));
      resourceErrorEvent('http://localhost:5173/main.tsx');

      const pre = fallback()?.querySelector('pre');
      expect(pre?.textContent).toContain('boot threw');
      expect(pre?.textContent).toContain('rejection reason');
    });

    it('captures rejection reasons that are not Errors', () => {
      installBootWatchdog();
      parseRoot();

      rejectionEvent('network timeout');
      rejectionEvent(undefined);
      resourceErrorEvent('http://localhost:5173/main.tsx');

      const pre = fallback()?.querySelector('pre');
      expect(pre?.textContent).toContain('network timeout');
      expect(pre?.textContent).toContain('unhandled rejection');
    });

    it('keeps at most five captured errors', () => {
      installBootWatchdog();
      parseRoot();

      for (let i = 1; i <= 6; i += 1) {
        window.dispatchEvent(new ErrorEvent('error', { message: `boom-${i}` }));
      }
      resourceErrorEvent('http://localhost:5173/main.tsx');

      // A dev-server restart can invalidate several chunks at once; the panel
      // keeps the first few and drops the rest rather than growing without
      // bound.
      // dev サーバーの再起動で複数のチャンクが一度に無効化されることがある。パネルは無制限に
      // 増やさず、最初の数件を残して残りを捨てる。
      const pre = fallback()?.querySelector('pre');
      expect(pre?.textContent).toContain('boom-1');
      expect(pre?.textContent).toContain('boom-5');
      expect(pre?.textContent).not.toContain('boom-6');
    });
  });

  // 【補足】猶予タイマー（GRACE_MS = 15 秒）の挙動を検証するグループ。
  // 明示的なエラーが無くても、アプリがいつまでもマウントされない場合に救済するため。
  describe('grace timer', () => {
    it('shows the fallback when the app never mounts in time', () => {
      installBootWatchdog();
      parseRoot();

      vi.advanceTimersByTime(14_999);
      expect(fallback()).toBeNull();

      vi.advanceTimersByTime(2);

      expect(fallback()?.textContent).toContain('did not start within 15s');
    });

    it('keeps the specific early reason when the timer later fires', () => {
      installBootWatchdog();
      parseRoot();

      resourceErrorEvent(
        'http://localhost:5173/main.tsx',
        'Failed to load resource: 504 (Outdated Optimize Dep)',
      );
      vi.advanceTimersByTime(15_001);

      // The generic timeout copy must not overwrite the actionable one.
      // 汎用のタイムアウト文言で、対処可能な具体的メッセージを上書きしてはならない。
      expect(fallback()?.textContent).toContain('504 (Outdated Optimize Dep)');
      expect(fallback()?.textContent).not.toContain('did not start');
    });

    it('stays silent once the app has mounted', async () => {
      installBootWatchdog();
      parseRoot();
      mountApp();
      await flushObservers();

      vi.advanceTimersByTime(60_000);

      expect(fallback()).toBeNull();
    });

    // 【補足】マウント後に遅延読み込みのチャンクが失敗しても、動いているアプリを失敗パネルで潰さないことを検証。
    it('does not clobber the app when a resource fails after mount', async () => {
      installBootWatchdog();
      const root = parseRoot();
      const app = mountApp();
      await flushObservers();

      resourceErrorEvent('http://localhost:5173/lazy-chunk.js');

      expect(fallback()).toBeNull();
      expect(root.firstElementChild).toBe(app);
    });
  });

  describe('uninstall', () => {
    // The watchdog script runs before #root is parsed, so a MutationObserver
    // created at install time would be constructed against null and silently
    // dropped — the failure this suite exists to pin. Every test here runs in
    // that shipped order.
    // watchdog スクリプトは #root のパース前に動くので、インストール時に MutationObserver を
    // 作ると null に対して構築され、黙って無効になってしまう。このスイートが防ぎたいのはまさにその失敗。
    // ここのテストはすべて出荷時と同じ順序で実行する。
    // 【補足】このグループは「役目を終えた watchdog が後片付けをするか」を検証する。
    it('observes #root even though it is parsed after the script', () => {
      const observed: Node[] = [];
      const Real = globalThis.MutationObserver;
      // 【補足】observe() の呼び出し対象を記録するサブクラスに差し替え、#root が DOMContentLoaded 後に
      // 監視対象になること（インストール直後には何も監視していないこと）を確認する。
      class Recording extends Real {
        override observe(target: Node, options?: MutationObserverInit): void {
          observed.push(target);
          super.observe(target, options);
        }
      }
      globalThis.MutationObserver = Recording;

      try {
        installBootWatchdog();
        expect(observed).toEqual([]);

        const root = parseRoot();

        expect(observed).toEqual([root]);
      } finally {
        globalThis.MutationObserver = Real;
      }
    });

    it('releases listeners, timer and observer once the app mounts', async () => {
      const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
      const clear = vi.spyOn(globalThis, 'clearTimeout');

      installBootWatchdog();
      const root = parseRoot();
      mountApp();
      await flushObservers();

      expect(disconnect).toHaveBeenCalled();
      expect(clear).toHaveBeenCalled();

      // Behavioural oracle: with the capture-phase listeners gone, nothing
      // can render a fallback any more. Any silently-failed removal (a
      // dropped `true` capture flag, a deleted call site) resurrects one.
      // 振る舞いによる判定: キャプチャフェーズのリスナーが外れていれば、もう何もパネルを描画できない。
      // 削除の失敗（`true` の capture フラグの付け忘れ、呼び出し箇所の削除）が黙って起きれば、パネルが復活する。
      // 【補足】removeEventListener は登録時と同じ capture フラグを渡さないと外れない点に注意。
      root.textContent = '';
      resourceErrorEvent('http://localhost:5173/late-chunk.js');
      vi.advanceTimersByTime(60_000);

      expect(fallback()).toBeNull();
      disconnect.mockRestore();
      clear.mockRestore();
    });

    it('releases listeners once the fallback is rendered', () => {
      installBootWatchdog();
      const root = parseRoot();

      resourceErrorEvent('http://localhost:5173/main.tsx');
      expect(fallback()).not.toBeNull();

      // The box is terminal, so the watchdog is done: later failures must
      // find nothing listening.
      // パネルは終端状態なので watchdog の役目は終わり。後の失敗を待ち受けるものは何も無いこと。
      root.textContent = '';
      resourceErrorEvent('http://localhost:5173/other-chunk.js');
      vi.advanceTimersByTime(60_000);

      expect(fallback()).toBeNull();
    });

    // 【補足】observer を仕込む前（DOMContentLoaded 時点）に既にアプリがマウント済みでも、解放されることを検証。
    it('uninstalls when the app mounted before the observer installed', async () => {
      installBootWatchdog();
      document.body.insertAdjacentHTML(
        'beforeend',
        '<div id="root"><div data-app></div></div>',
      );
      document.dispatchEvent(new Event('DOMContentLoaded'));

      const root = document.getElementById('root') as HTMLElement;
      root.textContent = '';
      resourceErrorEvent('http://localhost:5173/late-chunk.js');
      vi.advanceTimersByTime(60_000);

      expect(fallback()).toBeNull();
    });
  });
});
