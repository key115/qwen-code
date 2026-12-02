/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネル（外部チャットサービス連携のインスタンス）の管理 API を登録する。
// 同じルート群を 2 つのプレフィックスで登録する:
//   - `/workspace/...`             プライマリ（起動時にバインドされた）ワークスペース
//   - `/workspaces/:workspace/...` URL で指定したワークスペース（内部の Conversations ランタイム含む）
// 主なルート: チャネル種別カタログ、一覧、イベントジャーナル閲覧、QR ログイン、ペアリング
// （外部ユーザー/グループの利用承認）、設定の作成・更新・削除（楽観ロック: expectedRevision）、
// 起動時有効化、start / stop / restart。
// 呼び出し元は packages/cli/src/serve/server.ts の `registerWorkspaceChannelManagementRoutes(app, {...})`。
// 実処理は ../channel-management-service.ts の ChannelManagementService に委譲し、このファイルは
// 入力検証・ランタイム解決・エラーコード→HTTP ステータス変換・キャッシュ抑止を担う。

import type { Application, Request, RequestHandler, Response } from 'express';
import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import {
  channelEventScopeDir,
  CHANNEL_EVENT_MAX_READ,
  CHANNEL_EVENT_TYPES,
  readChannelEvents,
  sanitizeLogText,
} from '@qwen-code/channel-base';
import type {
  ChannelEventQuery,
  ChannelEventType,
} from '@qwen-code/channel-base';
import { supportedChannelCatalog } from '../../commands/channel/channel-registry.js';
import { readSettingsSnapshot } from '../../config/settings.js';
import { channelLinkMetaForEvents } from '../channel-link-meta.js';
import type {
  ChannelPairingApprovalSubject,
  ChannelManagementService,
  ChannelStartupRequest,
  ChannelUpsertRequest,
  RevisionRequest,
} from '../channel-management-service.js';
import { assertValidChannelSecretUpdates } from '../channel-settings-store.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeWithLiveCompatibilityFromParam,
  sendConversationRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

// 【補足】MAX_ERROR_LENGTH: 応答に載せるエラーメッセージの最大長。
// MAX_INSTANCE_NAME_BYTES: チャネルインスタンス名の最大バイト数（UTF-8）。【推測】多くのファイルシステムの名前長上限 255 に合わせた値。
// WINDOWS_DEVICE_NAME: Windows で予約されたデバイス名（CON, NUL, COM1 等）。インスタンス名は
// ディレクトリ名にも使われるため、どの OS でも安全に作れる名前に制限している。
const MAX_ERROR_LENGTH = 512;
const MAX_INSTANCE_NAME_BYTES = 255;
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

// 【補足】server.ts から注入される依存。
// - primaryRuntime: `/workspace` プレフィックスで使うプライマリワークスペースのランタイム
// - resolveService: ランタイムに対応する ChannelManagementService を返す（同期/非同期どちらも可。未対応なら undefined）
// - parseAndValidateClientId: `X-Qwen-Client-Id` の検証（ランタイムのブリッジを使う）。不正時は 400 を書いて null
// - conversationRuntimeActivity: Conversations ランタイム上の処理を数えるゲート（デーモン終了時の待ち合わせ用）
interface RegisterWorkspaceChannelManagementRoutesDeps {
  primaryRuntime: WorkspaceRuntime;
  workspaceRegistry: WorkspaceRegistry;
  resolveService: (
    runtime: WorkspaceRuntime,
  ) =>
    | ChannelManagementService
    | undefined
    | Promise<ChannelManagementService | undefined>;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
    runtime: WorkspaceRuntime,
  ) => string | undefined | null;
  /**
   * The daemon's boot-time environment snapshot. Parent-process runtimes
   * without an overlay resolve settings variables against it; reading the
   * live process environment here would couple a read-only route to shared
   * mutable state.
   *
   * 日本語
   * デーモン起動時点の環境変数スナップショット。オーバーレイを持たない親プロセス側の
   * ランタイムは、設定内の変数（`${VAR}`）をこれに対して解決する。ここで現在の
   * process.env を読むと、読み取り専用のルートを共有された可変状態に結びつけてしまう。
   */
  daemonEnv: Readonly<NodeJS.ProcessEnv>;
  conversationRuntimeActivity?: ConversationRuntimeActivityGate;
}

// 【補足】リクエストからワークスペースランタイムを解決する関数の型。解決できなければ
// 応答を書き込んだうえで null を返す（プレフィックスごとに実装を差し替える）。
type RuntimeResolver = (req: Request, res: Response) => WorkspaceRuntime | null;

