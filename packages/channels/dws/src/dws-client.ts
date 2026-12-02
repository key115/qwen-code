/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DingTalk Workspace の公式 CLI `dws` を子プロセスとして呼び出す
// クライアント（DwsClient）。チャットの送受信・リアクション・メッセージ履歴・ドキュメント・ToDo を
// すべて `dws <サブコマンド> --format json` の実行と JSON 出力の解析で実現する（HTTP API を直接叩かない）。
// 主な呼び出し元: dws-channel.ts の DwsChannel（コンストラクタで `new DwsClient({ executable: 'dws', profile })`）。
// 関連: dws-event-stream.ts（イベント購読用の長時間プロセス）、dws-environment.ts（子プロセスの環境変数）。
// dws の JSON は版によりキー名（スネーク/キャメル）や入れ子の深さが揺れるため、多くの関数は
// 「候補キーを順に探す」「入れ子を総当たりで探す」防御的な解析になっている。
import { execFile } from 'node:child_process';
import { dwsProcessEnvironment } from './dws-environment.js';
import {
  startDwsEventProcess,
  type DwsEventProcessStarter,
  type DwsEventSubscription,
} from './dws-event-stream.js';

// 【補足】定数の意味:
// - DWS_PROCESS_TIMEOUT_MS: 単発コマンドのタイムアウト（execFile が SIGTERM で止める）。
// - DWS_PROCESS_FORCE_KILL_DELAY_MS: タイムアウト後もプロセスが残る場合に SIGKILL するまでの猶予。
// - MINIMUM_DWS_VERSION: 必要な dws の最低バージョン 1.0.57（`as const` で読み取り専用タプル型になる）。
// - DWS_MAX_OUTPUT_BYTES: 標準出力の上限（16MiB）。超えるとエラー（maxBuffer）。
// - MAX_MESSAGE_PAGES / MAX_TODO_PAGES / TODO_PAGE_SIZE: ページング取得の上限（無限ループ防止）。
const DWS_PROCESS_TIMEOUT_MS = 45_000;
const DWS_PROCESS_FORCE_KILL_DELAY_MS = 5_000;
const MINIMUM_DWS_VERSION = [1, 0, 57] as const;
const DWS_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_MESSAGE_PAGES = 100;
const MAX_TODO_PAGES = 50;
const TODO_PAGE_SIZE = 20;
// 【補足】認証確認（assertAuthenticated）の結果。profile は確定したログインプロファイル名、
// selfSenderIds はボット自身の送信者 ID（自分の発言に反応しないために dws-channel.ts が使う）。
export interface DwsIdentity {
  profile?: string;
  selfSenderIds?: string[];
}

// 【補足】購読するメッセージの種類（判別可能なユニオン型 / discriminated union）。
// kind の値で型が絞り込まれ、'group' のときだけ conversationId を持つ。Java の sealed interface + record に近い。
// at = 自分宛て @メンション、direct = 個人チャット全件、group-all = 全グループ、group = 特定グループ。
export type DwsImSource =
  | { kind: 'at' }
  | { kind: 'direct' }
  | { kind: 'group-all' }
  | { kind: 'group'; conversationId: string };

// 【補足】メッセージの送信先。グループ（会話 ID）か個人（openDingTalkId）のいずれか。
export type DwsImTarget =
  | { kind: 'group'; conversationId: string }
  | { kind: 'direct'; openDingTalkId: string };

// 【補足】受信メッセージを正規化した形。dws のイベント JSON（parseDwsImEvent）や
// 履歴 API（listDirectMessages / listMentionedMessages）の結果をこの共通形式に揃える。
// type は dws のイベント種別名、referencedText は引用元メッセージの本文、eventTime はミリ秒の時刻。
export interface DwsImMessage {
  type:
    | 'user_im_message_receive_at'
    | 'user_im_message_receive_o2o'
    | 'user_im_message_receive_o2o_all'
    | 'user_im_message_receive_group'
    | 'user_im_message_receive_group_all';
  eventId: string;
  messageId: string;
  conversationId: string;
  content: string;
  senderId: string;
  senderName: string;
  referencedText?: string;
  eventTime?: number;
}

// 【補足】onMessage が返せる「受付と完了を分けた」結果。admitted はタスクとして受け付けた時点
// （＝次のイベント行を読んでよい時点）、completed は処理全体の完了で解決する。
// こうすることで長いエージェント処理中もイベント購読を止めずに済む（subscribeToIm 参照）。
export interface DwsImDispatch {
  admitted: Promise<void>;
  completed: Promise<void>;
}

// 【補足】onMessage の戻り値: 同期完了（void）、非同期完了（Promise）、受付/完了分離（DwsImDispatch）のいずれか。
export type DwsImMessageResult = void | Promise<void> | DwsImDispatch;

// 【補足】DingTalk のネイティブ ToDo タスク。data には dws が返した元の JSON をそのまま保持する。
export interface DwsTodoTask {
  taskId: string;
  title: string;
  creatorId?: string;
  creatorName?: string;
  data: Record<string, unknown>;
}

// 【補足】メッセージ履歴の 1 ページ分。nextCursor があれば続きを取得できる。
export interface DwsMessageHistoryPage {
  messages: DwsImMessage[];
  nextCursor?: string;
}

