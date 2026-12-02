import { createDaemonRestRequest } from '../daemon/rest-request.js';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import AppStyles from '../App.module.css';
import {
  confirmDaemonTarget,
  getAllowedDaemonOrigin,
  getDaemonToken,
  isDaemonMixedContent,
  navigateToDaemon,
  persistDaemonToken,
} from '../config/daemon';
import {
  completeRemoteConnectionAdd,
  isRemoteConnectionAddActive,
  leaveRemoteConnectionAdd,
} from '../config/remote-connections';
import {
  isRemoteWorkspaceAddActive,
  leaveRemoteWorkspaceAdd,
} from '../config/remote-workspace-add';
import {
  openHostedWorkspace,
  useWorkspaceHosts,
} from '../config/workspace-hosts';
import type { WebShellLanguage } from '../i18n';
import { WebShellThemeId, type WebShellTheme } from '../themeContext';
import { Button } from './ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from './ui/card';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Spinner } from './ui/spinner';
import { DaemonConnectionHelp } from './DaemonConnectionHelp';

// 【補足】このファイルの役割: スタンドアロン版 Web Shell（ブラウザで開くページ）の起動時に、
// 本体アプリより先に表示される「認証ゲート（auth gate）」画面。接続先デーモン（qwen serve）の
// GET /capabilities にベアラートークン（Bearer token）付きで疎通確認（probe）を行い、
// 成功したら children(token) を呼んで本体アプリ（StandaloneApp）を描画する。
// 呼び出し元: client/main.tsx の main()。トークンの初期値は QR ペアリング・URL の #token=・
// sessionStorage 等から main.tsx が決める。
// 主な状態遷移:
// - 200 OK → トークンを保存（config/daemon.ts の persistDaemonToken）して本体へ。
// - 401 → トークン入力を促す / 403 → アクセスポリシー拒否の案内。
// - 503・429 などの一時的な失敗やネットワークエラー → 自動で再試行（Retry-After を尊重）。
// - body.code が daemon_runtime_failed → 起動失敗として再試行を止める。
// また、未確認の接続先（初めて見るオリジン）には利用者が「接続」を押すまで何も送らない
// （トークン漏えい防止のためのセキュリティ上の配慮）。

// A probe must give up well before the SDK's own 30s fetch timeout
// (DaemonClient DEFAULT_FETCH_TIMEOUT_MS) so the gate keeps retrying while the
// daemon cold-starts a runtime instead of hanging on one request.
//
// 日本語
// 1 回の疎通確認（probe）は SDK 自身の 30 秒の fetch タイムアウト
// （DaemonClient の DEFAULT_FETCH_TIMEOUT_MS）より十分早く諦める必要がある。そうすることで、
// デーモンがランタイムをコールドスタートしている間も 1 つのリクエストで固まらず、ゲートが再試行を続けられる。
const PROBE_TIMEOUT_MS = 10_000;
// 【補足】一時的な失敗後、次の疎通確認までの既定の待ち時間（2 秒）。
const RETRY_DELAY_MS = 2_000;
// Ceiling for a server-supplied Retry-After: a front proxy or rate limiter
// may ask for minutes, which would park the gate screen far past operator
// patience; re-probing at the ceiling is cheap and self-correcting.
//
// 日本語
// サーバーが指定する Retry-After の上限。前段のプロキシやレート制限機構は数分の待機を求めることがあり、
// そのままではゲート画面が利用者の我慢の限界をはるかに超えて止まってしまう。上限時間で再確認するのは
// 安価で、状況が変われば自然に回復する（self-correcting）。
const MAX_RETRY_DELAY_MS = 30_000;

// 【補足】ゲート画面に表示する文言のキー一覧。各言語の訳は下の COPY テーブルに置く。
interface AuthCopy {
  heading: string;
  connecting: string;
  starting: string;
  unreachable: string;
  notReady: string;
  startFailed: string;
  invalidToken: string;
  enterToken: string;
  policyBlocked: string;
  invalidAddress: string;
  mixedContent: string;
  addressChanged: string;
  confirmTarget: string;
  remoteHint: string;
  remoteUnreachable: string;
  switchUnavailable: string;
  addressLabel: string;
  tokenLabel: string;
  connect: string;
  retry: string;
  hint: string;
  local: string;
  remoteAddCancel: string;
  connectionAddCancel: string;
  pairingFailed: string;
}

