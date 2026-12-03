import { vi } from 'vitest';

// 【補足】このファイルの役割: Web Shell の全テストの前に実行される共通セットアップ
// （packages/web-shell/vitest.config.ts の `setupFiles: ['./test/setup.ts']` で指定）。
// jsdom に欠けているブラウザ API（ResizeObserver、scrollIntoView、Range の矩形取得、clipboard、
// matchMedia、mediaDevices）を最小限のスタブで補い、React の act 環境フラグを立てる。
// 本物の実装が存在する環境では上書きしないよう、すべて「無ければ入れる」形になっている。
// この設定が正しく入っているかは client/test/setup.test.ts が検証している。

// Keep catalog and synchronous rendering tests independent of chunk timing.
// 翻訳カタログを使うテストや同期描画のテストが、チャンク（分割バンドル）の読み込みタイミングに左右されないようにする。
// 【補足】本番では i18n-catalogs.js が言語ごとに動的 import（遅延読み込み）するが、テストでは
// 全カタログを即時に読み込む eager 版に差し替える。vi.mock はモジュールの解決自体を置き換える仕組み。
vi.mock('../i18n-catalogs.js', () => import('../i18n-catalogs.eager.js'));

// 【補足】React 18+ に「ここはテスト環境なので、act() の外で状態更新したら警告を出せ」と伝えるフラグ。
// これが無いと act 漏れの警告が出なくなり、非同期更新の取りこぼしに気づけない。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const globalWithDom = globalThis as typeof globalThis & {
  Element?: typeof Element;
  Range?: typeof Range;
  ResizeObserver?: typeof ResizeObserver;
};

function createEmptyDOMRect(): DOMRect {
  if (typeof DOMRect === 'function') {
    return new DOMRect(0, 0, 0, 0);
  }

  return {
    bottom: 0,
    height: 0,
    left: 0,
    right: 0,
    top: 0,
    width: 0,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

function createEmptyDOMRectList(): DOMRectList {
  return {
    length: 0,
    item: () => null,
  } as DOMRectList;
}

if (typeof globalWithDom.ResizeObserver === 'undefined') {
  globalWithDom.ResizeObserver = class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as typeof ResizeObserver;
}

if (
  typeof globalWithDom.Element !== 'undefined' &&
  !globalWithDom.Element.prototype.scrollIntoView
) {
  globalWithDom.Element.prototype.scrollIntoView = () => {};
}

// jsdom implements getClientRects()/getBoundingClientRect() on Element but not
// on Range. CodeMirror's `measureTextSize` calls them on a text Range from a
// `requestAnimationFrame` measure pass, so in jsdom that async callback throws
// `TypeError: getClientRects is not a function`. Vitest surfaces it as an
// *unhandled error* that fails the whole run (exit 1) even when every test
// passes — and because it depends on rAF timing, it's flaky. Return empty
// geometry (CodeMirror already handles the no-layout case).
//
// 日本語
// jsdom は Element には getClientRects()/getBoundingClientRect() を実装しているが、Range には実装していない。
// CodeMirror の `measureTextSize` は `requestAnimationFrame` の計測パスの中でテキスト Range に対して
// これらを呼ぶため、jsdom ではその非同期コールバックが
// `TypeError: getClientRects is not a function` を投げる。Vitest はこれを「未処理エラー（unhandled error）」
// として扱い、全テストが成功していても実行全体を失敗（exit 1）させる。しかも rAF のタイミング次第なので
// 不安定（flaky）になる。そこで空のジオメトリを返す（CodeMirror はレイアウト無しのケースを既に扱える）。
// 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。既存実装があれば上書きしない。
if (typeof globalWithDom.Range !== 'undefined') {
  const rangePrototype = globalWithDom.Range.prototype as Range & {
    getBoundingClientRect?: () => DOMRect;
    getClientRects?: () => DOMRectList;
  };

  rangePrototype.getBoundingClientRect ??= createEmptyDOMRect;
  rangePrototype.getClientRects ??= createEmptyDOMRectList;
}

// 【補足】以下は jsdom に無い（または一部の環境で無い）API のスタブ:
// - navigator.clipboard.writeText: コピー機能のテスト用。常に成功する vi.fn()。
// - window.matchMedia: ダークモードやモバイル判定のメディアクエリ用。常に matches: false。
// - navigator.mediaDevices.getUserMedia: 音声入力等。モックし忘れたテストで気づけるよう明示的に reject する。
if (typeof navigator !== 'undefined' && !navigator.clipboard) {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: vi.fn(() => Promise.resolve()),
    },
  });
}

if (typeof window !== 'undefined' && !window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

if (typeof navigator !== 'undefined' && !navigator.mediaDevices) {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: vi.fn(() =>
        Promise.reject(new Error('getUserMedia is not mocked for this test')),
      ),
    },
  });
}
