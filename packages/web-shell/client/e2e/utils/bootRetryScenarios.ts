import { expect, type Page, type TestInfo } from '@playwright/test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  BOOT_RELOAD_BACKOFF_MS,
  installBootRetry,
  MAX_BOOT_RELOADS,
} from './bootRetry';
import { createWebShellDaemonScenario, installMockDaemon } from './mockDaemon';

// 【補足】このファイルの役割: ブート再試行（bootRetry.ts の installBootRetry）の契約を検証する
// テストシナリオ集。web-shell.boot-retry.spec.ts（デスクトップ）と
// web-shell.boot-retry.mobile.spec.ts（モバイル）が bootRetryScenarios を for で回して test() を登録する。
// 各シナリオは page.route() で特定のスクリプト取得を失敗（abort）させ、
// 「リロードで回復するか」「回数上限で止まるか」「無関係な失敗でリロードしないか」を確かめる。

// 【補足】ブート完了の判定に使うセレクター。ゲート画面（data-web-shell-gate）ではない
// 本体のシェルルートが表示されたらブート成功とみなす。

const SHELL = '[data-web-shell-root]:not([data-web-shell-gate])';
// The initial document plus one per allowed reload. Derived so the budget and
// the counts that pin it cannot drift apart.
// 初回のドキュメント読み込み＋許可されたリロード回数ぶん。予算（上限）と、それを固定する
// 期待回数とがずれないよう、定数から導出している。
const BOOT_ATTEMPTS = MAX_BOOT_RELOADS + 1;
// Long enough that a further reload would have become observable: the last
// backoff is the longest wait the harness can still be sitting in.
// 追加のリロードが起きていれば観測できるだけの長さ。最後のバックオフが、
// ハーネスが待機中であり得る最長の待ち時間だからである。
const RELOAD_QUIET_WINDOW_MS = Math.max(...BOOT_RELOAD_BACKOFF_MS) + 1_000;
// A reload the harness should never have scheduled is now deferred by the
// first backoff, so a count read at the load event would miss it.
// 本来予約されるべきでないリロードも、今は最初のバックオフ分だけ遅れて実行される。
// そのため load イベント時点で回数を読むと見逃してしまう（だからこの待ち時間を設ける）。
const SPURIOUS_RELOAD_WINDOW_MS = BOOT_RELOAD_BACKOFF_MS[0] + 500;
// Every mount assertion here allows for a second full boot of the graph: the
// suite's 20 s visibility budget measures one, and a cold dev server measured
// 26 s for the first here before the reload even started.
// ここでのマウント確認はすべて、モジュールグラフ全体の 2 回目のブートを見込んでいる。
// スイート共通の 20 秒の表示待ち予算はブート 1 回分であり、コールドスタートの開発サーバーでは
// リロードが始まる前の 1 回目だけで 26 秒かかった実測がある。
const BOOT_VISIBLE_TIMEOUT_MS = 40_000;
// 【補足】ブート対象の URL。suffix で &navigation=N などを付け、別ナビゲーションとして区別する。
const ENTRY_URL = (sessionId: string, suffix = '') =>
  `/session/${sessionId}?theme=light&language=en${suffix}`;

export interface BootRetryScenario {
  title: string;
  run: (page: Page, testInfo: TestInfo) => Promise<void>;
}

/** Give the page a mocked daemon for the session these scenarios load. （これらのシナリオが読み込むセッション用に、ページへモックのデーモンを用意する） */
async function openShell(page: Page, testInfo: TestInfo) {
  const scenario = createWebShellDaemonScenario();
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  return scenario;
}

// 【補足】メインフレームのドキュメント要求（＝ナビゲーション/リロード）の URL を記録する。
// 呼び出し以降にリロードが何回起きたかを配列の長さで検証するために使う。
function trackDocuments(page: Page): string[] {
  const documents: string[] = [];
  page.on('request', (request) => {
    if (
      request.frame() === page.mainFrame() &&
      request.resourceType() === 'document'
    ) {
      documents.push(request.url());
    }
  });
  return documents;
}