// This gate renders before the app (and therefore before its I18nProvider), so
// it carries its own copy table instead of calling useI18n.
//
// 日本語
// このゲートは本体アプリより前に（つまりアプリの I18nProvider より前に）描画されるため、
// useI18n を呼ぶ代わりに独自の文言テーブルを持っている。
const EN_COPY: AuthCopy = {
  pairingFailed:
    'Pairing failed or the QR code expired. Scan a fresh QR code, or enter the daemon token.',
  heading: 'Connect to Qwen Code',
  connecting: 'Connecting…',
  starting: 'Daemon is starting…',
  unreachable: 'Cannot reach the daemon. Retrying…',
  remoteUnreachable:
    'Cannot reach the daemon. Retrying… The browser cannot distinguish a network, certificate, or cross-origin failure. See remote connection setup below.',
  notReady: 'Daemon is not ready. Retrying…',
  startFailed: 'Daemon failed to start.',
  invalidToken:
    'Invalid or expired token. Copy the current token from the server’s remote connection settings or startup output.',
  enterToken:
    'Enter the bearer token from the server’s remote connection settings or startup output.',
  policyBlocked:
    'The server or proxy refused the request (HTTP 403). Check its access rules, Host policy, and allowed page origins in remote connection settings.',
  invalidAddress: 'Invalid daemon address. Enter an HTTP or HTTPS origin.',
  mixedContent:
    'This HTTPS page cannot connect to a remote HTTP daemon. Use an HTTPS address for the remote service.',
  addressChanged:
    'Connection paused. Select Connect to use the entered address.',
  confirmTarget:
    'This page points to a daemon this browser has not connected to before. Connect only if you trust it.',
  remoteHint:
    'The token is sent to the address shown above. Enter only a token issued by that daemon.',
  switchUnavailable:
    'Browser storage is unavailable, so the token could not be carried to that daemon.',
  addressLabel: 'Daemon address',
  tokenLabel: 'Bearer token (optional)',
  connect: 'Connect',
  local: 'Return to local workspaces',
  remoteAddCancel: 'Cancel adding workspace',
  connectionAddCancel: 'Cancel adding connection',
  retry: 'Retry',
  hint: 'This token grants full access to the daemon. Only enter it on a page you opened from the daemon terminal or its QR code.',
};

// 【補足】言語コード → 文言の対応。Record<WebShellLanguage, AuthCopy> なので、
// WebShellLanguage に言語が追加されるとここにも訳を足さない限りコンパイルエラーになる。
// （WebShellLanguage は i18n-language.ts の 'en' | 'zh-CN' | 'zh-TW' | 'ru' で、日本語は未対応。
// 型外の値が実行時に来た場合に備え、使用側では `?? COPY.en` で英語にフォールバックしている。）
const COPY: Record<WebShellLanguage, AuthCopy> = {
  en: EN_COPY,
  'zh-TW': {
    pairingFailed:
      '配對失敗或二維碼已過期。請掃描新的二維碼，或輸入 daemon 令牌。',
    heading: '連線到 Qwen Code',
    connecting: '正在連線…',
    starting: '守護程序正在啟動…',
    unreachable: '無法訪問守護程序，正在重試…',
    remoteUnreachable:
      '無法連線守護程序，正在重試… 瀏覽器無法區分網路、證書或跨域失敗，請檢視下方的遠端連線配置說明。',
    notReady: '守護程序尚未就緒，正在重試…',
    startFailed: '守護程序啟動失敗。',
    invalidToken:
      '令牌無效或已過期，請從伺服器遠端連線設定或啟動輸出複製當前 token。',
    enterToken: '請輸入伺服器遠端連線設定或啟動輸出中的 bearer token。',
    policyBlocked:
      '服務或代理拒絕了請求（HTTP 403），請檢查訪問規則、Host 策略，以及遠端連線設定是否允許當前頁面來源。',
    invalidAddress: 'Daemon 地址無效。請輸入 HTTP 或 HTTPS origin。',
    mixedContent:
      '當前 HTTPS 頁面無法連線遠端 HTTP 服務，請使用遠端服務的 HTTPS 地址。',
    addressChanged: '連線已暫停。點選“連線”以使用填寫的地址。',
    confirmTarget:
      '此頁面指向一個本瀏覽器從未連線過的守護程序。僅在你信任它時再連線。',
    remoteHint: '令牌會傳送到上方顯示的地址。請只輸入該守護程序簽發的令牌。',
    switchUnavailable: '瀏覽器儲存不可用，因此無法把 token 帶到該 daemon。',
    addressLabel: 'Daemon 地址',
    tokenLabel: 'Bearer token（可選）',
    connect: '連線',
    local: '返回本地工作區',
    remoteAddCancel: '取消新增工作區',
    connectionAddCancel: '取消新增連線',
    retry: '重試',
    hint: '該令牌擁有守護程序的完整訪問權限。請僅在從守護程序終端或其二維碼開啟的頁面中輸入。',
  },
  'zh-CN': {
    pairingFailed:
      '配对失败或二维码已过期。请扫描新的二维码，或输入 daemon 令牌。',
    heading: '连接到 Qwen Code',
    connecting: '正在连接…',
    starting: '守护进程正在启动…',
    unreachable: '无法访问守护进程，正在重试…',
    remoteUnreachable:
      '无法连接守护进程，正在重试… 浏览器无法区分网络、证书或跨域失败，请查看下方的远程连接配置说明。',
    notReady: '守护进程尚未就绪，正在重试…',
    startFailed: '守护进程启动失败。',
    invalidToken:
      '令牌无效或已过期，请从服务器远程连接设置或启动输出复制当前 token。',
    enterToken: '请输入服务器远程连接设置或启动输出中的 bearer token。',
    policyBlocked:
      '服务或代理拒绝了请求（HTTP 403），请检查访问规则、Host 策略，以及远程连接设置是否允许当前页面来源。',
    invalidAddress: 'Daemon 地址无效。请输入 HTTP 或 HTTPS origin。',
    mixedContent:
      '当前 HTTPS 页面无法连接远端 HTTP 服务，请使用远端服务的 HTTPS 地址。',
    addressChanged: '连接已暂停。点击“连接”以使用填写的地址。',
    confirmTarget:
      '此页面指向一个本浏览器从未连接过的守护进程。仅在你信任它时再连接。',
    remoteHint: '令牌会发送到上方显示的地址。请只输入该守护进程签发的令牌。',
    switchUnavailable: '浏览器存储不可用，因此无法把 token 带到该 daemon。',
    addressLabel: 'Daemon 地址',
    tokenLabel: 'Bearer token（可选）',
    connect: '连接',
    local: '返回本地工作区',
    remoteAddCancel: '取消添加工作区',
    connectionAddCancel: '取消添加连接',
    retry: '重试',
    hint: '该令牌拥有守护进程的完整访问权限。请仅在从守护进程终端或其二维码打开的页面中输入。',
  },
  ru: {
    pairingFailed:
      'Сопряжение не удалось или QR-код истёк. Отсканируйте новый QR-код или введите токен демона.',
    heading: 'Подключение к Qwen Code',
    connecting: 'Подключение…',
    starting: 'Демон запускается…',
    unreachable: 'Не удаётся связаться с демоном. Повторная попытка…',
    remoteUnreachable:
      'Не удаётся связаться с демоном. Повторная попытка… Браузер не различает сетевой, сертификатный или cross-origin сбой. См. настройку удалённого подключения ниже.',
    notReady: 'Демон ещё не готов. Повторная попытка…',
    startFailed: 'Демону не удалось запуститься.',
    invalidToken:
      'Недействительный или истёкший токен. Скопируйте текущий токен из настроек удалённого подключения сервера или из вывода при запуске.',
    enterToken:
      'Введите bearer-токен из настроек удалённого подключения сервера или из вывода при запуске.',
    policyBlocked:
      'Сервер или прокси отклонил запрос (HTTP 403). Проверьте правила доступа, политику Host и разрешённые источники страниц в настройках удалённого подключения.',
    invalidAddress:
      'Недействительный адрес демона. Введите origin HTTP или HTTPS.',
    mixedContent:
      'Эта страница HTTPS не может подключиться к удалённому HTTP-демону. Используйте HTTPS-адрес удалённого сервиса.',
    addressChanged:
      'Подключение приостановлено. Нажмите «Подключить», чтобы использовать введённый адрес.',
    confirmTarget:
      'Эта страница указывает на демон, к которому этот браузер ещё не подключался. Подключайтесь, только если вы ему доверяете.',
    remoteHint:
      'Токен отправляется на адрес, указанный выше. Вводите только токен, выданный этим демоном.',
    switchUnavailable:
      'Хранилище браузера недоступно, поэтому токен не удалось перенести к этому демону.',
    addressLabel: 'Адрес демона',
    tokenLabel: 'Bearer-токен (необязательно)',
    connect: 'Подключить',
    local: 'Вернуться к локальным рабочим областям',
    remoteAddCancel: 'Отменить добавление рабочей области',
    connectionAddCancel: 'Отменить добавление подключения',
    retry: 'Повторить',
    hint: 'Этот токен даёт полный доступ к демону. Вводите его только на странице, которую вы открыли из терминала демона или по его QR-коду.',
  },
};

