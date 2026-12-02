/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SDK の Locator API（locator.click / fill / innerText など）と
// evaluate 系コマンドを Playwright で実行する。
// - buildLocator: JSON で届いたロケーター手順（LocatorStep[]）から Playwright の Locator を再構築
// - executeLocatorOperation: locator.* コマンドを実行（playwright-runtime.ts のディスパッチから呼ばれる）
// - evaluateScript: tab.playwright.evaluate 用（playwright-runtime.ts から呼ばれる）
// 既定タイムアウトは用途別: 読み取り 1 秒、操作 5 秒、待機/評価 30 秒
// （chrome-runtime-documentation.ts のモデル向け説明と一致させている）。
import type { FrameLocator, Locator, Page } from 'playwright-core';

import { BrowserRuntimeError } from '../core/errors.js';
import type { DispatchResult, LocatorStep } from '../core/primitives.js';
import type { SupportedCommand } from '../core/schemas.js';
import { serializeJson } from '../core/serialize-json.js';
import {
  chordTokens,
  clickOptions,
  jsonResult,
  matcher,
  releaseChordKeys,
  selectOptions,
  stringArg,
  timeoutArg,
  withTimeout,
} from './runtime-helpers.js';
import type { Args, TabState } from './runtime-state.js';

const DEFAULT_ACTION_TIMEOUT_MS = 5_000;
const DEFAULT_READ_TIMEOUT_MS = 1_000;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const TYPE_CHAR_BUDGET_MS = 2;
const MAX_TYPE_TIMEOUT_MS = 120_000;

