/**
 * QQ outbound media tools exposed to the agent as client MCP tools.
 *
 * The model calls one with a local path; the adapter owns the chat binding, the
 * credentials and the platform upload. This module owns the schemas, the
 * workspace path boundary, the format and size validation, and the text the
 * model sees.
 *
 * The boundary is deliberately narrow: a path is only readable when it is an
 * absolute path that resolves inside the session's workspace or the system
 * temporary directory. Sending media is an outbound action with the bot's own
 * identity, so it stays opt-in and its failures are reported, never silently
 * downgraded to a text message or to a different message kind.
 *
 * 日本語
 * エージェントにクライアント MCP ツールとして公開する、QQ への送信用メディアツール群。
 *
 * モデルはローカルパスを指定してツールを呼ぶ。チャットとの紐付け、資格情報、プラットフォームへの
 * アップロードはアダプター（QQChannel）が担う。このモジュールが担うのは、スキーマ、ワークスペースの
 * パス境界、形式とサイズの検証、そしてモデルが目にするテキストである。
 *
 * 境界は意図的に狭くしている: パスが読み取れるのは、セッションのワークスペースまたはシステムの
 * 一時ディレクトリ内に解決される絶対パスの場合だけである。メディアの送信は Bot 自身の名義で行う
 * 外向きの操作なので、オプトイン（明示的な有効化）のままにし、失敗は必ず報告する。黙ってテキスト
 * メッセージや別種のメッセージに格下げすることはしない。
 *
 * @see https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/rich-media.html
 */

// 【補足】このファイルの役割: qq_send_file / qq_send_image / qq_send_video / qq_send_voice の
// 4 つのツール定義（名前・説明・入力スキーマ・ハンドラー）を生成する。
// 呼び出し元: packages/channels/qqbot/src/QQChannel.ts の registerFileTools()。設定 fileTools: true の
// ときだけ buildFileTools() の結果を bridge.registerChannelTool() で登録し、モデルから呼べるようにする。
// ハンドラーの流れ: セッションに紐付くチャット解決 → readOutboundFile() で安全にファイルを読む →
// 表示名をサニタイズ → deps.sendMedia()（QQChannel.sendQQMedia → api.ts の uploadQQRichMedia）で送信。
// 中心となる関心事はセキュリティ（パストラバーサル、シンボリックリンク／ハードリンク経由の持ち出し、
// TOCTOU 競合、偽装されたファイル名）である。

import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, sep } from 'node:path';
import type {
  ChannelLoopToolResult,
  ChannelToolDefinition,
} from '@qwen-code/channel-base';

/** Platform hard limit is 200 MB; the repository's outbound-file convention is
 *  20 MiB, which keeps the file in memory and the exposure bounded.
 *
 *  日本語: プラットフォームの上限は 200 MB だが、このリポジトリでの送信ファイルの慣例は 20 MiB で、
 *  ファイルをメモリに保持でき、外部への露出量も抑えられる。 */
export const QQ_OUTBOUND_FILE_MAX_BYTES = 20 * 1024 * 1024;

/** The media caps are the platform's decimal soft limits: a larger image, video,
 *  or voice upload is quietly downgraded by the platform to a file card, so the
 *  tool refuses it locally instead of reporting a different visible outcome.
 *
 *  日本語: メディアの上限はプラットフォームの 10 進数（MB）のソフトリミット。これより大きい画像・動画・
 *  音声はプラットフォーム側で黙ってファイルカードに格下げされるので、見た目の結果が異なるものを
 *  成功と報告しないよう、ツールがローカルで拒否する。 */
export const QQ_OUTBOUND_IMAGE_MAX_BYTES = 20_000_000;
export const QQ_OUTBOUND_VIDEO_MAX_BYTES = 30_000_000;
export const QQ_OUTBOUND_VOICE_MAX_BYTES = 20_000_000;

// 【補足】表示名の最大文字数（コードポイント単位）。
const MAX_FILE_NAME_CHARS = 100;
/** Sent when a name has nothing left after sanitization. （サニタイズ後に名前が何も残らなかったときに送る名前） */
const FALLBACK_FILE_DISPLAY_NAME = 'file';

export type QQMediaKind = 'file' | 'image' | 'video' | 'voice';

