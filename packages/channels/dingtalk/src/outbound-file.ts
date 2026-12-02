// 【補足】このファイルの役割: エージェントの返信に含まれるファイル送信マーカー `[FILE: /絶対パス]` を
// 本文から取り除き（＝パスをユーザーに見せない）、指定ファイルを検証して DingTalk にアップロードする。
// - OutboundFileProjector: ストリーミングで届くテキストを 1 文字ずつ見て、マーカー行を本文から除外しつつ
//   パスを収集する。DingtalkAdapter.ts がストリーミング中のセッションごとに 1 個保持する。
// - projectFileText: 完成済みテキスト 1 本に対して同じ処理を一括で行う（DingtalkAdapter.ts の送信前処理）。
// - readValidatedFile / uploadDingTalkFile: ファイルの安全な読み込みとアップロード（DingtalkAdapter.ts から）。
// マーカーの書き方は DingtalkAdapter.ts の FILE_INSTRUCTIONS でエージェントに指示している。
// 画像用の outbound-image.ts と似ているが、マーカーは「行頭から始まり行全体を占める」ものだけ有効とする点が違う。
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, relative, sep } from 'node:path';
import { DingTalkMediaUploadError } from './outbound-image.js';

const FILE_OPENING = '[FILE:';
const MEDIA_UPLOAD_API = 'https://oapi.dingtalk.com/media/upload';
const MEDIA_UPLOAD_TIMEOUT_MS = 30_000;
const MAX_FILE_PATH_CHARS = 4096;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
// 【補足】認証エラーを表す errcode（outbound-image.ts と同じ値）。
const AUTH_ERROR_CODES = new Set([40014, 42001]);
// 【補足】1 回の返信で送れるファイル数の上限。超過分は excessMarkers として数え、送らない。
// FILE_UNAVAILABLE_NOTICE は送信できなかったときに本文へ付ける注意書き（DingtalkAdapter.ts が使用）。
export const MAX_FILES_PER_RESPONSE = 5;
export const FILE_UNAVAILABLE_NOTICE = '[File delivery unavailable]';

// 【補足】マーカー除去の結果。text はマーカーを除いた本文、paths は有効なファイルパス、
// invalidMarkers は形式不正（行頭でない・パスが長すぎる等）、excessMarkers は上限超過、
// markerCount は検出した `[FILE:` の総数。
export interface FileProjection {
  text: string;
  paths: string[];
  invalidMarkers: number;
  excessMarkers: number;
  markerCount: number;
}

export interface ValidatedFile {
  data: Buffer<ArrayBuffer>;
  fileName: string;
  fileType: string;
}

// 【補足】ストリーミング用の逐次マーカー除去器（状態機械）。
// - candidate: '[FILE:' の先頭部分と一致している可能性がある保留中の文字列（まだ出力しない）。
// - reserved: '[FILE:' が確定した後、行末までの文字を溜めるバッファ（本文には出さない）。
// - atLineStart / reservedAtLineStart: マーカーが行頭から始まったかを記録する。
// append() は「安全に表示してよい部分」だけを返すので、チャンクの境界でマーカーが分断されても
// パスが一瞬ユーザーに見えることがない。
export class OutboundFileProjector {
  private candidate = '';
  private reserved = '';
  private reservedAtLineStart = false;
  private reservedTooLong = false;
  private atLineStart = true;
  private readonly paths: string[] = [];
  private invalidMarkers = 0;
  private excessMarkers = 0;
  private markerCount = 0;

  // 【補足】1 チャンク分の処理。`for (const char of chunk)` はコードポイント単位で回る
  // （サロゲートペアを 2 つに割らない）。
  // 1. マーカー確定後（reserved あり）は改行まで溜め、改行で行を評価して改行だけを出力する。
  //    長すぎる行は溜めるのをやめ、reservedTooLong で不正扱いにする（メモリ保護）。
  // 2. 通常時は candidate に足し、'[FILE:' の接頭辞でなくなった先頭文字から順に安全として出力する。
  // 3. candidate が '[FILE:' と完全一致したらマーカー開始とみなし reserved に移す。
  append(chunk: string): string {
    let safe = '';
    for (const char of chunk) {
      if (this.reserved) {
        if (char === '\n') {
          this.finishReservedLine();
          safe += '\n';
          this.atLineStart = true;
        } else if (this.reserved.length <= MAX_FILE_PATH_CHARS + 9) {
          this.reserved += char;
        } else {
          this.reservedTooLong = true;
        }
        continue;
      }
      if (char === '\n') {
        safe += `${this.candidate}\n`;
        this.candidate = '';
        this.atLineStart = true;
        continue;
      }
      this.candidate += char;
      while (this.candidate && !FILE_OPENING.startsWith(this.candidate)) {
        safe += this.candidate[0];
        this.candidate = this.candidate.slice(1);
        this.atLineStart = false;
      }
      if (this.candidate === FILE_OPENING) {
        this.reserved = this.candidate;
        this.reservedAtLineStart = this.atLineStart;
        this.candidate = '';
        this.markerCount++;
      }
    }
    return safe;
  }

