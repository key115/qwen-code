// 【補足】このファイルの役割: Live Host が接続先のデーモン（独立した qwen-live デーモン、または Qwen Code の serve / WebShell）を
// 見つけるための「ディスカバリーファイル」（既定は ~/.qwen/live/daemon.json）の読み取り・検証と、その変化の監視を行う。
// - ファイルはデーモン側（packages/qwen-live/src/host/discovery.ts、packages/cli/src/serve/live/discovery.ts）が書き出し、
//   待ち受け URL・認証トークン・プロトコルバージョン・PID・インスタンス固有のノンスを含む。
// - daemon-connection.ts の LiveDaemonConnection が DiscoveryMonitor でこのファイルをポーリングし、
//   内容が変わったら（デーモンの起動・再起動・停止）WebSocket 接続を張り直す。
// - トークンを含むため、本人所有・パーミッション 0600・通常ファイル・ループバック URL であることを厳しく検査する。
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { LIVE_PROTOCOL_VERSION } from '../shared/protocol.ts';

// 【補足】ファイルサイズの上限（16 KiB）と、instanceNonce の形式（英数字・_・- の 16〜256 文字）。
const MAX_DISCOVERY_BYTES = 16 * 1024;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;

// 【補足】検証済みのディスカバリー情報。token / configPath は任意。instanceNonce はデーモンのインスタンスごとに変わる値で、
// 同じ PID・URL でも別インスタンスであることを見分けるのに使う【推測】。
export type LiveDiscoveryRecord = {
  url: string;
  token?: string;
  configPath?: string;
  protocolVersion: number;
  pid: number;
  instanceNonce: string;
};

// 【補足】読み取り結果の判別可能ユニオン型（discriminated union）。kind の値で ready（有効）/ missing（ファイルなし）/
// invalid（不正。reason に理由コード）を区別し、TypeScript は kind を確認した分岐の中で対応するプロパティの型を絞り込む。
// signature はレコード内容の要約で、変化検出に使う。
export type DiscoveryResult =
  | { kind: 'ready'; record: LiveDiscoveryRecord; signature: string }
  | { kind: 'missing' }
  | { kind: 'invalid'; reason: string };

// 【補足】null でも配列でもないオブジェクト（JSON の {...}）かを判定する型ガード。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】ディスカバリーファイルのパス。環境変数 QWEN_LIVE_DISCOVERY_FILE があればそれ（相対パスはカレントから解決）、
// なければ ~/.qwen/live/daemon.json。
export function resolveDiscoveryPath(environment = process.env): string {
  const configured = environment.QWEN_LIVE_DISCOVERY_FILE;
  if (!configured) return join(homedir(), '.qwen', 'live', 'daemon.json');
  return isAbsolute(configured) ? configured : resolve(configured);
}

// 【補足】デーモンの URL から Host 用 WebSocket エンドポイント（/live/host）の URL を作る。
// - ホストがループバック（127.x.x.x / localhost / ::1）でなければ拒否する（トークンを外部ホストへ送らないため）
// - http → ws、https → wss に変換し、それ以外のスキームは拒否する
// - ユーザー情報・クエリ・フラグメントは取り除く（認証トークンは別途送る【推測】）
// readDiscoveryFile の URL 検証と buildWebShellSessionUrl の事前チェックにも使われる。
export function buildHostWebSocketUrl(value: string): string {
  const url = new URL(value);
  const ipv4Loopback =
    isIP(url.hostname) === 4 && url.hostname.startsWith('127.');
  const loopback =
    ipv4Loopback ||
    url.hostname === 'localhost' ||
    url.hostname === '[::1]' ||
    url.hostname === '::1';
  if (!loopback) throw new Error('daemon URL is not loopback');

  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error('daemon URL has an unsupported scheme');
  }

  url.username = '';
  url.password = '';
  url.pathname = '/live/host';
  url.search = '';
  url.hash = '';
  return url.toString();
}

// 【補足】WebShell の特定セッション画面の URL（/session/<sessionId>?workspace=<workspaceId>#token=...）を作る。
// 先頭の buildHostWebSocketUrl 呼び出しはループバック検査のためで、戻り値は使わない。
// トークンはサーバーへ送信されないフラグメント（#token=...）に入れる。daemon-connection.ts から呼ばれる。
export function buildWebShellSessionUrl(
  record: LiveDiscoveryRecord,
  target: { workspaceId: string; sessionId: string },
): string {
  buildHostWebSocketUrl(record.url);
  const url = new URL(record.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('daemon URL is not HTTP');
  }
  url.username = '';
  url.password = '';
  url.pathname = `/session/${encodeURIComponent(target.sessionId)}`;
  url.search = '';
  url.searchParams.set('workspace', target.workspaceId);
  url.hash = record.token
    ? new URLSearchParams({ token: record.token }).toString()
    : '';
  return url.toString();
}