/** Tool names, also used by the adapter to prefix failures. （ツール名。アダプターが失敗メッセージの接頭辞にも使う） */
// 【補足】`Record<K, V>` は「キー K のすべてに値 V を持つオブジェクト」の型。K がユニオン型なので、
// 4 種類のどれかを書き忘れるとコンパイルエラーになる（網羅性チェック）。
export const QQ_MEDIA_TOOL_NAMES: Record<QQMediaKind, string> = {
  file: 'qq_send_file',
  image: 'qq_send_image',
  video: 'qq_send_video',
  voice: 'qq_send_voice',
};

const OUTBOUND_MAX_BYTES: Record<QQMediaKind, number> = {
  file: QQ_OUTBOUND_FILE_MAX_BYTES,
  image: QQ_OUTBOUND_IMAGE_MAX_BYTES,
  video: QQ_OUTBOUND_VIDEO_MAX_BYTES,
  voice: QQ_OUTBOUND_VOICE_MAX_BYTES,
};

// 【補足】検証済みの送信ファイル（内容と、ディスク上のファイル名）。
export interface QQOutboundFile {
  bytes: Buffer;
  fileName: string;
}

/** A rejected path or file; the message is safe to show the model. （拒否されたパスまたはファイル。メッセージはモデルに見せても安全） */
// 【補足】このエラーだけはハンドラーでツール結果（isError: true）に変換され、それ以外の例外は再送出される。
export class QQOutboundFileError extends Error {}

// 【補足】ツールがアダプター（QQChannel）に依存する機能を注入するためのインターフェース。
// 依存性注入（DI）にしておくことで、テストではモックを渡して単体検証できる（file-tools.test.ts）。
export interface QQFileToolDeps {
  /** Chat bound to the agent session that invoked the tool. （ツールを呼び出したエージェントセッションに紐付くチャット） */
  resolveChat(sessionId: string): { chatId: string } | undefined;
  /** Workspace the session runs in; the path boundary's first root. （セッションが動作するワークスペース。パス境界の第 1 のルート） */
  sessionCwd(sessionId: string): string | undefined;
  /** Upload and send; the adapter owns route, reply anchor and msg_seq. （アップロードと送信。ルート、返信のアンカー、msg_seq はアダプターが管理する） */
  // 【補足】戻り値は判別可能なユニオン型（discriminated union）。ok が true か false かで
  // message プロパティの有無が型レベルで決まり、`if (!result.ok)` で型が絞り込まれる。
  sendMedia(input: {
    sessionId: string;
    chatId: string;
    kind: QQMediaKind;
    fileName: string;
    bytes: Buffer;
  }): Promise<{ ok: true } | { ok: false; message: string }>;
  log(message: string): void;
}

// 【補足】ツール入力の JSON Schema のプロパティ定義。description はモデルに見せる説明文。
const PATH_PROPERTY = {
  type: 'string',
  description:
    'Absolute path of the local file to send, inside the session workspace or the system temporary directory.',
};

const FILE_NAME_PROPERTY = {
  type: 'string',
  description: "Display name for the file. Defaults to the file's own name.",
};

// 【補足】ツール 1 種類分の仕様（種類・成功メッセージ用の名詞・モデル向け説明文）。
interface OutboundMediaSpec {
  kind: QQMediaKind;
  /** Noun used in the success line and the no-chat failure. （成功メッセージと「チャット未紐付け」失敗メッセージで使う名詞） */
  noun: string;
  description: string;
}

// 【補足】4 つのツールの仕様一覧。description はモデルがいつどのツールを使うべきか判断するための
// プロンプトの一部になるため、制限（絶対パス・場所・形式・サイズ）を明記している。
const MEDIA_SPECS: OutboundMediaSpec[] = [
  {
    kind: 'file',
    noun: 'File',
    description: `Send a local file to the current QQ chat, where it arrives as a file card the user can download. Use it when the user asks for a document, archive, spreadsheet or any other generated artifact, or when a file cannot be sent as an image, video or voice message. The path must be absolute and inside the session workspace or the system temporary directory; the file must be non-empty and at most ${QQ_OUTBOUND_FILE_MAX_BYTES / (1024 * 1024)} MiB.`,
  },
  {
    kind: 'image',
    noun: 'Image',
    description: `Send a local PNG or JPEG image to the current QQ chat, where it is rendered as an image. Use it when the user asks for a picture, chart, screenshot or photo. The path must be absolute and inside the session workspace or the system temporary directory; the file must be a non-empty PNG or JPEG of at most ${QQ_OUTBOUND_IMAGE_MAX_BYTES / 1_000_000} MB. Use qq_send_file for an image in any other format, so it arrives as a downloadable file card.`,
  },
  {
    kind: 'video',
    noun: 'Video',
    description: `Send a local MP4 video to the current QQ chat, where it is rendered as a playable video. The path must be absolute and inside the session workspace or the system temporary directory; the file must be a non-empty MP4 of at most ${QQ_OUTBOUND_VIDEO_MAX_BYTES / 1_000_000} MB. Use qq_send_file for a video in any other format, so it arrives as a downloadable file card.`,
  },
  {
    kind: 'voice',
    noun: 'Voice',
    description: `Send a local voice message to the current QQ chat, where it is rendered as a voice bar. The path must be absolute and inside the session workspace or the system temporary directory; the file must be a non-empty SILK, MP3, WAV or OGG recording of at most ${QQ_OUTBOUND_VOICE_MAX_BYTES / 1_000_000} MB. Use qq_send_file for audio in any other format, so it arrives as a downloadable file card.`,
  },
];