/** `Retry-After` in milliseconds (delta-seconds or HTTP-date), or undefined. （`Retry-After` ヘッダーをミリ秒に変換した値（秒数形式または HTTP 日付形式に対応）。無ければ undefined。） */
// 【補足】例: `Retry-After: 5` → 5000ms、`Retry-After: Wed, 21 Oct 2026 07:28:00 GMT` → その時刻までの差。
// どちらも最小 1 秒・最大 MAX_RETRY_DELAY_MS（30 秒）に丸める。
function retryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get('Retry-After');
  if (!raw) return undefined;
  const seconds = Number.parseInt(raw, 10);
  if (Number.isFinite(seconds) && seconds >= 0)
    return Math.min(Math.max(seconds, 1) * 1000, MAX_RETRY_DELAY_MS);
  const date = Date.parse(raw);
  if (!Number.isFinite(date)) return undefined;
  return Math.min(Math.max(date - Date.now(), 1000), MAX_RETRY_DELAY_MS);
}

export function StandaloneAuth({
  baseUrl,
  initialToken,
  initialAddress = baseUrl,
  language = 'en',
  theme = WebShellThemeId.Dark,
  invalidTarget = false,
  unconfirmedTarget = false,
  pairingFailed = false,
  onChangeTarget = navigateToDaemon,
  children,
}: {
  baseUrl: string;
  initialToken?: string;
  initialAddress?: string;
  /** Selects the gate copy. Defaults to English when omitted. （ゲートの文言の言語を選ぶ。省略時は英語。） */
  language?: WebShellLanguage;
  /** Selects the theme palette the app root will apply after mount. （マウント後にアプリのルートが適用するのと同じテーマ配色を選ぶ。） */
  theme?: WebShellTheme;
  // 【補足】invalidTarget: URL で指定された接続先アドレスが不正（http(s) オリジンでない等）。
  invalidTarget?: boolean;
  /** The daemon came from a link to an origin this browser has not used. （このブラウザでまだ使ったことのないオリジンへのリンクから来た接続先である。） */
  unconfirmedTarget?: boolean;
  // 【補足】pairingFailed: QR コードによるペアリング（一時コードとトークンの交換）に失敗した。
  // onChangeTarget: 別の接続先へ切り替える処理（既定は config/daemon.ts の navigateToDaemon で、
  // ページ遷移を伴う）。false を返したら切替不可（ブラウザストレージが使えない等）。
  // children: 認証成功後に呼ばれる描画関数（render props パターン）。受け入れられたトークンを受け取る。
  pairingFailed?: boolean;
  onChangeTarget?: (
    daemonOrigin: string,
    token?: string,
    options?: {
      continueFlow?: 'workspace' | 'connection';
    },
  ) => boolean | void;
  children: (token: string | undefined) => ReactNode;
}) {
  // 【補足】リモートワークスペース追加・リモート接続追加のフロー中かどうか（URL のクエリ等で判定）。
  // フロー中は成功時・キャンセル時の遷移先が通常と異なる。
  const copy = COPY[language] ?? COPY.en;
  const remoteWorkspaceAddActive = isRemoteWorkspaceAddActive();
  const remoteConnectionAddActive = isRemoteConnectionAddActive();
  const hosts = useWorkspaceHosts();
  const [address, setAddress] = useState(initialAddress);
  const [token, setToken] = useState(initialToken ?? '');
  // 【補足】accepted が設定されたら認証成功。トークン無し（認証不要のローカルデーモン）でも
  // 成功を表せるよう、トークンそのものではなくオブジェクトで包んでいる。
  const [accepted, setAccepted] = useState<{ token?: string }>();
  // Nothing is sent to an unconfirmed target until the user presses Connect.
  // （未確認の接続先には、利用者が「接続」を押すまで何も送信しない。）
  const [confirming, setConfirming] = useState(
    unconfirmedTarget && !invalidTarget,
  );
  // A failed pairing exchange parks the gate on the rescan copy only when
  // there is no credential left to try; with one (a stored device token) the
  // boot probe still runs, and the rescan copy surfaces if the daemon rejects
  // it. Session storage outlives a daemon restart, so "a credential exists"
  // is not "a credential worked".
  //
  // 日本語
  // ペアリングの交換に失敗した場合、ゲートを「再スキャンしてください」の文言で止めるのは、
  // 試せる資格情報が残っていないときだけ。資格情報（保存済みのデバイストークン）があれば起動時の
  // 疎通確認は実行し、デーモンがそれを拒否したときに再スキャンの文言を出す。
  // sessionStorage はデーモンの再起動後も残るので、「資格情報がある」ことは「資格情報が有効だった」
  // ことを意味しない。
  const awaitingPairing = pairingFailed && !initialToken;
  // 【補足】status は画面中央に出す状況メッセージ（role="status" のライブリージョンで読み上げ対象）。
  // busy は疎通確認中で、ボタンを無効化するのに使う。
  const [status, setStatus] = useState(
    invalidTarget
      ? copy.invalidAddress
      : confirming
        ? copy.confirmTarget
        : awaitingPairing
          ? copy.pairingFailed
          : copy.connecting,
  );
  const [busy, setBusy] = useState(
    !awaitingPairing && !invalidTarget && !confirming,
  );
  // Focus the token field only when entering a token is the pending step: an
  // invalid or unconfirmed target asks for the address (or a trust decision)
  // first, and the token input's later autoFocus would otherwise win focus.
  //
  // 日本語
  // トークンの入力が次に必要な手順であるときだけ、トークン欄にフォーカスする。接続先が不正・未確認の
  // 場合はまずアドレス（または信頼するかの判断）を求めるため。そうしないと、後から描画される
  // トークン欄の autoFocus がフォーカスを奪ってしまう。
  const [needsToken, setNeedsToken] = useState(
    awaitingPairing && !invalidTarget && !confirming,
  );
  // Every probe — the first one, a manual retry, and each auto-retry — is one
  // bump of this counter, so exactly one effect run owns the in-flight request
  // and aborts its predecessor on cleanup.
  //
  // 日本語
  // 初回・手動再試行・各自動再試行のすべての疎通確認は、このカウンターを 1 増やすことで行う。
  // これにより、実行中のリクエストを所有するエフェクト実行はちょうど 1 つになり、
  // クリーンアップ時に前回のリクエストを中断（abort）できる。
  const [attempt, setAttempt] = useState(0);
  // 【補足】次の疎通確認で送るトークン候補。state ではなく ref なのは、値の変更だけで再確認を
  // 起こさず、attempt の増加をきっかけに読み取らせるため。

  const candidateRef = useRef(initialToken ?? '');
  // Distinguish an operator-initiated probe from an automatic retry: only
  // the operator's probe may reset the button and the live region. Every
  // cold-start cycle otherwise flips a possibly-focused control and
  // re-announces two strings once per retry for the whole window.
  //
  // 日本語
  // 利用者（オペレーター）が起こした疎通確認と自動再試行を区別する。ボタンとライブリージョンを
  // リセットしてよいのは利用者による確認だけ。そうしないと、コールドスタート中の再試行のたびに、
  // フォーカスされているかもしれないボタンの状態が切り替わり、2 つの文言が待ち時間中ずっと
  // 再試行ごとに読み上げ直されてしまう。
  const operatorProbeRef = useRef(true);
  // Remember the credential the gate started with so a 401 against it can be
  // told apart from a 401 against something the operator just typed.
  //
  // 日本語
  // ゲート開始時の資格情報を覚えておき、それに対する 401 と、利用者がいま入力したものに対する 401 を
  // 区別できるようにする。
  const initialCandidateRef = useRef(initialToken ?? '');
  // 【補足】controllerRef: 実行中の疎通確認の中断用コントローラー。現在の所有者判定にも使う
  // （`controllerRef.current !== controller` なら、その応答は古いので捨てる）。
  // timerRef: 自動再試行の予約タイマー。
  const controllerRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Read through a ref so a language change re-labels the gate without
  // re-probing the daemon.
  // （ref 経由で読むことで、言語を切り替えてもデーモンへの再確認なしにゲートの文言だけを変えられる。）
  // 【補足】connect の useCallback 依存配列に copy を入れると、言語変更で connect が作り直され、
  // それを依存に持つエフェクトが再実行（＝再確認）されてしまうため。
  const copyRef = useRef(copy);
  copyRef.current = copy;

  // Stop the probe loop synchronously. Clearing the controller alone is not
  // enough: `retryIn`'s ownership check runs only when a response lands, so an
  // already-armed timer would still bump `attempt` and relaunch the probe
  // through the effect.
  //
  // 日本語
  // 疎通確認のループを同期的に停止する。コントローラーを消すだけでは不十分。`retryIn` の所有者確認は
  // 応答が届いたときにしか走らないので、すでにセットされたタイマーが `attempt` を増やし、
  // エフェクト経由で疎通確認を再開してしまうため。
  const retireProbe = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  // 【補足】1 回分の疎通確認。流れ:
  // 1. HTTPS ページから HTTP デーモンへの接続（混在コンテンツ: mixed content）はブラウザが拒否するので、
  //    送信せずに案内を出して終了。
  // 2. AbortController を作って「現在の所有者」として登録し、10 秒のタイムアウトを仕掛ける。
  // 3. GET /capabilities を送り、応答ステータスごとに分岐（下記）。
  // 4. 例外（ネットワークエラー・タイムアウト）は自動再試行に回す。
  const connect = useCallback(
    async (candidate: string) => {
      if (isDaemonMixedContent(baseUrl)) {
        setBusy(false);
        setNeedsToken(false);
        setStatus(copyRef.current.mixedContent);
        return;
      }
      const controller = new AbortController();
      controllerRef.current = controller;
      if (operatorProbeRef.current) {
        operatorProbeRef.current = false;
        setBusy(true);
        // Reset the live region too: keeping the previous outcome (e.g.
        // "Invalid or expired token…") on screen for the whole in-flight
        // probe leaves a screen-reader user without any announcement that
        // the submit landed. retryIn overwrites this once the outcome is
        // known. The automatic retry leaves both alone, so the transient
        // copy and an enabled button survive the whole cold start.
        //
        // 日本語
        // ライブリージョンもリセットする。前回の結果（例: 「トークンが無効か期限切れです…」）を
        // 確認中ずっと表示したままだと、スクリーンリーダー利用者には送信が受け付けられたという
        // 読み上げが一切届かない。結果が分かった時点で retryIn がこれを上書きする。
        // 自動再試行では両方とも触らないので、一時的な文言と有効なボタンがコールドスタート中ずっと保たれる。
        setStatus(copyRef.current.connecting);
      }
      const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
      // Transient failures re-probe on their own and leave the button enabled,
      // so a manual retry can always jump the queue.
      //
      // 日本語
      // 一時的な失敗は自動で再確認し、ボタンは有効なままにしておく。これにより手動の再試行で
      // いつでも待ち行列に割り込める。
      // 【補足】retryIn は「自分がまだ現在の所有者なら」メッセージを表示し、delayMs 後に attempt を
      // 増やして次の疎通確認をエフェクト経由で起動する。
      const retryIn = (delayMs: number, message: string): void => {
        if (controllerRef.current !== controller) return;
        setBusy(false);
        setStatus(message);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setAttempt((n) => n + 1), delayMs);
      };
      try {
        // 【補足】createDaemonRestRequest（daemon/rest-request.ts）の第 4 引数 true は
        // bypassAvailability。【推測】デーモンの可用性チェックを経由せず直接 REST を送るため。
        const response = await createDaemonRestRequest(
          baseUrl,
          candidate,
          undefined,
          true,
        )('/capabilities', {
          headers: candidate ? { Authorization: `Bearer ${candidate}` } : {},
          signal: controller.signal,
        });
        // 【補足】await の間に別の疎通確認が始まった（または停止された）なら、この応答は捨てる。
        if (controllerRef.current !== controller) return;
        // 【補足】成功: トークンを sessionStorage に保存し、接続先を「確認済み」として記録する。
        // リモート接続追加フロー中なら、そのフローを完了させて（ページ遷移するので）ここで終える。
        if (response.ok) {
          persistDaemonToken(candidate, baseUrl);
          confirmDaemonTarget(baseUrl);
          if (
            remoteConnectionAddActive &&
            completeRemoteConnectionAdd(baseUrl)
          ) {
            return;
          }
          setAccepted({ token: candidate || undefined });
        } else if (response.status === 401) {
          setBusy(false);
          setNeedsToken(true);
          // A rejected stored/fragment credential must not stay pre-filled in
          // the masked input: recovery replaces the value, not appends to it.
          // Only that credential is dropped. The field stays editable while an
          // automatic retry is outstanding, so a value typed during that window
          // is not what this 401 rejected and must survive it.
          //
          // 日本語
          // 拒否された保存済み／URL フラグメント由来の資格情報を、マスクされた入力欄に入れたままにしては
          // いけない。回復操作では値を「追記」ではなく「置き換え」させたいため。消すのはその資格情報だけ。
          // 自動再試行が控えている間も入力欄は編集可能なので、その間に入力された値はこの 401 が拒否した
          // ものではなく、消してはならない。
          if (candidate && candidate === initialCandidateRef.current)
            setToken((current) => (current === candidate ? '' : current));
          // A boot credential rejected after a failed pairing exchange points
          // at the rescan recovery, not the terminal-token copy a phone user
          // cannot act on; a rejected hand-typed token keeps the token copy.
          // An empty submit on the rescan screen keeps the rescan copy too:
          // "enter the daemon token" would drop the one instruction the phone
          // user can act on, and no later state change would restore it.
          //
          // 日本語
          // ペアリング交換に失敗した後に起動時の資格情報が拒否された場合は、スマートフォン利用者が
          // 対処できない「ターミナルのトークンを入力」の文言ではなく、再スキャンでの回復を案内する。
          // 手入力したトークンが拒否された場合はトークン用の文言のまま。
          // 再スキャン画面で空のまま送信した場合も再スキャンの文言を保つ。「デーモンのトークンを入力」に
          // すると、スマートフォン利用者が実行できる唯一の指示が消え、後の状態変化でも戻らないため。
          setStatus(
            candidate
              ? pairingFailed && candidate === initialCandidateRef.current
                ? copyRef.current.pairingFailed
                : copyRef.current.invalidToken
              : pairingFailed
                ? copyRef.current.pairingFailed
                : copyRef.current.enterToken,
          );
        } else if (response.status === 403) {
          // 【補足】403 はトークンではなく、サーバー/プロキシのアクセス規則・Host ポリシー・許可オリジン
          // による拒否。再試行しても変わらないので停止し、設定の見直しを案内する。
          setBusy(false);
          setNeedsToken(false);
          setStatus(copyRef.current.policyBlocked);
        } else {
          // The daemon discriminates permanent startup failure by body.code,
          // not by the absence of Retry-After: front proxies and the rate
          // limiter also emit bare 503/429, which are transient here.
          //
          // 日本語
          // デーモンは恒久的な起動失敗を、Retry-After の有無ではなく body.code で区別する。
          // 前段のプロキシやレート制限機構も素の 503/429 を返すが、ここではそれらは一時的なものとして扱う。
          // 【補足】`.catch(() => undefined)` で JSON でない本文（プロキシの HTML エラーページ等）も
          // 例外にせず undefined として扱う。`unknown` 型は使う前に型の確認が必須な安全な「何でも型」。
          const body: unknown = await response.json().catch(() => undefined);
          if (controllerRef.current !== controller) return;
          const code =
            typeof body === 'object' && body !== null
              ? (body as { code?: unknown }).code
              : undefined;
          if (code === 'daemon_runtime_failed') {
            const detail =
              typeof (body as { error?: unknown }).error === 'string'
                ? (body as { error: string }).error
                : undefined;
            setBusy(false);
            setStatus(
              detail
                ? `${copyRef.current.startFailed} ${detail}`
                : copyRef.current.startFailed,
            );
          } else {
            const retryAfter = retryAfterMs(response);
            retryIn(
              retryAfter ?? RETRY_DELAY_MS,
              response.status === 503
                ? copyRef.current.starting
                : copyRef.current.notReady,
            );
          }
        }
      } catch {
        // Network error, or our own timeout abort. An abort from a manual
        // retry or from unmount is caught by retryIn's ownership check.
        //
        // 日本語
        // ネットワークエラー、または自前のタイムアウトによる中断。手動再試行やアンマウントによる中断は
        // retryIn の所有者確認で除外される。
        // 【補足】同一オリジン以外（リモート）の場合は、ネットワーク・証明書・CORS のどれが原因か
        // ブラウザから区別できない旨と、下部の接続設定ヘルプを案内する文言にする。
        retryIn(
          RETRY_DELAY_MS,
          baseUrl === window.location.origin
            ? copyRef.current.unreachable
            : copyRef.current.remoteUnreachable,
        );
      } finally {
        clearTimeout(timeout);
      }
    },
    [baseUrl, pairingFailed, remoteConnectionAddActive],
  );

  // 【補足】疎通確認を起動するエフェクト。attempt が増えるたびに再実行され、クリーンアップで
  // 前回の確認（中断＋タイマー解除）を必ず止める。不正な接続先・確認待ち・ペアリング失敗直後
  // （利用者がまだ何もしていない attempt === 0）の場合は送信しない。
  useEffect(() => {
    if (invalidTarget || confirming || (awaitingPairing && attempt === 0))
      return undefined;
    void connect(candidateRef.current);
    return retireProbe;
  }, [
    connect,
    attempt,
    invalidTarget,
    confirming,
    awaitingPairing,
    retireProbe,
  ]);

  if (accepted) return children(accepted.token);
  // A credential supplied at boot (the desktop `#token=` URL, `serve --open`,
  // or a per-tab stored token) almost always authenticates on the first
  // probe. Painting the credential form during that round trip flashes a login
  // screen at startup, so hold it back until the probe asks for input.
  //
  // 日本語
  // 起動時に渡された資格情報（デスクトップ版の `#token=` URL、`serve --open`、タブごとの保存済み
  // トークン）は、ほぼ必ず最初の疎通確認で認証に成功する。その往復の間に資格情報フォームを描くと
  // 起動時にログイン画面が一瞬ちらつくので、確認が入力を求めるまでは表示を控える。
  const verifyingBootCredential =
    busy &&
    attempt === 0 &&
    !invalidTarget &&
    !confirming &&
    !awaitingPairing &&
    Boolean(initialToken);
  if (verifyingBootCredential) {
    return (
      <div
        data-web-shell-root
        data-web-shell-shadcn
        data-web-shell-gate
        className={`flex min-h-screen items-center justify-center bg-background p-6 text-foreground ${
          theme === WebShellThemeId.Light
            ? AppStyles.themeLight
            : `${AppStyles.themeDark} dark`
        }`}
      >
        <div
          role="status"
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <Spinner aria-hidden="true" />
          <span>{copy.connecting}</span>
        </div>
      </div>
    );
  }
  // 【補足】入力されたアドレスを許可された形式のオリジン（例: https://host:4170）に正規化する。
  // 不正なら空文字。現在の接続先と違えば「接続先の変更」として扱い、送信時はページ遷移する。
  const normalizedAddress = getAllowedDaemonOrigin(address.trim());
  const changingTarget = invalidTarget || normalizedAddress !== baseUrl;
  // 【補足】以下の JSX 内にある既存の英語コメント 2 つの訳:
  // (1) アドレス欄について: アドレス欄は `type="url"` なので、ブラウザ標準の制約検証
  //     （constraint validation）がそのままだと、最もありがちな不正入力である素の `IP:port` で
  //     送信自体を止めてしまい、この onSubmit ハンドラーが出すローカライズ済みの「アドレス不正」文言も
  //     表示されない。そのため form に noValidate を付けている。下のアプリ側の検査のほうが厳格で、
  //     http(s) 以外のスキーム、認証情報、パス、クエリ、ハッシュも拒否する。
  // (2) トークン欄について: placeholder は付けない。上のラベルと重複するうえ、マスク表示用の
  //     広い文字間隔（tracking）が適用されてしまうため。
  // 【補足】フォーム送信（Connect/Retry ボタン）の処理:
  // 1. アドレスが不正 → エラー文言を表示。混在コンテンツ → 確認を止めて案内を表示。
  // 2. 接続先を変える場合 → onChangeTarget で別オリジンのページへ遷移（トークンも引き継ぐ）。
  //    ワークスペース追加・接続追加のフロー中なら continueFlow でその続きを指定する。
  // 3. 同じ接続先 → 確認待ちを解除し、利用者起点の確認として attempt を増やして再確認する。
  return (
    <div
      // The generated Tailwind utilities and shadcn tokens are scoped to the
      // Web Shell root; the gate renders before App mounts, so it opts into
      // the same scope and theme palette the app root uses (App.tsx).
      // （生成された Tailwind のユーティリティと shadcn のトークンは Web Shell ルートにスコープされている。
      // ゲートは App のマウント前に描画されるので、アプリのルート（App.tsx）と同じスコープとテーマ配色を
      // 自ら指定する。）
      data-web-shell-root
      data-web-shell-shadcn
      data-web-shell-gate
      className={`flex min-h-screen items-center justify-center bg-background p-6 text-foreground ${
        theme === WebShellThemeId.Light
          ? AppStyles.themeLight
          : `${AppStyles.themeDark} dark`
      }`}
    >
      <Card className="w-full max-w-md">
        <CardHeader className="items-center text-center">
          <CardTitle className="text-2xl">{copy.heading}</CardTitle>
          {normalizedAddress && (
            <CardDescription className="font-mono text-xs break-all">
              {normalizedAddress}
            </CardDescription>
          )}
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <p
            role="status"
            className="text-center text-sm text-muted-foreground"
          >
            {status}
          </p>
          {/* The address field is `type="url"`, so native constraint validation
              would block submit — and this handler's localized invalid-address
              copy — for the likeliest malformed input, a bare `IP:port`. The
              app-level check below is the stricter one: it also rejects
              non-http(s) schemes, credentials, paths, queries and hashes. */}
          <form
            className="flex flex-col gap-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (!normalizedAddress) {
                setBusy(false);
                setStatus(copy.invalidAddress);
                return;
              }
              if (isDaemonMixedContent(normalizedAddress)) {
                retireProbe();
                setBusy(false);
                setStatus(copy.mixedContent);
                return;
              }
              if (changingTarget) {
                const candidate =
                  token.trim() || getDaemonToken(normalizedAddress);
                const switched = remoteWorkspaceAddActive
                  ? onChangeTarget(normalizedAddress, candidate, {
                      continueFlow: 'workspace',
                    })
                  : remoteConnectionAddActive
                    ? onChangeTarget(normalizedAddress, candidate, {
                        continueFlow: 'connection',
                      })
                    : onChangeTarget(normalizedAddress, candidate);
                if (switched === false) {
                  setBusy(false);
                  setStatus(copy.switchUnavailable);
                }
                return;
              }
              // Confirming an unfamiliar target starts its first probe.
              // （見慣れない接続先を確認（承認）すると、その最初の疎通確認が始まる。）
              if (confirming) setConfirming(false);
              operatorProbeRef.current = true;
              candidateRef.current = token.trim();
              setAttempt((n) => n + 1);
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="daemon-address">{copy.addressLabel}</Label>
              <Input
                id="daemon-address"
                type="url"
                inputMode="url"
                autoComplete="url"
                autoFocus={invalidTarget}
                placeholder="https://daemon.example.com:4170"
                className="h-11 font-mono"
                value={address}
                onChange={(event) => {
                  retireProbe();
                  setConfirming(true);
                  setBusy(false);
                  setStatus(copy.addressChanged);
                  setAddress(event.target.value);
                  setToken('');
                }}
              />
            </div>
            {/* No placeholder: it would repeat the label above and pick up the
                masked value's wide tracking. */}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="daemon-bearer-token">{copy.tokenLabel}</Label>
              <Input
                id="daemon-bearer-token"
                type="password"
                autoComplete="off"
                autoFocus={needsToken}
                className="h-11 font-mono text-base tracking-[0.18em]"
                value={token}
                onChange={(event) => setToken(event.target.value)}
              />
            </div>
            <Button
              type="submit"
              size="lg"
              className="h-11 w-full text-base"
              disabled={busy && !changingTarget}
            >
              {changingTarget || confirming
                ? copy.connect
                : busy
                  ? copy.connecting
                  : needsToken
                    ? copy.connect
                    : copy.retry}
            </Button>
          </form>
          {normalizedAddress &&
            normalizedAddress !== window.location.origin && (
              <DaemonConnectionHelp
                language={language}
                expanded={
                  status === copy.remoteUnreachable ||
                  status === copy.policyBlocked ||
                  status === copy.mixedContent
                }
              />
            )}
          {(remoteWorkspaceAddActive ||
            remoteConnectionAddActive ||
            invalidTarget ||
            baseUrl !== window.location.origin) && (
            <Button
              variant="outline"
              onClick={() => {
                // Retiring the target has to retire its probe loop first:
                // assigning a new URL does not stop the JS event loop, and the
                // document stays live until the navigation commits — long
                // enough, on a cold-starting local daemon, for a queued retry to
                // re-probe the daemon being left with its stored bearer token
                // and mount the app on it.
                //
                // 日本語
                // 接続先を離れる前に、まずその疎通確認ループを止めなければならない。新しい URL を代入しても
                // JS のイベントループは止まらず、遷移が確定するまでドキュメントは生きている。コールドスタート中の
                // ローカルデーモンでは、その間に予約済みの再試行が、離れようとしているデーモンへ保存済みの
                // ベアラートークンで再確認し、そこにアプリをマウントしてしまうことがある。
                retireProbe();
                setConfirming(true);
                if (remoteWorkspaceAddActive && leaveRemoteWorkspaceAdd()) {
                  return;
                }
                if (remoteConnectionAddActive && leaveRemoteConnectionAdd()) {
                  return;
                }
                onChangeTarget(window.location.origin);
              }}
            >
              {remoteWorkspaceAddActive
                ? copy.remoteAddCancel
                : remoteConnectionAddActive
                  ? copy.connectionAddCancel
                  : copy.local}
            </Button>
          )}
          {hosts
            .filter(
              (host) =>
                host.origin !== baseUrl &&
                host.origin !== window.location.origin,
            )
            .map((host) => (
              <Button
                key={host.origin}
                variant="outline"
                onClick={() => {
                  // See the local-return button: leaving a target must retire
                  // its probe loop before navigation is committed.
                  // （ローカルへ戻るボタンと同様に、接続先を離れる際は遷移の確定前に疎通確認ループを止める必要がある。）
                  retireProbe();
                  openHostedWorkspace(host.origin);
                }}
              >
                {host.origin}
              </Button>
            ))}
        </CardContent>
        <CardFooter className="justify-center">
          <p className="text-center text-xs text-muted-foreground">
            {copy.hint}
            {normalizedAddress &&
              normalizedAddress !== window.location.origin &&
              ` ${copy.remoteHint}`}
          </p>
        </CardFooter>
      </Card>
    </div>
  );
}