// 【補足】locator.* コマンドのディスパッチ。毎回 steps から Locator を組み立て直し
// （Locator 自体は遅延評価される「要素の探し方」で、実行時に DOM を検索する）、
// メソッドごとの既定タイムアウトを適用して Playwright の対応メソッドを呼ぶ。
// 操作系は結果を持たないため null を返し、読み取り系は値（JSON 化可能）を返す。
export async function executeLocatorOperation(
  method: SupportedCommand,
  args: Args,
  tab: TabState,
): Promise<DispatchResult> {
  const locator = buildLocator(tab.page, args.steps as LocatorStep[]);
  const timeout = timeoutArg(args, defaultLocatorTimeout(method));
  const options = { timeout };
  switch (method) {
    case 'locator.count':
      // count accepts no timeout and a dead renderer never answers it, so
      // bound the read by the caller's budget.
      // count はタイムアウトを受け付けず、死んだレンダラーは応答しないので、呼び出し側の
      // 時間予算で読み取りを打ち切る。
      return await withTimeout(locator.count(), timeout);
    case 'locator.evaluate':
      return jsonResult(
        await evaluateLocator(
          locator,
          stringArg(args, 'script'),
          false,
          timeout,
        ),
      );
    case 'locator.evaluateAll':
      return jsonResult(
        await evaluateLocator(
          locator,
          stringArg(args, 'script'),
          true,
          timeout,
        ),
      );
    case 'locator.allTextContents': {
      // Playwright's allTextContents takes no options and never waits, so
      // honor the caller's budget with an attach wait on the first match; a
      // locator that never attaches still resolves []. The read accepts no
      // timeout either and a dead renderer never answers it, so race it
      // against the same deadline — a second window would double the
      // documented read budget. A wait that consumed the budget settled the
      // outcome already: [] without reading.
      //
      // 日本語
      // Playwright の allTextContents はオプションを取らず待機もしないので、最初の一致要素が
      // DOM にアタッチされるのを待つことで呼び出し側の時間予算を守る。アタッチされない
      // ロケーターでも結果は [] で解決する。読み取り自体もタイムアウトを受け付けず死んだ
      // レンダラーは応答しないので、同じ締め切りと競わせる（別の待ち時間枠を設けると、
      // ドキュメントに記載した読み取り予算が 2 倍になってしまう）。待機で予算を使い切った
      // 場合は結果が既に確定しており、読み取らずに [] を返す。
      const deadline = Date.now() + timeout;
      const attached = await locator
        .first()
        .waitFor({ state: 'attached', timeout })
        .then(() => true)
        .catch((error: unknown) => {
          if (error instanceof Error && error.name === 'TimeoutError')
            return false;
          throw error;
        });
      if (!attached) return [];
      return await withTimeout(
        locator.allTextContents(),
        deadline - Date.now(),
      );
    }
    case 'locator.innerText':
      return await locator.innerText(options);
    case 'locator.textContent':
      return await locator.textContent(options);
    case 'locator.getAttribute':
      return await locator.getAttribute(stringArg(args, 'name'), options);
    case 'locator.isEnabled':
      return await locator.isEnabled(options);
    case 'locator.isVisible':
      return await locator.isVisible(options);
    case 'locator.click':
      await locator.click({
        ...clickOptions(args, DEFAULT_ACTION_TIMEOUT_MS),
        noWaitAfter: true,
      });
      return null;
    case 'locator.dblclick':
      await locator.dblclick(clickOptions(args, DEFAULT_ACTION_TIMEOUT_MS));
      return null;
    case 'locator.downloadMedia':
      // locator.evaluate's own timeout bounds only element resolution, so
      // race the whole page-side transfer against the caller's deadline and
      // ship the deadline into the page to stop the fetch as well.
      //
      // 日本語
      // locator.evaluate 自身のタイムアウトは要素の解決にしか効かないので、ページ側の転送処理
      // 全体を呼び出し側の締め切りと競わせ、さらに締め切り時刻をページ内に渡して fetch も止める。
      // 【補足】downloadMedia の流れ（以下のコールバックはページ内で実行される）:
      //   1. 要素自身が href を持つ <a> ならまずそれを fetch（HTML が返ればカード型リンクとみなし不採用）
      //   2. それ以外は候補要素から currentSrc → src/srcset → href の順で URL を探して fetch
      //   3. 取得した Blob から同一オリジンのオブジェクト URL を作り、download 属性付きの
      //      一時的な <a> をクリックしてブラウザにダウンロードさせる
      await withTimeout(
        locator.evaluate(
          async (element, deadline) => {
            const remainingMs = () => {
              const remaining = deadline - Date.now();
              if (remaining <= 0)
                throw new DOMException(
                  'Media download timed out',
                  'TimeoutError',
                );
              return remaining;
            };
            const signal = AbortSignal.timeout(remainingMs());
            element.scrollIntoView({ block: 'center', inline: 'nearest' });
            // A located wrapper (picture/figure) must resolve to the media it
            // contains: media properties are probed across every candidate
            // before an anchor's href falls back as the file link. A located
            // anchor's own href is the exception — it is fetched first below.
            // ロケーターが包含要素（picture / figure）を指している場合は、その中のメディアに
            // 解決しなければならない: アンカーの href をファイルリンクとして使う前に、全候補の
            // メディア系プロパティを調べる。例外はロケーターが指すアンカー自身の href で、
            // それは下で最初に fetch される。
            const candidates = [
              element,
              ...element.querySelectorAll('img, video, source'),
              ...element.querySelectorAll('a[href]'),
              element.closest('img, video, source, a[href]'),
            ].filter((node): node is Element => node !== null);
            const readString = (node: Element, name: string): string | null => {
              const value = Reflect.get(node, name);
              // An unloaded element exposes '' for these IDL properties, and
              // '' must fall through to the next source.
              // 未読み込みの要素はこれらの IDL プロパティで '' を返すので、'' の場合は次の
              // 取得元へ進まなければならない。
              return typeof value === 'string' && value !== '' ? value : null;
            };
            const readSrcset = (node: Element): string | null => {
              const srcset = readString(node, 'srcset');
              if (srcset === null) return null;
              // First candidate per the HTML srcset grammar: the URL runs to
              // ASCII whitespace and may itself contain commas; a trailing
              // comma closes it. Unlike the IDL properties above, the srcset
              // reflection is raw attribute text, so resolve it against the
              // document base before the scheme gate sees it.
              // HTML の srcset 文法に従い最初の候補を取る: URL は ASCII 空白までで、URL 自体に
              // カンマを含み得る。末尾のカンマはその候補の区切りである。上の IDL プロパティと
              // 違い srcset は属性の生テキストなので、スキーム検査の前にドキュメントの
              // ベース URL を基準に絶対 URL へ解決する。
              const candidate = /^[\s,]*(\S+)/
                .exec(srcset)?.[1]
                ?.replace(/,+$/, '');
              return candidate
                ? new URL(candidate, document.baseURI).href
                : null;
            };
            // The download attribute is honored only for same-origin URLs, so
            // clicking a cross-origin anchor would navigate the claimed tab
            // away instead; fetch the resource and download a same-origin
            // object URL, failing loudly when the fetch yields no body.
            // download 属性は同一オリジンの URL でしか効かないため、クロスオリジンのアンカーを
            // クリックすると、ダウンロードではなく引き取ったタブが別ページへ遷移してしまう。
            // そこでリソースを fetch し、同一オリジンのオブジェクト URL をダウンロードさせる。
            // fetch で本文が得られなければ明確にエラーにする。
            const fetchMedia = async (target: string): Promise<Response> => {
              remainingMs();
              let fetched: Response;
              try {
                fetched = await fetch(target, { signal });
              } catch (error) {
                // A CORS rejection surfaces as an opaque TypeError; name the
                // actual cause so the model stops retrying the same read.
                // CORS による拒否は中身の分からない TypeError として現れるので、本当の原因を
                // メッセージに明記し、モデルが同じ読み取りを再試行し続けないようにする。
                if (error instanceof TypeError)
                  throw new Error(
                    `Media download requires reading the resource, but the page origin cannot read it (cross-origin without CORS): ${target.slice(0, 200)}`,
                  );
                throw error;
              }
              if (!fetched.ok)
                throw new Error(
                  `Media download failed: HTTP ${fetched.status}`,
                );
              return fetched;
            };
            let picked: { url: string; response: Response } | null = null;
            // A located anchor names the file it links to, so its own href is
            // fetched before the contained media and kept unless the server
            // answers an HTML page (a card link, whose media still wins).
            // ロケーターが指すアンカーはリンク先のファイルを示しているので、その href を
            // 内包メディアより先に fetch し、サーバーが HTML ページを返さない限りそれを採用する
            // （HTML ならカード型リンクなので、内包メディアの方を優先する）。
            const ownHref = readString(element, 'href');
            if (ownHref !== null && /^(?:https?|blob|data):/.test(ownHref)) {
              const probe = await fetchMedia(ownHref);
              const type = probe.headers.get('content-type') ?? '';
              if (type.toLowerCase().startsWith('text/html')) {
                void probe.body?.cancel().catch(() => undefined);
              } else {
                picked = { url: ownHref, response: probe };
              }
            }
            if (picked === null) {
              let scanned: string | null = null;
              for (const candidate of candidates) {
                scanned = readString(candidate, 'currentSrc');
                if (scanned !== null) break;
              }
              if (scanned === null)
                for (const candidate of candidates) {
                  scanned =
                    readString(candidate, 'src') ?? readSrcset(candidate);
                  if (scanned !== null) break;
                }
              if (scanned === null)
                for (const candidate of candidates) {
                  scanned = readString(candidate, 'href');
                  if (scanned !== null) break;
                }
              if (scanned === null)
                throw new Error(
                  'Matched element does not expose a downloadable URL',
                );
              if (!/^(?:https?|blob|data):/.test(scanned))
                throw new Error(
                  `Unsupported media URL scheme: ${scanned.slice(0, 200)}`,
                );
              picked = { url: scanned, response: await fetchMedia(scanned) };
            }
            const { url, response } = picked;
            const blob = await response.blob();
            remainingMs();
            const objectUrl = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = objectUrl;
            // Only an http(s) path carries a usable file name; a blob: or
            // data: URL would yield a UUID or a base64 fragment, and an empty
            // download attribute lets the browser name the file from the
            // blob's MIME type instead.
            // 使えるファイル名を持つのは http(s) のパスだけである。blob: や data: の URL からは
            // UUID や base64 の断片しか得られないので、download 属性を空にしてブラウザに
            // Blob の MIME タイプからファイル名を決めさせる。
            anchor.download = /^https?:/.test(url)
              ? new URL(url).pathname.split('/').pop() || 'download'
              : '';
            anchor.rel = 'noopener';
            anchor.style.display = 'none';
            try {
              document.body.append(anchor);
              remainingMs();
              anchor.click();
            } finally {
              anchor.remove();
              setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
            }
          },
          Date.now() + timeout,
          options,
        ),
        timeout,
      );
      return null;
    case 'locator.fill':
      await locator.fill(stringArg(args, 'value'), options);
      return null;
    case 'locator.type': {
      const value = stringArg(args, 'value');
      // pressSequentially pays a CDP round trip per character, so the 5s
      // action default cannot deliver a long value; grow the deadline with
      // the input length, capped at the schema's 120s ceiling. An explicit
      // timeoutMs is honored as given.
      // pressSequentially は 1 文字ごとに CDP の往復が発生するため、操作の既定値 5 秒では
      // 長い値を入力しきれない。そこで締め切りを入力長に応じて延ばし（1 文字 2ms）、スキーマの
      // 上限 120 秒で頭打ちにする。timeoutMs が明示された場合は指定どおりに使う。
      const scaled =
        args.timeoutMs === undefined
          ? Math.min(
              Math.max(options.timeout, value.length * TYPE_CHAR_BUDGET_MS),
              MAX_TYPE_TIMEOUT_MS,
            )
          : options.timeout;
      await typeIntoLocator(locator, value, { timeout: scaled });
      return null;
    }
    case 'locator.press': {
      const value = stringArg(args, 'value');
      try {
        await locator.press(value, {
          ...options,
          noWaitAfter: true,
        });
      } catch (error) {
        // An invalid later chord token leaves the earlier tokens held.
        // コード内の後ろのトークンが不正だと、先に押したトークンが押されたまま残るので解放する。
        await releaseChordKeys(tab.page, chordTokens(value));
        throw error;
      }
      return null;
    }
    case 'locator.selectOption':
      await locator.selectOption(selectOptions(args.value), options);
      return null;
    case 'locator.check':
      await locator.check({
        ...options,
        ...(args.force === true ? { force: true } : {}),
      });
      return null;
    case 'locator.uncheck':
      await locator.uncheck({
        ...options,
        ...(args.force === true ? { force: true } : {}),
      });
      return null;
    case 'locator.setChecked':
      await locator.setChecked(args.checked === true, {
        ...options,
        ...(args.force === true ? { force: true } : {}),
      });
      return null;
    case 'locator.waitFor':
      await locator.waitFor({
        state: args.state as 'attached' | 'detached' | 'visible' | 'hidden',
        timeout,
      });
      return null;
    default:
      throw new BrowserRuntimeError(
        'UNKNOWN_METHOD',
        `Unknown locator method: ${method}`,
      );
  }
}