// 【補足】ツール定義の配列を生成する。qq_send_file のみ任意の file_name（表示名）を受け付け、
// それ以外は path だけが入力。
export function buildFileTools(deps: QQFileToolDeps): ChannelToolDefinition[] {
  return MEDIA_SPECS.map((spec) => ({
    name: QQ_MEDIA_TOOL_NAMES[spec.kind],
    description: spec.description,
    inputSchema: {
      type: 'object',
      properties: {
        path: PATH_PROPERTY,
        ...(spec.kind === 'file' ? { file_name: FILE_NAME_PROPERTY } : {}),
      },
      required: ['path'],
    },
    handler: makeHandler(deps, spec),
  }));
}

// 【補足】ツール呼び出し時に実行されるハンドラーを作る（クロージャで deps と spec を保持）。
// 戻り値は成功時は文字列、失敗時は { text, isError: true }（モデルにエラーとして見える結果）。
function makeHandler(deps: QQFileToolDeps, spec: OutboundMediaSpec) {
  const toolName = QQ_MEDIA_TOOL_NAMES[spec.kind];
  return async function handler(
    args: Record<string, unknown>,
    context: { sessionId: string },
  ): Promise<string | ChannelLoopToolResult> {
    const fail = (text: string): ChannelLoopToolResult => ({
      text,
      isError: true,
    });
    const chat = deps.resolveChat(context.sessionId);
    if (!chat) {
      return fail(
        `No QQ chat is bound to this session yet, so no ${spec.noun.toLowerCase()} can be sent.`,
      );
    }
    let file: QQOutboundFile;
    try {
      const requested = args['path'];
      if (typeof requested !== 'string' || requested.trim() === '') {
        throw new QQOutboundFileError('path is required.');
      }
      file = readOutboundFile(
        requested.trim(),
        deps.sessionCwd(context.sessionId),
        spec.kind,
      );
    } catch (error) {
      if (error instanceof QQOutboundFileError) {
        return fail(`${toolName}: ${error.message}`);
      }
      throw error;
    }
    const requestedName = args['file_name'];
    // The on-disk basename reaches the platform card and the tool result
    // verbatim, so it is sanitized too — a file named with a bidi override
    // spoofs the name the user reads exactly as an explicit `file_name` would.
    // A name that sanitizes to nothing falls back to the sanitized basename and
    // then to a fixed placeholder: falling back to the raw name would hand the
    // platform the one string this function exists to reject.
    //
    // 日本語
    // ディスク上のベース名（basename）はプラットフォームのカードとツール結果にそのまま届くので、
    // これもサニタイズする — 双方向（bidi）オーバーライド文字を含む名前のファイルは、明示的な
    // `file_name` と同様に、ユーザーが読む名前を偽装できてしまう。サニタイズで空になった名前は、
    // サニタイズ済みのベース名、次に固定のプレースホルダーへフォールバックする: 生の名前に
    // フォールバックすると、この関数が拒否するために存在する文字列そのものをプラットフォームに渡してしまう。
    const requestedDisplayName =
      spec.kind === 'file' &&
      typeof requestedName === 'string' &&
      requestedName.trim() !== ''
        ? safeFileName(requestedName)
        : '';
    const fileName =
      requestedDisplayName ||
      safeFileName(file.fileName) ||
      FALLBACK_FILE_DISPLAY_NAME;
    const result = await deps.sendMedia({
      sessionId: context.sessionId,
      chatId: chat.chatId,
      kind: spec.kind,
      fileName,
      bytes: file.bytes,
    });
    if (!result.ok) {
      deps.log(`${toolName} failed: ${result.message}`);
      return fail(result.message);
    }
    deps.log(`${toolName} ok (${file.bytes.length} bytes)`);
    return `${spec.noun} sent (${fileName}).`;
  };
}

