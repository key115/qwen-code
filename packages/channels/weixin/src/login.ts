/**
 * QR code login flow for WeChat iLink Bot.
 *
 * 日本語
 * WeChat iLink Bot の QR コードログインフロー。
 */

// 【補足】このファイルの役割: Bot トークンを得るための 2 段階ログイン。
//   1. startLogin(): サーバーに QR コードを発行させる（qrcodeId と、スキャン用 URL を得る）
//   2. waitForLogin(): 利用者が WeChat アプリでスキャン・承認するまで 1 秒間隔でポーリングし、
//      confirmed になったら bot_token / baseurl / ilink_user_id を返す。QR が期限切れなら最大 3 回まで再発行する
// 呼び出し元: packages/cli/src/commands/channel/configure.ts（ターミナルで QR を表示）と
//   packages/cli/src/serve/routes/weixin-auth.ts（デーモンの REST フロー。onEvent で進捗を受け取る）。
// 得たトークンは呼び出し元が accounts.ts の saveAccount() で保存する。

import { buildHeaders } from './api.js';

// 【補足】ログイン結果。connected が true なら token 等が入る。false なら reason で原因を判別する。
export interface LoginResult {
  connected: boolean;
  token?: string;
  baseUrl?: string;
  userId?: string;
  message: string;
  /**
   * Why a disconnected attempt ended. Callers branch on this rather than on
   * `message`, which is user-facing copy. Absent on success.
   *
   * 日本語
   * 未接続で終わった試行の理由。`message` は利用者向けの文言なので、呼び出し側はそれではなく
   * こちらで分岐する。成功時は存在しない。
   * 【補足】`'expired' | 'timeout' | 'cancelled'` は文字列リテラルのユニオン型（Java の enum に近い用途）。
   */
  reason?: 'expired' | 'timeout' | 'cancelled';
}

/** A minted login QR code: the poll id, plus the URL the operator scans. （発行済みのログイン QR コード: ポーリング用 ID と、操作者がスキャンする URL） */
export interface WeixinQrCode {
  qrcodeId: string;
  qrcodeUrl?: string;
}

/**
 * Progress of a running login. `qrcode` fires only when the loop mints a
 * replacement after an expiry — the caller already holds the initial one from
 * `startLogin`. `scanned` fires on every poll that reports a scan, matching the
 * terminal output this flow produced before it was event-driven.
 *
 * 日本語
 * 実行中のログインの進捗イベント。`qrcode` はループが期限切れの後に代わりの QR を発行したときだけ
 * 発火する（最初の QR は呼び出し側が `startLogin` からすでに受け取っている）。`scanned` はスキャン済みと
 * 報告されたポーリングのたびに発火する。これはイベント駆動になる前にこのフローが出していた
 * ターミナル出力と揃えるため。
 * 【補足】`({ type: 'qrcode' } & WeixinQrCode)` は交差型（intersection）で、WeixinQrCode の項目に
 * type を加えた型。type の値で分岐できる「判別可能なユニオン（discriminated union）」になっている。
 */
export type WeixinLoginEvent =
  | ({ type: 'qrcode' } & WeixinQrCode)
  | { type: 'scanned' }
  | { type: 'expired' };

/**
 * A mint that hangs must not outlive the caller's interest: the daemon holds a
 * flow slot and an open request for its whole duration, so an unanswered mint
 * would wedge the cap. The poll below already bounds each request; this is the
 * same bound for the mint.
 *
 * 日本語
 * 応答しない QR 発行（mint）が、呼び出し側の関心より長生きしてはならない。デーモンは処理の間ずっと
 * フロー枠（slot）と開いたリクエストを保持しているので、返事のない発行は同時実行数の上限を
 * 塞いでしまう。下のポーリングはすでに各リクエストに上限を設けており、これは発行に対する同じ上限。
 */
export const QR_MINT_TIMEOUT_MS = 30_000;

