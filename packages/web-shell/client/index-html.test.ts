// 【補足】このファイルの役割: client/index.html（Web Shell の入口 HTML）の中身を検証するテスト。
// 主に次の 2 種類:
// 1. index.html のインラインスクリプトを文字列として抜き出し（extractInlineScript）、
//    Function コンストラクタで偽の performance / localStorage / document を引数に渡して実行する単体テスト。
//    - 「React performance measure guard」: React 19 開発モードが performance.measure() に大量の
//      詳細データ（detail）を渡してメモリ不足（OOM）で落ちる問題を防ぐラッパー。
//    - 「brand pre-paint script」: 白ラベル（ブランド名・ロゴ変更）設定を初回描画前に適用するスクリプト。
// 2. HTML 内の要素の順序・属性を正規表現や indexOf で固定する「契約（contract）」テスト。
// 関連: client/index-html-boot.test.ts（起動ウォッチドッグを jsdom で実行して検証）。
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { extractInlineScript, readIndexHtml } from './test/indexHtmlTestUtils';

function extractMeasureScript(): string {
  return extractInlineScript('performance.measure =');
}

// 【補足】ガードスクリプトを偽の performance オブジェクトに対して実行し、ラップ後の performance を返す。
// `Function('performance', 'DOMException', script)` は「引数名 performance, DOMException を持ち、
// 本体が script の関数」を動的に作る（eval に近い）。グローバルの代わりに偽物を注入できる。
function installMeasureGuard(
  measure: (...args: unknown[]) => unknown,
  clearMeasures?: () => void,
): Performance {
  const script = extractMeasureScript();
  const performance = { measure, clearMeasures };
  Function('performance', 'DOMException', script)(performance, DOMException);
  return performance as Performance;
}