/**
 * The boot-retry contract, shared by the desktop and mobile specs.
 *
 * A dev-server boot is a few hundred module requests, so a transient abort
 * (Chromium's net::ERR_NETWORK_CHANGED on a shared pool host) kills the whole
 * graph and the boot watchdog shows "failed to load" instead of the shell.
 * The harness reloads such a boot; without that, every assertion on the shell
 * times out and the shard fails on a run no diff of it caused.
 *
 * The specs call `test()` for each entry so the cases are attributed to the
 * spec file; the mobile projects collect only `*.mobile.spec.ts`, and the
 * engine independence the helper claims is only exercised if they run there.
 *
 * 日本語
 * ブート再試行の契約。デスクトップとモバイルの両 spec で共有する。
 *
 * 開発サーバーでのブートは数百のモジュール要求から成るため、一時的な中断（共有プールのホストで起きる
 * Chromium の net::ERR_NETWORK_CHANGED）がグラフ全体を壊し、ブート監視（watchdog）がシェルの
 * 代わりに "failed to load" を表示してしまう。ハーネスはそうしたブートをリロードする。それが無いと
 * シェルに対するすべてのアサーションがタイムアウトし、差分とは無関係な理由でシャードが失敗する。
 *
 * spec 側が各要素ごとに `test()` を呼ぶので、テストケースはその spec ファイルに帰属する。
 * モバイルのプロジェクトは `*.mobile.spec.ts` しか収集しないため、ヘルパーが謳う
 * 「ブラウザエンジンに依存しない」性質は、そこで実行して初めて検証される。
 */