// 【補足】DwsChannel が依存するクライアントのインターフェース。テストでは偽実装を注入する。
// signal?: AbortSignal は中断シグナル（キャンセル用。Java の Future.cancel に近い役割）。
// idempotencyKey は dws の --uuid に渡す冪等キーで、再送時の重複投稿を防ぐ。
export interface DwsClientLike {
  assertCompatible?(signal?: AbortSignal): Promise<void>;
  assertAuthenticated(signal?: AbortSignal): Promise<DwsIdentity>;
  subscribeToIm(
    source: DwsImSource,
    onMessage: (message: DwsImMessage) => DwsImMessageResult,
    onError: (error: Error) => void,
  ): Promise<DwsEventSubscription>;
  sendImMessage(
    target: DwsImTarget,
    content: string,
    idempotencyKey: string,
  ): Promise<void>;
  replyToImMessage(
    conversationId: string,
    messageId: string,
    senderId: string,
    content: string,
    idempotencyKey: string,
  ): Promise<void>;
  addImReaction(
    conversationId: string,
    messageId: string,
    reactionName: string,
  ): Promise<void>;
  removeImReaction(
    conversationId: string,
    messageId: string,
    reactionName: string,
  ): Promise<void>;
  listDirectMessages(
    startTime: number,
    endTime: number,
    signal?: AbortSignal,
    cursor?: string,
  ): Promise<DwsMessageHistoryPage>;
  listMentionedMessages(
    startTime: number,
    endTime: number,
    signal?: AbortSignal,
    cursor?: string,
  ): Promise<DwsMessageHistoryPage>;
  readDocument(documentId: string, signal?: AbortSignal): Promise<string>;
  replyToComment(
    documentId: string,
    commentKey: string,
    content: string,
  ): Promise<void>;
  listTodoTasks(signal?: AbortSignal): Promise<DwsTodoTask[]>;
  getTodoTask(taskId: string, signal?: AbortSignal): Promise<DwsTodoTask>;
  addTodoComment(taskId: string, content: string): Promise<void>;
}

// 【補足】executable は実行ファイル名（通常 'dws'、PATH から解決）、profile は使用するログインプロファイル。
export interface DwsClientOptions {
  executable: string;
  profile?: string;
}

// 【補足】単発コマンドを実行して stdout/stderr を返す関数の型。既定は runDwsProcess、テストではモックを注入する。
export type DwsCommandRunner = (
  executable: string,
  args: string[],
  signal?: AbortSignal,
) => Promise<{ stdout: string; stderr: string }>;

// 【補足】コマンド失敗時の「送信されたかどうか」の分類。
// 'not_sent' = 子プロセスが起動すらしていないので確実に未送信（再試行しても重複しない）。
// 'unknown' = 起動後に失敗したので、送信済みかどうか不明（再試行すると二重投稿の恐れ）。
// dws-channel.ts はこの値で返信の再試行可否を判断する。
export type DwsCommandOutcome = 'not_sent' | 'unknown';

// 【補足】dws コマンド失敗を表す例外。outcome で再試行の安全性を呼び出し側に伝える。
export class DwsCommandError extends Error {
  constructor(
    message: string,
    readonly outcome: DwsCommandOutcome,
  ) {
    super(message);
    this.name = 'DwsCommandError';
  }
}

/**
 * The errno family `uv_spawn` reports when it fails BEFORE the child ever
 * runs. Nothing was sent, so the caller can retry the whole task without
 * risking a duplicate delivery. The resource errnos matter as much as the
 * path ones: under fd or memory exhaustion the daemon never starts `dws`, and
 * classifying that as `unknown` makes the reply paths in dws-channel.ts drop a
 * user's answer permanently on one log line.
 *
 * Everything else the callback can report happened with a child already
 * running — a non-zero exit (`code` is a number), a timeout kill (`code` is
 * null), an abort (`ABORT_ERR`), a `maxBuffer` overrun
 * (`ERR_CHILD_PROCESS_STDIO_MAXBUFFER`) — so whether the command sent
 * anything is genuinely unknown and a retry could duplicate it.
 *
 * 日本語
 * 子プロセスが一度も実行される「前」に `uv_spawn`（libuv のプロセス起動処理）が失敗したときに
 * 報告される errno の一群。何も送信されていないので、呼び出し側は重複配信のリスクなしにタスク全体を
 * 再試行できる。パス関連の errno と同様にリソース系の errno も重要である。ファイルディスクリプタや
 * メモリが枯渇するとデーモンは `dws` を起動できず、それを `unknown` に分類すると dws-channel.ts の
 * 返信処理がログ 1 行を残してユーザーへの回答を永久に捨ててしまう。
 *
 * コールバックが報告するそれ以外のエラーはすべて子プロセスが既に動いた状態で起きたものである
 * — 0 以外の終了コード（`code` は数値）、タイムアウトによる kill（`code` は null）、中断（`ABORT_ERR`）、
 * `maxBuffer` 超過（`ERR_CHILD_PROCESS_STDIO_MAXBUFFER`）— したがってコマンドが何かを送信したかは
 * 本当に不明であり、再試行すると重複する可能性がある。
 */
const DWS_NOT_SENT_ERROR_CODES = new Set([
  'E2BIG',
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'EFAULT',
  'EIO',
  'EISDIR',
  'ELOOP',
  'EMFILE',
  'ENAMETOOLONG',
  'ENFILE',
  'ENOENT',
  'ENOEXEC',
  'ENOMEM',
  'ENOSYS',
  'ENOTDIR',
  'EPERM',
  'ETXTBSY',
]);