// 【補足】React 19 の開発モードは、コンポーネントのプロパティ詳細を performance.measure() の
// detail に載せる。ブラウザはそれを複製（structured clone）して保持し続けるため、長い会話記録
// （transcript）を表示すると数 GB に膨らんでタブが落ちる。ガードは React 由来の measure から
// detail だけ取り除き、さらに一定数（16384 件）ごとに clearMeasures() でタイムラインを消去する。
describe('React performance measure guard', () => {
  // 【補足】React の devtools 用 detail（5 万要素の配列を含む）が null に置き換えられて本来の
  // measure に渡され、start/end（計測時間）は保たれること、呼び出し元の options は書き換えないことを検証。
  it('removes React component detail before calling the native measure', () => {
    const measure = vi.fn(() => 'measure');
    const performance = installMeasureGuard(measure);
    const options = {
      start: 1,
      end: 2,
      detail: {
        devtools: {
          track: 'Components ⚛',
          properties: [['transcript', new Array(50_000).fill('block')]],
        },
      },
    };

    const result = performance.measure('WebShell', options);
    const forwardedOptions = measure.mock.calls[0]?.[1] as
      | PerformanceMeasureOptions
      | undefined;

    expect(result).toBe('measure');
    expect(forwardedOptions?.start).toBe(1);
    expect(forwardedOptions?.end).toBe(2);
    expect(forwardedOptions?.detail === null).toBe(true);
    expect(options.detail.devtools.properties).toHaveLength(1);
  });

  // 【補足】アプリ自身の計測（devtools キーの無い detail）はそのまま渡すことを検証。
  it('preserves non-React performance measure detail', () => {
    const measure = vi.fn(() => 'measure');
    const performance = installMeasureGuard(measure);
    const options = {
      start: 1,
      end: 2,
      detail: { source: 'web-shell' },
    };

    performance.measure('custom-measure', options);

    expect(measure).toHaveBeenCalledWith('custom-measure', options);
  });

  it('strips detail from any React devtools track, not just Components', () => {
    const measure = vi.fn(() => 'measure');
    const performance = installMeasureGuard(measure);
    const options = {
      start: 1,
      end: 2,
      detail: { devtools: { track: 'Blocking', properties: [['k', 'v']] } },
    };

    performance.measure('React', options);

    expect(
      (measure.mock.calls[0]?.[1] as PerformanceMeasureOptions).detail,
    ).toBeNull();
  });

  // 【補足】一番重要なテスト。次の点を順に検証する:
  // 1. React の measure が 16384 件目でちょうど clearMeasures() が呼ばれる（1 件早くない）。
  // 2. clearMeasures は引数なし・this が performance で呼ばれる（bind しないと Illegal invocation）。
  // 3. 消去後もカウントは繰り返し動き、2 周目でも再消去される（1 回きりではない）。
  // 4. React 以外の measure はカウントされず、options オブジェクトもそのまま（同一参照・同一値）渡る。
  // 5. React とアプリの measure が交互に来てもカウンタはリセットされない。
  // 6. メソッドを変数に取り出して呼んでも（this が外れても）本来の measure に届く。
  it('clears the measure timeline on a budget so entries cannot accumulate', () => {
    const measureThis: unknown[] = [];
    const measure = vi.fn(function (this: unknown): string {
      measureThis.push(this);
      return 'measure';
    });
    const clearThis: unknown[] = [];
    const clearMeasures = vi.fn(function (this: unknown) {
      clearThis.push(this);
    });
    const fakePerformance = installMeasureGuard(measure, clearMeasures);
    // The real flood mixes lane/scheduler tracks and measure names, so drive
    // a mixed flood: the budget must count every React devtools measure
    // regardless of track or name.
    // （訳）実際の大量発生ではレーン/スケジューラのトラックや計測名が混在するので、混ぜて流す。
    // 予算（budget）はトラックや名前に関係なく React devtools の measure をすべて数えなければならない。
    const tracks = ['Blocking', 'Transition', 'Suspense', 'Components ⚛'];
    const names = ['⏱ lane', '⏱ render', '⏱ commit'];
    const reactName = (index: number): string => names[index % names.length];
    let reactDriven = 0;
    const driveReact = (count: number): void => {
      for (let i = 0; i < count; i += 1) {
        fakePerformance.measure(reactName(reactDriven), {
          start: 1,
          end: 2,
          detail: { devtools: { track: tracks[reactDriven % tracks.length] } },
        });
        reactDriven += 1;
      }
    };

    // The clear fires at exactly the budget, not one measure early.
    // （訳）消去はちょうど予算に達した時点で発生し、1 件早くはならない。
    driveReact(16383);
    expect(clearMeasures).not.toHaveBeenCalled();
    driveReact(1);
    expect(clearMeasures).toHaveBeenCalledTimes(1);
    // The timeline is cleared with no name filter (React never names its
    // measures) and with the performance object as receiver (a detached
    // brand-checked clearMeasures throws Illegal invocation).
    // （訳）タイムラインは名前で絞らずに消去する（React は measure に固定名を付けないため）。
    // また this（レシーバー）は performance オブジェクトでなければならない（ブラウザ組み込みの
    // clearMeasures は this を検査するので、切り離して呼ぶと Illegal invocation が投げられる）。
    expect(clearMeasures).toHaveBeenCalledWith();
    expect(clearThis).toEqual([fakePerformance]);
    // Every React measure is still forwarded with its name preserved and its
    // detail stripped — including the one that triggers the clear.
    // （訳）React の measure はすべて、名前を保ったまま detail を取り除いて転送される。
    // 消去のきっかけになった 1 件も例外ではない。
    expect(measure).toHaveBeenCalledTimes(16384);
    expect(measure.mock.calls[16383]).toEqual([
      reactName(16383),
      expect.objectContaining({ detail: null }),
    ]);

    // The clear is not latched: a second full window clears again, and
    // forwarding + stripping survive past the first clear.
    // （訳）消去は 1 回で固定（latch）されない。2 周目の 16384 件でも再び消去され、
    // 1 回目の消去後も転送と detail 除去は続く。
    driveReact(16384);
    expect(clearMeasures).toHaveBeenCalledTimes(2);
    expect(measure).toHaveBeenCalledTimes(32768);
    expect(measure.mock.calls[32767]).toEqual([
      reactName(32767),
      expect.objectContaining({ detail: null }),
    ]);

    // A full window of non-React measures neither counts toward the budget
    // nor is dropped or stripped after a clear.
    // （訳）React 以外の measure は 1 周分流しても予算に数えられず、消去後に捨てられたり
    // detail を除去されたりもしない。
    const customOptions = { start: 1, end: 2, detail: { source: 'web-shell' } };
    for (let i = 0; i < 16384 - 1; i += 1) {
      fakePerformance.measure('custom-measure', customOptions);
    }
    // The wrapper's return value passes through like the native call's.
    // （訳）ラッパーの戻り値は、本来の呼び出しと同じようにそのまま返る。
    const customResult = fakePerformance.measure(
      'custom-measure',
      customOptions,
    );
    expect(clearMeasures).toHaveBeenCalledTimes(2);
    expect(customResult).toBe('measure');
    expect(measure).toHaveBeenCalledTimes(49152);
    // Identity: the non-React options object is forwarded as-is.
    // （訳）同一性: React 以外の options オブジェクトは同じ参照のまま転送される。
    expect(measure.mock.calls[49151]?.[0]).toBe('custom-measure');
    expect(measure.mock.calls[49151]?.[1]).toBe(customOptions);
    // Value survival, not just reference: an in-place strip of the caller's
    // options object must fail here.
    // （訳）参照だけでなく値も残っていることを確認する。呼び出し元の options をその場で
    // 書き換えて detail を消すような実装はここで失敗しなければならない。
    expect(
      (measure.mock.calls[49151]?.[1] as PerformanceMeasureOptions).detail,
    ).toEqual({ source: 'web-shell' });

    // Mixed app + React traffic still reaches the budget: interleaved
    // non-React measures must not reset the counter.
    // （訳）アプリと React の measure が混ざっても予算に到達する。間に挟まる React 以外の
    // measure がカウンタをリセットしてはいけない。
    for (let i = 0; i < 16384; i += 1) {
      driveReact(1);
      fakePerformance.measure('custom-measure', customOptions);
    }
    expect(clearMeasures).toHaveBeenCalledTimes(3);

    // A detached wrapper call still reaches the native measure bound to the
    // performance object (both captures keep their .bind(performance)).
    // （訳）ラッパーを切り離して呼んでも、performance に束縛された本来の measure に届く
    // （measure と clearMeasures の両方を .bind(performance) して保持しているため）。
    const detachedMeasure = fakePerformance.measure as (
      ...args: unknown[]
    ) => unknown;
    detachedMeasure('detached', {
      start: 1,
      end: 2,
      detail: { devtools: { track: 'Blocking' } },
    });
    expect(measure).toHaveBeenCalledTimes(81921);
    expect(measureThis.every((receiver) => receiver === fakePerformance)).toBe(
      true,
    );
  });

  // 【補足】clearMeasures が無い古い環境でも、予算到達時に例外を出さず計測を続けることを検証。
  it('keeps measuring when clearMeasures is unavailable', () => {
    const measure = vi.fn(() => 'measure');
    const performance = installMeasureGuard(measure);
    const options = {
      start: 1,
      end: 2,
      detail: { devtools: { track: 'Blocking' } },
    };

    expect(() => {
      for (let i = 0; i < 16384 + 1; i += 1) {
        performance.measure('⏱ lane', options);
      }
    }).not.toThrow();
    expect(measure).toHaveBeenCalledTimes(16384 + 1);
  });

  // 【補足】options 無し・null・開始マーク名の文字列・detail 無しといった標準的な呼び方は、
  // 引数をそのまま本来の measure に渡すことを検証（ラッパーが通常の使い方を壊さない）。
  it('forwards standard measure shapes untouched', () => {
    const measure = vi.fn(() => 'measure');
    const performance = installMeasureGuard(measure);
    const bareMeasure = performance.measure as (
      name: string,
      options?: unknown,
    ) => unknown;
    const options = { start: 1, end: 2 };

    expect(() => {
      bareMeasure('plain');
      bareMeasure('null-options', null);
      bareMeasure('string-mark', 'start-mark');
      bareMeasure('detail-less', options);
    }).not.toThrow();

    expect(bareMeasure('return-check', options)).toBe('measure');
    expect(measure.mock.calls[0]).toEqual(['plain']);
    expect(measure.mock.calls[1]).toEqual(['null-options', null]);
    expect(measure.mock.calls[2]).toEqual(['string-mark', 'start-mark']);
    expect(measure.mock.calls[3]).toEqual(['detail-less', options]);
  });

  // 【補足】performance 自体が無い、または measure が無い環境ではスクリプトが何もせず、例外も出さない。
  it('does not touch environments without performance.measure', () => {
    const script = extractMeasureScript();
    const install = (performance: unknown): void => {
      Function(
        'performance',
        'DOMException',
        script,
      )(performance, DOMException);
    };

    expect(() => install(undefined)).not.toThrow();
    expect(() => install({})).not.toThrow();
  });
});