/**
 * Read a file the model asked to send, refusing anything outside the session
 * workspace or the temporary directory.
 *
 * `realpathSync` resolves symlinks before the root check, so a link inside the
 * workspace cannot smuggle an outside file. The read-only open refuses a final
 * component swapped to a symlink: `O_NOFOLLOW` where the platform exposes it,
 * plus the `lstat` → `open` → `fstat` identity proof wherever no post-open
 * descriptor path is available (macOS, Windows) — the same compensation
 * `packages/core/src/utils/no-follow-open.ts` applies. Two further guards close
 * the ways a path check alone is blind: a file with more than one hard link is
 * refused (a hard link has no target to resolve, so the check would otherwise
 * read the linked contents), and where the platform exposes `/proc/self/fd`
 * (Linux) the path the kernel records for the descriptor is compared after
 * opening, which catches a directory component swapped between the check and
 * the open; a descriptor whose path cannot be read there is refused rather than
 * trusted. Without procfs the requested path is resolved again after the open
 * and re-checked against the roots, which narrows the same window. The identity
 * proof and that re-resolution are best-effort against a same-user racer: a
 * swap landing before the identity probe cannot be fully excluded with the
 * primitives Node exposes (there is no `openat`-style descriptor-relative
 * walk). The read is re-checked against `fstat` so a file rewritten mid-read is
 * reported instead of sent truncated.
 *
 * `kind` picks the byte cap and the format the bytes must match. The sniff runs
 * on the same descriptor that was already validated, so the bytes that were
 * checked are the bytes that are uploaded.
 *
 * 日本語
 * モデルが送信を求めたファイルを読む。セッションのワークスペースまたは一時ディレクトリの外にあるものは拒否する。
 *
 * ルートの確認より前に `realpathSync` でシンボリックリンクを解決するので、ワークスペース内のリンクを使って
 * 外部のファイルを持ち出すことはできない。読み取り専用のオープンは、最後の要素がシンボリックリンクに
 * すり替えられたものを拒否する: プラットフォームが提供していれば `O_NOFOLLOW` を使い、さらに
 * オープン後のディスクリプタのパスが得られない環境（macOS、Windows）では `lstat` → `open` → `fstat` による
 * 同一性の証明を行う — `packages/core/src/utils/no-follow-open.ts` と同じ補完策である。パスの確認だけでは
 * 見えない抜け道を、さらに 2 つのガードで塞ぐ: ハードリンクが 2 つ以上あるファイルは拒否する
 * （ハードリンクには解決すべきリンク先が無いので、そうしないとリンクされた内容を読んでしまう）。
 * また、プラットフォームが `/proc/self/fd` を提供する場合（Linux）は、オープン後にカーネルが
 * そのディスクリプタについて記録しているパスを比較し、確認とオープンの間にディレクトリ要素が
 * すり替えられたことを検出する。そこでパスを読めないディスクリプタは信頼せず拒否する。
 * procfs が無い場合は、オープン後に要求パスを再度解決してルートに対して再確認し、同じ隙間を狭める。
 * 同一性の証明とその再解決は、同一ユーザーによる競合（racer）に対してはベストエフォートである:
 * 同一性の検査より前に起きたすり替えは、Node が提供するプリミティブでは完全には排除できない
 * （`openat` のようなディスクリプタ相対の探索が無い）。読み取りは `fstat` で再確認し、読み取り中に
 * 書き換えられたファイルは途中で切れたまま送らずに報告する。
 *
 * `kind` はバイト数の上限と、内容が一致すべき形式を選ぶ。形式の判定（sniff）は既に検証済みの
 * 同じディスクリプタ上で行うので、確認したバイト列がそのままアップロードされるバイト列になる。
 *
 * 【補足】処理手順:
 *  1. 絶対パスであることを確認し、realpath で実体パスに解決する
 *  2. 許可ルート（ワークスペース・tmpdir の realpath）配下か確認する
 *  3. シンボリックリンクを辿らずに読み取り専用でオープン（openReadOnlyNoFollow）
 *  4. fstat で通常ファイル・ハードリンク数 1 を確認し、ディスクリプタのパスを再確認する
 *  5. 空でないこと・サイズ上限以下であることを確認し、全バイトを読む
 *  6. 読み取り前後で size / mtime が変わっていないこと、マジックバイトが種類に合うことを確認する
 * どの段階の失敗も QQOutboundFileError（モデルに見せてよいメッセージ）として投げる。
 */