// 【補足】メソッド種別ごとの既定タイムアウト（評価・待機 30 秒 / 読み取り 1 秒 / 操作 5 秒）。
function defaultLocatorTimeout(method: SupportedCommand): number {
  switch (method) {
    case 'locator.evaluate':
    case 'locator.evaluateAll':
    case 'locator.waitFor':
      return DEFAULT_WAIT_TIMEOUT_MS;
    case 'locator.count':
    case 'locator.allTextContents':
    case 'locator.innerText':
    case 'locator.textContent':
    case 'locator.getAttribute':
    case 'locator.isEnabled':
    case 'locator.isVisible':
      return DEFAULT_READ_TIMEOUT_MS;
    default:
      return DEFAULT_ACTION_TIMEOUT_MS;
  }
}

// 【補足】locator.type の実装。入力の「効果なし」を検出して INPUT_BLOCKED を返す:
//   1. 入力前に、ページ内で要素の現在値（input/textarea/select の value か contentEditable の
//      textContent）を記録し、「値が変わっていないか」を判定する関数のハンドルを作る
//   2. pressSequentially で 1 文字ずつ実キーイベントを送る
//   3. 判定関数を呼び、要素がまだ接続・フォーカス中なのに値が変わっていなければ INPUT_BLOCKED
//      （例: ページのスクリプトが入力を握りつぶしている場合など）
// finally で JSHandle を必ず破棄し、ページ側のオブジェクトを解放する。
async function typeIntoLocator(
  locator: Locator,
  value: string,
  options: { timeout: number },
): Promise<void> {
  const unchanged =
    value === ''
      ? undefined
      : await locator.evaluateHandle(
          (element) => {
            const hasValue =
              element instanceof HTMLInputElement ||
              element instanceof HTMLTextAreaElement ||
              element instanceof HTMLSelectElement;
            const before = hasValue
              ? element.value
              : element instanceof HTMLElement && element.isContentEditable
                ? (element.textContent ?? '')
                : undefined;
            return () =>
              before !== undefined &&
              element.isConnected &&
              element.matches(':focus-within') &&
              (hasValue ? element.value : (element.textContent ?? '')) ===
                before;
          },
          undefined,
          options,
        );
  try {
    await locator.pressSequentially(value, options);
    if (
      unchanged !== undefined &&
      (await withTimeout(
        unchanged.evaluate((check) => check()),
        options.timeout,
      ).catch(() => false))
    )
      throw new BrowserRuntimeError(
        'INPUT_BLOCKED',
        'Typing produced no observable change; inspect the target state before continuing',
      );
  } finally {
    await unchanged?.dispose().catch(() => undefined);
  }
}

