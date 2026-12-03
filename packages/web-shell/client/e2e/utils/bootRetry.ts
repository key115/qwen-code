import type { Page, Request } from '@playwright/test';

// 【補足】このファイルの役割: Playwright のテスト中、開発サーバーからのモジュール読み込みが
// 一時的なネットワーク中断で失敗してブートが止まった場合に、ページを自動リロードする仕組み。
// utils/mockDaemon.ts の installMockDaemon() から必ず呼ばれるため、ほぼ全 E2E テストに効く。
// 挙動の契約は utils/bootRetryScenarios.ts（web-shell.boot-retry*.spec.ts から実行）で検証される。

/**
 * Delay before each successive reload of a failing boot.
 *
 * The aborts arrive in storms, not one at a time: every in-flight request dies
 * together, and the notifier can keep firing for several seconds. Retrying
 * immediately spends the whole budget inside the storm that caused the first
 * failure — run 42546153793 stranded a boot whose three attempts started at
 * 01:55:24.631, :25.536 and :27.599 while the aborts covered :24–:27. Spacing
 * the attempts is what lands one after the storm has passed.
 *
 * The ladder waits 5.5 s in total, which has to fit inside the 20 s `expect`
 * budget the rest of the suite asserts visibility with.
 *
 * 日本語
 * 失敗し続けるブートを連続してリロードする際の、各回の待ち時間。
 *
 * 中断は 1 件ずつではなく「嵐（storm）」として来る。実行中の要求がまとめて失敗し、通知は数秒間
 * 発火し続けることがある。すぐに再試行すると、最初の失敗を起こした嵐の中で予算をすべて使い切る。
 * 実例: run 42546153793 では 3 回の試行が 01:55:24.631、:25.536、:27.599 に始まったが、
 * 中断は :24〜:27 をカバーしており、ブートは立ち往生した。試行の間隔を空けてこそ、嵐が過ぎた後に
 * 1 回を着地させられる。
 *
 * 段（ladder）の待ち時間は合計 5.5 秒で、スイートの他の部分が表示確認に使う
 * 20 秒の `expect` 予算に収まっていなければならない。
 * 【補足】`as const` で readonly のタプル型（[500, 1500, 3500]）として固定している。
 */
export const BOOT_RELOAD_BACKOFF_MS = [500, 1_500, 3_500] as const;

/** Reloads allowed for one tab whose boot keeps failing. （ブートが失敗し続けるタブ 1 つに許すリロード回数） */
export const MAX_BOOT_RELOADS = BOOT_RELOAD_BACKOFF_MS.length;

// 【補足】インストール済みのページを記録する。WeakSet なのでページが破棄されれば自動的に
// 参照が消え、メモリリークにならない。
const installedPages = new WeakSet<Page>();

/**
 * Reload a boot that a transient request abort killed.
 *
 * A dev-server boot is a few hundred module requests. Chromium aborts every
 * in-flight request with net::ERR_NETWORK_CHANGED when its network-change
 * notifier fires — every minute or two on a busy pool host — so a boot that
 * spans one of those events never finishes and index.html's boot watchdog
 * shows "failed to load" instead.
 *
 * The failure is read from Playwright's request events rather than from the
 * page: a module that cannot load is a failed `script` request on every
 * engine, while whether the browser also dispatches an `error` the page can
 * observe is engine-specific — WebKit does not deliver one to a listener an
 * init script installed.
 *
 * 日本語
 * 一時的な要求の中断で死んだブートをリロードする。
 *
 * 開発サーバーでのブートは数百のモジュール要求から成る。Chromium はネットワーク変更通知が
 * 発火すると（混雑したプールのホストでは 1〜2 分ごと）実行中の要求をすべて
 * net::ERR_NETWORK_CHANGED で中断する。そのためこの出来事をまたぐブートは完了せず、
 * index.html のブート watchdog が代わりに "failed to load" を表示する。
 *
 * 失敗はページからではなく Playwright の request イベントから読み取る。読み込めないモジュールは
 * どのエンジンでも失敗した `script` 要求として現れるが、ページから観測できる `error` イベントを
 * ブラウザが送るかどうかはエンジン依存である。WebKit は init script が登録したリスナーに届けない。
 *
 * 【補足】処理の流れ:
 *   1. request: 各要求に、発行時点のブート番号を記録する
 *   2. response: メインフレームのドキュメント応答でブート番号を進め、待機中のリロードを取り消す
 *   3. requestfailed: 現在のブートのメインフレームのスクリプトが失敗したら failedBoot に記録
 *   4. load: そのブートが失敗していれば、予算内でバックオフ後にリロードを予約する
 *      （失敗していなければ予算をリセット）
 */