export function readOutboundFile(
  filePath: string,
  workspaceDir: string | undefined,
  kind: QQMediaKind = 'file',
): QQOutboundFile {
  if (!isAbsolute(filePath)) {
    throw new QQOutboundFileError('path must be absolute.');
  }
  let resolved: string;
  try {
    resolved = realpathSync(filePath);
  } catch {
    throw new QQOutboundFileError('the file does not exist.');
  }
  const roots: string[] = [];
  for (const root of [workspaceDir, tmpdir()]) {
    if (!root) continue;
    try {
      roots.push(realpathSync(root));
    } catch {
      // A missing workspace root simply contributes no allowed root.
      // 日本語: 存在しないワークスペースのルートは、単に許可ルートを 1 つも追加しないだけである。
    }
  }
  if (!insideRoots(resolved, roots)) {
    throw new QQOutboundFileError(
      'the file is outside the session workspace and the temporary directory.',
    );
  }

  // 【補足】fd（ファイルディスクリプタ）は OS のファイルハンドル番号。以降は try/finally で
  // 必ず closeSync() し、例外時もリークさせない（Java の try-with-resources に相当）。
  const fd = openReadOnlyNoFollow(resolved);
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) {
      throw new QQOutboundFileError('the path is not a regular file.');
    }
    if (before.nlink > 1) {
      throw new QQOutboundFileError(
        'the file has more than one hard link, so its contents are not tied to the workspace.',
      );
    }
    const openedPath = descriptorPath(fd);
    if (openedPath === 'unavailable') {
      // No descriptor path to compare on this platform: resolve the requested
      // name again after the open, so a component swapped in between lands
      // outside the roots and is refused.
      // 日本語: このプラットフォームでは比較するディスクリプタのパスが無い: オープン後に要求された名前を
      // もう一度解決し、その間にすり替えられた要素があればルート外になって拒否されるようにする。
      let reopened: string;
      try {
        reopened = realpathSync(filePath);
      } catch {
        throw new QQOutboundFileError(
          'the file could not be identified after opening.',
        );
      }
      if (!insideRoots(reopened, roots)) {
        throw new QQOutboundFileError(
          'the file is outside the session workspace and the temporary directory.',
        );
      }
    } else if (!insideRoots(openedPath, roots)) {
      throw new QQOutboundFileError(
        'the file is outside the session workspace and the temporary directory.',
      );
    }
    if (before.size === 0) {
      throw new QQOutboundFileError('the file is empty.');
    }
    const maxBytes = OUTBOUND_MAX_BYTES[kind];
    if (before.size > maxBytes) {
      throw new QQOutboundFileError(
        `the file is larger than ${formatCap(kind, maxBytes)}.`,
      );
    }
    // 【補足】fstat のサイズ分のバッファを確保し、readSync を繰り返して全バイトを読む
    // （1 回の readSync で全部読めるとは限らないため）。途中で 0 が返れば読み取り終了とみなす。
    const bytes = Buffer.alloc(before.size);
    let read = 0;
    while (read < bytes.length) {
      const chunk = readSync(fd, bytes, read, bytes.length - read, read);
      if (chunk === 0) break;
      read += chunk;
    }
    if (read !== bytes.length) {
      throw new QQOutboundFileError('the file could not be read completely.');
    }
    const after = fstatSync(fd);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new QQOutboundFileError(
        'the file changed while it was being read; try again.',
      );
    }
    if (!matchesKind(kind, bytes)) {
      throw new QQOutboundFileError(
        `the file is not ${FORMAT_TEXT[kind]}; use qq_send_file to send it as a file card.`,
      );
    }
    return { bytes, fileName: basename(resolved) };
  } finally {
    closeSync(fd);
  }
}

// 【補足】形式不一致のエラーメッセージで使う、種類ごとの形式の説明。
const FORMAT_TEXT: Record<QQMediaKind, string> = {
  file: 'a file',
  image: 'a PNG or JPEG image',
  video: 'an MP4 video',
  voice: 'SILK, MP3, WAV or OGG audio',
};