// 【補足】次の手順の起点になり得るもの（ページ / ロケーター / iframe のフレームロケーター）。
type LocatorScope = Page | Locator | FrameLocator;

// 【補足】ロケーター手順を順に適用して Playwright の Locator を組み立てる。
// - locator / getBy*: 現在のスコープから要素を探し、それを次のスコープにする
// - frame: iframe の中へスコープを移す（この時点では要素を指していないので locator は未定義）
// - filter / first / last / nth / and / or: 直前の Locator を絞り込む（直前がなければエラー）
// has / hasNot / and / or の入れ子手順は page を起点に再帰的に組み立てる。
// 最後が要素を指していなければ（例: frame で終わる）INVALID_LOCATOR。
// 【補足】`step.role as never` は Playwright の役割名のユニオン型に文字列を通すための型キャスト
// （値はスキーマで長さのみ検証済み）。
function buildLocator(page: Page, steps: readonly LocatorStep[]): Locator {
  let scope: LocatorScope = page;
  let locator: Locator | undefined;
  for (const step of steps) {
    switch (step.kind) {
      case 'locator':
        locator = scope.locator(step.selector);
        scope = locator;
        break;
      case 'frame':
        scope = scope.locator(step.selector).contentFrame();
        locator = undefined;
        break;
      case 'getByRole':
        locator = scope.getByRole(step.role as never, {
          ...(step.name === undefined ? {} : { name: matcher(step.name) }),
          ...(step.exact === undefined ? {} : { exact: step.exact }),
        });
        scope = locator;
        break;
      case 'getByText':
        locator = scope.getByText(matcher(step.text), {
          ...(step.exact === undefined ? {} : { exact: step.exact }),
        });
        scope = locator;
        break;
      case 'getByLabel':
        locator = scope.getByLabel(matcher(step.text), {
          ...(step.exact === undefined ? {} : { exact: step.exact }),
        });
        scope = locator;
        break;
      case 'getByPlaceholder':
        locator = scope.getByPlaceholder(matcher(step.text), {
          ...(step.exact === undefined ? {} : { exact: step.exact }),
        });
        scope = locator;
        break;
      case 'getByTestId':
        locator = scope.getByTestId(step.testId);
        scope = locator;
        break;
      case 'filter':
        locator = requireLocator(locator).filter({
          ...(step.hasText === undefined
            ? {}
            : { hasText: matcher(step.hasText) }),
          ...(step.hasNotText === undefined
            ? {}
            : { hasNotText: matcher(step.hasNotText) }),
          ...(step.has === undefined
            ? {}
            : { has: buildLocator(page, step.has) }),
          ...(step.hasNot === undefined
            ? {}
            : { hasNot: buildLocator(page, step.hasNot) }),
          ...(step.visible === undefined ? {} : { visible: step.visible }),
        });
        scope = locator;
        break;
      case 'first':
        locator = requireLocator(locator).first();
        scope = locator;
        break;
      case 'last':
        locator = requireLocator(locator).last();
        scope = locator;
        break;
      case 'nth':
        locator = requireLocator(locator).nth(step.index);
        scope = locator;
        break;
      case 'and':
        locator = requireLocator(locator).and(buildLocator(page, step.steps));
        scope = locator;
        break;
      case 'or':
        locator = requireLocator(locator).or(buildLocator(page, step.steps));
        scope = locator;
        break;
      default:
        throw new BrowserRuntimeError(
          'INVALID_LOCATOR',
          'The locator plan contains an unsupported step',
        );
    }
  }
  return requireLocator(locator);
}