// 【補足】白ラベル（settings.json の ui.brand）のタイトル・ロゴを、React 起動前（初回描画前）に
// localStorage のキャッシュから適用するインラインスクリプトのテスト。キャッシュは main.tsx が書き込む。
// これが無いと、名前を変えた配布版でも毎回一瞬「Qwen Code」のタイトルとロゴが表示されてしまう。
describe('brand pre-paint script', () => {
  const BUILT_IN_TITLE = 'Qwen Code Web chat';
  const BUILT_IN_ICON = 'data:image/svg+xml,BUILT-IN';

  function runBrandScript(stored: string | null): {
    title: string;
    iconHref: string;
  } {
    const script = extractInlineScript('qwen-code-web-shell-brand');
    const icon = { href: BUILT_IN_ICON };
    const document = {
      title: BUILT_IN_TITLE,
      querySelector: (selector: string) =>
        selector === 'link[rel="icon"]' ? icon : null,
    };
    const localStorage = {
      getItem: (key: string) => {
        // The inline script must ask for exactly this key — a drift between
        // index.html's literal and main.tsx's BRAND_STORAGE_KEY silently
        // disables the pre-paint cache, and an argument-ignoring stub would
        // never catch it.
        // （訳）インラインスクリプトはちょうどこのキーを要求しなければならない。index.html の
        // 文字列と main.tsx の BRAND_STORAGE_KEY がずれると事前適用キャッシュが静かに無効になり、
        // 引数を無視するスタブではそれを検出できないため、キーを照合している。
        if (key !== 'qwen-code-web-shell-brand') return null;
        return stored;
      },
    };
    Function('localStorage', 'document', script)(localStorage, document);
    return { title: document.title, iconHref: icon.href };
  }

  it('applies a cached title and logo before first paint', () => {
    const result = runBrandScript(
      JSON.stringify({
        title: 'QiuQiu Code Web chat',
        logo: 'data:image/svg+xml,CACHED',
      }),
    );

    expect(result.title).toBe('QiuQiu Code Web chat');
    expect(result.iconHref).toBe('data:image/svg+xml,CACHED');
  });

  it('applies the title alone when the cache holds no logo', () => {
    const result = runBrandScript(
      JSON.stringify({ title: 'QiuQiu Code Web chat' }),
    );

    expect(result.title).toBe('QiuQiu Code Web chat');
    expect(result.iconHref).toBe(BUILT_IN_ICON);
  });

  // 【補足】キャッシュが無い（初回）場合と、壊れた JSON の場合は組み込みのタイトル・ロゴのまま。
  // 壊れたキャッシュで例外が出てページ表示が止まらないことも兼ねて確認している。
  it('leaves the built-in title and logo alone on a first-ever load', () => {
    expect(runBrandScript(null)).toEqual({
      title: BUILT_IN_TITLE,
      iconHref: BUILT_IN_ICON,
    });
  });

  it('leaves the built-in title and logo alone when the cache is corrupt', () => {
    expect(runBrandScript('{not json')).toEqual({
      title: BUILT_IN_TITLE,
      iconHref: BUILT_IN_ICON,
    });
  });
});