/**
 * Classify an `execFile` callback error by its `code`. Exported so the
 * spawn-failure table can be driven directly: the resource errnos need fd or
 * memory exhaustion to reproduce through a real spawn, which no unit test can
 * stage safely.
 *
 * 日本語
 * `execFile` のコールバックエラーを `code` で分類する。起動失敗の対応表を直接テストできるように
 * export している。リソース系 errno を実際の spawn で再現するには fd やメモリの枯渇が必要で、
 * ユニットテストで安全に作り出すことはできないためである。
 */
export function classifyDwsCommandFailure(code: unknown): DwsCommandOutcome {
  return typeof code === 'string' && DWS_NOT_SENT_ERROR_CODES.has(code)
    ? 'not_sent'
    : 'unknown';
}

// 【補足】DwsCommandRunner の本番実装。execFile（シェルを介さずに実行するので引数のインジェクションが起きない）
// で dws を実行し、出力を文字列で返す。
// - timeout で SIGTERM、さらに forceKillTimer で一定時間後に SIGKILL（二段構えの停止）。
// - signal（AbortSignal）が中断されると Node.js が子プロセスを kill し ABORT_ERR で失敗する。
// - 失敗時は classifyDwsCommandFailure で not_sent / unknown を判定し DwsCommandError で reject。
//   メッセージに stderr を含めないのは秘密情報や本文がログに漏れないようにするため【推測】。
function runDwsProcess(
  executable: string,
  args: string[],
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      {
        encoding: 'utf8',
        env: dwsProcessEnvironment(),
        maxBuffer: DWS_MAX_OUTPUT_BYTES,
        timeout: DWS_PROCESS_TIMEOUT_MS,
        windowsHide: true,
        signal,
      },
      (error, stdout, stderr) => {
        clearTimeout(forceKillTimer);
        if (error) {
          const code = (error as NodeJS.ErrnoException & { code?: unknown })
            .code;
          const outcome = classifyDwsCommandFailure(code);
          reject(
            new DwsCommandError(
              `DWS command failed${code === undefined ? '' : ` (${String(code)})`}.`,
              outcome,
            ),
          );
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
    const forceKillTimer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    }, DWS_PROCESS_TIMEOUT_MS + DWS_PROCESS_FORCE_KILL_DELAY_MS);
    forceKillTimer.unref?.();
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】keys の順に値を調べ、空でない文字列または有限数値（文字列化して）を最初に見つけたものを返す。
// dws の JSON はキー名や型が揺れるため、候補キーを複数並べて吸収する。
function firstString(
  value: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate;
    }
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return String(candidate);
    }
  }
  return undefined;
}

// 【補足】keys の順に調べ、最初にオブジェクトである値を返す（入れ子レコードの取り出し）。
function nestedRecord(
  value: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (isRecord(candidate)) return candidate;
  }
  return undefined;
}

// 【補足】入れ子の JSON 全体を深さ優先で探索し、keys に一致するキーのうちスカラー値
// （string / number / boolean）を持つ最初のものを返す。dws-event-stream.ts の findValue と同じ手法。
function findScalar(
  value: unknown,
  keys: ReadonlySet<string>,
): string | number | boolean | undefined {
  const pending = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index--) {
        pending.push(current[index]);
      }
      continue;
    }
    if (!isRecord(current)) continue;
    for (const [key, candidate] of Object.entries(current)) {
      if (
        keys.has(key) &&
        (typeof candidate === 'string' ||
          typeof candidate === 'number' ||
          typeof candidate === 'boolean')
      ) {
        return candidate;
      }
    }
    const values = Object.values(current);
    for (let index = values.length - 1; index >= 0; index--) {
      pending.push(values[index]);
    }
  }
  return undefined;
}

// 【補足】連絡先検索の結果から、userId が完全一致するエントリの openDingTalkId を集め、
// ちょうど 1 種類に定まる場合だけ返す。同名ユーザーなどで曖昧なら undefined（誤認より未確定を選ぶ）。
function findExactOpenDingTalkId(
  value: unknown,
  userId: string,
): string | undefined {
  const matches = new Set<string>();
  const pending = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index--) {
        pending.push(current[index]);
      }
      continue;
    }
    if (!isRecord(current)) continue;
    if (firstString(current, ['userId', 'user_id']) === userId) {
      const openDingTalkId = firstString(current, [
        'openDingTalkId',
        'open_dingtalk_id',
      ]);
      if (openDingTalkId) matches.add(openDingTalkId);
    }
    const values = Object.values(current);
    for (let index = values.length - 1; index >= 0; index--) {
      pending.push(values[index]);
    }
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

// 【補足】`dws profile list` の 1 エントリ。profile はプロファイル名（無ければ corpId）、current は現在有効か。
interface DwsProfileEntry {
  profile: string;
  current: boolean;
}

// 【補足】`dws profile list` の JSON を再帰的に走査し、プロファイルらしきエントリをすべて集める。
function collectProfiles(
  value: unknown,
  profiles: DwsProfileEntry[] = [],
): DwsProfileEntry[] {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectProfiles(item, profiles);
    }
    return profiles;
  }
  if (!isRecord(value)) return profiles;
  const explicit = firstString(value, ['profile']);
  const corpId = firstString(value, ['corpId', 'corp_id']);
  const profile = explicit ?? corpId;
  if (profile) {
    profiles.push({
      profile,
      current: value['isCurrent'] === true || value['is_current'] === true,
    });
  }
  for (const candidate of Object.values(value)) {
    collectProfiles(candidate, profiles);
  }
  return profiles;
}

