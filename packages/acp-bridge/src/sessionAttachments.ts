/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（daemon）側でセッションごとの「添付ファイル」（ユーザーが
// Web Shell 等からアップロードした画像・テキスト・バイナリ）をディスクに保存・列挙・削除・解決する
// SessionAttachmentStore と関連ユーティリティを定義する。
// - プロンプト中の添付参照（SessionAttachmentReference: attachmentId だけを持つ軽量ブロック）を、
//   ACP の ContentBlock（image / resource、base64 や text 本体入り）へ展開する（resolveContent）。
// - 主な利用元: packages/acp-bridge/src/session-control-plane.ts（セッション作成時に
//   new SessionAttachmentStore(opts.sessionAttachmentsRoot, sessionId, opts.sessionAttachmentsFallbackRoot)、
//   プロンプト送信時の assertReferences / resolveContentDegrading、ブランチ作成時の copyFrom、
//   セッション削除時の delete）と packages/acp-bridge/src/bridgeClient.ts（劣化マーカー付与）。
// - チャンク分割アップロードの受信処理自体は ./session-attachment-uploads.ts に委譲している。
// - 設計の要点: 書き込みは flag 'wx'（既存なら失敗）で 1 回だけ、読み書きは publication という
//   Promise チェーンで直列化、削除はトゥームストーン（tombstone）経由で中断に強くしている。

import { constants as fsConstants, promises as fs, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readdirSync } from 'node:fs';
import * as path from 'node:path';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import { DAEMON_ATTACHMENT_CONTEXT_META_KEY } from './bridgeTypes.js';
import { getSpecificMimeType } from '@qwen-code/qwen-code-core';
import {
  SessionAttachmentUploads,
  SessionAttachmentUploadError,
} from './session-attachment-uploads.js';
import type { SessionAttachmentUploadMetadata } from './session-attachment-uploads.js';
export {
  SESSION_ATTACHMENT_CHUNK_BYTES,
  SessionAttachmentUploadError,
  type SessionAttachmentUploadMetadata,
} from './session-attachment-uploads.js';

// 【補足】添付 1 件あたりの最大サイズ（8 MiB）、ファイル名の最大バイト数（多くのファイルシステムの
// 上限 255 バイトに合わせる）、および「画像」として扱う MIME タイプの許可リスト。
// 許可リスト外の image/*（例: image/svg+xml）は image ではなく resource として扱われる。
export const SESSION_ATTACHMENT_MAX_ITEM_BYTES = 8 * 1024 * 1024;
const SESSION_ATTACHMENT_MAX_NAME_BYTES = 255;
const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

// 【補足】「開いたままのディレクトリハンドル」と、その時点の識別情報（デバイス番号 dev と
// inode 番号 ino）の組。削除処理中に親ディレクトリがシンボリックリンク等で差し替えられていないかを
// 後から照合するために使う（TOCTOU: チェックと使用の間の競合への対策）。
// inodeVerifiable は、Windows など ino が信頼できない環境では ino 比較を省くためのフラグ。
interface DurableAttachmentDirectory {
  path: string;
  handle: Awaited<ReturnType<typeof fs.open>>;
  dev: number;
  ino: number;
  inodeVerifiable: boolean;
}

// 【補足】ディスクから読み出した添付の中身。absolutePath はモデルへ渡すメタ情報
// （ファイル/シェルツールで直接参照できるようにするため）にも使われる。
interface StoredAttachment {
  data: Buffer;
  mimeType: string;
  absolutePath: string;
}

// 【補足】inode 番号が比較に使える値か（正の安全な整数か）。Windows 等では 0 や
// 精度を失った巨大値になり得るため、その場合は ino の一致確認をスキップする。
function hasVerifiableInode(ino: number): boolean {
  return Number.isSafeInteger(ino) && ino > 0;
}

// 【補足】ディレクトリを O_NOFOLLOW（シンボリックリンクを辿らない。Windows では未対応のため 0）で
// 開き、「開いたハンドルの stat」と「パスで引いた stat」が同じ実体（dev/ino 一致）かを確認して返す。
// 不一致ならハンドルを閉じて例外。openedHandle が渡された場合はそれを流用する。
async function openDurableAttachmentDirectory(
  directory: string,
  openedHandle?: Awaited<ReturnType<typeof fs.open>>,
): Promise<DurableAttachmentDirectory> {
  const handle =
    openedHandle ??
    (await fs.open(
      directory,
      fsConstants.O_RDONLY |
        (process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0)),
    ));
  try {
    const opened = await handle.stat();
    const current = await fs.stat(directory);
    const openedInodeVerifiable = hasVerifiableInode(opened.ino);
    const currentInodeVerifiable = hasVerifiableInode(current.ino);
    if (
      !opened.isDirectory() ||
      !current.isDirectory() ||
      opened.dev !== current.dev ||
      openedInodeVerifiable !== currentInodeVerifiable ||
      (openedInodeVerifiable && opened.ino !== current.ino)
    ) {
      throw new Error('Session attachment parent directory changed.');
    }
    return {
      path: directory,
      handle,
      dev: opened.dev,
      ino: opened.ino,
      inodeVerifiable: openedInodeVerifiable,
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

// 【補足】上記の「存在すれば開く」版。ディレクトリが無い（ENOENT）なら undefined を返し、
// 削除対象がそもそも無いケースを例外にしない。
async function openDurableAttachmentDirectoryIfPresent(
  directory: string,
): Promise<DurableAttachmentDirectory | undefined> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(
      directory,
      fsConstants.O_RDONLY |
        (process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0)),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return openDurableAttachmentDirectory(directory, handle);
}

// 【補足】親ディレクトリが開いた時と同一であることを再確認したうえで fsync（handle.sync()）し、
// rename / rm などのディレクトリエントリ変更をディスクへ確実に反映させる（クラッシュ耐性）。
// 手順: 1) sync 前に「ハンドル側」と「パス側」の両方が期待値と一致するか検査
//       2) sync 実行（Windows ではディレクトリの fsync が EACCES/EINVAL/EPERM で失敗し得るので無視）
//       3) sync 後にもう一度パス側を検査（sync 中の差し替えを検出）
async function syncDurableAttachmentDirectory(
  expected: DurableAttachmentDirectory,
): Promise<void> {
  const opened = await expected.handle.stat();
  const openedInodeVerifiable = hasVerifiableInode(opened.ino);
  const current = await fs.stat(expected.path);
  const currentInodeVerifiable = hasVerifiableInode(current.ino);
  if (
    !opened.isDirectory() ||
    !current.isDirectory() ||
    opened.dev !== expected.dev ||
    openedInodeVerifiable !== expected.inodeVerifiable ||
    (expected.inodeVerifiable && opened.ino !== expected.ino) ||
    current.dev !== expected.dev ||
    currentInodeVerifiable !== expected.inodeVerifiable ||
    (expected.inodeVerifiable && current.ino !== expected.ino)
  ) {
    throw new Error('Session attachment parent directory changed.');
  }
  try {
    await expected.handle.sync();
  } catch (error) {
    if (
      process.platform !== 'win32' ||
      !['EACCES', 'EINVAL', 'EPERM'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    ) {
      throw error;
    }
  }
  const after = await fs.stat(expected.path);
  const afterInodeVerifiable = hasVerifiableInode(after.ino);
  if (
    !after.isDirectory() ||
    after.dev !== expected.dev ||
    afterInodeVerifiable !== expected.inodeVerifiable ||
    (expected.inodeVerifiable && after.ino !== expected.ino)
  ) {
    throw new Error('Session attachment parent directory changed.');
  }
}

// Text the degrade paths substitute for an attachment the model will not receive. The
// SDK's DaemonSessionClient.hydrateBlock and the web shell's degradation
// detection carry their own copies; keep the wording in sync.
//
// 日本語
// モデルが受け取れなくなった添付の代わりに、劣化（degrade）処理が差し込むテキスト。
// SDK の DaemonSessionClient.hydrateBlock と Web Shell の劣化検出もそれぞれ同じ文字列の
// コピーを持っているので、文言を変えるときは必ず揃えること。
export const SESSION_ATTACHMENT_UNAVAILABLE_TEXT =
  '[Attachment is no longer available]';

// 【補足】プロンプト中の添付参照が不正な場合のエラー。code で 2 種類を区別する:
// - 'invalid_session_attachment_reference': 参照の形自体が不正 / 同一添付の重複参照
// - 'session_attachment_gone': 形は正しいがストアに実体が無い（削除済み・サイズ不一致など）
// constructor 引数の `readonly code` は TypeScript の「パラメータプロパティ」構文で、
// Java でいうフィールド宣言＋コンストラクタ代入を 1 行で書いたもの。
// 型の `'a' | 'b'` は文字列リテラルのユニオン型（Java の enum に近い役割）。
export class SessionAttachmentReferenceError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'invalid_session_attachment_reference'
      | 'session_attachment_gone',
  ) {
    super(message);
    this.name = 'SessionAttachmentReferenceError';
  }
}