describe('built-in brand document contract', () => {
  // A deployment that configures no brand must get exactly the shell it got
  // before branding was configurable. These two literals are what the
  // pre-paint script and main.tsx fall back to, so they are pinned here rather
  // than left to a visual diff.
  // （訳）ブランドを設定しない配布では、ブランド変更機能ができる前とまったく同じ画面にならなければ
  // ならない。この 2 つの文字列（タイトルとファビコン）は事前適用スクリプトと main.tsx の
  // フォールバック先なので、見た目の差分確認に任せずここで固定する。
  it('ships the built-in document title', () => {
    expect(readIndexHtml()).toContain('<title>Qwen Code Web chat</title>');
  });

  it('ships the built-in favicon as an inline data URI', () => {
    const html = readIndexHtml();
    const href = /rel="icon"[^>]*href="([^"]+)"/s.exec(html)?.[1];

    expect(href?.startsWith('data:image/svg+xml,')).toBe(true);
    // The Qwen mark's blue, percent-encoded.
    // （訳）Qwen ロゴの青色（#082DFF）をパーセントエンコードしたもの（# → %23）。
    expect(href).toContain('%23082DFF');
  });

  // The brand script swaps the icon link's href, so it must run after that
  // element is parsed — earlier and querySelector finds nothing to swap, which
  // silently degrades to "the favicon updates one load late". The script's own
  // unit tests cannot catch this: they hand it a document that already has the
  // link. Pinned against the real file for the same reason the watchdog order
  // below is.
  // （訳）ブランドスクリプトはアイコン <link> の href を差し替えるので、その要素がパースされた後に
  // 実行される必要がある。先に実行されると querySelector が何も見つけられず、「ファビコンの更新が
  // 1 回分遅れる」という気づきにくい劣化になる。スクリプト自体の単体テストは最初から link がある
  // 文書を渡すので検出できない。下のウォッチドッグの順序と同じ理由で、本物のファイルに対して固定する。
  it('applies the cached brand after the icon link is parsed', () => {
    const html = readIndexHtml();

    expect(html.indexOf('qwen-code-web-shell-brand')).toBeGreaterThan(
      html.indexOf('rel="icon"'),
    );
  });

  it('applies the cached brand after the title is parsed', () => {
    const html = readIndexHtml();

    expect(html.indexOf('qwen-code-web-shell-brand')).toBeGreaterThan(
      html.indexOf('<title>'),
    );
  });
});