  // 【補足】ストリーム終了時に呼ぶ。保留中の candidate を吐き出すか、改行で終わらなかった
  // マーカー行を評価する（マーカー行自体は出力しない）。
  complete(): string {
    if (!this.reserved) {
      const safe = this.candidate;
      this.candidate = '';
      return safe;
    }
    this.finishReservedLine();
    return '';
  }

  result(text: string): FileProjection {
    return {
      text,
      paths: [...this.paths],
      invalidMarkers: this.invalidMarkers,
      excessMarkers: this.excessMarkers,
      markerCount: this.markerCount,
    };
  }

  // 【補足】溜めたマーカー行を評価する。有効条件: 行全体が `[FILE: パス]`（末尾の \r は許容）、
  // 行頭から始まった、長さ上限内、パスの前後に余分な空白が無い。上限数までは paths に追加し、
  // それ以外はカウンタだけ増やす。どちらにせよ本文には残さない（パスの漏えい防止）。
  private finishReservedLine(): void {
    const match = /^\[FILE: ([^\]\r\n]+)\]\r?$/u.exec(this.reserved);
    const path = match?.[1];
    if (
      !this.reservedTooLong &&
      this.reservedAtLineStart &&
      path &&
      path.length <= MAX_FILE_PATH_CHARS &&
      path === path.trim()
    ) {
      if (this.paths.length < MAX_FILES_PER_RESPONSE) {
        this.paths.push(path);
      } else {
        this.excessMarkers++;
      }
    } else {
      this.invalidMarkers++;
    }
    this.reserved = '';
    this.reservedAtLineStart = false;
    this.reservedTooLong = false;
  }
}

/**
 * Redacts [FILE: ...] markers from one complete outbound text and returns
 * accepted paths separately. Detection deliberately scans the RAW text,
 * unlike the image path's maskCode scan, so a FILE-shaped example inside a
 * code fence is over-redacted rather than risking a leaked path.
 *
 * 日本語
 * 1 本の完成した送信テキストから [FILE: ...] マーカーを伏せ、受理したパスを別に返す。
 * 画像側の maskCode によるスキャンとは異なり、検出は意図的に「生の」テキストに対して行う。
 * そのためコードフェンス内のファイルマーカー風の例も過剰に伏せられるが、パスが漏れる危険よりはよい。
 */
export function projectFileText(text: string): FileProjection {
  const projector = new OutboundFileProjector();
  const safe = projector.append(text) + projector.complete();
  return projector.result(safe);
}

// 【補足】送信時のファイル名を安全化する。制御文字（\p{Cc}）・書式文字（\p{Cf}、双方向制御文字など）・
// 角括弧を '_' に置換し、200 文字に切り詰める。空なら 'file'。
export function safeFileName(filePath: string): string {
  return (
    basename(filePath)
      .replace(/[\p{Cc}\p{Cf}[\]]+/gu, '_')
      .slice(0, 200) || 'file'
  );
}