// 【補足】上限の表示形式。file は 2 進（MiB）、メディアは 10 進（MB）で定義されているのに合わせる。
function formatCap(kind: QQMediaKind, maxBytes: number): string {
  return kind === 'file'
    ? `${maxBytes / (1024 * 1024)} MiB`
    : `${maxBytes / 1_000_000} MB`;
}

/** Magic-byte check; the file name is model-supplied and decides nothing. （マジックバイトによる判定。ファイル名はモデルが与えるものなので判断には使わない） */
function matchesKind(kind: QQMediaKind, bytes: Buffer): boolean {
  switch (kind) {
    case 'file':
      return true;
    case 'image':
      return isPng(bytes) || isJpeg(bytes);
    case 'video':
      return isMp4(bytes);
    case 'voice':
      return isSilk(bytes) || isMp3(bytes) || isWav(bytes) || isOgg(bytes);
    default:
      return false;
  }
}

// 【補足】bytes の offset 位置から text と同じ ASCII 列が並んでいるか調べる。latin1 で 1 バイト＝1 文字として比較する。
// 以下の isPng 等は各形式のシグネチャ（PNG: 89 'PNG'、JPEG: FF D8 FF、MP4: 4 バイト目から 'ftyp'、
// MP3: 'ID3' タグかフレーム同期ビット、WAV: 'RIFF'...'WAVE'、OGG: 'OggS'）を確認する。
function hasAscii(bytes: Buffer, offset: number, text: string): boolean {
  return (
    bytes.length >= offset + text.length &&
    bytes.toString('latin1', offset, offset + text.length) === text
  );
}

function isPng(bytes: Buffer): boolean {
  return bytes.length >= 8 && bytes[0] === 0x89 && hasAscii(bytes, 1, 'PNG');
}

function isJpeg(bytes: Buffer): boolean {
  return (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  );
}

function isMp4(bytes: Buffer): boolean {
  return hasAscii(bytes, 4, 'ftyp');
}

/** SILK v3 starts with `#!SILK_V3`, with a leading format byte in some files. （SILK v3 は `#!SILK_V3` で始まる。ファイルによっては先頭に形式を示す 1 バイトが付く） */
function isSilk(bytes: Buffer): boolean {
  return hasAscii(bytes, 0, '#!SILK_V3') || hasAscii(bytes, 1, '#!SILK_V3');
}

function isMp3(bytes: Buffer): boolean {
  return (
    hasAscii(bytes, 0, 'ID3') ||
    // 【補足】`bytes[1]!` の `!` は非 null アサーション（undefined でないとコンパイラに伝える）。
    // 長さ 2 以上を先に確認しているので安全。0xFF と上位 3 ビットが 1 のバイトが MP3 のフレーム同期。
    (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
  );
}

function isWav(bytes: Buffer): boolean {
  return hasAscii(bytes, 0, 'RIFF') && hasAscii(bytes, 8, 'WAVE');
}

function isOgg(bytes: Buffer): boolean {
  return hasAscii(bytes, 0, 'OggS');
}

/** Whether a resolved path is one of the allowed roots or below one. （解決済みのパスが許可ルートそのものか、その配下にあるか） */
// 【補足】root + sep（区切り文字）で前方一致させるので、'/work' に対して '/workspace2/x' のような
// 兄弟ディレクトリは一致しない。
function insideRoots(path: string, roots: string[]): boolean {
  return roots.some(
    (root) =>
      path === root || path.startsWith(root.endsWith(sep) ? root : root + sep),
  );
}

/**
 * The path a descriptor actually points at, when the platform exposes one.
 * `/proc/self/fd` is the Linux answer; elsewhere there is nothing to ask, so
 * `'unavailable'` tells the caller to fall back to resolving the requested path
 * again after the open.
 *
 * `readlinkSync` rather than `realpathSync` on purpose: `realpathSync` throws
 * `ENOENT` once the opened name is unlinked (the kernel appends ` (deleted)` to
 * the link target), which would turn the containment re-check into no check at
 * the exact moment it matters. The recorded path is compared as the kernel
 * reports it: `insideRoots` already accepts a descendant by prefix, so the
 * suffix is harmless for a file under a root — while trimming it would collapse
 * a sibling literally named `<root> (deleted)` onto the root and accept an
 * outside file through the equality arm.
 *
 * Where procfs exists but the link cannot be read, the descriptor cannot be
 * identified at all; that is a refusal, not a fallback to the weaker guard.
 *
 * 日本語
 * プラットフォームが提供していれば、ディスクリプタが実際に指しているパスを返す。
 * Linux では `/proc/self/fd` がその答えになる。それ以外の環境では問い合わせる手段が無いので、
 * `'unavailable'` を返して、オープン後に要求パスを再解決するフォールバックを呼び出し側に指示する。
 *
 * `realpathSync` ではなく意図的に `readlinkSync` を使う: オープンした名前が unlink（削除）されると
 * `realpathSync` は `ENOENT` を投げる（カーネルはリンク先に ` (deleted)` を付け加える）ため、
 * まさに重要な瞬間に包含チェックが「チェック無し」になってしまう。記録されたパスはカーネルが報告した
 * とおりに比較する: `insideRoots` は既に前方一致で子孫を受け入れるので、ルート配下のファイルなら
 * この接尾辞は無害である — 逆に接尾辞を削ると、文字どおり `<root> (deleted)` という名前の兄弟が
 * ルートと同じになり、等値比較の分岐で外部のファイルを受け入れてしまう。
 *
 * procfs は存在するがリンクを読めない場合、ディスクリプタはまったく特定できない。その場合は
 * 弱いガードへのフォールバックではなく拒否とする。
 * 【補足】戻り値型 `string | 'unavailable'` は文字列と特定の文字列リテラルのユニオン（実質 string）だが、
 * 特別な値があることを型で明示している。
 */
function descriptorPath(fd: number): string | 'unavailable' {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    if (!existsSync('/proc/self/fd')) return 'unavailable';
    throw new QQOutboundFileError(
      'the file could not be identified after opening.',
    );
  }
}

