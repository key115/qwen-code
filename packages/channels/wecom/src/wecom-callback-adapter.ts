// 【補足】このファイルの役割: WeCom 自建アプリの「API 受信（HTTP コールバック）」方式のチャネル
// （channelType 'wecom-callback'）。WeCom からの HTTP リクエストを自前の HTTP サーバーで受け、
// 署名検証・復号してエージェントに渡し、返信は WeCom のサーバー API（message/send）で送る。
// - callback-plugin.ts の callbackPlugin.createChannel() から生成される
// - 暗号処理は wecom-callback-crypto.ts に分離されている
// - 受信メッセージは ChannelBase.handleInbound()（packages/channels/base/src/ChannelBase.ts）へ渡し、
//   エージェントの応答は ChannelBase から sendMessage() で返ってくる
// 対象は 1 対 1 のテキストメッセージのみ（グループ・画像等は扱わない）。
// AI ボット SDK の WebSocket を使う 'wecom' チャネル（WeComAdapter.ts）とは別方式。
// 【補足】`type IncomingMessage` のように import 内で個別に `type` を付けると、その名前だけ
// 型専用のインポートになる（コンパイル後の JS から消える）。
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { ChannelBase } from '@qwen-code/channel-base';
import type {
  ChannelAgentBridge,
  ChannelBaseOptions,
  ChannelConfig,
  SessionTarget,
} from '@qwen-code/channel-base';
import {
  decodeCallbackKey,
  decryptCallback,
  parseCallbackXml,
  verifyCallbackSignature,
} from './wecom-callback-crypto.js';

// 【補足】POST 本文の上限（64 KiB）、リプレイ（再送攻撃）を防ぐためのタイムスタンプ許容幅（±5 分）、
// WeCom サーバー API のベース URL。
const MAX_BODY_BYTES = 64 * 1024;
const REPLAY_WINDOW_MS = 5 * 60 * 1000;
const API_ROOT = 'https://qyapi.weixin.qq.com/cgi-bin/';

// 【補足】チャネル設定を検証し、使いやすい形（鍵は Buffer に変換済み）で返す。
// 不正な値は例外（エラーメッセージは設定画面にそのまま表示される）。
// コンストラクタと callback-plugin.ts の validateConfig() から呼ばれる。
// 戻り値の型は明示されておらず、return 文のオブジェクトから TypeScript が推論する。
export function parseCallbackConfig(config: Readonly<Record<string, unknown>>) {
  const required = (field: string): string => {
    const value = config[field];
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`WeCom Callback requires ${field}`);
    }
    return value.trim();
  };
  const corpId = required('corpId');
  const agentId = required('agentId');
  if (!/^[1-9]\d*$/.test(agentId) || !Number.isSafeInteger(Number(agentId))) {
    throw new Error('WeCom Callback agentId must be a positive integer string');
  }
  const corpSecret = required('corpSecret');
  const token = required('token');
  const key = decodeCallbackKey(required('encodingAESKey'));
  const host = config['webhookHost'] ?? '127.0.0.1';
  const port = config['webhookPort'] ?? 8645;
  if (typeof host !== 'string' || !host.trim()) {
    throw new Error('WeCom Callback webhookHost must be a nonempty string');
  }
  if (
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error(
      'WeCom Callback webhookPort must be an integer from 1 to 65535',
    );
  }
  return { corpId, agentId, corpSecret, token, key, host, port };
}

// 【補足】値が「1 人のユーザー ID」として安全か判定する。空・前後空白・'@all'（全員宛て）・
// '|'（WeCom API で複数宛先の区切り文字）・空白・制御文字を含むものを拒否し、
// 誤って複数人や全社員へ送信してしまうことを防ぐ。
function isSingleUser(value: string): boolean {
  return (
    value.length > 0 &&
    value.trim() === value &&
    value.toLowerCase() !== '@all' &&
    !/[|\s]/.test(value) &&
    [...value].every((character) => character.charCodeAt(0) >= 32)
  );
}