export const bootRetryScenarios: BootRetryScenario[] = [
  {
    // 【補足】最も基本のケース: エントリモジュール main.tsx の 1 回目だけを失敗させ、
    // 1 回のリロードでシェルが表示され、フォールバック表示が出ないこと（要求は計 2 回）を確認する。
    title:
      'an aborted entry module reloads instead of stranding the boot @smoke',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);

      let entryRequests = 0;
      await page.route('**/main.tsx', async (route) => {
        entryRequests += 1;
        if (entryRequests === 1) {
          await route.abort('failed');
          return;
        }
        await route.fallback();
      });

      await page.goto(ENTRY_URL(scenario.sessionId));

      await expect(page.locator(SHELL)).toBeVisible({
        timeout: BOOT_VISIBLE_TIMEOUT_MS,
      });
      await expect(page.locator('[data-boot-fallback]')).toHaveCount(0);
      expect(entryRequests).toBe(2);
    },
  },
  {
    // A single abort is the easy case. The pool host produces storms: the
    // notifier keeps firing for seconds, so attempts queued back-to-back all
    // die inside the window that killed the first one. Reproduce that with a
    // wall-clock window rather than a fixed attempt count — only spacing the
    // retries out lands an attempt after the storm, so this pins the backoff
    // and the budget together.
    // 中断が 1 回だけなら簡単なケース。プールのホストでは「嵐（storm）」が起きる。通知が数秒間
    // 発火し続けるため、間を空けずに並べた試行は、最初の試行を殺したのと同じ時間窓の中で全滅する。
    // これを固定の試行回数ではなく実時間の窓で再現する。再試行の間隔を空けて初めて嵐の後に
    // 試行が届くので、このケースはバックオフと予算の両方をまとめて固定する。
    title: 'a boot outlasts an abort storm spanning several attempts @smoke',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);

      // Anchored to the field, not to the ladder: run 42546153793 aborted
      // scripts across four consecutive seconds. Deriving this from the
      // backoffs would shrink the storm whenever the ladder shrank, and the
      // case would keep passing while the real storm stranded the boot again.
      // The ladder has to outlast this, so shortening it turns this red.
      // バックオフの段（ladder）ではなく実地の観測値に合わせている。run 42546153793 では
      // 連続 4 秒にわたってスクリプトが中断された。バックオフから導出すると段を縮めたときに
      // 嵐も縮んでしまい、実際の嵐でブートが再び立ち往生してもこのケースは通り続けてしまう。
      // 段はこの時間より長く持ちこたえる必要があるので、段を短くするとこのテストが赤になる。
      const STORM_MS = 5_000;
      let stormEndsAt: number | null = null;
      let abortedScripts = 0;
      let entryRequests = 0;

      await page.route('**/*', async (route) => {
        const request = route.request();
        if (
          request.frame() !== page.mainFrame() ||
          request.resourceType() !== 'script'
        ) {
          await route.fallback();
          return;
        }
        if (new URL(request.url()).pathname === '/main.tsx') entryRequests += 1;
        // 【補足】`??=` は左辺が null/undefined のときだけ代入する演算子。最初のスクリプト要求の
        // 時刻から STORM_MS の間、メインフレームのスクリプトをすべて失敗させる。
        stormEndsAt ??= Date.now() + STORM_MS;
        if (Date.now() < stormEndsAt) {
          abortedScripts += 1;
          await route.abort('failed');
          return;
        }
        await route.fallback();
      });

      await page.goto(ENTRY_URL(scenario.sessionId));

      await expect(page.locator(SHELL)).toBeVisible({
        timeout: BOOT_VISIBLE_TIMEOUT_MS,
      });
      await expect(page.locator('[data-boot-fallback]')).toHaveCount(0);
      // Without these the case passes vacuously on a host where the storm
      // never bit: it would just be a normal boot.
      // これらが無いと、嵐が実際には効かなかったホストではただの通常ブートとなり、
      // ケースが中身のないまま（vacuously）通ってしまう。
      expect(abortedScripts).toBeGreaterThan(0);
      expect(entryRequests).toBeGreaterThan(1);
    },
  },
  {
    // The budget is what keeps a genuinely broken entry module from reloading
    // forever: a bounded number of attempts, then the watchdog panel is the
    // test's failure.
    // 予算（上限）があるからこそ、本当に壊れたエントリモジュールが永遠にリロードし続けずに済む。
    // 有限回試したら、その後は watchdog のパネル表示がテストの失敗として現れる。
    title:
      'an entry module that never loads stops after the reload budget @smoke',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);

      let entryRequests = 0;
      await page.route('**/main.tsx', async (route) => {
        entryRequests += 1;
        await route.abort('failed');
      });

      await page.goto(ENTRY_URL(scenario.sessionId));

      // The watchdog paints its panel on the first failed fetch, before the
      // reload it triggers has even been issued, so the panel is not a signal
      // that the budget is spent. Poll the counter instead: engines differ by
      // tens to hundreds of milliseconds between the panel and the reload.
      // watchdog は最初の取得失敗の時点で、それが引き起こすリロードが発行される前にパネルを描く。
      // よってパネル表示は予算を使い切った合図にはならない。代わりにカウンターをポーリングする。
      // パネル表示からリロードまでの間隔はエンジンにより数十〜数百ミリ秒異なる。
      await expect
        .poll(() => entryRequests, { timeout: 30_000 })
        .toBe(BOOT_ATTEMPTS);
      // Polling sees the last attempt the moment it happens, so the bound
      // needs a quiet window as well: one more reload would follow within a
      // cycle of that attempt's load.
      // ポーリングは最後の試行を発生した瞬間に捉えるため、上限の確認には静かな待機時間も必要。
      // もし余分なリロードがあれば、その試行の load から 1 サイクル以内に続くはずである。
      await page.waitForTimeout(RELOAD_QUIET_WINDOW_MS);
      expect(entryRequests).toBe(BOOT_ATTEMPTS);
      await expect(page.locator('[data-boot-fallback]')).toHaveCount(1);
    },
  },
  {
    // The budget is per boot, not per page: a boot that completes must hand it
    // back, or the next aborted navigation in the same tab finds nothing left.
    // 予算はページ単位ではなくブート単位。完了したブートは予算を返却しなければならない。
    // さもないと同じタブでの次の中断されたナビゲーションに予算が残っていない。
    // 【補足】奇数回目の要求を毎回失敗させ、3 回のナビゲーションそれぞれが 1 回のリロードで
    // 回復する（合計 6 要求）ことを確認する。
    title:
      'a completed boot keeps the reload budget for later navigations @smoke',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);

      let entryRequests = 0;
      await page.route('**/main.tsx', async (route) => {
        entryRequests += 1;
        if (entryRequests % 2 === 1) {
          await route.abort('failed');
          return;
        }
        await route.fallback();
      });

      for (const navigation of [1, 2, 3]) {
        await page.goto(
          ENTRY_URL(scenario.sessionId, `&navigation=${navigation}`),
        );
        await expect(page.locator(SHELL)).toBeVisible({
          timeout: BOOT_VISIBLE_TIMEOUT_MS,
        });
      }

      expect(entryRequests).toBe(6);
    },
  },
  {
    // A document being left can still have module requests in flight; the
    // navigation cancels them and the failure is reported after the
    // destination's own document request, so a frame-only predicate charges it
    // to the new boot and reloads a healthy page.
    // 離脱中のドキュメントにはまだ実行中のモジュール要求が残り得る。ナビゲーションがそれを
    // キャンセルし、その失敗は遷移先自身のドキュメント要求より後に報告される。そのため
    // 「メインフレームか」だけで判定すると新しいブートの失敗とみなし、正常なページをリロードしてしまう。
    title:
      'a module cancelled by navigation does not reload the destination @smoke',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);
      // Never settled: the import stays pending until navigation cancels it.
      // 応答を返さない。import はナビゲーションでキャンセルされるまで保留のままになる。
      // 【補足】1 回目の表示後にページ内で保留中の import を作り、2 回目のナビゲーションで
      // キャンセルさせる。その失敗で遷移先がリロードされない（ドキュメント要求が 1 回だけ）ことを確認する。
      await page.route('**/pending-import.js', () => {});

      await page.goto(ENTRY_URL(scenario.sessionId, '&navigation=1'));
      await expect(page.locator(SHELL)).toBeVisible({
        timeout: BOOT_VISIBLE_TIMEOUT_MS,
      });
      await page.evaluate(() => {
        void import('/pending-import.js').catch(() => {});
      });

      const documents = trackDocuments(page);
      await page.goto(ENTRY_URL(scenario.sessionId, '&navigation=2'));
      await expect(page.locator(SHELL)).toBeVisible({
        timeout: BOOT_VISIBLE_TIMEOUT_MS,
      });

      await page.waitForTimeout(SPURIOUS_RELOAD_WINDOW_MS);
      expect(documents).toHaveLength(1);
    },
  },
  {
    // The retry keys on main-frame script requests only. A queued fetch that
    // fails during the boot window proves nothing about the graph, and
    // reloading for it would interrupt every page in the suite.
    // 再試行はメインフレームのスクリプト要求だけを手がかりにする。ブート中に失敗した fetch は
    // モジュールグラフについて何も示さず、それでリロードするとスイート中の全ページが中断されてしまう。
    title: 'a fetch aborted during boot does not reload the page @smoke',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);
      await page.addInitScript(() => {
        void fetch('/boot-probe-fetch').catch(() => {});
      });
      await page.route('**/boot-probe-fetch', (route) => route.abort('failed'));

      const documents = trackDocuments(page);
      await page.goto(ENTRY_URL(scenario.sessionId));
      await expect(page.locator(SHELL)).toBeVisible({
        timeout: BOOT_VISIBLE_TIMEOUT_MS,
      });

      await page.waitForTimeout(SPURIOUS_RELOAD_WINDOW_MS);
      expect(documents).toHaveLength(1);
    },
  },
  {
    // Same predicate, other conjunct: a sub-frame script has its own graph, so
    // its failure cannot strand the shell's boot. The frame has to be in the
    // served HTML — a script-inserted iframe does not delay the parent's load,
    // so its failure would arrive after the decision point and prove nothing.
    // 同じ判定条件のもう一方の項（メインフレームであること）の検証。サブフレームのスクリプトは
    // 独自のグラフを持つので、その失敗がシェルのブートを止めることはない。フレームは配信される HTML に
    // 含まれている必要がある。スクリプトで挿入した iframe は親の load を遅らせないため、その失敗は
    // 判定時点より後に届き、何も証明しない。
    // 【補足】そのため下では /session/ のドキュメント応答を route.fetch() で取得し、<body> 直後に
    // iframe を書き足した HTML を返している。
    title:
      'a sub-frame script aborted during boot does not reload the page @smoke',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);
      await page.route('**/boot-probe-frame.html', (route) =>
        route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: '<!doctype html><script src="/boot-probe-frame.js"></script>',
        }),
      );
      await page.route(
        (url) => url.pathname.startsWith('/session/'),
        async (route) => {
          const request = route.request();
          // The session id is also a route prefix for the app's own API
          // (`/session/:id/load`); only the navigation carries the document.
          // セッション ID はアプリ自身の API（`/session/:id/load`）のパス接頭辞でもある。
          // ドキュメントを運ぶのはナビゲーション要求だけなので、それ以外は素通しする。
          if (
            request.resourceType() !== 'document' ||
            !request.isNavigationRequest()
          ) {
            await route.fallback();
            return;
          }
          const response = await route.fetch();
          const body = await response.text();
          await route.fulfill({
            response,
            body: body.replace(
              /<body([^>]*)>/i,
              '<body$1><iframe src="/boot-probe-frame.html" title="boot probe"></iframe>',
            ),
          });
        },
      );
      await page.route('**/boot-probe-frame.js', (route) =>
        route.abort('failed'),
      );

      const documents = trackDocuments(page);
      await page.goto(ENTRY_URL(scenario.sessionId));
      await expect(page.locator(SHELL)).toBeVisible({
        timeout: BOOT_VISIBLE_TIMEOUT_MS,
      });

      await page.waitForTimeout(SPURIOUS_RELOAD_WINDOW_MS);
      expect(documents).toHaveLength(1);
    },
  },
  {
    // Specs that install a peer daemon call the installer twice on one page.
    // Two listener sets each reload at the same load event, doubling the
    // navigations a failing boot performs.
    // ピア（2 台目）のデーモンを導入する spec は、1 ページに対してインストーラーを 2 回呼ぶ。
    // リスナーが 2 組あると同じ load イベントでそれぞれリロードし、失敗ブートのナビゲーションが倍になる。
    title:
      'a second install on the same page does not double the reloads @smoke',
    async run(page, testInfo) {
      const scenario = await openShell(page, testInfo);
      await installBootRetry(page);

      let entryRequests = 0;
      await page.route('**/main.tsx', async (route) => {
        entryRequests += 1;
        await route.abort('failed');
      });

      const documents = trackDocuments(page);
      await page.goto(ENTRY_URL(scenario.sessionId));

      await expect
        .poll(() => entryRequests, { timeout: 30_000 })
        .toBe(BOOT_ATTEMPTS);
      // The extra listener would fire its own reload on the same load event;
      // hold the page quiet for one cycle so the count is final.
      // 余分なリスナーがあれば同じ load イベントで独自にリロードするはず。
      // 1 サイクル分ページを静かに待ってから回数を確定させる。
      await page.waitForTimeout(RELOAD_QUIET_WINDOW_MS);
      expect(documents).toHaveLength(BOOT_ATTEMPTS);
      await expect(page.locator('[data-boot-fallback]')).toHaveCount(1);
    },
  },
  {
    // A request issued by the outgoing document *while the next response is
    // pending* also belongs to the page being left. A real server is needed:
    // routed documents commit early enough that the effect disappears.
    // 次の応答を *待っている間に* 離脱中のドキュメントが発行した要求も、離脱するページに属する。
    // 実サーバーが必要: page.route で返すドキュメントはすぐにコミットされ、この現象が消えてしまうため。
    // 【補足】node:http で一時サーバーを立て、a.html（200ms 後に slow.js を import）→
    // b.html（1 秒遅れて応答）へ遷移させ、b.html が余分にリロードされないことを確認する。
    title:
      'a module started during a pending navigation does not reload the destination @smoke',
    async run(page) {
      const server = http.createServer((request, response) => {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        if (url.pathname === '/a.html') {
          // The timer fires while the destination's response is in flight.
          // このタイマーは遷移先の応答が返ってくる途中で発火する。
          response.writeHead(200, { 'content-type': 'text/html' });
          response.end(
            '<!doctype html><script>setTimeout(() => {' +
              'void import("/slow.js").catch(() => {});' +
              '}, 200);</script>',
          );
          return;
        }
        if (url.pathname === '/b.html') {
          setTimeout(() => {
            response.writeHead(200, { 'content-type': 'text/html' });
            response.end('<!doctype html><h1>destination</h1>');
          }, 1_000);
          return;
        }
        if (url.pathname === '/slow.js') {
          // Never ends: committing the destination cancels it.
          // 応答を終えない。遷移先のコミットによってキャンセルされる。
          response.writeHead(200, { 'content-type': 'text/javascript' });
          response.write('export const slow = 1;');
          return;
        }
        response.writeHead(404);
        response.end('not found');
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      try {
        const destinationRequests: string[] = [];
        page.on('request', (request) => {
          if (
            request.frame() === page.mainFrame() &&
            request.resourceType() === 'document' &&
            request.url() === `${origin}/b.html`
          ) {
            destinationRequests.push(request.url());
          }
        });
        await installBootRetry(page);
        await page.goto(`${origin}/a.html`);
        await page.goto(`${origin}/b.html`);
        // A spurious reload is scheduled at the destination's load event and
        // fires one backoff later.
        // 誤ったリロードは遷移先の load イベントで予約され、1 回分のバックオフ後に発火する。
        await page.waitForTimeout(SPURIOUS_RELOAD_WINDOW_MS);
        expect(destinationRequests).toHaveLength(1);
      } finally {
        server.close();
      }
    },
  },
];
