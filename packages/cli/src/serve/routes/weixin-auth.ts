/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: WeChat（微信 / Weixin）チャネル用アカウントの QR コードログインをデーモン経由で行う
// REST ルート `/auth/weixin/...` を登録する。WeChat チャネルは Qwen Code のエージェントを WeChat から操作する
// ための連携機能で、そのアカウント資格情報（account.json）をここで取得・保存・削除する。
// ログインの流れ:
// 1. POST /auth/weixin/flows: 上流（WeChat 側 API）で QR コードを発行し、フロー ID・QR の URL・表示用 QR 文字列を返す
// 2. クライアントは GET /auth/weixin/flows/:id をポーリング。状態は waiting → scanned → ready / expired / error
// 3. ログイン成功時はトークンを account.json に保存（トークン自体は応答に含めない）
// 4. DELETE でフロー中止、POST /auth/weixin/revoke で全フロー中止とアカウント削除
// このほか GET /auth/weixin で現在のアカウント状態（設定済みか・userId 等）を返す。
// 構造は subscription-auth.ts（Qwen サブスクリプションのデバイス認可）とよく似ているが、放置されたフローを
// 回収する watchdog を持つ点が異なる。ログイン処理本体は packages/channels/weixin（@qwen-code/channel-weixin）。
// 登録元: packages/cli/src/serve/server.ts の registerWeixinAuthRoutes(app, mutate)。

import { randomUUID } from 'node:crypto';
import type { Application, RequestHandler, Response } from 'express';
import {
  clearAccount,
  DEFAULT_BASE_URL,
  loadAccount,
  saveAccount,
} from '@qwen-code/channel-weixin/accounts';
import { startLogin, waitForLogin } from '@qwen-code/channel-weixin/login';
import type {
  DaemonWeixinAccountStatus,
  DaemonWeixinLoginFlow,
} from '@qwen-code/sdk/daemon';

/** Concurrent flows are capped; each one polls the upstream once a second. （同時フロー数には上限がある。各フローは上流を毎秒ポーリングするため） */
const MAX_FLOWS = 4;
/**
 * How long a terminal view stays readable so a polling client can observe it.
 * Exported for the contract case that pins it against the documented window:
 * the behavioural test drives the seam, which would not notice this default
 * being shortened.
 *
 * 日本語
 * 終端状態（ready / expired / error）のビューを、ポーリング中のクライアントが確認できるよう読み取り可能なまま
 * 保持する時間。文書化された期間に対してこの値を固定する契約テストのために export している。振る舞いのテストは
 * テスト用の差し込み口（seam）を通して動かすので、この既定値が短くされても気づけないためである。
 */
export const TERMINAL_RETENTION_MS = 60_000;
/**
 * How long a live flow may go unpolled before it is treated as abandoned.
 *
 * Sized against the worst gap between two polls the daemon actually serves,
 * not against the poll cadence. The panel schedules its next poll only after
 * the previous one settles, and each poll carries its own 15 s budget, so
 * one stalled request alone puts 16.5 s between served polls. A hidden tab is
 * worse: Chromium throttles a page hidden for five minutes to one timer per
 * minute, so a backgrounded login can go ~75 s without a served poll. Reaping
 * inside either window would cancel a login the operator is still watching,
 * and the panel would take the 404 path back to "Not logged in" with no error.
 *
 * 120 s clears both and still reaps an orphan four times over before its 480 s
 * login deadline. Exported for the contract test that reads the client's two
 * constants and checks them against this one.
 *
 * 日本語
 * 稼働中のフローがポーリングされないまま、放棄されたとみなされるまでの時間。
 *
 * ポーリング間隔ではなく、デーモンが実際に処理する 2 回のポーリングの最悪の間隔に合わせて決めている。
 * パネルは前回のポーリングが完了してから次のポーリングを予約し、各ポーリングには 15 秒の時間予算があるので、
 * 1 回のリクエストが止まるだけで処理されるポーリングの間隔は 16.5 秒になる。非表示のタブはさらに悪い。
 * Chromium は 5 分間非表示のページのタイマーを 1 分に 1 回へ間引くため、バックグラウンドのログインは
 * 約 75 秒間ポーリングが処理されないことがある。どちらかの間隔内で回収すると、運用者がまだ見ているログインを
 * 中止してしまい、パネルは 404 の経路でエラー無しに「未ログイン」へ戻ってしまう。
 *
 * 120 秒はその両方を上回り、かつ 480 秒のログイン期限までに孤立したフローを 4 回分の余裕をもって回収できる。
 * クライアント側の 2 つの定数を読んでこの値と照合する契約テストのために export している。
 */