// 【補足】selected 指定時は名前が一致するもの、未指定時は current のものを候補にし、
// 重複を除いて「ちょうど 1 件」の場合だけ返す。Map を使って profile 名で重複排除している。
function resolveProfile(
  value: unknown,
  selected?: string,
): DwsProfileEntry | undefined {
  const profiles = collectProfiles(value);
  const candidates = selected
    ? profiles.filter((item) => item.profile === selected)
    : profiles.filter((item) => item.current);
  const unique = [
    ...new Map(candidates.map((item) => [item.profile, item])).values(),
  ];
  return unique.length === 1 ? unique[0] : undefined;
}

function parseJson(text: string, description: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`DWS returned invalid JSON for ${description}.`);
  }
}

// 【補足】コマンドの stdout を JSON として解釈する。空出力や不正 JSON は「送信済みか不明」（unknown）とし、
// `success: false` の応答は通常の Error（dws が明示的に失敗を返した）として扱う。
function parseOutput(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new DwsCommandError('DWS returned an empty response.', 'unknown');
  }
  let parsed: unknown;
  try {
    parsed = parseJson(trimmed, 'a command response');
  } catch (error) {
    throw new DwsCommandError(
      error instanceof Error ? error.message : 'DWS returned invalid JSON.',
      'unknown',
    );
  }
  if (isRecord(parsed) && parsed['success'] === false) {
    throw new Error('DWS request failed.');
  }
  return parsed;
}

// 【補足】`dws version` の出力から "v1.2.3" 形式を取り出し [1, 2, 3] に変換する。
// 正規表現の `u` フラグは Unicode モード。`match.slice(1)` でキャプチャグループだけを取り出す。
function parseVersion(value: unknown): number[] | undefined {
  const version = findScalar(value, new Set(['version']));
  if (typeof version !== 'string') return undefined;
  const match = version.match(/^v?(\d+)\.(\d+)\.(\d+)/u);
  return match ? match.slice(1).map(Number) : undefined;
}

// 【補足】バージョン配列を先頭から比較し、actual >= minimum なら true（足りない桁は 0 扱い）。
function versionAtLeast(actual: number[], minimum: readonly number[]): boolean {
  for (let index = 0; index < minimum.length; index++) {
    const difference = (actual[index] ?? 0) - (minimum[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}

// 【補足】以下の find* 関数群は、dws の応答が result / data / content のいずれで包まれていても
// 目的のフィールドを再帰的に探し出すためのもの。ここでは会話ごとのメッセージ一覧を探す。
function findConversationList(value: unknown): unknown[] | undefined {
  if (!isRecord(value)) return undefined;
  const conversations = value['conversationMessagesList'];
  if (Array.isArray(conversations)) return conversations;
  for (const key of ['result', 'data', 'content']) {
    const found = findConversationList(value[key]);
    if (found) return found;
  }
  return undefined;
}

// 【補足】ミリ秒タイムスタンプを dws の --start/--end が受け付ける "YYYY-MM-DD HH:mm:ss"
// （ローカルタイムゾーン）形式に変換する。
function formatDwsDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return [
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
  ].join(' ');
}

function findMarkdown(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!isRecord(value)) return undefined;
  const direct = firstString(value, ['markdown']);
  if (direct !== undefined) return direct;
  for (const key of ['result', 'data', 'content']) {
    const found = findMarkdown(value[key]);
    if (found !== undefined) return found;
  }
  return undefined;
}

function findTodoCards(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return undefined;
  if (Array.isArray(value['todoCards'])) return value['todoCards'];
  for (const key of ['result', 'data', 'content']) {
    const found = findTodoCards(value[key]);
    if (found !== undefined) return found;
  }
  return undefined;
}

function findTodoDetail(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  if (isRecord(value['todoDetailModel'])) return value['todoDetailModel'];
  if (firstString(value, ['taskId', 'task_id'])) return value;
  for (const key of ['result', 'data', 'content']) {
    const found = findTodoDetail(value[key]);
    if (found) return found;
  }
  return undefined;
}

// 【補足】ToDo カード/詳細の JSON を DwsTodoTask に変換する。作成者 ID・名前は
// 直下のキーか creator 等の入れ子オブジェクトから候補順に探す。taskId が無ければ undefined。
function parseTodoTask(
  value: unknown,
  fallbackTaskId?: string,
): DwsTodoTask | undefined {
  if (!isRecord(value)) return undefined;
  const creator = nestedRecord(value, [
    'creator',
    'creatorInfo',
    'creatorUser',
  ]);
  const taskId =
    firstString(value, ['taskId', 'task_id', 'id']) ?? fallbackTaskId;
  if (!taskId) return undefined;
  return {
    taskId,
    title: firstString(value, ['subject', 'title', 'name']) ?? taskId,
    creatorId:
      firstString(value, [
        'creatorId',
        'creator_id',
        'creator',
        'creatorUserId',
        'creatorUid',
        'creatorStaffId',
      ]) ??
      (creator
        ? firstString(creator, [
            'userId',
            'uid',
            'staffId',
            'openDingTalkId',
            'id',
          ])
        : undefined),
    creatorName:
      firstString(value, ['creatorName', 'creator_name']) ??
      (creator
        ? firstString(creator, ['name', 'nick', 'displayName'])
        : undefined),
    data: value,
  };
}

// 【補足】イベント JSON の外側の封筒を外す。data が JSON 文字列なら再パースし、
// オブジェクトならそれを、どちらでもなければ外側自体をイベント本体とみなす。
function unwrapEvent(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const data = value['data'];
  if (typeof data === 'string') {
    const parsed = parseJson(data, 'an event payload');
    if (isRecord(parsed)) return parsed;
  }
  if (isRecord(data)) return data;
  return value;
}

// 【補足】メッセージ本文を取り出す。structured=true のときは本文が `{"content": ...}` のような
// JSON 文字列である場合に content/text を取り出す。解析できなければ元の文字列のまま返す。
function messageContent(value: unknown, structured = false): string {
  if (typeof value !== 'string') return '';
  if (!structured) return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return value;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!isRecord(parsed)) return value;
    return firstString(parsed, ['content', 'text']) ?? value;
  } catch {
    return value;
  }
}