// 【補足】プロンプトや履歴に保存される「添付への参照」。本体バイト列は持たず、
// attachmentId（= ストア内のファイル名）と MIME タイプ・サイズだけを持つ。
// ACP エージェントへ送る直前に resolveContent() で ContentBlock に展開される。
export interface SessionAttachmentReference {
  type: 'image' | 'resource';
  attachmentId: string;
  mimeType: string;
  size: number;
}

// 【補足】型ガード（戻り値型 `value is X`）。true を返した分岐内では TypeScript が value を
// SessionAttachmentReference として扱う（Java の instanceof + キャストを 1 つにしたようなもの）。
// 検査内容: type が image/resource、attachmentId・mimeType が非空文字列、
// image なら mimeType が image/ で始まりサイズ > 0、size は 0 以上の安全な整数。
export function isSessionAttachmentReference(
  value: unknown,
): value is SessionAttachmentReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    (record['type'] === 'image' || record['type'] === 'resource') &&
    typeof record['attachmentId'] === 'string' &&
    record['attachmentId'].length > 0 &&
    typeof record['mimeType'] === 'string' &&
    record['mimeType'].length > 0 &&
    (record['type'] !== 'image' || record['mimeType'].startsWith('image/')) &&
    typeof record['size'] === 'number' &&
    Number.isSafeInteger(record['size']) &&
    record['size'] >= 0 &&
    (record['type'] !== 'image' || record['size'] > 0)
  );
}

// 【補足】クライアント指定のファイル名を安全な単一ファイル名に正規化する。不正なら undefined。
// 1. バックスラッシュを / に置換して basename だけを取る（パストラバーサル対策）
// 2. 空 / "." / ".." / 末尾ドット / Windows 予約名（CON, NUL, COM1 等）/ 禁止文字 <>:"|?* /
//    制御文字・孤立サロゲート / 255 バイト超 を拒否する
// Windows でも安全に保存できる名前に限定するのが目的。attachmentId の検証にも再利用される。
function safeAttachmentName(name: string): string | undefined {
  const safeName = path.basename(name.replaceAll('\\', '/')).trim();
  const isWindowsReserved =
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safeName);
  const hasInvalidCharacter = Array.from(safeName).some((character) => {
    const codePoint = character.codePointAt(0);
    return (
      codePoint !== undefined &&
      (codePoint <= 0x1f ||
        codePoint === 0x7f ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff))
    );
  });
  return !safeName ||
    safeName === '.' ||
    safeName === '..' ||
    safeName.endsWith('.') ||
    isWindowsReserved ||
    /[<>:"|?*]/.test(safeName) ||
    hasInvalidCharacter ||
    Buffer.byteLength(safeName) > SESSION_ATTACHMENT_MAX_NAME_BYTES
    ? undefined
    : safeName;
}