export const UNWATCHED_FLOW_MS = 120_000;

// 【補足】これ以上変化しない終端状態の集合。
const TERMINAL_STATUSES = new Set<DaemonWeixinLoginFlow['status']>([
  'ready',
  'expired',
  'error',
]);

export interface RegisterWeixinAuthRoutesOptions {
  /**
   * Test seam only. Production wiring passes nothing and no request field can
   * override it: a caller-supplied upstream URL would turn login into SSRF.
   *
   * 日本語
   * テスト用の差し込み口のみ。本番の配線では何も渡さず、どのリクエストフィールドからも上書きできない。
   * 呼び出し側が上流 URL を指定できると、ログインが SSRF（サーバーサイドリクエストフォージェリ: サーバーに
   * 任意の宛先へリクエストさせる攻撃）になってしまうため。
   */
  apiBaseUrl?: string;
  /** Test seam only, for the same reason: it shortens the abandonment bound. （同じ理由でテスト専用。放棄判定までの時間を短縮する） */
  unwatchedFlowMs?: number;
  /** Test seam only, for the same reason: it shortens the retention window. （同じ理由でテスト専用。終端ビューの保持期間を短縮する） */
  terminalRetentionMs?: number;
}

// 【補足】1 つのログインフローの状態。
// - view: クライアントに返す現在の状態
// - controller: 上流へのポーリングを中止するための AbortController
// - timer: 終端状態になった後の保持期限タイマー
// - watchdog: ポーリングが途絶えたフローを回収するタイマー
interface WeixinFlow {
  view: DaemonWeixinLoginFlow;
  controller: AbortController;
  timer: NodeJS.Timeout | undefined;
  watchdog: NodeJS.Timeout | undefined;
}

function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
}

/**
 * Block-glyph QR for the browser, following the Local Control route. Rendering
 * is best-effort: an over-capacity URL must not fail the flow, because the view
 * still carries `qrcodeUrl` and the operator can open it directly.
 *
 * 日本語
 * ブラウザ表示用のブロック文字による QR コード（Local Control のルートと同じ方式）。描画はベストエフォート:
 * 容量超過の URL でもフローを失敗させてはならない。ビューには `qrcodeUrl` が含まれており、運用者はそれを
 * 直接開けるからである。
 * 【補足】qrcode-terminal は動的 import（`await import(...)`）で必要になったときだけ読み込む。
 */
async function renderQr(url: string | undefined): Promise<string | undefined> {
  if (!url) return undefined;
  try {
    const { default: qrcode } = (await import('qrcode-terminal')) as {
      default: typeof import('qrcode-terminal');
    };
    qrcode.setErrorLevel('Q');
    let text: string | undefined;
    qrcode.generate(url, { small: true }, (code) => {
      text = code.trimEnd();
    });
    return text;
  } catch {
    return undefined;
  }
}