// 【補足】引用（返信元）メッセージの本文を取り出す。`record?.[key]` はオプショナルチェーンで、
// record が undefined なら例外にせず undefined を返す。
function quotedMessageText(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const quoted = record?.[key];
  if (!isRecord(quoted)) return undefined;
  const content = messageContent(quoted['content'], true).trim();
  return content || undefined;
}

// 【補足】複数のレコードから時刻フィールドを探しミリ秒に正規化する。
// 1e12 未満の数値は秒単位とみなして 1000 倍する（秒とミリ秒の表記揺れ対策）。数値文字列や ISO 日時文字列にも対応。
// `...records` は可変長引数（Java の可変長引数 `Record... records` と同じ）。
function eventTime(
  ...records: Array<Record<string, unknown> | undefined>
): number | undefined {
  for (const record of records) {
    if (!record) continue;
    const value =
      record['event_time'] ??
      record['eventTime'] ??
      record['timestamp'] ??
      record['create_time'] ??
      record['createTime'];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value < 1_000_000_000_000 ? value * 1_000 : value;
    }
    if (typeof value === 'string' && value.trim()) {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) {
        return numeric < 1_000_000_000_000 ? numeric * 1_000 : numeric;
      }
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

// 【補足】`dws event consume --format compact` が出力する 1 行（JSON）を DwsImMessage に変換する。
// 1. JSON パース → 封筒を外す（unwrapEvent）→ payload/body の入れ子を取り出す。
// 2. type が対応するチャットイベント種別でなければ例外。
// 3. messageId / conversationId / senderId を候補キーから探し、欠けていれば例外。
// 4. 本文・送信者名・引用本文・時刻を補完して返す。eventId が無ければ messageId を代用する。
// 呼び出し元: subscribeToIm() の onLine コールバック（このファイル）。テストからも直接使われる。
export function parseDwsImEvent(line: string): DwsImMessage {
  const outer = parseJson(line, 'an event');
  const outerRecord = isRecord(outer) ? outer : undefined;
  const event = unwrapEvent(outer);
  if (!event) throw new Error('DWS event payload is not an object.');
  const payload = nestedRecord(event, ['payload']);
  const body =
    nestedRecord(event, ['body']) ??
    (payload ? nestedRecord(payload, ['body']) : undefined);
  const type = firstString(event, ['type', 'event_type', 'eventType']);
  if (
    type !== 'user_im_message_receive_at' &&
    type !== 'user_im_message_receive_o2o' &&
    type !== 'user_im_message_receive_o2o_all' &&
    type !== 'user_im_message_receive_group' &&
    type !== 'user_im_message_receive_group_all'
  ) {
    throw new Error(`Unsupported DWS event type: ${type ?? 'unknown'}.`);
  }
  const messageId =
    firstString(event, ['message_id', 'messageId', 'openMessageId']) ??
    (body ? firstString(body, ['openMessageId', 'messageId']) : undefined);
  const conversationId =
    firstString(event, [
      'conversation_id',
      'conversationId',
      'openConversationId',
    ]) ??
    (body
      ? firstString(body, ['openConversationId', 'conversationId'])
      : undefined);
  const senderId =
    firstString(event, [
      'sender_open_dingtalk_id',
      'senderOpenDingTalkId',
      'sender_id',
      'senderId',
    ]) ??
    (body
      ? firstString(body, ['senderOpenDingTalkId', 'senderId'])
      : undefined);
  if (!messageId || !conversationId || !senderId) {
    throw new Error(
      'DWS message event is missing message, conversation, or sender identity.',
    );
  }
  return {
    type,
    eventId: firstString(event, ['event_id', 'eventId', 'id']) ?? messageId,
    messageId,
    conversationId,
    content:
      typeof event['content'] === 'string'
        ? messageContent(event['content'])
        : messageContent(body?.['content'], true),
    senderId,
    senderName:
      firstString(event, ['sender', 'sender_name', 'senderName']) ??
      (body ? firstString(body, ['sender', 'senderName']) : undefined) ??
      senderId,
    referencedText:
      quotedMessageText(event, 'quoted_message') ??
      quotedMessageText(event, 'quotedMessage') ??
      quotedMessageText(body, 'quoted_message') ??
      quotedMessageText(body, 'quotedMessage'),
    eventTime: eventTime(event, body, outerRecord),
  };
}

// 【補足】購読ソースを `dws event consume` に渡すイベント種別名に変換する。
// default 節は型上到達しないが、実行時に想定外の値が来た場合の保険。
function eventKey(source: DwsImSource): string {
  switch (source.kind) {
    case 'at':
      return 'user_im_message_receive_at';
    case 'direct':
      return 'user_im_message_receive_o2o_all';
    case 'group-all':
      return 'user_im_message_receive_group_all';
    case 'group':
      return 'user_im_message_receive_group';
    default:
      throw new Error('Unsupported DWS IM source.');
  }
}

// 【補足】DwsClientLike の本番実装。runner と eventStarter をコンストラクタ引数で差し替えられる
// （デフォルト引数による簡易的な依存性注入）。profile は初回の assertAuthenticated で確定・固定される。
export class DwsClient implements DwsClientLike {
  private readonly executable: string;
  private profile?: string;
  private profileResolved = false;
  private readonly runner: DwsCommandRunner;
  private readonly eventStarter: DwsEventProcessStarter;

  constructor(
    options: DwsClientOptions,
    runner: DwsCommandRunner = runDwsProcess,
    eventStarter: DwsEventProcessStarter = startDwsEventProcess,
  ) {
    this.executable = options.executable;
    this.profile = options.profile?.trim() || undefined;
    if (this.profile?.includes(',')) {
      throw new Error(
        'DWS channel profile must select exactly one login profile.',
      );
    }
    this.runner = runner;
    this.eventStarter = eventStarter;
  }

  // 【補足】`dws version` を実行し最低バージョンを満たすか確認する。scoped=false はプロファイル指定不要の意味。
  async assertCompatible(signal?: AbortSignal): Promise<void> {
    const response = await this.run(['version'], signal, false);
    const version = parseVersion(response);
    if (!version || !versionAtLeast(version, MINIMUM_DWS_VERSION)) {
      throw new Error(
        'DWS channel requires dws 1.0.57 or newer on the daemon PATH.',
      );
    }
  }

  // 【補足】認証状態を確認し、ボット自身の ID を求める。手順:
  // 1. 初回のみ `dws profile list` でプロファイルを 1 つに確定（未指定なら現在有効なものを固定）。
  //    以後は同じプロファイルを使い続け、起動後に dws 側の有効プロファイルが変わっても影響を受けない。
  // 2. `dws auth status` で authenticated === true を確認。
  // 3. 応答から自分の openDingTalkId を探す。無ければ userId と userName を使って連絡先検索し、
  //    userId が完全一致するエントリから求める（検索失敗は中断以外なら無視して ID 不明のまま続行）。
  async assertAuthenticated(signal?: AbortSignal): Promise<DwsIdentity> {
    if (!this.profileResolved) {
      const selected = this.profile;
      const profiles = await this.run(['profile', 'list'], signal, false);
      const resolved = resolveProfile(profiles, selected);
      if (!resolved) {
        throw new Error(
          selected
            ? 'DWS profile must exactly match one entry from `dws profile list`.'
            : 'DWS has no active profile. Run `dws auth login` or configure an exact login profile.',
        );
      }
      this.profile = resolved.profile;
      this.profileResolved = true;
    }
    const response = await this.run(['auth', 'status'], signal);
    const authenticated = findScalar(response, new Set(['authenticated']));
    if (authenticated !== true) {
      throw new Error(
        'DWS is not authenticated. Run `dws auth login` for the selected profile.',
      );
    }
    const resolvedSelfSenderId = findScalar(
      response,
      new Set([
        'openDingTalkId',
        'open_dingtalk_id',
        'senderOpenDingTalkId',
        'sender_open_dingtalk_id',
      ]),
    );
    let selfSenderId =
      typeof resolvedSelfSenderId === 'string' && resolvedSelfSenderId.trim()
        ? resolvedSelfSenderId
        : undefined;
    if (!selfSenderId) {
      const userId = findScalar(response, new Set(['userId', 'user_id']));
      const userName = findScalar(response, new Set(['userName', 'user_name']));
      if (
        typeof userId === 'string' &&
        userId.trim() &&
        typeof userName === 'string' &&
        userName.trim()
      ) {
        const exactUserId = userId.trim();
        const query = userName.trim();
        let contacts: unknown;
        try {
          contacts = await this.run(
            ['contact', 'user', 'search', '--query', query],
            signal,
          );
        } catch {
          signal?.throwIfAborted();
        }
        selfSenderId = findExactOpenDingTalkId(contacts, exactUserId);
      }
    }
    return {
      profile: this.profile,
      selfSenderIds: selfSenderId ? [selfSenderId] : undefined,
    };
  }

  // 【補足】`dws event consume <種別> --format compact` を長時間プロセスとして起動し、各行を
  // parseDwsImEvent で解析して onMessage に渡す。onMessage が DwsImDispatch を返した場合:
  // - admitted の Promise を onLine の戻り値にする → 受付完了までイベントストリームの読み取りを一時停止（背圧）。
  // - completed の失敗は、受付に成功していた場合だけ onError に報告する
  //   （受付失敗は admitted 側で既に扱われるため二重報告を避ける）。
  async subscribeToIm(
    source: DwsImSource,
    onMessage: (message: DwsImMessage) => DwsImMessageResult,
    onError: (error: Error) => void,
  ): Promise<DwsEventSubscription> {
    const args = [
      ...this.profileArgs(),
      'event',
      'consume',
      eventKey(source),
      '--format',
      'compact',
    ];
    if (source.kind === 'group') {
      args.push('--group', source.conversationId);
    }
    return this.eventStarter(
      this.executable,
      args,
      (line) => {
        const message = parseDwsImEvent(line);
        const result = onMessage(message);
        if (!result || !('admitted' in result)) return result;
        const reportError = (error: unknown): void => {
          try {
            onError(error instanceof Error ? error : new Error(String(error)));
          } catch {
            return;
          }
        };
        const admissionSucceeded = result.admitted.then(
          () => true,
          () => false,
        );
        void result.completed.catch(async (error: unknown) => {
          if (await admissionSucceeded) reportError(error);
        });
        return result.admitted;
      },
      onError,
    );
  }

  // 【補足】グループまたは個人へテキストメッセージを送信する。--uuid の冪等キーで重複送信を防ぐ。
  async sendImMessage(
    target: DwsImTarget,
    content: string,
    idempotencyKey: string,
  ): Promise<void> {
    const targetArgs =
      target.kind === 'group'
        ? ['--group', target.conversationId]
        : ['--open-dingtalk-id', target.openDingTalkId];
    await this.run([
      'chat',
      'message',
      'send',
      ...targetArgs,
      '--text',
      content,
      '--uuid',
      idempotencyKey,
    ]);
  }

  // 【補足】特定のメッセージを引用して返信する（--ref-msg-id / --ref-sender）。
  async replyToImMessage(
    conversationId: string,
    messageId: string,
    senderId: string,
    content: string,
    idempotencyKey: string,
  ): Promise<void> {
    await this.run([
      'chat',
      'message',
      'reply',
      '--conversation-id',
      conversationId,
      '--ref-msg-id',
      messageId,
      '--ref-sender',
      senderId,
      '--text',
      content,
      '--uuid',
      idempotencyKey,
    ]);
  }

  // 【補足】メッセージに絵文字リアクションを付ける/外す。dws-channel.ts がタスク実行中・終了の目印に使う
  // （設定の startReaction / endReaction）。
  async addImReaction(
    conversationId: string,
    messageId: string,
    reactionName: string,
  ): Promise<void> {
    await this.run([
      'chat',
      'message',
      'add-emoji',
      '--conversation-id',
      conversationId,
      '--msg-id',
      messageId,
      '--emoji',
      reactionName,
    ]);
  }

  async removeImReaction(
    conversationId: string,
    messageId: string,
    reactionName: string,
  ): Promise<void> {
    await this.run([
      'chat',
      'message',
      'remove-emoji',
      '--conversation-id',
      conversationId,
      '--msg-id',
      messageId,
      '--emoji',
      reactionName,
    ]);
  }

  // 【補足】期間内の個人チャット（singleChat === true）のメッセージ履歴を取得する。
  // dws-channel.ts が取りこぼし対策として定期ポーリングに使う（イベント購読の補完）。
  // ページング: hasMore が true の間 nextCursor で続きを取得。同じカーソルの再出現は異常として例外
  // （無限ループ防止）。MAX_MESSAGE_PAGES に達したら nextCursor を返して呼び出し側に続きを任せる。
  async listDirectMessages(
    startTime: number,
    endTime: number,
    signal?: AbortSignal,
    initialCursor = '0',
  ): Promise<DwsMessageHistoryPage> {
    const messages: DwsImMessage[] = [];
    const seenCursors = new Set<string>([initialCursor]);
    let cursor = initialCursor;
    for (let page = 0; page < MAX_MESSAGE_PAGES; page++) {
      signal?.throwIfAborted();
      const response = await this.run(
        [
          'chat',
          'message',
          'list-all',
          '--start',
          formatDwsDateTime(startTime),
          '--end',
          formatDwsDateTime(endTime),
          '--limit',
          '50',
          '--cursor',
          cursor,
        ],
        signal,
      );
      const conversations = findConversationList(response);
      if (!conversations) {
        throw new Error(
          'DWS message-history response did not contain a conversation list.',
        );
      }
      for (const conversation of conversations) {
        if (!isRecord(conversation) || conversation['singleChat'] !== true) {
          continue;
        }
        const entries = conversation['messages'];
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
          if (!isRecord(entry)) continue;
          const messageId = firstString(entry, ['openMessageId', 'messageId']);
          const conversationId = firstString(entry, [
            'openConversationId',
            'conversationId',
          ]);
          const senderId = firstString(entry, [
            'senderOpenDingTalkId',
            'senderId',
          ]);
          if (!messageId || !conversationId || !senderId) continue;
          messages.push({
            type: 'user_im_message_receive_o2o_all',
            eventId: messageId,
            messageId,
            conversationId,
            content: messageContent(entry['content']),
            senderId,
            senderName:
              firstString(entry, ['sender', 'senderName']) ?? senderId,
            eventTime: eventTime(entry),
          });
        }
      }
      if (findScalar(response, new Set(['hasMore'])) !== true) {
        return { messages };
      }
      const next = findScalar(response, new Set(['nextCursor']));
      if (typeof next !== 'string' || !next || seenCursors.has(next)) {
        throw new Error('DWS returned an invalid message pagination cursor.');
      }
      seenCursors.add(next);
      if (page === MAX_MESSAGE_PAGES - 1) {
        return { messages, nextCursor: next };
      }
      cursor = next;
    }
    return { messages };
  }

  // 【補足】期間内のグループでの @メンション（singleChat === false）を 1 ページ分取得する。
  // 会話一覧が無くても success かつ hasMore でなければ「0 件」とみなす（該当なしの応答形式に対応）。
  async listMentionedMessages(
    startTime: number,
    endTime: number,
    signal?: AbortSignal,
    cursor = '0',
  ): Promise<DwsMessageHistoryPage> {
    const response = await this.run(
      [
        'chat',
        'message',
        'list-mentions',
        '--start',
        formatDwsDateTime(startTime),
        '--end',
        formatDwsDateTime(endTime),
        '--limit',
        '50',
        '--cursor',
        cursor,
      ],
      signal,
    );
    const conversations = findConversationList(response);
    if (!conversations) {
      if (
        findScalar(response, new Set(['success'])) === true &&
        findScalar(response, new Set(['hasMore'])) !== true
      ) {
        return { messages: [] };
      }
      throw new Error(
        'DWS mention-history response did not contain a conversation list.',
      );
    }
    const messages: DwsImMessage[] = [];
    for (const conversation of conversations) {
      if (!isRecord(conversation) || conversation['singleChat'] !== false) {
        continue;
      }
      const entries = conversation['messages'];
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!isRecord(entry)) continue;
        const messageId = firstString(entry, ['openMessageId', 'messageId']);
        const conversationId = firstString(entry, [
          'openConversationId',
          'conversationId',
        ]);
        const senderId = firstString(entry, [
          'senderOpenDingTalkId',
          'senderId',
        ]);
        if (!messageId || !conversationId || !senderId) continue;
        messages.push({
          type: 'user_im_message_receive_at',
          eventId: messageId,
          messageId,
          conversationId,
          content: messageContent(entry['content']),
          senderId,
          senderName: firstString(entry, ['sender', 'senderName']) ?? senderId,
          referencedText: quotedMessageText(entry, 'quotedMessage'),
          eventTime: eventTime(entry),
        });
      }
    }
    const next = findScalar(response, new Set(['nextCursor']));
    if (findScalar(response, new Set(['hasMore'])) !== true) {
      return { messages };
    }
    if (typeof next !== 'string' || !next || next === cursor) {
      throw new Error(
        'DWS mention-history response did not contain a valid next cursor.',
      );
    }
    return { messages, nextCursor: next };
  }

  // 【補足】DingTalk ドキュメントを Markdown として読み込む（ドキュメントのコメント通知タスク用）。
  async readDocument(
    documentId: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const response = await this.run(
      ['doc', 'read', '--node', documentId],
      signal,
    );
    const markdown = findMarkdown(response);
    if (markdown === undefined) {
      throw new Error(
        'DWS document response did not contain Markdown content.',
      );
    }
    return markdown;
  }

  // 【補足】ドキュメントのコメントに返信する（エージェントの回答を書き戻す）。
  async replyToComment(
    documentId: string,
    commentKey: string,
    content: string,
  ): Promise<void> {
    await this.run([
      'doc',
      'comment',
      'reply',
      '--node',
      documentId,
      '--comment-key',
      commentKey,
      '--content',
      content,
    ]);
  }

  // 【補足】自分が実行者（executor）の未完了（--status false）ToDo を全ページ取得する。
  // Map で taskId により重複排除。hasMore なのに空ページ、または上限ページ超過は異常として例外。
  async listTodoTasks(signal?: AbortSignal): Promise<DwsTodoTask[]> {
    const tasks = new Map<string, DwsTodoTask>();
    for (let page = 1; page <= MAX_TODO_PAGES; page++) {
      signal?.throwIfAborted();
      const response = await this.run(
        [
          'todo',
          'task',
          'list',
          '--page',
          String(page),
          '--size',
          String(TODO_PAGE_SIZE),
          '--status',
          'false',
          '--role-types',
          'executor',
        ],
        signal,
      );
      const cards = findTodoCards(response);
      if (!cards) {
        throw new Error('DWS todo response did not contain a todoCards list.');
      }
      for (const card of cards) {
        const task = parseTodoTask(card);
        if (!task) {
          throw new Error('DWS todo response contained a task without taskId.');
        }
        tasks.set(task.taskId, task);
      }
      if (findScalar(response, new Set(['hasMore'])) !== true) {
        return [...tasks.values()];
      }
      if (cards.length === 0) {
        throw new Error(
          'DWS todo pagination returned an empty page with hasMore.',
        );
      }
    }
    throw new Error(`DWS todo pagination exceeded ${MAX_TODO_PAGES} pages.`);
  }

  // 【補足】ToDo の詳細を取得する。応答に taskId が無ければ引数の taskId を補う。
  async getTodoTask(
    taskId: string,
    signal?: AbortSignal,
  ): Promise<DwsTodoTask> {
    const response = await this.run(
      ['todo', 'task', 'get', '--task-id', taskId],
      signal,
    );
    const task = parseTodoTask(findTodoDetail(response), taskId);
    if (!task) {
      throw new Error('DWS todo detail response did not contain task data.');
    }
    return task;
  }

  // 【補足】ToDo にコメントを追加する（エージェントの結果報告に使う）。
  async addTodoComment(taskId: string, content: string): Promise<void> {
    await this.run([
      'todo',
      'comment',
      'add',
      '--task-id',
      taskId,
      '--content',
      content,
    ]);
  }

  private profileArgs(): string[] {
    return this.profile ? ['--profile', this.profile] : [];
  }

  // 【補足】すべての単発コマンドの共通実行口。scoped=true なら `--profile <名前>` を前置し、
  // 常に `--format json` を付けて実行、stdout を parseOutput で JSON 化して返す。
  // signal があるときだけ第 3 引数に渡しているのは、テスト用 runner の呼び出し引数を揃えるため【推測】。
  private async run(
    command: string[],
    signal?: AbortSignal,
    scoped = true,
  ): Promise<unknown> {
    const args = [
      ...(scoped ? this.profileArgs() : []),
      ...command,
      '--format',
      'json',
    ];
    const result = signal
      ? await this.runner(this.executable, args, signal)
      : await this.runner(this.executable, args);
    return parseOutput(result.stdout);
  }
}