// 【補足】ディスカバリーファイルを読み、安全性と形式を検証する。検査の順序:
// 1. lstat で存在確認（ENOENT なら missing）。シンボリックリンクを辿らない lstat を使い、リンク経由の差し替えを防ぐ
// 2. 通常ファイルであること、パーミッションがちょうど 0600、所有者が自分（getuid がある POSIX のみ）、サイズが 1〜16 KiB
// 3. JSON として読めて、各フィールドの型・長さ・形式が正しいこと（configPath は絶対パスで、ファイル名が config.json）
// 4. protocolVersion が Host の LIVE_PROTOCOL_VERSION と一致すること（非互換なデーモンへ接続しない）
// 5. URL がループバックの http(s)/ws(s) であること
// 失敗はすべて例外ではなく { kind: 'invalid', reason } で返し、呼び出し側が理由コードで状態表示できるようにする。
export async function readDiscoveryFile(
  path: string,
): Promise<DiscoveryResult> {
  let fileStat;
  try {
    fileStat = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { kind: 'missing' };
    return { kind: 'invalid', reason: 'discovery_unreadable' };
  }

  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    return { kind: 'invalid', reason: 'discovery_not_regular_file' };
  }
  if ((fileStat.mode & 0o777) !== 0o600) {
    return { kind: 'invalid', reason: 'discovery_permissions' };
  }
  if (
    typeof process.getuid === 'function' &&
    fileStat.uid !== process.getuid()
  ) {
    return { kind: 'invalid', reason: 'discovery_owner' };
  }
  if (fileStat.size <= 0 || fileStat.size > MAX_DISCOVERY_BYTES) {
    return { kind: 'invalid', reason: 'discovery_size' };
  }

  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return { kind: 'invalid', reason: 'discovery_json' };
  }
  if (!isRecord(value)) return { kind: 'invalid', reason: 'discovery_shape' };

  const protocolVersion = value.protocolVersion;
  const instanceNonce = value.instanceNonce;
  const configPath = value.configPath;
  if (
    typeof value.url !== 'string' ||
    value.url.length > 4_096 ||
    !Number.isSafeInteger(protocolVersion) ||
    !Number.isSafeInteger(value.pid) ||
    Number(value.pid) <= 0 ||
    typeof instanceNonce !== 'string' ||
    !NONCE_PATTERN.test(instanceNonce) ||
    (value.token !== undefined &&
      (typeof value.token !== 'string' || value.token.length > 4_096)) ||
    (configPath !== undefined &&
      (typeof configPath !== 'string' ||
        configPath.length > 4_096 ||
        configPath.includes('\0') ||
        !isAbsolute(configPath) ||
        basename(configPath) !== 'config.json'))
  ) {
    return { kind: 'invalid', reason: 'discovery_shape' };
  }
  if (Number(protocolVersion) !== LIVE_PROTOCOL_VERSION) {
    return { kind: 'invalid', reason: 'discovery_protocol' };
  }

  try {
    buildHostWebSocketUrl(value.url);
  } catch {
    return { kind: 'invalid', reason: 'discovery_url' };
  }

  // 【補足】signature はトークンそのものではなく SHA-256 ハッシュを含めた要約にする（比較用の文字列にトークンを平文で残さない）。
  const record: LiveDiscoveryRecord = {
    url: value.url,
    protocolVersion: Number(protocolVersion),
    pid: Number(value.pid),
    instanceNonce,
  };
  if (typeof value.token === 'string' && value.token)
    record.token = value.token;
  if (typeof configPath === 'string') record.configPath = configPath;
  return {
    kind: 'ready',
    record,
    signature: `${record.pid}:${record.instanceNonce}:${record.url}:${createHash(
      'sha256',
    )
      .update(record.token ?? '')
      .digest('hex')}:${record.configPath ?? ''}`,
  };
}

// 【補足】ディスカバリーファイルを intervalMs（既定 1 秒）ごとにポーリングし、結果が前回と変わったときだけ listener を呼ぶ。
// - lastIdentity: 前回通知した結果の識別文字列。pollInFlight: 実行中のポーリング（多重実行の防止）
// - lifecycleGeneration: start/stop のたびに増える世代番号。stop 後に完了した古いポーリングの結果を捨てるために使う
// reader はテストで読み取り関数を差し替えるための引数。
export class DiscoveryMonitor {
  private timer: NodeJS.Timeout | undefined;
  private lastIdentity = '';
  private pollInFlight: Promise<void> | undefined;
  private lifecycleGeneration = 0;

  constructor(
    readonly path: string,
    private readonly listener: (result: DiscoveryResult) => void,
    private readonly intervalMs = 1_000,
    private readonly reader = readDiscoveryFile,
  ) {}

  // 【補足】すぐに 1 回ポーリングしてからタイマーを開始する。unref() でこのタイマーがプロセス終了を妨げないようにする。
  // `void this.poll()` は Promise を待たずに捨てることを明示する書き方（未処理 Promise の lint 警告を避ける）。
  start(): void {
    if (this.timer) return;
    this.lifecycleGeneration += 1;
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.intervalMs);
    this.timer.unref();
  }

  // 【補足】世代を進めて進行中のポーリング結果を無効にし、lastIdentity を消して、次の start() で必ず通知されるようにする。
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.lifecycleGeneration += 1;
    this.pollInFlight = undefined;
    this.lastIdentity = '';
  }

  // 【補足】すでにポーリング中ならその完了を待つだけにして、同時に 2 回読み取らない。
  async poll(): Promise<void> {
    if (this.pollInFlight) return await this.pollInFlight;
    const generation = this.lifecycleGeneration;
    const operation = this.pollOnce(generation);
    this.pollInFlight = operation;
    try {
      await operation;
    } finally {
      if (this.pollInFlight === operation) this.pollInFlight = undefined;
    }
  }

  // 【補足】読み取り中に stop/start された（世代が変わった）なら結果を捨てる。
  // identity は ready ならシグネチャ、それ以外は kind と reason から作り、同じなら通知しない。
  private async pollOnce(generation: number): Promise<void> {
    const result = await this.reader(this.path);
    if (generation !== this.lifecycleGeneration) return;
    const identity =
      result.kind === 'ready'
        ? `ready:${result.signature}`
        : `${result.kind}:${result.kind === 'invalid' ? result.reason : ''}`;
    if (identity === this.lastIdentity) return;
    this.lastIdentity = identity;
    this.listener(result);
  }
}