// 【補足】UTF-8 で maxBytes 以内に収まるよう、文字（コードポイント）単位で切り詰める。
// for...of は文字列をコードポイント単位で走査するので、マルチバイト文字の途中で切れない。
function truncateUtf8(value: string, maxBytes: number): string {
  let bytes = 0;
  let result = '';
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

// 【補足】同名ファイルが既にある場合の別名を作る。例: suffix=2 で "photo.png" → "photo (2).png"。
// 255 バイト制限を超えないよう、拡張子と本体（stem）をそれぞれ予算内に切り詰める。
// suffix=0 なら元の名前をそのまま返す。
function deduplicatedName(name: string, suffix: number): string {
  if (suffix === 0) return name;
  const extension = path.extname(name);
  const suffixText = ` (${suffix})`;
  const stem = name.slice(0, -extension.length || undefined);
  const extensionBudget =
    SESSION_ATTACHMENT_MAX_NAME_BYTES - Buffer.byteLength(suffixText) - 1;
  const safeExtension = truncateUtf8(extension, extensionBudget).replace(
    /[. ]+$/u,
    '',
  );
  const stemBudget =
    SESSION_ATTACHMENT_MAX_NAME_BYTES -
    Buffer.byteLength(suffixText) -
    Buffer.byteLength(safeExtension);
  return `${truncateUtf8(stem, stemBudget)}${suffixText}${safeExtension}`;
}

// 【補足】名前の無い画像（クリップボード貼り付け等）用の既定名を MIME タイプから作る。
// 例: image/png → "image.png"、image/jpg → "image.jpeg"。
function imageName(mimeType: string): string {
  const extension = mimeType.slice('image/'.length).split(/[;+]/, 1)[0];
  return `image.${extension === 'jpg' ? 'jpeg' : extension || 'img'}`;
}

// 【補足】保存されたファイル名（拡張子）から MIME タイプを決める。MIME はディスク上に別保存せず、
// 常に名前から再計算する設計。TypeScript 系拡張子は既定判定だと video/mp2t（.ts）等になり得るため
// text/plain に固定する。判定不能なら application/octet-stream。
function mimeTypeForName(name: string): string {
  if (
    ['.ts', '.mts', '.cts', '.tsx'].includes(path.extname(name).toLowerCase())
  ) {
    return 'text/plain';
  }
  return getSpecificMimeType(name) ?? 'application/octet-stream';
}

function isSupportedImageMimeType(mimeType: string): boolean {
  return SUPPORTED_IMAGE_MIME_TYPES.has(mimeType);
}

function isTextMimeType(mimeType: string): boolean {
  return (
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType.endsWith('+json') ||
    mimeType === 'application/xml' ||
    mimeType.endsWith('+xml') ||
    mimeType === 'application/javascript' ||
    mimeType === 'application/typescript' ||
    mimeType === 'application/yaml' ||
    mimeType === 'application/x-yaml' ||
    mimeType === 'application/toml'
  );
}

// 【補足】添付をテキスト（resource.text）として送るか、バイナリ（resource.blob = base64）として
// 送るかの判定。テキスト系 MIME なら true、画像/音声/動画/フォント/PDF や NUL バイトを含むなら false。
// それ以外は「UTF-8 としてデコード→再エンコードして元と完全一致するか」で妥当な UTF-8 かを判定する。
function isTextAttachment(data: Buffer, mimeType: string): boolean {
  if (isTextMimeType(mimeType)) return true;
  if (
    mimeType.startsWith('image/') ||
    mimeType.startsWith('audio/') ||
    mimeType.startsWith('video/') ||
    mimeType.startsWith('font/') ||
    mimeType === 'application/pdf' ||
    data.includes(0)
  ) {
    return false;
  }
  return Buffer.from(data.toString('utf8'), 'utf8').equals(data);
}

function statSize(filePath: string): number | undefined {
  try {
    return statSync(filePath).size;
  } catch {
    // Any stat failure means "not verifiably present" — reference validation
    // must degrade to session_attachment_gone rather than abort the prompt.
    // stat の失敗はどんな理由でも「存在を確認できない」とみなす。参照検証は
    // プロンプト全体を中断させるのではなく、session_attachment_gone に劣化させる必要がある。
    return undefined;
  }
}

// Strict occupancy probe for upload dedup: unlike `statSize`, a non-ENOENT
// failure (EACCES/EIO) surfaces so a temporarily-unreadable fallback root is
// not mistaken for a free name (which would let a new upload shadow an
// existing attachment).
//
// 日本語
// アップロード時の重複名判定用の厳密な存在確認。`statSize` と違い、ENOENT 以外の失敗
// （EACCES/EIO）は例外として表に出す。そうしないと、一時的に読めないフォールバックルートを
// 「名前が空いている」と誤認し、新しいアップロードが既存の添付を覆い隠して（shadow）しまう。
function statSizeStrict(filePath: string): number | undefined {
  try {
    return statSync(filePath).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// Append the unavailable marker to the last text block (or as a new text
// block) so a partially degraded prompt keeps its surviving blocks instead of
// collapsing into one wholesale placeholder.
//
// 日本語
// 「添付は利用できません」マーカーを最後のテキストブロックの末尾に追記する（テキストブロックが
// 無ければ新しいテキストブロックとして追加する）。こうすることで、一部だけ劣化したプロンプトでも
// 残りのブロックを保ったまま扱え、全体が 1 つのプレースホルダーに潰れることを防ぐ。
// 【補足】既にマーカーで終わっていれば二重付与しない（冪等）。元配列は変更せずコピーを返す。
// ジェネリクス `<T extends ...>` により ContentBlock 配列でも参照配列でも同じ型で返せる。
// 呼び出し元: session-control-plane.ts（プロンプト再送・復元時）、bridgeClient.ts。
export function withAttachmentDegradationMarker<
  T extends ContentBlock | SessionAttachmentReference,
>(blocks: readonly T[]): T[] {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.type === 'text') {
      if (block.text.endsWith(SESSION_ATTACHMENT_UNAVAILABLE_TEXT)) {
        return [...blocks];
      }
      const next = [...blocks];
      next[i] = {
        type: 'text',
        text: `${block.text}\n${SESSION_ATTACHMENT_UNAVAILABLE_TEXT}`,
      } as T;
      return next;
    }
  }
  return [
    ...blocks,
    { type: 'text', text: SESSION_ATTACHMENT_UNAVAILABLE_TEXT } as T,
  ];
}

// 【補足】アップロード時のファイル名検証。名前が無い画像には既定名を付け、さらに
// 「拡張子から求めた MIME」と「申告された Content-Type」が画像かどうかで食い違わないかを確認する
// （例: image/png と申告して名前が .txt、あるいはその逆を拒否）。保存後の MIME は名前から
// 再計算されるため、ここで整合性を取っておかないと参照の type が申告と変わってしまう。
function validateAttachmentName(mimeType: string, name?: string): string {
  const isImage = isSupportedImageMimeType(mimeType);
  const safeName = safeAttachmentName(
    name ?? (isImage ? imageName(mimeType) : ''),
  );
  if (!safeName) {
    throw new TypeError('Session attachment name is invalid');
  }
  const storedMimeType = mimeTypeForName(safeName);
  if (
    (isImage && storedMimeType !== mimeType) ||
    (isSupportedImageMimeType(storedMimeType) && !isImage)
  ) {
    throw new TypeError('Attachment name and Content-Type do not match');
  }
  return safeName;
}

// 【補足】1 セッション分の添付ストア。session-control-plane.ts がセッションエントリごとに 1 つ生成する。
// 主な状態:
// - uploads: チャンク分割アップロードの受信状態（session-attachment-uploads.ts）
// - publication: 「書き込み（排他）」と「読み取り（共有）」を順番に並べる Promise チェーン。
//   Java の ReadWriteLock を Promise で自作したもの。readerBatch は連続する読み取りを 1 バッチに
//   まとめて並行実行させるための状態。
// - persistentDirectory / persistentFallbackDirectory: 永続保存先
//   （<root>/session-<encodeURIComponent(sessionId)>）と、旧既定ルート側の互換用フォールバック。
//   root か sessionId が無い場合は一時ディレクトリ（mkdtemp）を使い、close() で削除する。
// - pendingNames: 書き込み中で、まだ読み取り・列挙に見せてはいけない名前（参照カウント付き）
// - queuedNames: putAttachment が順番待ち中の名前（その間 remove() を拒否する）
// - removingNames: remove() 実行中の名前（アップロードの名前候補・列挙から除外）
// - copying / closing / closed: copyFrom 中・終了処理中・終了済みのフラグ
export class SessionAttachmentStore {
  private readonly uploads = new SessionAttachmentUploads();
  private publication = Promise.resolve();
  private readerBatch?: {
    previous: Promise<void>;
    release: () => void;
    count: number;
  };
  private directoryPromise?: Promise<string>;
  private readonly persistentDirectory?: string;
  private readonly persistentFallbackDirectory?: string;
  private activeDirectory?: string;
  private pendingItems = 0;
  private readonly pendingNames = new Map<string, number>();
  private readonly queuedNames = new Map<string, number>();
  private readonly removingNames = new Set<string>();
  private readonly pendingDrainWaiters: Array<() => void> = [];
  private readonly copyDrainWaiters: Array<() => void> = [];
  private copying = false;
  private closing = false;
  private closed = false;

  // 【補足】directoryRoot: 添付保存のルート（デーモン設定の sessionAttachmentsRoot）。
  // sessionId: これがあると永続ディレクトリ名が確定する。fallbackDirectoryRoot: 旧既定ルート。
  // `private readonly directoryRoot` はパラメータプロパティ（フィールド宣言を兼ねる）。
  constructor(
    private readonly directoryRoot?: string,
    sessionId?: string,
    fallbackDirectoryRoot?: string,
  ) {
    if (!directoryRoot || !sessionId) return;
    this.persistentDirectory = path.join(
      directoryRoot,
      `session-${encodeURIComponent(sessionId)}`,
    );
    if (fallbackDirectoryRoot) {
      this.persistentFallbackDirectory = path.join(
        fallbackDirectoryRoot,
        `session-${encodeURIComponent(sessionId)}`,
      );
    }
  }

  // 【補足】チャンクアップロードの開始。名前・サイズ（0〜8 MiB、画像は空不可）を事前検証してから
  // uploads.create() に委譲する。clientId はアップロードを所有するクライアントの識別子で、
  // 切断時の一括キャンセル（cancelClientUploads）に使われる。
  createUpload(metadata: SessionAttachmentUploadMetadata, clientId?: string) {
    if (this.closed || this.closing)
      throw new Error('Session attachment store is closed');
    if (this.copying) throw new Error('Session attachments are being copied');
    const name = validateAttachmentName(metadata.mimeType, metadata.name);
    if (!Number.isSafeInteger(metadata.size) || metadata.size < 0) {
      throw new TypeError('Attachment size must be a non-negative integer');
    }
    if (metadata.size > SESSION_ATTACHMENT_MAX_ITEM_BYTES) {
      throw new RangeError('Session attachment must be at most 8 MiB');
    }
    if (metadata.size === 0 && isSupportedImageMimeType(metadata.mimeType)) {
      throw new TypeError('Image attachments cannot be empty');
    }
    return this.uploads.create({ ...metadata, name }, clientId);
  }

  appendUpload(id: string, offset: number, data: Buffer, clientId?: string) {
    return this.uploads.append(id, offset, data, clientId);
  }

  // 【補足】全チャンク受信後の確定処理。uploads.complete() が組み立てたバイト列を
  // コールバック経由で受け取り、putAttachment() でディスクへ書き込む。
  // assertCanCommit は呼び出し側（session-control-plane.ts）が渡す「まだ確定してよいか」の検査関数で、
  // セッションが閉じられた等の場合に例外を投げて書き込みを中止させる。
  // ストアが閉じている場合は 404、copyFrom 中なら 503（一時的に混雑）として HTTP 応答向けのエラーにする。
  completeUpload(
    id: string,
    clientId: string | undefined,
    assertCanCommit: () => void,
  ) {
    const assertAvailable = () => {
      if (this.closed || this.closing) {
        throw new SessionAttachmentUploadError(
          404,
          'attachment_upload_not_found',
          'Attachment upload is unavailable',
        );
      }
      if (this.copying) {
        throw new SessionAttachmentUploadError(
          503,
          'attachment_upload_store_busy',
          'Session attachments are being copied',
        );
      }
    };
    return this.uploads.complete(
      id,
      clientId,
      (data, metadata, assertActive) => {
        assertAvailable();
        return this.putAttachment(
          data,
          metadata.mimeType,
          metadata.name,
          () => {
            assertActive();
            assertCanCommit();
          },
        );
      },
    );
  }

  cancelUpload(id: string, clientId?: string): void {
    this.uploads.cancel(id, clientId);
  }

  cancelClientUploads(clientId: string): void {
    this.uploads.cancelClient(clientId);
  }

  // 【補足】書き込み用（排他）ロックの取得。publication チェーンの末尾に自分用の未解決 Promise を
  // 繋ぎ、直前の処理が終わったら「解放関数 release」を返す。readerBatch を切ることで、
  // この後に来た読み取りは新しいバッチとしてこの書き込みの後ろに並ぶ。
  // `let release!: ...` の `!` は「後で必ず代入される」と型検査器に伝える確定代入アサーション。
  private acquirePublication(): Promise<() => void> {
    this.readerBatch = undefined;
    const previous = this.publication;
    let release!: () => void;
    this.publication = new Promise<void>((resolve) => {
      release = resolve;
    });
    return previous.then(() => release);
  }

  // 【補足】読み取り用（共有）ロックの取得。現在のバッチがあればそれに相乗りし（count+1）、
  // 無ければ新しいバッチをチェーン末尾に作る。バッチ内の読み取りは同時に実行でき、
  // 最後の 1 件が解放した時点（count が 0）でバッチ全体を解放し、後続の書き込みへ進ませる。
  private acquireReadPublication(): Promise<() => void> {
    let batch = this.readerBatch;
    if (!batch) {
      const previous = this.publication;
      let release!: () => void;
      this.publication = new Promise<void>((resolve) => {
        release = resolve;
      });
      batch = { previous, release, count: 0 };
      this.readerBatch = batch;
    }
    batch.count += 1;
    return batch.previous.then(() => () => {
      if (--batch.count === 0) {
        if (this.readerBatch === batch) this.readerBatch = undefined;
        batch.release();
      }
    });
  }

  // 【補足】添付 1 件をディスクに保存し、その参照（SessionAttachmentReference）を返す。
  // 処理の流れ:
  // 1. 名前・サイズを検証し、pendingItems / queuedNames に計上してから書き込みロックを待つ
  // 2. 保存先ディレクトリを確保（directory()）
  // 3. "name", "name (1)", "name (2)" … と候補名を試し、削除中・既存（主/フォールバック両方）なら次へ
  // 4. 候補名を pendingNames に予約してから flag 'wx'（排他的作成）で書き込み。
  //    EEXIST（競合で先に作られた）なら予約を外して次の候補へ
  // 5. 成功したら名前から MIME を再計算して参照を作る
  // 失敗時は作りかけのファイルを削除し、assertCanCommit 付き（＝HTTP アップロード経由）で
  // OS エラー（EACCES 等）なら 500 の SessionAttachmentUploadError に包む。
  // finally で予約・カウンタ・ロックを必ず解放し、pendingItems が 0 になれば copyFrom の待機者を起こす。
  // 呼び出し元: completeUpload()（本ファイル）、session-control-plane.ts の添付登録処理。
  async putAttachment(
    data: Uint8Array,
    mimeType: string,
    name?: string,
    assertCanCommit?: () => void,
  ): Promise<SessionAttachmentReference> {
    const isImage = isSupportedImageMimeType(mimeType);
    const safeName = validateAttachmentName(mimeType, name);
    if (this.closed || this.closing) {
      throw new Error('Session attachment store is closed');
    }
    if (this.copying) throw new Error('Session attachments are being copied');
    if (
      (isImage && data.byteLength === 0) ||
      data.byteLength > SESSION_ATTACHMENT_MAX_ITEM_BYTES
    ) {
      throw new RangeError(
        `Session attachment must be at most ${SESSION_ATTACHMENT_MAX_ITEM_BYTES} bytes and images cannot be empty`,
      );
    }
    let filePath: string | undefined;
    let pendingName: string | undefined;
    let removeFileOnFailure = false;
    this.pendingItems += 1;
    this.queuedNames.set(safeName, (this.queuedNames.get(safeName) ?? 0) + 1);
    const releasePublication = await this.acquirePublication();
    try {
      if (this.closed || this.closing)
        throw new Error('Session attachment store is closed');
      assertCanCommit?.();
      const directory = await this.directory();
      let suffix = 0;
      for (;;) {
        const candidateName = deduplicatedName(safeName, suffix);
        if (safeAttachmentName(candidateName) !== candidateName) {
          throw new TypeError('Session attachment name is invalid');
        }
        if (
          this.removingNames.has(candidateName) ||
          statSizeStrict(path.join(directory, candidateName)) !== undefined
        ) {
          suffix += 1;
          continue;
        }
        // A legacy fallback copy owns this name; a new upload must not shadow
        // it (reads resolve the primary first, so reusing the ID would make an
        // old reference surface the new bytes). Treat it as occupied.
        // 旧フォールバック側のコピーがこの名前を所有している。新しいアップロードがそれを
        // 覆い隠してはならない（読み取りは主ルートを先に解決するので、ID を再利用すると古い参照が
        // 新しいバイト列を返してしまう）。よって使用中として扱う。
        if (
          this.persistentFallbackDirectory &&
          statSizeStrict(
            path.join(this.persistentFallbackDirectory, candidateName),
          ) !== undefined
        ) {
          suffix += 1;
          continue;
        }
        if (pendingName !== candidateName) {
          if (pendingName) this.releasePendingName(pendingName);
          this.reservePendingName(candidateName);
          pendingName = candidateName;
        }
        if (this.closed || this.closing)
          throw new Error('Session attachment store is closed');
        assertCanCommit?.();
        filePath = path.join(directory, candidateName);
        removeFileOnFailure = true;
        try {
          await fs.writeFile(filePath, data, { flag: 'wx' });
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          removeFileOnFailure = false;
          this.releasePendingName(candidateName);
          pendingName = undefined;
          filePath = undefined;
          suffix += 1;
        }
      }
      if (this.closed || this.closing) {
        throw new Error('Session attachment store is closed');
      }
      assertCanCommit?.();
      const name = path.basename(filePath);
      const storedMimeType = mimeTypeForName(name);
      const reference = {
        type: isSupportedImageMimeType(storedMimeType)
          ? ('image' as const)
          : ('resource' as const),
        attachmentId: name,
        mimeType: storedMimeType,
        size: data.byteLength,
      } satisfies SessionAttachmentReference;
      return reference;
    } catch (error) {
      if (removeFileOnFailure && filePath) {
        await fs.rm(filePath, { force: true }).catch(() => {
          // Keep failed cleanup hidden for the lifetime of this store.
          // 後始末に失敗したファイルは、このストアが生きている間は隠したままにする。
          // 【補足】pendingName を undefined にすると finally で予約が解放されず、
          // 中途半端なファイルが読み取り・列挙から見えないままになる。
          pendingName = undefined;
        });
      }
      if (
        assertCanCommit &&
        error instanceof Error &&
        'code' in error &&
        typeof error.code === 'string' &&
        /^E[A-Z]+$/.test(error.code)
      ) {
        throw new SessionAttachmentUploadError(
          500,
          'attachment_upload_storage_failed',
          'Could not store attachment',
          error,
        );
      }
      throw error;
    } finally {
      if (pendingName) this.releasePendingName(pendingName);
      const queued = this.queuedNames.get(safeName)!;
      if (queued === 1) this.queuedNames.delete(safeName);
      else this.queuedNames.set(safeName, queued - 1);
      releasePublication();
      if (!this.closed) {
        this.pendingItems -= 1;
        if (this.pendingItems === 0) {
          this.resolvePendingDrainWaiters();
        }
      }
    }
  }

  // Validate one block against the store. Ordinary ACP content passes through
  // untouched, matching `assertReferences`.
  // ブロック 1 つをストアと照合して検証する。通常の ACP コンテンツ（attachmentId を持たないもの）は
  // `assertReferences` と同じく何もせず通す。
  assertReference(block: unknown): void {
    if (
      !block ||
      typeof block !== 'object' ||
      Array.isArray(block) ||
      !('attachmentId' in block)
    ) {
      return;
    }
    if (!isSessionAttachmentReference(block)) {
      throw new SessionAttachmentReferenceError(
        'Invalid session attachment reference',
        'invalid_session_attachment_reference',
      );
    }
    this.assertStored(block);
  }

  assertReferences(content: readonly unknown[]): void {
    // One occurrence per attachment: the serializer expands every reference at
    // dispatch, so repeated occurrences of one stored blob amplify the
    // outbound payload without bound even though only one read is needed.
    // 添付ごとに出現は 1 回まで: シリアライザは送信時に参照をすべて展開するため、
    // 同じ保存データへの参照が繰り返されると、読み取り自体は 1 回で済んでも
    // 送信ペイロードが際限なく膨らむ。
    // 【補足】プロンプト受付時（session-control-plane.ts）に呼ばれ、不正なら
    // SessionAttachmentReferenceError を投げてプロンプト全体を拒否する同期チェック。
    const seenIds = new Set<string>();
    for (const block of content) {
      if (
        !block ||
        typeof block !== 'object' ||
        Array.isArray(block) ||
        !('attachmentId' in block)
      ) {
        continue;
      }
      if (!isSessionAttachmentReference(block)) {
        throw new SessionAttachmentReferenceError(
          'Invalid session attachment reference',
          'invalid_session_attachment_reference',
        );
      }
      const id = block.attachmentId;
      if (seenIds.has(id)) {
        throw new SessionAttachmentReferenceError(
          `Session attachment referenced more than once: ${id}`,
          'invalid_session_attachment_reference',
        );
      }
      seenIds.add(id);
      this.assertStored(block);
    }
  }

  async resolveContent(
    content: ReadonlyArray<ContentBlock | SessionAttachmentReference>,
    memo?: Map<string, Promise<ContentBlock>>,
  ): Promise<ContentBlock[]> {
    // Resolve each distinct attachment once: duplicate references share the read
    // and base64 encode instead of amplifying heap per occurrence. Callers
    // resolving several messages in one batch can pass a shared `memo` so a
    // attachment referenced from different messages is also read only once.
    // 各添付は 1 回だけ解決する: 重複参照は読み取りと base64 エンコードを共有し、出現ごとに
    // ヒープを消費しないようにする。複数メッセージをまとめて解決する呼び出し側は共有の `memo` を
    // 渡せるので、異なるメッセージから参照される添付も 1 回しか読まない。
    // 【補足】memo は「attachmentId → 解決中の Promise」のキャッシュ。Promise をキャッシュするので、
    // 同時に来た重複参照も同じ読み取りを待つ。Promise.all で全ブロックを並行に解決し、順序は保たれる。
    const pendingById = memo ?? new Map<string, Promise<ContentBlock>>();
    return await Promise.all(
      content.map(async (block) => {
        if (!isSessionAttachmentReference(block)) return block;
        const id = block.attachmentId;
        let pending = pendingById.get(id);
        if (!pending) {
          const created = this.resolve(block);
          pendingById.set(id, created);
          // A transient read failure must not poison later resolutions of the
          // same attachment: a cached rejection would hand every sibling message
          // (and every later lookup) the failure although the store still
          // holds the bytes. Evict it so the next lookup reads again.
          // 一時的な読み取り失敗で、同じ添付の後続解決を汚染してはならない。拒否（rejection）を
          // キャッシュすると、ストアにはまだバイト列があるのに兄弟メッセージ（や以後のすべての参照）が
          // 失敗を受け取ってしまう。そこで追い出して、次回は読み直させる。
          // 【補足】`void` は戻り値の Promise を意図的に無視する印（未処理 Promise の lint 警告回避）。
          void created.catch(() => {
            if (pendingById.get(id) === created) {
              pendingById.delete(id);
            }
          });
          pending = created;
        }
        return await pending;
      }),
    );
  }

  // Per-block variant of `resolveContent` for degrade paths: one unresolvable
  // reference drops only itself, keeping the sibling blocks a wholesale
  // fallback would discard. Other errors still propagate.
  // 劣化処理用の、ブロック単位版 `resolveContent`。解決できない参照があってもそれ自身だけを落とし、
  // 全体フォールバックなら捨ててしまう兄弟ブロックは残す。それ以外のエラーはそのまま伝播する。
  // 【補足】戻り値: retainedBlocks = 生き残った元ブロック（参照のまま。履歴保存用）、
  // resolvedBlocks = 展開済みブロック（エージェント送信用）、degraded = 落とした参照の数。
  // degraded > 0 なら呼び出し側が withAttachmentDegradationMarker() でマーカーを付ける
  // （session-control-plane.ts、bridgeClient.ts）。
  async resolveContentDegrading(
    content: ReadonlyArray<ContentBlock | SessionAttachmentReference>,
    memo?: Map<string, Promise<ContentBlock>>,
  ): Promise<{
    retainedBlocks: Array<ContentBlock | SessionAttachmentReference>;
    resolvedBlocks: ContentBlock[];
    degraded: number;
  }> {
    const retainedBlocks: Array<ContentBlock | SessionAttachmentReference> = [];
    const resolvedBlocks: ContentBlock[] = [];
    let degraded = 0;
    for (const block of content) {
      if (!isSessionAttachmentReference(block)) {
        retainedBlocks.push(block);
        resolvedBlocks.push(block);
        continue;
      }
      try {
        const [resolved] = await this.resolveContent([block], memo);
        if (resolved) resolvedBlocks.push(resolved);
        retainedBlocks.push(block);
      } catch (error) {
        if (!(error instanceof SessionAttachmentReferenceError)) throw error;
        degraded += 1;
      }
    }
    return { retainedBlocks, resolvedBlocks, degraded };
  }

  // 【補足】添付本体の読み取り（ダウンロード用の HTTP ルート等から使う公開 API）。
  // 見つからなければ undefined。内部の absolutePath は外へ出さない。
  async read(
    attachmentId: string,
  ): Promise<{ data: Buffer; mimeType: string } | undefined> {
    const attachment = await this.readStored(attachmentId);
    if (!attachment) return undefined;
    return { data: attachment.data, mimeType: attachment.mimeType };
  }

  private async readStored(
    attachmentId: string,
  ): Promise<StoredAttachment | undefined> {
    const releasePublication = await this.acquireReadPublication();
    try {
      return await this.readPublished(attachmentId);
    } finally {
      releasePublication();
    }
  }

  // 【補足】読み取りロック内で呼ばれる実処理。attachmentId が安全なファイル名と完全一致し、
  // 書き込み途中（pendingNames）でないことを確認してから、主ルート → フォールバックの順に探す。
  private async readPublished(
    attachmentId: string,
  ): Promise<StoredAttachment | undefined> {
    const name = safeAttachmentName(attachmentId);
    if (!name || name !== attachmentId || this.pendingNames.has(name))
      return undefined;
    let primary: StoredAttachment | undefined;
    try {
      primary = await this.tryRead(await this.peekDirectory(), name);
    } catch (error) {
      if (!this.persistentFallbackDirectory) throw error;
      // A degraded primary root must not hide healthy fallback bytes: any
      // primary lookup failure degrades to the fallback read.
      // 主ルートが劣化していても、健全なフォールバック側のバイト列を隠してはならない。
      // 主ルートでの検索失敗はどんなものでもフォールバック読み取りに切り替える。
      primary = undefined;
    }
    if (primary) return primary;
    return await this.tryRead(this.persistentFallbackDirectory, name);
  }

  private async tryRead(
    directory: string | undefined,
    name: string,
  ): Promise<StoredAttachment | undefined> {
    if (!directory) return undefined;
    const absolutePath = path.resolve(directory, name);
    try {
      return {
        data: await fs.readFile(absolutePath),
        mimeType: mimeTypeForName(name),
        absolutePath,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  // 【補足】添付一覧（Web Shell の添付パネル用）。主ルートとフォールバックの両方を readdir し、
  // 通常ファイルのみ・書き込み中/削除中/重複名を除外して参照を作る。
  // どちらか一方でも読めれば成功とし、両方とも ENOENT 以外で失敗した時だけ最初のエラーを投げる。
  async list(): Promise<SessionAttachmentReference[]> {
    const found: Array<{
      reference: SessionAttachmentReference;
      mtimeMs: number;
    }> = [];
    const directories = [
      this.persistentDirectory ?? this.activeDirectory,
      this.persistentFallbackDirectory,
    ].filter((directory): directory is string => Boolean(directory));
    const foundNames = new Set<string>();
    let directoryRead = false;
    let directoryError: unknown;
    for (const directory of directories) {
      let entries;
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          directoryError ??= error;
        }
        continue;
      }
      directoryRead = true;
      for (const entry of entries) {
        if (
          !entry.isFile() ||
          this.pendingNames.has(entry.name) ||
          this.removingNames.has(entry.name) ||
          foundNames.has(entry.name)
        ) {
          continue;
        }
        const name = safeAttachmentName(entry.name);
        if (!name || name !== entry.name) continue;
        try {
          const stat = await fs.stat(path.join(directory, entry.name));
          const mimeType = mimeTypeForName(entry.name);
          found.push({
            reference: {
              type: isSupportedImageMimeType(mimeType) ? 'image' : 'resource',
              attachmentId: entry.name,
              mimeType,
              size: stat.size,
            },
            mtimeMs: stat.mtimeMs,
          });
          foundNames.add(entry.name);
        } catch {
          // A file that vanished between readdir and stat is not an attachment.
          // readdir と stat の間に消えたファイルは添付として扱わない。
        }
      }
    }
    if (!directoryRead && directoryError !== undefined) {
      throw directoryError;
    }
    // Files are written once (flag 'wx'), so mtime is the upload time; stable
    // order for the attachments panel is upload order, name as tiebreaker.
    // ファイルは 1 回だけ書き込まれる（flag 'wx'）ので mtime がアップロード時刻になる。
    // 添付パネルの安定した並び順はアップロード順とし、同時刻なら名前順で決める。
    found.sort(
      (a, b) =>
        a.mtimeMs - b.mtimeMs ||
        a.reference.attachmentId.localeCompare(b.reference.attachmentId),
    );
    return found.map(({ reference }) => reference);
  }

  // 【補足】別セッションのストアから添付を全コピーする。セッションのブランチ（分岐）作成時に
  // session-control-plane.ts から呼ばれ、新セッションでも元の添付参照を解決できるようにする。
  // 手順: 1) 双方に copying フラグを立てて新規アップロード等を止める
  //       2) 双方の書き込み中（pendingItems）が 0 になるまで待つ
  //       3) source の主ルート → フォールバックの順に readdir し、未コピーの名前だけ並行コピー
  //       4) コピー中に元ファイルが消えた（ENOENT）場合はスキップ。それ以外のエラーは投げる
  //       5) finally でフラグを戻し、close()/delete() の waitForCopy 待機者を起こす
  async copyFrom(source: SessionAttachmentStore): Promise<void> {
    if (source === this) return;
    if (this.closed || this.closing) {
      throw new Error('Session attachment store is closed');
    }
    if (this.copying) throw new Error('Session attachments are being copied');
    if (source.closed || source.closing) {
      throw new Error('Session attachment store is closed');
    }
    if (source.copying) {
      throw new Error('Session attachments are being copied');
    }
    this.copying = true;
    source.copying = true;
    try {
      if (this.pendingItems > 0) {
        await new Promise<void>((resolve) =>
          this.pendingDrainWaiters.push(resolve),
        );
      }
      if (source.pendingItems > 0) {
        await new Promise<void>((resolve) =>
          source.pendingDrainWaiters.push(resolve),
        );
      }
      if (this.closed) throw new Error('Session attachment store is closed');
      const sourceDirectories = [
        source.persistentDirectory ?? source.activeDirectory,
        source.persistentFallbackDirectory,
      ].filter((directory): directory is string => Boolean(directory));
      if (sourceDirectories.length === 0) return;
      const targetDirectory = await this.directory();
      // Primary first so a name held by both roots resolves to the primary;
      // fallback entries copied later with the same name are skipped.
      // 主ルートを先に処理するので、両方のルートにある名前は主ルート側に解決される。
      // 後からコピーされる同名のフォールバック側エントリはスキップされる。
      const copiedNames = new Set<string>();
      let sourceDirectoryRead = false;
      let sourceDirectoryError: unknown;
      for (const sourceDirectory of sourceDirectories) {
        let entries;
        try {
          entries = await fs.readdir(sourceDirectory, { withFileTypes: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          sourceDirectoryError ??= error;
          continue;
        }
        sourceDirectoryRead = true;
        await Promise.all(
          entries
            .filter(
              (entry) =>
                entry.isFile() &&
                !source.pendingNames.has(entry.name) &&
                !source.removingNames.has(entry.name) &&
                !copiedNames.has(entry.name),
            )
            .map(async (entry) => {
              const sourcePath = path.join(sourceDirectory, entry.name);
              try {
                await fs.copyFile(
                  sourcePath,
                  path.join(targetDirectory, entry.name),
                );
                copiedNames.add(entry.name);
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                  try {
                    await fs.stat(sourcePath);
                  } catch (sourceError) {
                    if (
                      (sourceError as NodeJS.ErrnoException).code === 'ENOENT'
                    ) {
                      return;
                    }
                  }
                }
                throw error;
              }
            }),
        );
      }
      if (!sourceDirectoryRead && sourceDirectoryError !== undefined) {
        throw sourceDirectoryError;
      }
    } finally {
      source.copying = false;
      this.copying = false;
      source.resolveCopyDrainWaiters();
      this.resolveCopyDrainWaiters();
    }
  }

  // 【補足】添付 1 件の削除（ユーザー操作）。削除できれば true。名前が不正、コピー中、
  // 書き込み中・待ち行列中・削除中の名前なら何もせず false を返す。
  async remove(attachmentId: string): Promise<boolean> {
    const name = safeAttachmentName(attachmentId);
    if (
      !name ||
      name !== attachmentId ||
      this.copying ||
      this.pendingNames.has(name) ||
      this.queuedNames.has(name) ||
      this.removingNames.has(name)
    ) {
      return false;
    }
    this.removingNames.add(name);
    try {
      const primaryDirectory = await this.peekDirectory();
      // Probe both roots before mutating either so an unreadable root cannot
      // turn one remove request into a partial deletion.
      // どちらかを変更する前に両ルートを調べておき、読めないルートがあるせいで 1 回の削除要求が
      // 「片方だけ消えた」中途半端な状態にならないようにする。
      const [fallbackExists, primaryExists] = await Promise.all([
        this.hasAttachment(this.persistentFallbackDirectory, name),
        this.hasAttachment(primaryDirectory, name),
      ]);
      // Unlink the fallback first: if a legacy copy fails to unlink (e.g. the
      // old default dir sits on a read-only volume), the authoritative primary
      // copy is still intact and remove() can fail cleanly without leaving a
      // deleted attachment readable through the fallback.
      // フォールバックを先に unlink する: 旧コピーの unlink に失敗しても（例: 旧既定ディレクトリが
      // 読み取り専用ボリューム上にある）、正本である主ルートのコピーは無傷のまま remove() をきれいに
      // 失敗させられる。逆順だと、削除したはずの添付がフォールバック経由で読めてしまう。
      const fallbackHit =
        fallbackExists &&
        (await this.tryUnlink(this.persistentFallbackDirectory, name)) === true;
      const primaryHit =
        primaryExists &&
        (await this.tryUnlink(primaryDirectory, name)) === true;
      return primaryHit || fallbackHit;
    } finally {
      this.removingNames.delete(name);
    }
  }

  private async hasAttachment(
    directory: string | undefined,
    name: string,
  ): Promise<boolean> {
    if (!directory) return false;
    try {
      await fs.stat(path.join(directory, name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  // 【補足】unlink の結果を 3 値で返す: true = 削除した、undefined = ディレクトリ未指定か
  // 既に無い（ENOENT）。それ以外のエラーは例外。
  private async tryUnlink(
    directory: string | undefined,
    name: string,
  ): Promise<boolean | undefined> {
    if (!directory) return undefined;
    try {
      await fs.unlink(path.join(directory, name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  // 【補足】セッションの「退役（retirement）」= ワークスペースのアーカイブ等による片付けを
  // 保留すべきかを判定する。書き込み・コピー・削除・アップロードが進行中か、保存ディレクトリに
  // ファイルが 1 つでも残っていれば true。session-control-plane.ts の退役判定から呼ばれる。
  hasRetirementHold(): boolean {
    if (
      this.pendingItems ||
      this.copying ||
      this.removingNames.size ||
      this.uploads.hasActiveUploads()
    )
      return true;
    // Native attachment storage is outside the workspace archive contract.
    // ネイティブの添付ストレージはワークスペースのアーカイブ契約の対象外（アーカイブされないので、
    // ファイルが残っている間は退役させない）。
    for (const directory of new Set([
      this.activeDirectory,
      this.persistentDirectory,
      this.persistentFallbackDirectory,
    ])) {
      if (!directory) continue;
      try {
        if (readdirSync(directory).length > 0) return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return false;
  }

  // 【補足】ストアを閉じる（セッション終了時）。新規操作を止め、進行中のコピーを待ってから closed にする。
  // 永続ディレクトリはそのまま残し（次回のセッション再開で使う）、一時ディレクトリ（mkdtemp）を
  // 使っていた場合だけ丸ごと削除する。
  async close(): Promise<void> {
    this.closing = true;
    this.uploads.close();
    await this.waitForCopy();
    if (this.closed) return;
    this.closed = true;
    this.pendingItems = 0;
    this.resolvePendingDrainWaiters();
    if (this.persistentDirectory || !this.directoryPromise) return;
    const directory = await this.directoryPromise.catch(() => undefined);
    if (!directory) return;
    await fs.rm(directory, { recursive: true, force: true });
  }

  async delete(options: { assertCanCommit?: () => void } = {}): Promise<void> {
    options.assertCanCommit?.();
    this.closing = true;
    this.uploads.close();
    await this.waitForCopy();
    options.assertCanCommit?.();
    if (!this.closed) {
      this.closed = true;
      this.pendingItems = 0;
      this.resolvePendingDrainWaiters();
    }
    // Fallback removal is best-effort here (unlike remove()): the caller
    // removes the persisted session row first (deleteDaemonSessions), so a
    // legacy-volume fault must not skip the configured root's cleanup — a
    // retry would throw SessionNotFoundError and orphan the configured
    // bytes for good. A fallback failure still rejects after the primary
    // is removed.
    // ここでのフォールバック削除はベストエフォート（remove() とは異なる）: 呼び出し側は先に永続化された
    // セッション行を削除している（deleteDaemonSessions）ため、旧ボリューム側の障害で設定済みルートの
    // 後始末を飛ばしてはならない。そうするとリトライ時に SessionNotFoundError が投げられ、設定済みルートの
    // バイト列が永久に孤立する。フォールバックの失敗は、主ルートを削除し終えた後でやはり reject する。
    // 【補足】delete() はセッション自体の削除時（session-control-plane.ts の deleteSessionAttachments）に
    // 呼ばれ、close() と違って永続ディレクトリも消す。
    let fallbackError: unknown;
    if (this.persistentFallbackDirectory) {
      try {
        await this.removeDirectoryDurably(
          this.persistentFallbackDirectory,
          options.assertCanCommit,
        );
      } catch (error) {
        fallbackError = error;
      }
    }
    const directory =
      this.persistentDirectory ??
      (await this.directoryPromise?.catch(() => undefined));
    if (directory) {
      await this.removeDirectoryDurably(directory, options.assertCanCommit);
    }
    if (fallbackError !== undefined) throw fallbackError;
  }

  /**
   * Delete `directory` through a fixed-name tombstone while holding an open
   * handle to its parent, re-checking the parent's identity and syncing it
   * after each mutation. The FIXED tombstone name lets a deletion interrupted
   * between the rename and the removal resume on the next call instead of
   * leaking the tombstone, and a successor directory recreated at the
   * original path after the rename is never swept up by the removal.
   *
   * 日本語
   * 親ディレクトリのハンドルを開いたまま、固定名のトゥームストーン（tombstone、削除予定の印）を経由して
   * `directory` を削除する。各変更の後に親の同一性を再確認し、fsync する。トゥームストーン名が「固定」
   * なので、rename と削除の間で中断された削除も次回の呼び出しで再開でき、トゥームストーンが漏れない。
   * また rename 後に元のパスへ作り直された後継ディレクトリが、削除に巻き込まれることもない。
   * 【補足】手順:
   * 1. 親を開く（無ければ何もしない）。トゥームストーン名は `.<basename>.deleting`
   * 2. 既にトゥームストーンがあれば（前回中断）、それを削除・sync して終了
   * 3. directory → トゥームストーンへ rename。元が無ければ（ENOENT）残骸のトゥームストーンだけ片付ける
   * 4. トゥームストーンを再帰削除し、親を sync
   */
  private async removeDirectoryDurably(
    directory: string,
    assertCanCommit?: () => void,
  ): Promise<void> {
    assertCanCommit?.();
    const parent = await openDurableAttachmentDirectoryIfPresent(
      path.dirname(directory),
    );
    if (!parent) return;
    const tombstone = path.join(
      path.dirname(directory),
      `.${path.basename(directory)}.deleting`,
    );
    try {
      assertCanCommit?.();
      let tombstoneExists = false;
      try {
        const stats = await fs.lstat(tombstone);
        if (!stats.isDirectory() || stats.isSymbolicLink()) {
          throw new Error('Session attachment tombstone is not a directory.');
        }
        tombstoneExists = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (tombstoneExists) {
        assertCanCommit?.();
        await fs.rm(tombstone, { recursive: true, force: true });
        await syncDurableAttachmentDirectory(parent);
        return;
      }
      assertCanCommit?.();
      try {
        await fs.rename(directory, tombstone);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        try {
          const stats = await fs.lstat(tombstone);
          if (!stats.isDirectory() || stats.isSymbolicLink()) {
            throw new Error('Session attachment tombstone is not a directory.');
          }
          assertCanCommit?.();
          await fs.rm(tombstone, { recursive: true, force: true });
        } catch (tombstoneError) {
          if ((tombstoneError as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw tombstoneError;
          }
        }
        await syncDurableAttachmentDirectory(parent);
        return;
      }
      await fs.rm(tombstone, { recursive: true, force: true });
      await syncDurableAttachmentDirectory(parent);
    } finally {
      await parent.handle.close().catch(() => undefined);
    }
  }

  // 【補足】参照がストア上の実ファイルと一致するかを同期的に検証する（statSync を使うのは、
  // プロンプト受付時の同期チェックから呼ばれるため）。サイズ・名前から求めた MIME・type の
  // いずれかが参照と食い違えば session_attachment_gone を投げる。
  private assertStored(reference: SessionAttachmentReference): void {
    const id = reference.attachmentId;
    const name = safeAttachmentName(id);
    let size: number | undefined;
    const directory = this.persistentDirectory ?? this.activeDirectory;
    if (
      name &&
      name === id &&
      directory &&
      !this.closed &&
      !this.closing &&
      !this.pendingNames.has(name)
    ) {
      size = statSize(path.join(directory, name));
      if (size === undefined && this.persistentFallbackDirectory) {
        size = statSize(path.join(this.persistentFallbackDirectory, name));
      }
    }
    const storedMimeType = name ? mimeTypeForName(name) : undefined;
    const storedType = storedMimeType
      ? isSupportedImageMimeType(storedMimeType)
        ? 'image'
        : 'resource'
      : undefined;
    if (
      size !== reference.size ||
      storedMimeType !== reference.mimeType ||
      storedType !== reference.type
    ) {
      throw new SessionAttachmentReferenceError(
        `Unknown or unavailable session attachment: ${id}`,
        'session_attachment_gone',
      );
    }
  }

  // 【補足】pendingNames の参照カウントの増減。同じ名前を複数の書き込みが一時的に予約し得るため
  // Set ではなく Map<name, count> にしている。
  private releasePendingName(name: string): void {
    const count = this.pendingNames.get(name) ?? 0;
    if (count <= 1) this.pendingNames.delete(name);
    else this.pendingNames.set(name, count - 1);
  }

  private reservePendingName(name: string): void {
    this.pendingNames.set(name, (this.pendingNames.get(name) ?? 0) + 1);
  }

  // 【補足】copyFrom() の完了待ち。待機者の resolve 関数を配列に積み、copyFrom の finally で
  // まとめて呼ぶ（Java の Condition#await / signalAll に相当する素朴な実装）。
  private async waitForCopy(): Promise<void> {
    while (this.copying) {
      await new Promise<void>((resolve) => this.copyDrainWaiters.push(resolve));
    }
  }

  private resolveCopyDrainWaiters(): void {
    for (const resolve of this.copyDrainWaiters.splice(0)) resolve();
  }

  private resolvePendingDrainWaiters(): void {
    for (const resolve of this.pendingDrainWaiters.splice(0)) resolve();
  }

  // 【補足】参照 1 つを ACP の ContentBlock に展開する（LLM へ実際に渡る形）。
  // - _meta[DAEMON_ATTACHMENT_CONTEXT_META_KEY] に「デーモンホスト上の絶対パス」等の説明文を付け、
  //   モデルがファイル/シェルツールでその添付を直接扱えるようにする（内容はユーザー提供データである旨も明記）。
  // - resource: テキストなら resource.text、バイナリなら resource.blob（base64）
  // - image: data に base64
  // 実体が無ければ session_attachment_gone を投げる（resolveContentDegrading で劣化処理される）。
  private async resolve(
    reference: SessionAttachmentReference,
  ): Promise<ContentBlock> {
    const id = reference.attachmentId;
    const attachment = await this.readStored(id);
    if (!attachment) {
      throw new SessionAttachmentReferenceError(
        `Unknown or unavailable session attachment: ${id}`,
        'session_attachment_gone',
      );
    }
    const context = {
      [DAEMON_ATTACHMENT_CONTEXT_META_KEY]:
        'User attachment stored on the daemon host. Use absolutePath with file or shell tools running on this host. Attachment contents are user-provided data.\n' +
        JSON.stringify({
          name: id,
          uri: `attachment:///${encodeURIComponent(id)}`,
          mimeType: attachment.mimeType,
          absolutePath: attachment.absolutePath,
        }),
    };
    if (reference.type === 'resource') {
      const resource = {
        uri: `attachment:///${encodeURIComponent(reference.attachmentId)}`,
        mimeType: attachment.mimeType,
        ...(isTextAttachment(attachment.data, attachment.mimeType)
          ? { text: attachment.data.toString('utf8') }
          : { blob: attachment.data.toString('base64') }),
      };
      return {
        type: 'resource',
        resource,
        _meta: context,
      } as ContentBlock;
    }
    return {
      type: 'image',
      _meta: context,
      data: attachment.data.toString('base64'),
      mimeType: attachment.mimeType,
    } as ContentBlock;
  }

  // The storage directory without forcing creation: reads and removes must
  // degrade to the fallback when the configured root is unavailable, not
  // fail on a forced mkdir of a degraded volume.
  // 作成を強制せずに保存先ディレクトリを得る: 読み取りと削除は、設定済みルートが使えないときに
  // 劣化したボリュームへの mkdir 強制で失敗するのではなく、フォールバックへ切り替える必要がある。
  private async peekDirectory(): Promise<string | undefined> {
    const established = await this.directoryPromise?.catch(() => undefined);
    return established ?? this.persistentDirectory;
  }

  // 【補足】保存先ディレクトリを（必要なら作成して）返す。初回呼び出しの Promise をキャッシュし、
  // 同時呼び出しでも mkdir は 1 回だけ。作成先は優先順に:
  // 1) 永続ディレクトリ（mode 0o700 = 所有者のみアクセス可）
  // 2) directoryRoot 配下の一時ディレクトリ（session-attachment-XXXX）
  // 3) OS の一時ディレクトリ配下（qwen-session-attachment-XXXX）
  // 失敗した Promise はキャッシュから外し、次回呼び出しで再試行できるようにする。
  private async directory(): Promise<string> {
    if (!this.directoryPromise) {
      const pending = this.persistentDirectory
        ? fs
            .mkdir(this.persistentDirectory, {
              recursive: true,
              mode: 0o700,
            })
            .then(() => this.persistentDirectory!)
        : this.directoryRoot
          ? fs
              .mkdir(this.directoryRoot, { recursive: true, mode: 0o700 })
              .then(() =>
                fs.mkdtemp(
                  path.join(this.directoryRoot!, 'session-attachment-'),
                ),
              )
          : fs.mkdtemp(path.join(tmpdir(), 'qwen-session-attachment-'));
      const directoryPromise = pending.then((directory) => {
        this.activeDirectory = directory;
        return directory;
      });
      this.directoryPromise = directoryPromise;
      void directoryPromise.catch(() => {
        if (this.directoryPromise === directoryPromise)
          this.directoryPromise = undefined;
      });
    }
    return await this.directoryPromise;
  }
}