// 【補足】`value is Record<...>` はユーザー定義型ガード。true を返した後の呼び出し側では
// value がその型に絞り込まれる（Java の instanceof＋キャストを 1 つにしたようなもの）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 【補足】文字列が正しい UTF-16 か（対になっていないサロゲートを含まないか）を判定する。
// encodeURIComponent は不正なサロゲートで URIError を投げる性質を利用している。
function isWellFormed(value: string): boolean {
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

// 【補足】チャネルインスタンス名が「どの OS でもパスの 1 要素として使える名前」かを判定する。
// 拒否するもの: 空/空白のみ、`.` / `..`、予約名 `all`（allowReservedAll 時を除く）、
// パス区切り（/ \）、Windows の禁止文字と制御文字、末尾のドットや空白、
// Windows 予約デバイス名（拡張子の前の部分で判定）、255 バイト超。
// パストラバーサル（../ によるディレクトリ外への到達）防止も兼ねる。
function isPortableInstanceName(
  name: string,
  allowReservedAll = false,
): boolean {
  if (allowReservedAll && name.trim() === 'all') return true;
  const baseName = name.split('.', 1)[0]!.trimEnd();
  return (
    isWellFormed(name) &&
    name.trim().length > 0 &&
    name !== '.' &&
    name !== '..' &&
    name.trim() !== 'all' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !/[:*?"<>|\p{Cc}]/u.test(name) &&
    !name.endsWith('.') &&
    !name.endsWith(' ') &&
    !WINDOWS_DEVICE_NAME.test(baseName) &&
    Buffer.byteLength(name, 'utf8') <= MAX_INSTANCE_NAME_BYTES
  );
}

// 【補足】URL パラメーター :name を検証して返す。不正なら 400 を書いて undefined。
function parseInstanceName(
  req: Request,
  res: Response,
  allowReservedAll = false,
): string | undefined {
  const name = req.params['name'] ?? '';
  if (!isPortableInstanceName(name, allowReservedAll)) {
    res.status(400).json({
      error: `Channel instance names must be portable path components, differ from the reserved name "all", and be at most ${MAX_INSTANCE_NAME_BYTES} UTF-8 bytes.`,
      code: 'invalid_channel_instance_name',
    });
    return undefined;
  }
  return name;
}

// 【補足】楽観的排他制御（optimistic locking）のための `expectedRevision` を読む。
// クライアントは一覧取得時のリビジョンを送り、サービス側は現在のリビジョンと一致しなければ
// channel_settings_conflict（409）で拒否する。他の編集者の変更を上書きしないための仕組み。
function parseRevision(
  body: Record<string, unknown>,
  res: Response,
): RevisionRequest | undefined {
  const expectedRevision = body['expectedRevision'];
  if (typeof expectedRevision !== 'string' || expectedRevision.length === 0) {
    res.status(400).json({
      error: '`expectedRevision` must be a non-empty string.',
      code: 'invalid_channel_management_request',
    });
    return undefined;
  }
  return { expectedRevision };
}

// 【補足】PUT /channels/:name のボディを検証する。`config.type`（チャネル種別）は必須。
// `secrets`（トークン等の秘密値の更新）は assertValidChannelSecretUpdates で形式検証するが、
// 失敗時に詳細メッセージを返さないのは、秘密値の一部がエラー文に混入するのを避けるため【推測】。
function parseUpsert(
  body: Record<string, unknown>,
  res: Response,
): ChannelUpsertRequest | undefined {
  const revision = parseRevision(body, res);
  if (!revision) return undefined;
  const config = body['config'];
  if (
    !isRecord(config) ||
    typeof config['type'] !== 'string' ||
    config['type'].length === 0
  ) {
    res.status(400).json({
      error: '`config` must contain a non-empty Channel type.',
      code: 'invalid_channel_management_request',
    });
    return undefined;
  }
  const secrets = body['secrets'];
  if (secrets !== undefined) {
    try {
      assertValidChannelSecretUpdates(secrets);
    } catch {
      res.status(400).json({
        error: 'Secret updates are invalid.',
        code: 'channel_settings_invalid_secret',
      });
      return undefined;
    }
  }
  return {
    ...revision,
    config: config as Record<string, unknown> & { type: string },
    ...(secrets === undefined ? {} : { secrets }),
  };
}

// 【補足】PUT /channels/:name/startup のボディ（デーモン起動時に自動起動するか `enabled`）を検証する。
function parseStartup(
  body: Record<string, unknown>,
  res: Response,
): ChannelStartupRequest | undefined {
  const revision = parseRevision(body, res);
  if (!revision) return undefined;
  if (typeof body['enabled'] !== 'boolean') {
    res.status(400).json({
      error: '`enabled` must be a boolean.',
      code: 'invalid_channel_management_request',
    });
    return undefined;
  }
  return { ...revision, enabled: body['enabled'] };
}

// 【補足】ペアリングコード（未承認のユーザー/グループがボットに話しかけたときにボットが発行する 8 文字コード。
// 運用者がこのコードを指定して承認する。packages/channels/base/src/ChannelBase.ts 参照）を検証する。
// 文字集合は紛らわしい I / O / 0 / 1 を除いた英数字。前後空白を除き大文字に正規化して返す。
function parsePairingCode(
  body: Record<string, unknown>,
  res: Response,
): string | undefined {
  const code = body['code'];
  if (typeof code !== 'string' || !/^[A-HJ-NP-Z2-9]{8}$/iu.test(code.trim())) {
    res.status(400).json({
      error: '`code` must be an 8-character pairing code.',
      code: 'invalid_channel_pairing_code',
    });
    return undefined;
  }
  return code.trim().toUpperCase();
}

// 【補足】ペアリング承認の取り消し対象を読む。`senderId`（個人ユーザー）か `groupId`（グループ）の
// どちらか一方だけを指定させ、`{ type: 'user' | 'group', id }` に変換する。
function parsePairingApprovalSubject(
  body: Record<string, unknown>,
  res: Response,
): ChannelPairingApprovalSubject | undefined {
  const senderId = body['senderId'];
  const groupId = body['groupId'];
  if (senderId !== undefined && groupId !== undefined) {
    res.status(400).json({
      error: 'Provide exactly one of `senderId` or `groupId`.',
      code: 'invalid_channel_pairing_subject',
    });
    return undefined;
  }
  if (senderId !== undefined) {
    if (typeof senderId === 'string' && senderId.length > 0) {
      return { type: 'user', id: senderId };
    }
    res.status(400).json({
      error: '`senderId` must be a non-empty string.',
      code: 'invalid_channel_pairing_sender_id',
    });
    return undefined;
  }
  if (groupId !== undefined) {
    if (typeof groupId === 'string' && groupId.length > 0) {
      return { type: 'group', id: groupId };
    }
    res.status(400).json({
      error: '`groupId` must be a non-empty string.',
      code: 'invalid_channel_pairing_group_id',
    });
    return undefined;
  }
  res.status(400).json({
    error: 'Provide exactly one of `senderId` or `groupId`.',
    code: 'invalid_channel_pairing_subject',
  });
  return undefined;
}

function sendInvalidEventsQuery(res: Response, detail: string): undefined {
  res.status(400).json({
    error: detail,
    code: 'invalid_channel_management_request',
  });
  return undefined;
}

/**
 * Parses the read-only event journal query. `type` and `channel` accept a
 * comma-separated list so a client can ask for a pre-filtered slice without
 * loading the whole tail.
 *
 * 日本語
 * 読み取り専用のイベントジャーナルに対するクエリを解析する。`type` と `channel` は
 * カンマ区切りのリストを受け付けるので、クライアントは末尾全体を読み込まずに、絞り込み済みの一部を要求できる。
 *
 * 【補足】【注意: 実装との差異】`type` はカンマ区切りだが、`channel` は下のコメントにあるとおり
 * カンマ区切りではなく `?channel=a&channel=b` のようにパラメーターの繰り返しで指定する。
 * 受け付けるクエリ:
 *   - limit: 正の整数（CHANNEL_EVENT_MAX_READ で頭打ち）
 *   - type: CHANNEL_EVENT_TYPES のいずれか（カンマ区切り）
 *   - channel: チャネル名（繰り返し指定。空文字は無視）
 *   - since: ISO 8601 時刻（これ以降のイベントのみ）
 * 戻り値の `Omit<ChannelEventQuery, 'scopeDirs'>` は、scopeDirs を除いた型（呼び出し側で補う）。
 */
function parseEventsQuery(
  req: Request,
  res: Response,
): Omit<ChannelEventQuery, 'scopeDirs'> | undefined {
  const rawLimit = req.query['limit'];
  let limit: number | undefined;
  if (rawLimit !== undefined) {
    const parsed =
      typeof rawLimit === 'string' && /^\d+$/.test(rawLimit)
        ? Number(rawLimit)
        : Number.NaN;
    if (!Number.isFinite(parsed) || parsed < 1) {
      return sendInvalidEventsQuery(res, '`limit` must be a positive integer.');
    }
    limit = Math.min(parsed, CHANNEL_EVENT_MAX_READ);
  }

  const rawTypes = req.query['type'];
  let types: ChannelEventType[] | undefined;
  if (rawTypes !== undefined) {
    if (typeof rawTypes !== 'string') {
      return sendInvalidEventsQuery(
        res,
        '`type` must be a comma-separated list of event types.',
      );
    }
    const values = rawTypes.split(',').map((value) => value.trim());
    if (values.some((value) => value.length === 0)) {
      return sendInvalidEventsQuery(
        res,
        '`type` must be a comma-separated list of event types.',
      );
    }
    if (
      values.some(
        (value) => !CHANNEL_EVENT_TYPES.includes(value as ChannelEventType),
      )
    ) {
      return sendInvalidEventsQuery(
        res,
        `\`type\` accepts only: ${CHANNEL_EVENT_TYPES.join(', ')}.`,
      );
    }
    types = values as ChannelEventType[];
  }

  // Repeat `channel` for each instance, like `type`: a Channel name is a
  // portable path component and may legally contain a comma, which a joined
  // list could not represent.
  // （`channel` は `type` と同様にインスタンスごとに繰り返して指定する。チャネル名は可搬な
  // パス要素であり、カンマを正当に含み得るので、連結したリストでは表現できないからだ。）
  // 【補足】Express の req.query は同名パラメーターが複数あると配列になるため、単一値も配列に揃えて扱う。
  const rawChannel = req.query['channel'];
  let channels: string[] | undefined;
  if (rawChannel !== undefined) {
    const values = Array.isArray(rawChannel) ? rawChannel : [rawChannel];
    if (values.some((value) => typeof value !== 'string')) {
      return sendInvalidEventsQuery(
        res,
        '`channel` must repeat one Channel name per parameter.',
      );
    }
    const names = (values as string[]).filter((value) => value.length > 0);
    if (names.length > 0) channels = names;
  }

  const rawSince = req.query['since'];
  let since: number | undefined;
  if (rawSince !== undefined) {
    const parsed = typeof rawSince === 'string' ? Date.parse(rawSince) : NaN;
    if (!Number.isFinite(parsed)) {
      return sendInvalidEventsQuery(
        res,
        '`since` must be an ISO 8601 timestamp.',
      );
    }
    since = parsed;
  }

  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(types ? { types } : {}),
    ...(channels ? { channels } : {}),
    ...(since !== undefined ? { since } : {}),
  };
}

// 【補足】エラーオブジェクトから文字列の `code` を安全に取り出す（getter が例外を投げても落ちない）。
function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  try {
    const code = Reflect.get(error, 'code');
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】サービス層のエラーコード → HTTP ステータスの対応表。ここに無いコードは
// sendManagementError で汎用の 500（詳細を伏せたメッセージ）になる。
const ERROR_STATUS = new Map<string, number>([
  ['invalid_channel_instance_name', 400],
  ['channel_settings_invalid_name', 400],
  ['channel_settings_invalid_config', 400],
  ['channel_settings_invalid_secret', 400],
  ['channel_settings_unmanageable', 400],
  ['channel_workspace_mismatch', 400],
  ['ambiguous_channel_workspace', 400],
  ['untrusted_workspace', 403],
  ['channel_instance_not_found', 404],
  ['channel_pairing_request_not_found', 404],
  ['channel_pairing_approval_not_found', 404],
  ['channel_pairing_not_enabled', 409],
  ['channel_settings_conflict', 409],
  ['channel_runtime_owner_mismatch', 409],
  ['channel_worker_not_enabled', 409],
  ['channel_service_conflict', 409],
  ['channel_control_workspace_limit_reached', 409],
  ['channel_worker_start_failed', 502],
  ['channel_worker_stop_failed', 500],
  ['daemon_draining', 503],
  ['channel_worker_unavailable', 503],
  ['channel_qr_login_channel_missing', 404],
  ['channel_qr_login_unsupported', 400],
  ['channel_qr_login_not_found', 404],
  ['channel_qr_login_limit_reached', 409],
]);

// 【補足】管理操作のエラー応答。既知コードならメッセージから資格情報を伏せ字にし（redactLogCredentials）、
// 制御文字除去と長さ制限（sanitizeLogText）をかけて返す。未知のエラーは内部情報を漏らさないよう
// 固定メッセージの 500 にする。
function sendManagementError(res: Response, error: unknown): void {
  const code = errorCode(error);
  const status = code ? ERROR_STATUS.get(code) : undefined;
  if (code && status !== undefined) {
    const raw = error instanceof Error ? error.message : String(error);
    res.status(status).json({
      error: sanitizeLogText(redactLogCredentials(raw), MAX_ERROR_LENGTH),
      code,
    });
    return;
  }
  res.status(500).json({
    error: 'Channel management operation failed.',
    code: 'channel_management_failed',
  });
}

// 【補足】ブラウザやプロキシに応答をキャッシュさせない（設定や QR コード等の状態は常に最新を返すため）。
function noStore(res: Response): void {
  res.set('Cache-Control', 'no-store');
}

// 【補足】各ルート共通の前処理。ランタイム解決 → 信頼確認 → サービス取得を行い、
// `{ runtime, service, run }` を返す（失敗時は応答を書いて undefined）。
// `runtime.provenance === 'live-conversation'` は、内部の Conversations ランタイム
// （Web Shell の会話機能用ワークスペース）を意味する。その場合:
//   - GET 以外（設定変更・起動停止・QR ログイン・ペアリング承認/取り消しなど）は
//     400 live_channel_management_reserved で拒否
//   - 処理は ConversationRuntimeActivityGate.run() で包み、デーモン終了時に完了を待てるようにする
//     （ゲートが無ければ 503）
// `run` は「必要ならゲートで包んで実行する」関数で、各ルートは `resolved.run(() => ...)` で使う。
// `<T>(operation: () => Promise<T>)` はジェネリック関数で、戻り値の型を呼び出しごとに推論させる。
async function resolveTarget(
  req: Request,
  res: Response,
  resolveRuntime: RuntimeResolver,
  resolveService: RegisterWorkspaceChannelManagementRoutesDeps['resolveService'],
  activity: ConversationRuntimeActivityGate | undefined,
): Promise<
  | {
      runtime: WorkspaceRuntime;
      service: ChannelManagementService;
      run: <T>(operation: () => Promise<T>) => Promise<T>;
    }
  | undefined
> {
  const runtime = resolveRuntime(req, res);
  if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
  if (runtime.provenance === 'live-conversation' && req.method !== 'GET') {
    res.status(400).json({
      error:
        'Channel configuration and lifecycle operations are unavailable in the Conversations workspace.',
      code: 'live_channel_management_reserved',
    });
    return;
  }
  if (runtime.provenance === 'live-conversation' && !activity) {
    sendConversationRuntimeUnavailable(res);
    return;
  }
  try {
    const run = <T>(operation: () => Promise<T>): Promise<T> =>
      runtime.provenance === 'live-conversation'
        ? activity!.run(operation)
        : operation();
    const service = await run(async () => resolveService(runtime));
    if (!service) {
      res.status(503).json({
        error: 'Channel management is unavailable.',
        code: 'channel_management_unavailable',
      });
      return;
    }
    return { runtime, service, run };
  } catch (error) {
    sendManagementError(res, error);
    return;
  }
}

// 【補足】チャネル管理ルートの登録関数。server.ts で channelManagementService が提供された場合に呼ばれる。
// primary はプライマリランタイムを常に返し、qualified は URL の :workspace から解決する
// （内部の Conversations ランタイムも解決できる「live 互換」版）。
export function registerWorkspaceChannelManagementRoutes(
  app: Application,
  deps: RegisterWorkspaceChannelManagementRoutesDeps,
): void {
  const primary: RuntimeResolver = () => deps.primaryRuntime;
  const qualified: RuntimeResolver = (req, res) =>
    resolveWorkspaceRuntimeWithLiveCompatibilityFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );

  // 【補足】1 つのプレフィックスに全ルートを登録する内部関数。末尾で 2 回呼ばれる。
  // 認可ゲート（mutate）はルートごとに名前付きの変数として作っている（すべて strict）。
  // ゲート自体は状態を持たない（../auth.ts の createMutationGate）ので、名前は可読性のためと考えられる【推測】。
  const register = (prefix: string, resolveRuntime: RuntimeResolver) => {
    const qrLoginStart = deps.mutate({ strict: true });
    const qrLoginRead = deps.mutate({ strict: true });
    const qrLoginCancel = deps.mutate({ strict: true });
    const pairingRead = deps.mutate({ strict: true });
    const pairingApprove = deps.mutate({ strict: true });
    const pairingApprovalsRead = deps.mutate({ strict: true });
    const pairingRevoke = deps.mutate({ strict: true });
    const upsert = deps.mutate({ strict: true });
    const remove = deps.mutate({ strict: true });
    const startup = deps.mutate({ strict: true });
    const start = deps.mutate({ strict: true });
    const stop = deps.mutate({ strict: true });
    const restart = deps.mutate({ strict: true });

    const target = (req: Request, res: Response) =>
      resolveTarget(
        req,
        res,
        resolveRuntime,
        deps.resolveService,
        deps.conversationRuntimeActivity,
      );
    const validateClient = (
      req: Request,
      res: Response,
      runtime: WorkspaceRuntime,
    ) => deps.parseAndValidateClientId(req, res, runtime) !== null;

    // 【補足】GET /channel-types: サポートされるチャネル種別のカタログ
    // （../../commands/channel/channel-registry.ts の supportedChannelCatalog）。
    // サービスを必要としないので resolveTarget を通さず、ランタイム解決と信頼確認だけ行う。
    app.get(`${prefix}/channel-types`, async (req, res) => {
      const runtime = resolveRuntime(req, res);
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      if (
        runtime.provenance === 'live-conversation' &&
        !deps.conversationRuntimeActivity
      ) {
        sendConversationRuntimeUnavailable(res);
        return;
      }
      try {
        noStore(res);
        const catalog =
          runtime.provenance === 'live-conversation' &&
          deps.conversationRuntimeActivity
            ? await deps.conversationRuntimeActivity.run(() =>
                supportedChannelCatalog(),
              )
            : await supportedChannelCatalog();
        res.status(200).json(catalog);
      } catch (error) {
        sendManagementError(res, error);
      }
    });

    // 【補足】GET /channels: このワークスペースで管理しているチャネルインスタンスの一覧。
    app.get(`${prefix}/channels`, async (req, res) => {
      const resolved = await target(req, res);
      if (!resolved || !validateClient(req, res, resolved.runtime)) return;
      try {
        noStore(res);
        res.status(200).json(await resolved.run(() => resolved.service.list()));
      } catch (error) {
        sendManagementError(res, error);
      }
    });

    app.get(`${prefix}/channels/events`, async (req, res) => {
      // Reading the journal needs the resolved workspace only: it is a
      // read-only view of files this workspace's Channels wrote, so it must
      // not depend on a Channel management service being available.
      // （ジャーナルの読み取りに必要なのは解決済みのワークスペースだけ。このワークスペースの
      // チャネルが書いたファイルを読み取り専用で見るだけなので、チャネル管理サービスが
      // 利用可能かどうかに依存してはならない。）
      const runtime = resolveRuntime(req, res);
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      if (!validateClient(req, res, runtime)) return;
      const query = parseEventsQuery(req, res);
      if (!query) return;
      try {
        noStore(res);
        // A managed Channel's working directory must canonicalize to this
        // workspace, so its journal lives in the workspace's own scope.
        // （管理対象チャネルの作業ディレクトリは正規化するとこのワークスペースになるはずなので、
        // そのジャーナルはワークスペース自身のスコープに置かれている。）
        const scopeDir = channelEventScopeDir(runtime.workspaceCwd);
        const result = await readChannelEvents({
          scopeDirs: [scopeDir],
          ...query,
        });
        // The management listing is scope-local, but workers run with the
        // merged settings; attach non-secret link metadata so events of
        // user/system-scope channels owned by this workspace stay linkable.
        // readSettingsSnapshot is side-effect-free (no process.env writes,
        // no corruption recovery) and resolves ${VAR} against the runtime's
        // effective environment, so one workspace's read can neither leak
        // into another's nor mutate the daemon. A corrupt or unreadable
        // settings layer throws; the journal itself must stay readable, so
        // degrade to unlinked rows instead of a 500.
        //
        // 日本語
        // 管理用の一覧はスコープ内のものだけだが、ワーカーはマージ済みの設定で動く。そこで、
        // 秘密でないリンク用メタデータを付け、このワークスペースが所有するユーザー/システム
        // スコープのチャネルのイベントもリンク可能なままにする。
        // readSettingsSnapshot は副作用がなく（process.env への書き込みも破損復旧もしない）、
        // `${VAR}` をランタイムの実効環境に対して解決するので、あるワークスペースの読み取りが
        // 別のワークスペースに漏れることも、デーモンを変化させることもない。設定レイヤーが
        // 壊れている・読めない場合は例外になるが、ジャーナル自体は読めるべきなので、500 に
        // せずリンクなしの行に格下げする。
        // 【補足】channelLinkMetaForEvents は ../channel-link-meta.ts に定義。
        let channelLinkMeta: Record<string, unknown> = {};
        try {
          channelLinkMeta = channelLinkMetaForEvents(
            result.events,
            runtime.workspaceCwd,
            (cwd) => {
              const loaded = readSettingsSnapshot(cwd, {
                environment: runtime.env.effectiveEnv ?? deps.daemonEnv,
                workspaceTrusted: runtime.trusted,
              });
              const merged = loaded.merged as {
                channels?: Record<string, unknown>;
              };
              return merged.channels ?? {};
            },
          );
        } catch {
          // Link metadata is best-effort decoration on a diagnostic view.
          // （リンク用メタデータは診断画面へのベストエフォートな装飾にすぎない。）
        }
        res
          .status(200)
          .json(
            Object.keys(channelLinkMeta).length > 0
              ? { ...result, channelLinkMeta }
              : result,
          );
      } catch (error) {
        sendManagementError(res, error);
      }
    });

    // 【補足】POST /channels/:name/qr-login: QR コードによるログイン（例: QQ ボット等のチャネルを
    // スマートフォンでスキャンして紐付ける）を開始する。同じクライアントの進行中ログインがあれば相乗りして 200 + attached、
    // 新規なら 201。clientId は開始者の識別に使われ、状態取得・キャンセルでも照合される。
    // 処理本体は ../channel-qr-login.ts。
    app.post(
      `${prefix}/channels/:name/qr-login`,
      qrLoginStart,
      async (req, res) => {
        const resolved = await target(req, res);
        if (!resolved) return;
        const clientId = deps.parseAndValidateClientId(
          req,
          res,
          resolved.runtime,
        );
        if (clientId === null) return;
        const name = parseInstanceName(req, res);
        if (!name) return;
        try {
          noStore(res);
          const { view, attached } = await resolved.run(() =>
            resolved.service.startQrLogin(name, clientId ?? undefined),
          );
          res.status(attached ? 200 : 201).json({ ...view, attached });
        } catch (error) {
          sendManagementError(res, error);
        }
      },
    );

    // 【補足】GET /channel-qr-logins/:loginId: QR ログインの状態取得（クライアントがポーリングする）。
    // qrLoginState は同期メソッドで、resolved.run で包まずに直接呼んでいる。
    app.get(
      `${prefix}/channel-qr-logins/:loginId`,
      qrLoginRead,
      async (req, res) => {
        const resolved = await target(req, res);
        if (!resolved) return;
        const clientId = deps.parseAndValidateClientId(
          req,
          res,
          resolved.runtime,
        );
        if (clientId === null) return;
        const loginId = req.params['loginId'];
        if (!loginId) {
          res.status(404).json({
            error: 'QR login id required',
            code: 'channel_qr_login_not_found',
          });
          return;
        }
        try {
          noStore(res);
          const view = resolved.service.qrLoginState(
            loginId,
            clientId ?? undefined,
          );
          if (!view) {
            res.status(404).json({
              error: `QR login ${loginId} not found`,
              code: 'channel_qr_login_not_found',
            });
            return;
          }
          res.status(200).json(view);
        } catch (error) {
          sendManagementError(res, error);
        }
      },
    );

    // 【補足】DELETE /channel-qr-logins/:loginId: QR ログインをキャンセルし、終了後の状態を返す。
    app.delete(
      `${prefix}/channel-qr-logins/:loginId`,
      qrLoginCancel,
      async (req, res) => {
        const resolved = await target(req, res);
        if (!resolved) return;
        const clientId = deps.parseAndValidateClientId(
          req,
          res,
          resolved.runtime,
        );
        if (clientId === null) return;
        const loginId = req.params['loginId'];
        if (!loginId) {
          res.status(404).json({
            error: 'QR login id required',
            code: 'channel_qr_login_not_found',
          });
          return;
        }
        try {
          noStore(res);
          const cancelled = resolved.service.cancelQrLogin(
            loginId,
            clientId ?? undefined,
          );
          const view = resolved.service.qrLoginState(
            loginId,
            clientId ?? undefined,
          );
          if (!cancelled || !view) {
            res.status(404).json({
              error: `QR login ${loginId} not found`,
              code: 'channel_qr_login_not_found',
            });
            return;
          }
          // Return the terminal view rather than an empty 204 so the caller can
          // render the outcome without a second read, matching sibling routes.
          // （空の 204 ではなく終了状態のビューを返す。呼び出し側が 2 回目の読み取りなしに
          // 結果を描画でき、兄弟ルートとも挙動がそろう。）
          res.status(200).json(view);
        } catch (error) {
          sendManagementError(res, error);
        }
      },
    );

    // 【補足】ペアリング関連ルート:
    //   GET    /channels/:name/pairing-requests          承認待ちのペアリング要求一覧
    //   POST   /channels/:name/pairing-requests/approve  コードを指定して要求を承認
    //   GET    /channels/:name/pairing-approvals         承認済みユーザー/グループの一覧
    //   DELETE /channels/:name/pairing-approvals         承認の取り消し（senderId か groupId を指定）
    // ペアリングは、外部チャットの見知らぬ相手がエージェントを勝手に使えないようにするアクセス制御。
    app.get(
      `${prefix}/channels/:name/pairing-requests`,
      pairingRead,
      async (req, res) => {
        const resolved = await target(req, res);
        if (!resolved || !validateClient(req, res, resolved.runtime)) return;
        const name = parseInstanceName(req, res);
        if (!name) return;
        try {
          noStore(res);
          res
            .status(200)
            .json(
              await resolved.run(() => resolved.service.pairingRequests(name)),
            );
        } catch (error) {
          sendManagementError(res, error);
        }
      },
    );

    app.post(
      `${prefix}/channels/:name/pairing-requests/approve`,
      pairingApprove,
      async (req, res) => {
        const resolved = await target(req, res);
        if (!resolved || !validateClient(req, res, resolved.runtime)) return;
        const name = parseInstanceName(req, res);
        if (!name) return;
        const code = parsePairingCode(deps.safeBody(req), res);
        if (!code) return;
        try {
          noStore(res);
          res
            .status(200)
            .json(
              await resolved.run(() =>
                resolved.service.approvePairing(name, code),
              ),
            );
        } catch (error) {
          sendManagementError(res, error);
        }
      },
    );

    app.get(
      `${prefix}/channels/:name/pairing-approvals`,
      pairingApprovalsRead,
      async (req, res) => {
        const resolved = await target(req, res);
        if (!resolved || !validateClient(req, res, resolved.runtime)) return;
        const name = parseInstanceName(req, res);
        if (!name) return;
        try {
          noStore(res);
          res
            .status(200)
            .json(
              await resolved.run(() => resolved.service.pairingApprovals(name)),
            );
        } catch (error) {
          sendManagementError(res, error);
        }
      },
    );

    app.delete(
      `${prefix}/channels/:name/pairing-approvals`,
      pairingRevoke,
      async (req, res) => {
        const resolved = await target(req, res);
        if (!resolved || !validateClient(req, res, resolved.runtime)) return;
        const name = parseInstanceName(req, res);
        if (!name) return;
        const subject = parsePairingApprovalSubject(deps.safeBody(req), res);
        if (!subject) return;
        try {
          noStore(res);
          res
            .status(200)
            .json(
              await resolved.run(() =>
                resolved.service.revokePairingApproval(name, subject),
              ),
            );
        } catch (error) {
          sendManagementError(res, error);
        }
      },
    );

    // 【補足】PUT /channels/:name: チャネル設定の作成または更新（upsert）。expectedRevision 必須。
    app.put(`${prefix}/channels/:name`, upsert, async (req, res) => {
      const resolved = await target(req, res);
      if (!resolved || !validateClient(req, res, resolved.runtime)) return;
      const name = parseInstanceName(req, res);
      if (!name) return;
      const request = parseUpsert(deps.safeBody(req), res);
      if (!request) return;
      try {
        noStore(res);
        res
          .status(200)
          .json(
            await resolved.run(() => resolved.service.upsert(name, request)),
          );
      } catch (error) {
        sendManagementError(res, error);
      }
    });

    // 【補足】DELETE /channels/:name: チャネル設定の削除。こちらも expectedRevision で競合を検出する。
    app.delete(`${prefix}/channels/:name`, remove, async (req, res) => {
      const resolved = await target(req, res);
      if (!resolved || !validateClient(req, res, resolved.runtime)) return;
      const name = parseInstanceName(req, res);
      if (!name) return;
      const request = parseRevision(deps.safeBody(req), res);
      if (!request) return;
      try {
        noStore(res);
        res
          .status(200)
          .json(
            await resolved.run(() => resolved.service.remove(name, request)),
          );
      } catch (error) {
        sendManagementError(res, error);
      }
    });

    // 【補足】PUT /channels/:name/startup: デーモン起動時にこのチャネルを自動起動するかを設定する。
    app.put(`${prefix}/channels/:name/startup`, startup, async (req, res) => {
      const resolved = await target(req, res);
      if (!resolved || !validateClient(req, res, resolved.runtime)) return;
      const name = parseInstanceName(req, res);
      if (!name) return;
      const request = parseStartup(deps.safeBody(req), res);
      if (!request) return;
      try {
        noStore(res);
        res
          .status(200)
          .json(
            await resolved.run(() =>
              resolved.service.setStartup(name, request),
            ),
          );
      } catch (error) {
        sendManagementError(res, error);
      }
    });

    // 【補足】POST /channels/:name/{start|stop|restart} をまとめて登録するヘルパー。
    // `resolved.service[operation](name)` は文字列リテラル型のユニオンでメソッドを動的に選ぶ書き方
    // （型安全なので、存在しないメソッド名はコンパイルエラーになる）。
    const action = (
      operation: 'start' | 'stop' | 'restart',
      middleware: RequestHandler,
    ) => {
      app.post(
        `${prefix}/channels/:name/${operation}`,
        middleware,
        async (req, res) => {
          const resolved = await target(req, res);
          if (!resolved || !validateClient(req, res, resolved.runtime)) return;
          const name = parseInstanceName(req, res);
          if (!name) return;
          try {
            noStore(res);
            res
              .status(200)
              .json(
                await resolved.run(() => resolved.service[operation](name)),
              );
          } catch (error) {
            sendManagementError(res, error);
          }
        },
      );
    };
    action('start', start);
    action('stop', stop);
    action('restart', restart);
  };

  // 【補足】同じルート群を、プライマリ用と URL 指定ワークスペース用の 2 系統に登録する。
  register('/workspace', primary);
  register('/workspaces/:workspace', qualified);
}