// 【補足】filePath が directory 配下か。'..' や '../' で始まる相対パス、別ドライブ等の絶対パスは外側。
// 画像版と違い `..foo` のような名前のファイルを誤って外側扱いしないよう `..${sep}` で判定している。
function isInside(filePath: string, directory: string): boolean {
  const child = relative(directory, filePath);
  return (
    child === '' ||
    (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`))
  );
}

// 【補足】ファイルを安全に読み込む。
// 1. 絶対パスであること。realpathSync でシンボリックリンクを解決した実体が、ワークスペース・OS の一時
//    ディレクトリ・（Windows 以外では）/tmp のいずれかの配下にあること。
// 2. O_NOFOLLOW（リンクを辿らない）と O_NONBLOCK（FIFO 等で読み込みが止まらない）で開き、
//    開いたディスクリプタで再度「通常ファイル・空でない・20 MB 以下」を確認する。
// 3. サイズ +1 バイトのバッファに読み、読めた量が stat のサイズと違えば「読み込み中に変更された」とみなす。
// 【補足】Windows では constants.O_NOFOLLOW が未定義のため `?? 0` で無視している。
export function readValidatedFile(
  filePath: string,
  workspaceDir: string,
): ValidatedFile {
  if (!isAbsolute(filePath)) throw new Error('File path must be absolute');

  let realPath: string;
  try {
    realPath = realpathSync(filePath);
  } catch {
    throw new Error('File not found');
  }
  const roots = [
    workspaceDir,
    tmpdir(),
    ...(process.platform === 'win32' ? [] : ['/tmp']),
  ].map((root) => realpathSync(root));
  if (!roots.some((root) => isInside(realPath, root))) {
    throw new Error('File path outside allowed directories');
  }
  if (!statSync(realPath).isFile()) throw new Error('Not a regular file');

  const descriptor = openSync(
    realPath,
    constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) throw new Error('Not a regular file');
    if (stats.size === 0) throw new Error('File is empty');
    if (stats.size > MAX_FILE_BYTES) throw new Error('File is too large');

    const data = Buffer.allocUnsafe(stats.size + 1);
    let bytesRead = 0;
    while (bytesRead < data.length) {
      const count = readSync(
        descriptor,
        data,
        bytesRead,
        data.length - bytesRead,
        bytesRead,
      );
      if (count === 0) break;
      bytesRead += count;
    }
    if (bytesRead !== stats.size) throw new Error('File changed while read');

    const fileName = safeFileName(realPath);
    return {
      data: data.subarray(0, bytesRead),
      fileName,
      fileType: extname(fileName).slice(1).toLowerCase() || 'file',
    };
  } finally {
    closeSync(descriptor);
  }
}

// 【補足】エラーメッセージからアクセストークンを伏せ、改行を除き 200 文字に制限する（outbound-image.ts と同じ）。
function sanitizeApiMessage(message: unknown, accessToken: string): string {
  const value = String(message ?? '');
  return (accessToken ? value.replaceAll(accessToken, '[redacted]') : value)
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 200);
}

// 【補足】ファイルを旧メディアアップロード API に type=file で送り、media_id を返す。
// エラー処理は outbound-image.ts の uploadDingTalkImage と同じ（authFailure で認証エラーを区別）。
export async function uploadDingTalkFile(
  file: ValidatedFile,
  accessToken: string,
): Promise<string> {
  const form = new FormData();
  form.append(
    'media',
    new Blob([file.data], { type: 'application/octet-stream' }),
    file.fileName,
  );

  let response: Response;
  try {
    const url = new URL(MEDIA_UPLOAD_API);
    url.searchParams.set('access_token', accessToken);
    url.searchParams.set('type', 'file');
    response = await fetch(url, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(MEDIA_UPLOAD_TIMEOUT_MS),
    });
  } catch {
    throw new DingTalkMediaUploadError(
      'DingTalk file upload failed: network request failed',
      false,
    );
  }

  let payload: Record<string, unknown>;
  try {
    const parsed = (await response.json()) as unknown;
    payload =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
  } catch {
    throw new DingTalkMediaUploadError(
      `DingTalk file upload failed: HTTP ${response.status} invalid JSON response`,
      response.status === 401,
    );
  }

  const errcode =
    typeof payload['errcode'] === 'number' ? payload['errcode'] : undefined;
  if (!response.ok || (errcode !== undefined && errcode !== 0)) {
    const detail = sanitizeApiMessage(payload['errmsg'], accessToken);
    throw new DingTalkMediaUploadError(
      `DingTalk file upload failed: HTTP ${response.status}${
        errcode === undefined ? '' : ` errcode=${errcode}`
      }${detail ? ` ${detail}` : ''}`,
      response.status === 401 ||
        (errcode !== undefined && AUTH_ERROR_CODES.has(errcode)),
    );
  }

  const mediaId =
    typeof payload['media_id'] === 'string'
      ? payload['media_id']
      : typeof payload['mediaId'] === 'string'
        ? payload['mediaId']
        : undefined;
  if (!mediaId) {
    throw new DingTalkMediaUploadError(
      'DingTalk file upload failed: response did not include a MediaID',
      false,
    );
  }
  return mediaId;
}