describe('iOS home-screen document contract', () => {
  // Outside the EU-only iOS 17.4+ manifest install path, Add-to-Home-Screen
  // reads the apple-* tags rather than the manifest: a missing icon link
  // leaves a page screenshot as the home-screen icon, and a missing capable
  // meta launches the installed app as a browser tab.
  // （訳）EU 限定の iOS 17.4+ のマニフェスト経由インストール以外では、「ホーム画面に追加」は
  // マニフェスト（manifest.webmanifest）ではなく apple-* タグを読む。アイコンの link が無いと
  // ページのスクリーンショットがホーム画面アイコンになり、capable の meta が無いとインストールした
  // アプリが（全画面アプリではなく）ブラウザのタブとして起動してしまう。

  it('points apple-touch-icon at a committed public PNG', () => {
    const href = /rel="apple-touch-icon"[^>]*href="([^"]+)"/.exec(
      readIndexHtml(),
    )?.[1];

    expect(href).toBe('/assets/icon-192.png');
    expect(existsSync(resolve(__dirname, 'public', href!.slice(1)))).toBe(true);
  });

  it('declares standalone launch for iOS and legacy Android', () => {
    const html = readIndexHtml();

    expect(html).toMatch(
      /<meta\s+name="apple-mobile-web-app-capable"\s+content="yes"\s*\/>/,
    );
    expect(html).toMatch(
      /<meta\s+name="mobile-web-app-capable"\s+content="yes"\s*\/>/,
    );
  });

  // black-translucent forces white status-bar text even on the light theme;
  // the opaque black bar stays readable in both themes.
  // （訳）black-translucent だとライトテーマでもステータスバーの文字が白に固定されて読めなくなる。
  // 不透明な黒いバー（black）ならどちらのテーマでも読める。
  it('uses an opaque status bar readable in both themes', () => {
    expect(readIndexHtml()).toMatch(
      /<meta\s+name="apple-mobile-web-app-status-bar-style"\s+content="black"\s*\/>/,
    );
  });

  it('labels the home-screen icon with the manifest short_name', () => {
    const title =
      /name="apple-mobile-web-app-title"[^>]*content="([^"]+)"/.exec(
        readIndexHtml(),
      )?.[1];
    const manifest = JSON.parse(
      readFileSync(resolve(__dirname, 'public/manifest.webmanifest'), 'utf8'),
    ) as { short_name: string };

    expect(title).toBe(manifest.short_name);
  });
});