function requireLocator(locator: Locator | undefined): Locator {
  if (locator !== undefined) return locator;
  throw new BrowserRuntimeError(
    'INVALID_LOCATOR',
    'The locator plan must end with an element selector',
  );
}

// 【補足】ページ全体でスクリプトを評価する（tab.playwright.evaluate の実装）。
// スクリプト文字列を AsyncFunction（async function のコンストラクタ）の本体としてページ内で
// 実行し、結果を serializeJson で JSON 文字列にしてから受け取り、Node 側で JSON.parse する。
// JSON 文字列で受け渡すことで、JSON 化できない値を確実に拒否できる。
export async function evaluateScript(
  page: Page,
  script: string,
  timeout: number,
): Promise<unknown> {
  return JSON.parse(
    await withTimeout(
      page.evaluate(async (source) => {
        const AsyncFunction = Object.getPrototypeOf(async () => undefined)
          .constructor as new (body: string) => () => Promise<string>;
        return await new AsyncFunction(source)();
      }, jsonEvaluationScript(script)),
      timeout,
    ),
  );
}

// 【補足】ユーザーのスクリプトを async 即時関数で包み、その戻り値（undefined なら null）を
// serializeJson（関数ソースを文字列として埋め込む）で文字列化して return する関数本体を作る。
function jsonEvaluationScript(script: string): string {
  return `return (${serializeJson.toString()})((await (async () => {\n${script}\n})()) ?? null);`;
}