// Process-global account credentials belong to the daemon's home, never a
// workspace runtime: one account.json is shared by every weixin channel in
// every workspace, so a workspace-scoped route writing it would let one
// workspace replace another's account.
// アカウントの資格情報はプロセス全体で共有され、デーモンのホームに属し、ワークスペースのランタイムには決して属さない。
// 1 つの account.json がすべてのワークスペースのすべての weixin チャネルで共有されるので、ワークスペース単位の
// ルートがこれを書き込めると、あるワークスペースが別のワークスペースのアカウントを置き換えられてしまう。
export function registerWeixinAuthRoutes(
  app: Application,
  mutate: (opts?: { strict?: boolean }) => RequestHandler,
  options: RegisterWeixinAuthRoutesOptions = {},
): () => void {
  const apiBaseUrl = options.apiBaseUrl ?? DEFAULT_BASE_URL;
  const unwatchedFlowMs = options.unwatchedFlowMs ?? UNWATCHED_FLOW_MS;
  const terminalRetentionMs =
    options.terminalRetentionMs ?? TERMINAL_RETENTION_MS;
  const flows = new Map<string, WeixinFlow>();
  let disposed = false;

  // 【補足】停止（dispose）後はフロー系ルートと revoke を 404 にするミドルウェア
  // （GET /auth/weixin はこれを通さず、停止後は enabled: false を返す）。
  const allowed: RequestHandler = (_req, res, next) => {
    if (disposed) {
      res.status(404).json({ code: 'weixin_unavailable' });
      return;
    }
    next();
  };

  // 【補足】フローを中止して破棄する（上流ポーリングを abort し、保持タイマーと watchdog を解除）。
  const cancel = (id: string) => {
    const flow = flows.get(id);
    if (!flow) return;
    flow.controller.abort();
    clearTimeout(flow.timer);
    clearTimeout(flow.watchdog);
    flows.delete(id);
  };

  // A client that vanishes after the 201 — a page reload, not a closing dialog
  // — never sends DELETE and `res.on('close')` cannot fire once the response is
  // out. Its id is lost, so nothing else can reach the flow: it would hold a
  // live slot and poll the upstream for its whole deadline. Every poll re-arms
  // this, so only a flow nobody watches is reaped.
  // 201 の後に消えたクライアント（ダイアログを閉じたのではなくページを再読み込みした場合）は DELETE を送らず、
  // 応答を送り終えた後では `res.on('close')` も発火しない。その id は失われるので、他にフローへ到達する手段が無く、
  // フローは稼働枠を占有したまま期限いっぱいまで上流をポーリングし続けてしまう。ポーリングのたびにこれを再設定
  // するので、誰も見ていないフローだけが回収される。
  const armWatchdog = (id: string, flow: WeixinFlow) => {
    clearTimeout(flow.watchdog);
    flow.watchdog = setTimeout(() => cancel(id), unwatchedFlowMs);
    flow.watchdog.unref();
  };

  app.get('/auth/weixin', (_req, res) => {
    noStore(res);
    let account: ReturnType<typeof loadAccount>;
    try {
      account = loadAccount();
    } catch {
      // `loadAccount` reaches `getStateDir`, whose mkdir is outside its own
      // try, so a read-only home throws here. The write paths already answer a
      // stable code for that environment; a bare 500 would reach the panel as
      // an English stack trace. Not 404 — the client reads that as "this daemon
      // has no WeChat support".
      // `loadAccount` は `getStateDir` を呼び、その mkdir は自身の try の外にあるので、ホームが読み取り専用だと
      // ここで例外になる。書き込み系の経路はその環境に対して既に安定したコードを返している。素の 500 だと
      // パネルに英語のスタックトレースとして届いてしまう。404 にしないのは、クライアントがそれを
      // 「このデーモンは WeChat に対応していない」と解釈するため。
      res.status(502).json({ code: 'credentials_error' });
      return;
    }
    const status: DaemonWeixinAccountStatus = {
      enabled: !disposed,
      configured: account !== null,
      ...(account?.userId ? { userId: account.userId } : {}),
      ...(account?.savedAt ? { savedAt: account.savedAt } : {}),
    };
    res.status(200).json(status);
  });

  app.post(
    '/auth/weixin/flows',
    mutate({ strict: true }),
    allowed,
    async (_req, res) => {
      // Count live flows, not map entries. A terminal view is kept for
      // TERMINAL_RETENTION_MS so a polling client can still read it, and four
      // *finished* logins must not refuse a fifth start with nothing running.
      // マップのエントリ数ではなく稼働中のフロー数を数える。終端ビューはポーリング中のクライアントが読めるよう
      // TERMINAL_RETENTION_MS の間保持されるので、「終了済み」のログイン 4 件のせいで、何も動いていないのに
      // 5 件目の開始を拒否してはならない。
      const live = [...flows.values()].filter(
        (entry) => !TERMINAL_STATUSES.has(entry.view.status),
      ).length;
      if (live >= MAX_FLOWS) {
        res.status(429).json({ code: 'too_many_flows' });
        return;
      }
      const id = randomUUID();
      const controller = new AbortController();
      const flow: WeixinFlow = {
        view: { id, status: 'waiting' },
        controller,
        timer: undefined,
        watchdog: undefined,
      };

      // Reserve the slot before awaiting the upstream mint. Checking the cap
      // and registering across an await lets concurrent starts all pass the
      // check and then all register, exceeding MAX_FLOWS.
      // 上流での QR 発行を await する前に枠を予約する。上限の確認と登録の間に await を挟むと、同時に来た開始要求が
      // すべて確認を通過してからすべて登録され、MAX_FLOWS を超えてしまう。
      // 【補足】Node.js はシングルスレッドだが、await の間に他のリクエストの処理が割り込むため、
      // 「確認してから登録」は await を挟まず同期的に行う必要がある（Java の synchronized に相当する考慮）。
      flows.set(id, flow);

      // If the client goes away before the mint answers, it never learns this
      // id and so can never cancel it — the flow would hold a slot and poll
      // the upstream for its whole deadline with nobody able to stop it. A
      // tab refresh during login is enough to trigger that. `writableEnded`
      // keeps the normal path (response already sent) out of this.
      // 発行の応答が来る前にクライアントがいなくなると、クライアントはこの id を知り得ず中止もできない。フローは
      // 枠を占有したまま、誰も止められない状態で期限いっぱいまで上流をポーリングし続ける。ログイン中のタブの
      // 再読み込みだけでこれが起こる。`writableEnded` により、通常の経路（応答送信済み）はここから除外される。
      res.on('close', () => {
        if (!res.writableEnded) cancel(id);
      });

      let qrcodeId: string;
      try {
        const qr = await startLogin(apiBaseUrl, { signal: controller.signal });
        // Without a scannable URL the flow has nothing to show: the operator
        // could neither scan nor open a link, and a live flow renders no
        // retry action, so it would sit dead until the deadline. Treat it like
        // a failed mint. The encoder failing is different and stays tolerated
        // below — qrcodeUrl is what makes the flow usable, not the rendering.
        // スキャン可能な URL が無いと、フローには表示するものが無い。運用者はスキャンもリンクを開くこともできず、
        // 稼働中のフローには再試行の操作も表示されないので、期限まで死んだまま残ってしまう。発行失敗と同じに扱う。
        // エンコーダー（QR 描画）の失敗は別で、下では引き続き許容する。フローを使えるものにするのは描画ではなく
        // qrcodeUrl だからである。
        if (!qr.qrcodeUrl) throw new Error('QR code has no scannable URL');
        qrcodeId = qr.qrcodeId;
        flow.view = {
          id,
          status: 'waiting',
          qrcodeUrl: qr.qrcodeUrl,
          qrText: await renderQr(qr.qrcodeUrl),
        };
      } catch {
        // A failed mint releases its slot rather than occupying the cap.
        // 発行に失敗したら、上限の枠を占有し続けずに解放する。
        flows.delete(id);
        res.status(502).json({ code: 'qr_unavailable' });
        return;
      }
      noStore(res);
      res.status(201).json(flow.view);
      armWatchdog(id, flow);

      const finish = (view: DaemonWeixinLoginFlow) => {
        clearTimeout(flow.timer);
        // Terminal views are governed by the retention timer, not by whether
        // anyone is still reading them.
        // 終端ビューは、誰かがまだ読んでいるかどうかではなく、保持期限タイマーで管理される。
        clearTimeout(flow.watchdog);
        flow.view = view;
        flow.timer = setTimeout(() => cancel(id), terminalRetentionMs);
        flow.timer.unref();
      };

      // 【補足】上流のログイン完了を待つ（バックグラウンドで実行し、応答は既に返している）。
      // onEvent で途中経過（スキャン済み・QR 期限切れ・新しい QR）をビューに反映する。
      // 中止済み（signal.aborted）のフローの結果は捨てる。
      void waitForLogin({
        qrcodeId,
        apiBaseUrl,
        signal: controller.signal,
        onEvent: (event) => {
          if (event.type === 'scanned') {
            flow.view = { ...flow.view, status: 'scanned' };
            return;
          }
          if (event.type === 'expired') {
            // The QR is dead now, and the replacement mint can take up to its
            // own bound — or never publish one at all. Stop advertising the
            // dead code as scannable while that is in flight.
            // QR はもう無効で、代わりの発行には上限いっぱいの時間がかかるか、まったく発行されないこともある。
            // その間、無効なコードをスキャン可能として表示し続けないようにする。
            flow.view = {
              id,
              status: 'waiting',
              qrText: undefined,
              qrcodeUrl: undefined,
            };
            return;
          }
          if (event.type === 'qrcode') {
            void renderQr(event.qrcodeUrl).then((qrText) => {
              if (controller.signal.aborted) return;
              flow.view = {
                ...flow.view,
                status: 'waiting',
                qrcodeUrl: event.qrcodeUrl,
                qrText,
              };
            });
          }
        },
      })
        .then((result) => {
          if (controller.signal.aborted) return;
          if (result.connected && result.token) {
            try {
              saveAccount({
                token: result.token,
                baseUrl: result.baseUrl || apiBaseUrl,
                userId: result.userId,
                savedAt: new Date().toISOString(),
              });
            } catch {
              finish({ id, status: 'error', errorCode: 'credentials_error' });
              return;
            }
            // The token is consumed by the save and never enters the view.
            // トークンは保存に使われるだけで、ビュー（クライアントへの応答）には決して入らない。
            finish({ id, status: 'ready' });
            return;
          }
          if (result.reason === 'expired') {
            finish({ id, status: 'expired', errorCode: 'qr_expired' });
            return;
          }
          finish({ id, status: 'error', errorCode: 'login_failed' });
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          finish({ id, status: 'error', errorCode: 'login_failed' });
        });
    },
  );

  app.get('/auth/weixin/flows/:id', allowed, (req, res) => {
    const id = req.params['id'] ?? '';
    const flow = flows.get(id);
    if (!flow) {
      res.status(404).json({ code: 'flow_not_found' });
      return;
    }
    // 【補足】稼働中のフローがポーリングされたら watchdog を再設定（＝まだ見ている人がいる）。
    if (!TERMINAL_STATUSES.has(flow.view.status)) armWatchdog(id, flow);
    noStore(res);
    res.status(200).json(flow.view);
  });

  app.delete(
    '/auth/weixin/flows/:id',
    mutate({ strict: true }),
    allowed,
    (req, res) => {
      cancel(req.params['id'] ?? '');
      res.status(204).end();
    },
  );

  app.post(
    '/auth/weixin/revoke',
    mutate({ strict: true }),
    allowed,
    (_req, res) => {
      for (const id of [...flows.keys()]) cancel(id);
      try {
        clearAccount();
      } catch {
        res.status(502).json({ code: 'credentials_error' });
        return;
      }
      res.status(204).end();
    },
  );

  // 【補足】停止関数（server.ts でデーモン停止時に呼ばれる）。全フローを中止する。
  return () => {
    disposed = true;
    for (const id of [...flows.keys()]) cancel(id);
  };
}