/** Step 1: Get QR code from server. （手順 1: サーバーから QR コードを取得する） */
// 【補足】bot_type=3 は iLink 側が定める Bot 種別。レスポンスの qrcode はポーリング用 ID、
// qrcode_img_content はスキャンさせる URL（呼び出し側が QR 画像やリンクとして表示する）。
export async function startLogin(
  apiBaseUrl: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<WeixinQrCode> {
  // Symmetric with `waitForLogin`'s timeoutMs: the caller that owns the
  // deadline decides, and the default bounds the daemon's slot holding. The
  // caller's signal is composed in rather than replacing the bound, so a
  // cancel reaches this request too and a hung mint still cannot wedge a slot.
  //
  // 日本語
  // `waitForLogin` の timeoutMs と対称: 期限を持つ呼び出し側が決め、既定値はデーモンが枠を保持する時間に
  // 上限を設ける。呼び出し側の signal は上限を置き換えるのではなく合成する（AbortSignal.any: どちらかが
  // 中断されたら中断）ので、キャンセルはこのリクエストにも届き、応答しない発行でも枠を塞ぐことはない。
  const bound = AbortSignal.timeout(options.timeoutMs ?? QR_MINT_TIMEOUT_MS);
  const resp = await fetch(
    `${apiBaseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`,
    {
      headers: buildHeaders(),
      signal: options.signal ? AbortSignal.any([options.signal, bound]) : bound,
    },
  );
  if (!resp.ok) {
    throw new Error(`Failed to get QR code: HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as {
    qrcode?: string;
    qrcode_img_content?: string;
  };

  if (!data.qrcode) {
    throw new Error('No qrcode in response');
  }

  return { qrcodeId: data.qrcode, qrcodeUrl: data.qrcode_img_content };
}

/** Step 2: Poll for scan result. （手順 2: スキャン結果をポーリングする） */
// 【補足】ループの流れ（deadline = 既定 480 秒まで）:
//   1. 呼び出し側の signal が中断済みなら 'cancelled' で終了
//   2. get_qrcode_status を 1 回問い合わせ（1 リクエスト最大 60 秒）
//   3. status に応じて: confirmed → 成功を返す / scaned → scanned イベント / expired → 再発行（3 回目で 'expired' 終了）
//   4. 1 秒待って（中断されたら即座に起きて）次の周へ
// タイムアウト系の例外は握りつぶして次の周に進み、それ以外の例外（HTTP エラー等）は呼び出し側に投げる。
// 引数をオブジェクトで受け取り分割代入（`const { a, b = 既定値 } = params`）するのは TS/JS でよく使う名前付き引数の代替。
export async function waitForLogin(params: {
  qrcodeId: string;
  apiBaseUrl: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: WeixinLoginEvent) => void;
}): Promise<LoginResult> {
  const { apiBaseUrl, timeoutMs = 480000, signal, onEvent } = params;
  let currentQrcodeId = params.qrcodeId;
  const deadline = Date.now() + timeoutMs;
  let retryCount = 0;

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      return {
        connected: false,
        message: 'Login cancelled.',
        reason: 'cancelled',
      };
    }
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 60000);
      const onAbort = () => controller.abort();
      signal?.addEventListener('abort', onAbort, { once: true });

      // `fetch` resolves when the headers arrive, so the listener and the
      // timeout must stay armed through the body read too. Detaching them
      // here would leave an upstream that sends headers and then stalls both
      // uncancellable and unbounded — cancel, revoke and shutdown would all
      // return while the request stayed open.
      //
      // 日本語
      // `fetch` はヘッダーが届いた時点で resolve するので、リスナーとタイムアウトは本文の読み取りが
      // 終わるまで有効にしておく必要がある。ここで外してしまうと、ヘッダーを送った後で止まる上流サーバーに
      // 対して、リクエストが中断不能かつ無期限になる。キャンセル・取り消し・停止はすべて戻ってくるのに、
      // リクエストだけが開いたまま残ってしまう。
      let data: {
        status?: string;
        bot_token?: string;
        ilink_bot_id?: string;
        baseurl?: string;
        ilink_user_id?: string;
      };
      try {
        const resp = await fetch(
          `${apiBaseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(currentQrcodeId)}`,
          {
            headers: buildHeaders(),
            signal: controller.signal,
          },
        );
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        data = (await resp.json()) as typeof data;
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', onAbort);
      }

      // 【補足】'scaned' は API 側の綴り（scanned ではない）なので、そのまま比較している。
      switch (data.status) {
        case 'confirmed':
          return {
            connected: true,
            token: data.bot_token,
            baseUrl: data.baseurl,
            userId: data.ilink_user_id,
            message: 'Connected to WeChat successfully!',
          };
        case 'scaned':
          onEvent?.({ type: 'scanned' });
          break;
        case 'expired':
          retryCount++;
          if (retryCount >= 3) {
            return {
              connected: false,
              message: 'QR code expired after maximum retries.',
              reason: 'expired',
            };
          }
          onEvent?.({ type: 'expired' });
          {
            const refreshed = await startLogin(apiBaseUrl, { signal });
            // A refresh that yields no scannable URL is not a replacement:
            // publishing it would overwrite a view with one that has nothing
            // to scan and no link to open. Keep the expired id instead, so the
            // next poll spends another retry and the budget — not a dead view —
            // decides when to stop.
            //
            // 日本語
            // スキャン可能な URL が得られなかった再発行は「置き換え」ではない。それを公開すると、スキャン
            // するものも開くリンクもない表示で既存の表示を上書きしてしまう。代わりに期限切れの ID を
            // 保持しておけば、次のポーリングで再び expired となって再試行回数を 1 つ消費し、止めどきは
            // 使えない表示ではなく再試行の予算が決めることになる。
            if (refreshed.qrcodeUrl) {
              currentQrcodeId = refreshed.qrcodeId;
              onEvent?.({ type: 'qrcode', ...refreshed });
            }
          }
          break;
        default:
          break;
      }
    } catch (err: unknown) {
      // Two names for the same outcome. The poll's bound is a plain
      // AbortController, so it rejects with AbortError; the mint's bound is
      // `AbortSignal.timeout`, which rejects with TimeoutError. Retrying only
      // the first turned one stalled refresh into a failed login with most of
      // the budget unspent. The retry budget still bounds this: the next poll
      // reports `expired` again and spends another retry.
      //
      // 日本語
      // 同じ結果に 2 つの名前がある。ポーリングの上限は素の AbortController なので AbortError で reject され、
      // 発行（mint）の上限は `AbortSignal.timeout` なので TimeoutError で reject される。前者だけを再試行
      // していたため、1 回の再発行の停滞が、予算の大半を残したままログイン失敗になってしまっていた。
      // それでも再試行予算が上限になる: 次のポーリングが再び `expired` を報告し、再試行を 1 つ消費する。
      // 【補足】呼び出し側の signal による中断も AbortError になるが、continue 後のループ先頭で
      // signal.aborted を確認して 'cancelled' を返すので、無限ループにはならない。
      if (
        err instanceof Error &&
        (err.name === 'AbortError' || err.name === 'TimeoutError')
      ) {
        continue;
      }
      throw err;
    }

    // An abort during the idle second must settle the loop now, not after the
    // full sleep — a cancelled daemon flow would otherwise keep a timer alive.
    // Both exits detach the listener: a 480 s loop otherwise accumulates one
    // listener per tick on the caller's signal.
    //
    // 日本語
    // 待機中の 1 秒間に中断が来たら、スリープを最後まで待たずに即座にループを終わらせる必要がある。
    // そうしないとキャンセルされたデーモンのフローがタイマーを生かし続けてしまう。どちらの出口でも
    // リスナーを外す。外さないと 480 秒のループで、ティックごとに 1 つずつ呼び出し側の signal に
    // リスナーが溜まっていく。
    // 【補足】setTimeout を Promise で包んだ「中断可能な sleep」。中断時は clearTimeout し、
    // 時間切れ時は removeEventListener する（`{ once: true }` は発火後に自動で外れる指定）。
    await new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, 1000);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  return { connected: false, message: 'Login timed out.', reason: 'timeout' };
}