// 【補足】locator.evaluate / evaluateAll の実装。all=true なら一致する全要素を elements 引数、
// false なら単一要素を element 引数としてスクリプトに渡す。
async function evaluateLocator(
  locator: Locator,
  script: string,
  all: boolean,
  timeout: number,
): Promise<unknown> {
  if (all) {
    // evaluateAll takes no options and never waits, so honor the caller's
    // budget with an attach wait on the first match, mirroring
    // allTextContents. The wait and the read share one deadline: a second
    // full window would double the documented evaluation budget. A wait
    // that consumed the budget settled the outcome already: [] without
    // evaluating.
    //
    // 日本語
    // evaluateAll はオプションを取らず待機もしないので、allTextContents と同様に、最初の一致要素の
    // アタッチを待つことで呼び出し側の時間予算を守る。待機と読み取りは 1 つの締め切りを共有する
    // （もう 1 つ別の時間枠を設けると、ドキュメントに記載した評価予算が 2 倍になる）。待機で予算を
    // 使い切った場合は結果が既に確定しており、評価せずに [] を返す。
    const deadline = Date.now() + timeout;
    const attached = await locator
      .first()
      .waitFor({ state: 'attached', timeout })
      .then(() => true)
      .catch((error: unknown) => {
        if (error instanceof Error && error.name === 'TimeoutError')
          return false;
        throw error;
      });
    if (!attached) return [];
    return JSON.parse(
      await withTimeout(
        locator.evaluateAll(async (elements, source) => {
          const AsyncFunction = Object.getPrototypeOf(async () => undefined)
            .constructor as new (
            argument: string,
            body: string,
          ) => (elements: Element[]) => Promise<string>;
          return await new AsyncFunction('elements', source)(elements);
        }, jsonEvaluationScript(script)),
        deadline - Date.now(),
      ),
    );
  }
  return JSON.parse(
    await withTimeout(
      locator.evaluate(
        async (element, source) => {
          const AsyncFunction = Object.getPrototypeOf(async () => undefined)
            .constructor as new (
            argument: string,
            body: string,
          ) => (element: Element) => Promise<string>;
          return await new AsyncFunction('element', source)(element);
        },
        jsonEvaluationScript(script),
        { timeout },
      ),
      timeout,
    ),
  );
}