/**
 * Open a file read-only without following a symlink in the final component.
 *
 * `O_NOFOLLOW` carries that guarantee for the final component on POSIX, but it
 * cannot see a directory component swapped for a symlink, so the flag is only
 * trusted where the descriptor path is checked after the open (`/proc/self/fd`
 * on Linux). Elsewhere — macOS, which has the flag but no procfs, and Windows,
 * which has neither flag — the open is compensated by the identity proof
 * `packages/core/src/utils/no-follow-open.ts` applies: refuse a symlink up
 * front, then prove the opened handle still refers to the file that was checked
 * (inode 0 means it never can be proven, so it is refused). The flag is still
 * set where it exists, so a final-component swap is refused at the open itself
 * too. The core helper is not a dependency of the channel packages, so this
 * keeps the same posture locally.
 *
 * The proof is best-effort against a same-user racer: a swap that lands before
 * the `lstat` makes both sides agree, and Node exposes no `openat`-style
 * descriptor-relative walk to close that window completely.
 *
 * 日本語
 * 最後の要素のシンボリックリンクを辿らずに、ファイルを読み取り専用でオープンする。
 *
 * POSIX では `O_NOFOLLOW` が最後の要素についてその保証を与えるが、シンボリックリンクにすり替えられた
 * ディレクトリ要素は検出できない。そのためこのフラグは、オープン後にディスクリプタのパスを確認する
 * 環境（Linux の `/proc/self/fd`）でのみ信頼する。それ以外 — フラグはあるが procfs が無い macOS、
 * どちらも無い Windows — では、`packages/core/src/utils/no-follow-open.ts` と同じ同一性の証明で
 * オープンを補う: まずシンボリックリンクを拒否し、次にオープンしたハンドルが確認済みのファイルを
 * 今も指していることを証明する（inode 0 では決して証明できないので拒否する）。フラグが存在する環境では
 * フラグも設定するので、最後の要素のすり替えはオープン自体でも拒否される。core のヘルパーは
 * チャネルパッケージの依存関係ではないため、ここで同じ方針をローカルに実装している。
 *
 * この証明は同一ユーザーによる競合に対してはベストエフォートである: `lstat` より前に起きたすり替えは
 * 両側の結果を一致させてしまい、Node にはその隙間を完全に塞ぐ `openat` 風のディスクリプタ相対の探索が無い。
 */