export async function installBootRetry(page: Page): Promise<void> {
  // A spec that installs a second (peer) daemon on the same page calls this
  // again; two sets of listeners would spend the budget twice.
  // 同じページに 2 台目（ピア）のデーモンを導入する spec はこれを再度呼ぶ。
  // リスナーが 2 組あると予算を 2 倍消費してしまうので、2 回目以降は何もしない。
  if (installedPages.has(page)) return;
  installedPages.add(page);

  const mainFrame = (request: Request): boolean =>
    request.frame() === page.mainFrame();
  // The main frame survives navigation, so requests from the document being
  // left keep arriving after the next boot started — a pending import is
  // cancelled by the navigation and reports as a failed script then. Stamp
  // each request with the boot it was issued in and ignore later boots' views
  // of it.
  // メインフレームはナビゲーションをまたいで存続するので、離脱中のドキュメントからの要求は、
  // 次のブートが始まった後も届き続ける。保留中の import はナビゲーションでキャンセルされ、
  // その時点で失敗したスクリプトとして報告される。そこで各要求に発行時のブート番号を刻み、
  // 後のブートからはそれを無視する。
  let boot = 0;
  let failedBoot = -1;
  const bootOf = new WeakMap<Request, number>();
  let reloads = 0;
  let pendingReload: ReturnType<typeof setTimeout> | null = null;

  page.on('request', (request) => {
    bootOf.set(request, boot);
  });
  // Advance on the document's response rather than its request: the outgoing
  // document keeps running while the next response is pending, and a request
  // it starts in that window belongs to the page being left, not the one that
  // is about to commit.
  // ブート番号はドキュメントの要求ではなく応答で進める。次の応答を待つ間も離脱中のドキュメントは
  // 動き続けており、その間に始めた要求はこれからコミットされるページではなく、離脱するページに属するため。
  page.on('response', (response) => {
    const request = response.request();
    if (mainFrame(request) && request.resourceType() === 'document') {
      boot += 1;
      // The backoff opens a window the immediate reload did not have: a
      // navigation the test drives while a reload is waiting supersedes it,
      // and the stale timer would otherwise reload the new destination.
      // バックオフにより、即時リロードには無かった時間窓が生じる。リロード待機中にテストが
      // 行ったナビゲーションはそのリロードより優先されるべきで、古いタイマーを残すと
      // 新しい遷移先をリロードしてしまう。
      if (pendingReload !== null) {
        clearTimeout(pendingReload);
        pendingReload = null;
      }
    }
  });
  page.on('requestfailed', (request) => {
    if (!mainFrame(request) || request.resourceType() !== 'script') return;
    if (bootOf.get(request) !== boot) return;
    failedBoot = boot;
  });
  page.on('load', () => {
    if (failedBoot !== boot) {
      // An undisturbed boot hands the budget back to the next navigation.
      // 問題なく終わったブートは、予算を次のナビゲーションに返す。
      reloads = 0;
      return;
    }
    // An abort of a non-essential script still costs one reload; the budget
    // caps that, and the next healthy load returns it.
    // 必須でないスクリプトの中断でもリロードを 1 回消費する。予算がその上限となり、
    // 次の正常な load で予算は戻る。
    if (reloads >= MAX_BOOT_RELOADS) return;
    const delay = BOOT_RELOAD_BACKOFF_MS[reloads];
    reloads += 1;
    // Reload after the load the test awaited, so its navigation has settled,
    // then wait out the rest of the storm before spending the next attempt.
    // テストが待っていた load の後にリロードするので、そのナビゲーションは落ち着いている。
    // さらに次の試行を使う前に、嵐の残りをやり過ごす。
    // 【補足】page.reload() の失敗（ページが閉じられた等）は握りつぶす。void は Promise を
    // 意図的に待たないことを示す。
    pendingReload = setTimeout(() => {
      pendingReload = null;
      void page.reload().catch(() => {});
    }, delay);
  });
}