describe('boot watchdog document contract', () => {
  // The watchdog detects a mount as "#root has a first element child that is
  // not the fallback box". A static child shipped in the HTML — a boot
  // spinner, say — reads as already-mounted, which disables the watchdog
  // outright: no immediate fallback on a module failure, no timeout
  // fallback, exactly the white screen this feature exists to replace. No
  // boot-watchdog unit test can catch that, because they all build their own
  // #root; pin it against the real document instead.
  // （訳）ウォッチドッグは「#root にフォールバック枠以外の最初の子要素がある」ことをマウント完了と
  // みなす。HTML に静的な子要素（例えば起動中スピナー）を入れると最初からマウント済みと判定され、
  // ウォッチドッグが完全に無効になる。モジュール失敗時の即時フォールバックも、タイムアウト時の
  // フォールバックも出ず、この機能が置き換えるはずの「真っ白な画面」そのものになる。ウォッチドッグの
  // 単体テストは各自 #root を作るので検出できず、本物の文書に対して固定する。
  it('ships an empty #root', () => {
    const root = /<div id="root"[^>]*>([\s\S]*?)<\/div>/.exec(readIndexHtml());

    expect(root).not.toBeNull();
    expect(root?.[1]).toMatch(/^\s*$/);
  });

  // The watchdog is deliberately installed before #root is parsed so it is
  // already listening while the module graph loads. If a future edit moves
  // it after #root the DOMContentLoaded deferral becomes dead code, so the
  // boot-watchdog suite must keep exercising the install-before-#root order.
  // （訳）ウォッチドッグは、モジュール群の読み込み中から監視できるよう、意図的に #root のパース前に
  // 組み込まれている。将来の編集で #root の後ろへ移すと DOMContentLoaded まで遅延させる処理が
  // 使われないコードになるため、起動ウォッチドッグのテストが「#root より前に組み込む」順序を
  // 検証し続けられるよう、ここでその順序を固定する。
  it('installs the watchdog before #root is parsed', () => {
    const html = readIndexHtml();

    expect(html.indexOf('data-boot-fallback')).toBeLessThan(
      html.indexOf('<div id="root">'),
    );
  });
});