function openReadOnlyNoFollow(filePath: string): number {
  const noFollow = constants.O_NOFOLLOW;
  // The fast path is only sound when the descriptor path is checked after the
  // open: `O_NOFOLLOW` guards the final component alone, so without that check
  // a swapped directory component would go unseen.
  //
  // 日本語
  // 高速経路が健全なのは、オープン後にディスクリプタのパスを確認する場合だけである:
  // `O_NOFOLLOW` は最後の要素しか守らないので、その確認が無いと、すり替えられたディレクトリ要素を見逃す。
  // 【補足】O_NONBLOCK は FIFO（名前付きパイプ）などをオープンしたときにブロックしないため【推測】。
  // そうした非通常ファイルは後続の isFile() チェックで拒否される。
  const procfsAvailable = existsSync('/proc/self/fd');
  if (typeof noFollow === 'number' && procfsAvailable) {
    return openSync(
      filePath,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | noFollow,
    );
  }

  // 【補足】ここからは低速経路（macOS / Windows）。存在するフラグだけを reduce でビット OR して結合し、
  // lstat（リンク自体の情報）で dev/ino を記録 → open → fstat（開いた実体の情報）で dev/ino が
  // 一致するか確認する。bigint: true は inode 番号を 64 ビット整数（BigInt。リテラルは 0n）で
  // 正確に扱うため（number では大きな inode が丸められる恐れがある）。
  const flags = [
    constants.O_RDONLY,
    typeof noFollow === 'number' ? noFollow : undefined,
    typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : undefined,
  ].reduce<number>((all, flag) => (flag === undefined ? all : all | flag), 0);
  const before = lstatSync(filePath, { bigint: true });
  if (before.isSymbolicLink()) {
    throw new QQOutboundFileError(
      'the file was replaced by a symlink before it was opened.',
    );
  }
  if (before.ino === 0n) {
    throw new QQOutboundFileError(
      'the file identity cannot be verified on this filesystem.',
    );
  }
  const fd = openSync(filePath, flags);
  try {
    const after = fstatSync(fd, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino) {
      throw new QQOutboundFileError(
        'the file changed between the check and the open; try again.',
      );
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return fd;
}

/**
 * Characters that must not survive into a display name: format characters
 * (`Cf`, which includes the bidi controls and the zero-width/soft-hyphen/tag
 * set) make two byte-distinct names render identically or not at all, C0/C1
 * controls and the line/paragraph separators are unprintable, a lone surrogate
 * cannot be encoded, and the listed blank-rendering code points are invisible
 * while belonging to other categories. Enumerated ranges miss code points
 * (U+061C was one), so this names the properties instead. `Default_Ignorable`
 * is deliberately not used: it includes VS16, which changes emoji rendering.
 *
 * 日本語
 * 表示名に残してはいけない文字: 書式文字（`Cf`。双方向制御文字や、ゼロ幅・ソフトハイフン・タグ文字を含む）は
 * バイト列の異なる 2 つの名前を同一に見せたり、まったく表示されなくしたりする。C0/C1 制御文字と
 * 行／段落区切り文字は表示できず、単独のサロゲートはエンコードできない。列挙した空白表示のコードポイントは
 * 別カテゴリーに属しながら不可視である。範囲の列挙ではコードポイントを取りこぼす（U+061C がその例だった）ので、
 * ここでは Unicode のプロパティ名で指定している。`Default_Ignorable` は意図的に使っていない:
 * 絵文字の表示を変える VS16（異体字セレクタ）を含むためである。
 * 【補足】正規表現の `u` フラグで `\p{...}`（Unicode プロパティエスケープ）が使えるようになる。
 */
const UNSAFE_FILE_NAME_CHAR =
  /[\p{Cf}\p{Cc}\p{Zl}\p{Zp}\p{Cs}\u115F\u1160\u3164\uFFA0\u2800]/u;

/** The platform file name is model-supplied, so drop separators and controls. （プラットフォームに渡すファイル名はモデルが与えるものなので、パス区切りと制御文字を取り除く） */
// 【補足】`for (const char of name)` は文字列をコードポイント単位で反復する（サロゲートペアを 1 文字として扱う）。
function safeFileName(name: string): string {
  let cleaned = '';
  for (const char of name) {
    if (char === '/' || char === '\\') continue;
    if (UNSAFE_FILE_NAME_CHAR.test(char)) continue;
    cleaned += char;
  }
  // Slice by code point: a UTF-16 slice can cut a surrogate pair in half.
  // 日本語: コードポイント単位で切り詰める。UTF-16 単位で切るとサロゲートペアが半分に切れる恐れがある。
  return [...cleaned.trim()].slice(0, MAX_FILE_NAME_CHARS).join('');
}