// 【補足】HTTP コールバック方式の WeCom チャネル本体。主な状態:
// - callback: 検証済みの設定（parseCallbackConfig() の戻り値）
// - server / connecting: HTTP サーバーと、listen 中の Promise（connect() の二重実行防止）
// - abort: disconnect() で中断するための AbortController（一度中断したら再接続不可）
// - seen: 処理済み MsgId → 有効期限。WeCom の再送（同じメッセージの重複配信）を無視するため
// - accessToken / refreshingToken: サーバー API 用アクセストークンのキャッシュと、更新中の Promise
export class WeComCallbackChannel extends ChannelBase {
  private readonly callback;
  private server?: Server;
  private connecting?: Promise<void>;
  private readonly abort = new AbortController();
  private readonly seen = new Map<string, number>();
  private accessToken?: { value: string; expiresAt: number };
  private refreshingToken?: Promise<string>;

  constructor(
    name: string,
    config: ChannelConfig & Record<string, unknown>,
    bridge: ChannelAgentBridge,
    options?: ChannelBaseOptions,
  ) {
    super(name, config, bridge, options);
    this.callback = parseCallbackConfig(config);
  }

  // 【補足】HTTP サーバーを起動する。実行中の起動があればその Promise を共有し、
  // 起動済みなら何もしない（冪等）。
  async connect(): Promise<void> {
    if (this.abort.signal.aborted)
      throw new Error('WeCom Callback is disconnected');
    if (this.connecting) return this.connecting;
    if (this.server) return;
    this.connecting = this.listen();
    try {
      await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  // 【補足】node:http のサーバーを作って listen する。
  // - リクエストごとに receive() を呼び、例外は 400 'Invalid callback' に変換する（詳細は返さない）
  // - requestTimeout/headersTimeout で遅いクライアントによる接続占有（Slowloris 的攻撃）を抑える
  // - listen の完了・エラー・中断（abort）のどれかで Promise が決着する
  // - 失敗時は server を未設定に戻し、finally で abort リスナーを外す
  private async listen(): Promise<void> {
    const server = createServer((req, res) => {
      void this.receive(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(400);
        res.end('Invalid callback');
      });
    });
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    this.server = server;
    const signal = this.abort.signal;
    let onAbort: () => void = () => {};
    try {
      await new Promise<void>((resolve, reject) => {
        onAbort = () => reject(new Error('WeCom Callback is disconnected'));
        signal.addEventListener('abort', onAbort, { once: true });
        server.on('error', (error) => {
          process.stderr.write('[WeCom Callback] HTTP server error.\n');
          reject(error);
        });
        server.listen(
          { port: this.callback.port, host: this.callback.host, signal },
          resolve,
        );
      });
    } catch (error) {
      this.server = undefined;
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  // 【補足】切断。中断シグナルを発火し、トークンと重複検出の記録を破棄し、
  // 既存の接続をすべて閉じてからサーバーの close 完了を待つ。
  async disconnect(): Promise<void> {
    this.abort.abort();
    this.accessToken = undefined;
    this.seen.clear();
    const server = this.server;
    this.server = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  // 【補足】ChannelBase のフック。切断後に（キュー待ちなどで遅れて）新しいターンを始めないようにする。
  protected override canStartInboundTurn(): boolean {
    return !this.abort.signal.aborted;
  }

  // 【補足】能動送信（スケジュールタスク等）に対応。ただし宛先は 1 対 1 の単一ユーザーのみ。
  override supportsProactiveSend(): boolean {
    return true;
  }

  protected override supportsProactiveTarget(target: SessionTarget): boolean {
    return (
      !target.isGroup &&
      target.threadId === undefined &&
      isSingleUser(target.chatId)
    );
  }

  // 【補足】1 件の HTTP リクエストを処理する。WeCom のコールバックは 2 種類:
  // - GET: URL 検証（管理画面でコールバック URL を設定した時）。echostr を復号して平文で返す
  // - POST: メッセージ通知。本文の XML から Encrypt を取り出して復号する
  // 処理の流れ:
  //   1. パスが /wecom/callback 以外は 404、GET/POST 以外は 405
  //   2. timestamp が現在時刻 ±5 分以内か、nonce があるかを確認（リプレイ対策）
  //   3. 署名を検証して復号（失敗は例外 → listen() 側で 400）
  //   4. POST なら復号した XML の宛先（ToUserName=corpId、AgentID）を確認
  //   5. テキスト以外は 'success' を返して無視
  //   6. MsgId で重複を除外し、許可された送信者なら seen に記録
  //   7. 先に 'success' を返してから handleInbound() を非同期で実行
  //      （WeCom は数秒以内に応答が無いと再送するため、エージェント処理の完了を待たない）
  private async receive(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/wecom/callback') {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.writeHead(405, { Allow: 'GET, POST' }).end();
      return;
    }
    const params = url.searchParams;
    const timestamp = params.get('timestamp') ?? '';
    const nonce = params.get('nonce') ?? '';
    if (
      !/^\d+$/.test(timestamp) ||
      Math.abs(Date.now() - Number(timestamp) * 1000) > REPLAY_WINDOW_MS ||
      !nonce
    ) {
      throw new Error('Invalid callback timestamp or nonce');
    }
    let encrypted: string;
    if (req.method === 'GET') {
      encrypted = params.get('echostr') ?? '';
    } else {
      // 【補足】`for await ... of req` はストリーム（IncomingMessage）をチャンク単位で非同期に
      // 読み取る構文。上限超過時は 413 を返して読み取りを打ち切る。
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const buffer = Buffer.from(chunk);
        size += buffer.length;
        if (size > MAX_BODY_BYTES) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(buffer);
      }
      const outer = parseCallbackXml(Buffer.concat(chunks).toString('utf8'));
      encrypted = outer['Encrypt'] ?? '';
    }
    verifyCallbackSignature(
      this.callback.token,
      timestamp,
      nonce,
      encrypted,
      params.get('msg_signature') ?? '',
    );
    const plaintext = decryptCallback(
      this.callback.key,
      this.callback.corpId,
      encrypted,
    );
    if (req.method === 'GET') {
      res
        .writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end(plaintext);
      return;
    }
    const message = parseCallbackXml(plaintext);
    if (
      message['ToUserName'] !== this.callback.corpId ||
      message['AgentID'] !== this.callback.agentId
    ) {
      throw new Error('Invalid callback application');
    }
    if (message['MsgType'] !== 'text') {
      res.end('success');
      return;
    }
    const sender = message['FromUserName'] ?? '';
    const id = message['MsgId'] ?? '';
    const content = message['Content'];
    if (!isSingleUser(sender) || !id || content === undefined) {
      throw new Error('Invalid callback message');
    }
    // 【補足】期限切れの記録を掃除してから重複判定する。記録するのは送信者ゲート
    // （allowedUsers 等）を通る送信者のメッセージだけで、許可外の送信者に seen を埋め尽くされないようにする。
    // 記録が 10,000 件に達したら 503 を返し、メモリの無制限な増加を防ぐ（WeCom 側が後で再送する）。
    // 有効期限は「受信時刻とメッセージ時刻の遅い方 + 5 分」で、リプレイ許容幅をカバーする。
    const now = Date.now();
    for (const [key, expiresAt] of this.seen) {
      if (now > expiresAt) this.seen.delete(key);
    }
    if (this.seen.has(id)) {
      res.end('success');
      return;
    }
    if (this.senderGateFor({ chatId: sender }).isAllowed(sender)) {
      if (this.seen.size >= 10_000) {
        res.writeHead(503).end();
        return;
      }
      this.seen.set(
        id,
        Math.max(now, Number(timestamp) * 1000) + REPLAY_WINDOW_MS,
      );
    }
    // 【補足】handleInbound() の前に `void` を付けるのは「Promise を意図的に待たない」ことの明示
    // （floating promise の lint 対策）。失敗は catch で stderr に記録するだけ。
    // 送信者の許可判定（未許可時の扱い）は ChannelBase 側の受信処理に任せる【推測】。
    res.end('success');
    if (this.abort.signal.aborted) return;
    void this.handleInbound({
      channelName: this.name,
      senderId: sender,
      senderName: sender,
      chatId: sender,
      messageId: id,
      text: content,
      isGroup: false,
      isMentioned: false,
      isReplyToBot: false,
    }).catch(() => {
      process.stderr.write('[WeCom Callback] Message processing failed.\n');
    });
  }

  // 【補足】WeCom サーバー API の呼び出し共通処理。body があれば POST（JSON）、無ければ GET。
  // AbortSignal.any() で「切断による中断」と「15 秒タイムアウト」のどちらでも中断されるようにし、
  // リダイレクトは拒否する。通信失敗や JSON でない応答は詳細を伏せた汎用エラーにする
  // （URL のクエリに access_token や corpsecret が含まれるため、エラー経由で漏れないようにする【推測】）。
  private async requestApi(
    path: string,
    params: URLSearchParams,
    body?: object,
  ): Promise<Record<string, unknown>> {
    let result: unknown;
    try {
      const response = await fetch(`${API_ROOT}${path}?${params}`, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.any([
          this.abort.signal,
          AbortSignal.timeout(15_000),
        ]),
        redirect: 'error',
      });
      if (!response.ok) throw new Error('HTTP failure');
      result = await response.json();
    } catch {
      throw new Error('WeCom Callback API request failed');
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new Error('Invalid WeCom Callback API response');
    }
    return result as Record<string, unknown>;
  }

  // 【補足】アクセストークン（access_token）を取得する。キャッシュが有効ならそれを返し、
  // 更新中なら同じ Promise を共有して gettoken API の同時多重呼び出しを避ける（single-flight）。
  // 有効期限は expires_in より 60 秒早めに切れる扱いにし、期限ぎりぎりのトークン使用を避ける。
  private async getToken(): Promise<string> {
    if (this.abort.signal.aborted)
      throw new Error('WeCom Callback is disconnected');
    if (this.accessToken && this.accessToken.expiresAt > Date.now())
      return this.accessToken.value;
    if (this.refreshingToken) return this.refreshingToken;
    const refresh = (async () => {
      const data = await this.requestApi(
        'gettoken',
        new URLSearchParams({
          corpid: this.callback.corpId,
          corpsecret: this.callback.corpSecret,
        }),
      );
      if (
        data['errcode'] !== 0 ||
        typeof data['access_token'] !== 'string' ||
        !data['access_token'] ||
        typeof data['expires_in'] !== 'number' ||
        data['expires_in'] <= 0
      ) {
        throw new Error('WeCom Callback access token request failed');
      }
      this.accessToken = {
        value: data['access_token'],
        expiresAt: Date.now() + Math.max(0, data['expires_in'] - 60) * 1000,
      };
      return this.accessToken.value;
    })();
    this.refreshingToken = refresh;
    try {
      return await refresh;
    } finally {
      this.refreshingToken = undefined;
    }
  }

  // 【補足】エージェントの応答を WeCom のアプリメッセージ（message/send）として送る。
  //   1. 宛先が単一ユーザーか確認
  //   2. 本文を UTF-8 で 2048 バイト以下のチャンクに分割（WeCom のテキストメッセージ上限。
  //      `for...of` で文字列を回すとサロゲートペアも 1 文字として扱われ、絵文字を途中で切らない）
  //   3. 各チャンクを送信。トークン無効・期限切れ（errcode 40014/42001）なら 1 回だけ
  //      トークンを破棄して再取得・再送する
  //   4. それ以外のエラーや宛先不正（invaliduser / unlicenseduser）は例外
  async sendMessage(chatId: string, text: string): Promise<void> {
    if (!isSingleUser(chatId))
      throw new Error('WeCom Callback requires a single user recipient');
    let chunk = '';
    let bytes = 0;
    const chunks: string[] = [];
    for (const character of text) {
      const length = Buffer.byteLength(character);
      if (bytes + length > 2048) {
        chunks.push(chunk);
        chunk = '';
        bytes = 0;
      }
      chunk += character;
      bytes += length;
    }
    if (chunk) chunks.push(chunk);
    for (const content of chunks) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const token = await this.getToken();
        const result = await this.requestApi(
          'message/send',
          new URLSearchParams({ access_token: token }),
          {
            touser: chatId,
            msgtype: 'text',
            agentid: Number(this.callback.agentId),
            text: { content },
          },
        );
        if (
          attempt === 0 &&
          (result['errcode'] === 40014 || result['errcode'] === 42001)
        ) {
          if (this.accessToken?.value === token) this.accessToken = undefined;
          continue;
        }
        if (
          result['errcode'] !== 0 ||
          result['invaliduser'] ||
          result['unlicenseduser']
        ) {
          const code =
            typeof result['errcode'] === 'number'
              ? result['errcode']
              : 'unknown';
          throw new Error(
            `WeCom Callback message delivery failed (code ${code})`,
          );
        }
        break;
      }
    }
  }
}
