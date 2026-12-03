// 【補足】このファイルの役割: 入力欄への画像・ファイルの取り込み（貼り付け / ドラッグ＆ドロップ /
// ファイル選択）を処理する。
// 主な流れ（呼び出し元: hooks/useComposerCore.ts）:
// 1. extractFileTransfer / extractFiles で、DataTransfer（クリップボードやドロップのデータ）から
//    File を取り出し、画像候補とその他ファイル候補に分類する。
// 2. readImageTransfer で画像を Base64 に読み込む（同時実行数を制限、サイズ超過は拒否）。
// 3. readFileTransfer でその他のファイルを添付として受け付ける（ファイル名を安全な形にサニタイズ）。
// 拒否されたものは理由（unavailable / too-large / read-failed）付きで返し、UI でエラー表示する。
import type { PromptFile, PromptImage } from '../adapters/promptTypes';

// 【補足】拒否理由: unavailable = ファイルを取得できない、too-large = サイズ上限超過、read-failed = 読み込み失敗。
export type ImageIngestionRejectionReason =
  | 'unavailable'
  | 'too-large'
  | 'read-failed';

export interface ImageIngestionRejection {
  name?: string;
  reason: ImageIngestionRejectionReason;
}

export interface ImageFileCandidate {
  file: File;
  mediaType: string;
}

export interface AttachmentFileCandidate {
  file: File;
  mediaType: string;
}

// 【補足】DataTransfer から取り出した結果。claimed は「ファイル系のデータを含んでいたか」で、
// true なら呼び出し側はブラウザ既定の貼り付け/ドロップ動作を止め、自前で処理する。
export interface ExtractedFileTransfer {
  claimed: boolean;
  imageCandidates: ImageFileCandidate[];
  fileCandidates: AttachmentFileCandidate[];
  rejected: ImageIngestionRejection[];
}

export interface ImageIngestionBatchResult {
  accepted: PromptImage[];
  rejected: ImageIngestionRejection[];
}

export interface FileIngestionBatchResult {
  accepted: PromptFile[];
  rejected: ImageIngestionRejection[];
}

// 【補足】画像読み込みのライフサイクルへのフック。onReaderCreated / onReaderSettled で呼び出し側が
// 実行中の FileReader を把握し（入力欄が閉じられたら abort するため）、isCancelled が true になったら
// 残りの読み込みを開始しない。maxBytes でサイズ上限を上書きできる。
interface ReaderLifecycle {
  onReaderCreated?: (reader: FileReader) => void;
  onReaderSettled?: (reader: FileReader) => void;
  isCancelled?: () => boolean;
  maxBytes?: number;
}

// 【補足】画像・ファイルとも 1 件 8 MiB まで。画像の同時読み込みは最大 4 件（大量の画像を一度に
// 貼り付けたときにメモリと CPU を食いつぶさないため）。
export const MAX_IMAGE_ATTACHMENT_DATA_BYTES = 8 * 1024 * 1024;
export const MAX_FILE_ATTACHMENT_DATA_BYTES = 8 * 1024 * 1024;
const MAX_CONCURRENT_IMAGE_READERS = 4;

const IMAGE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  bmp: 'image/bmp',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

const SUPPORTED_IMAGE_MIME_TYPES = new Set(
  Object.values(IMAGE_MIME_BY_EXTENSION),
);

// 【補足】サポートする画像形式の MIME タイプに正規化する。対応外なら undefined（画像として扱わない）。
// - "image/jpg" や "image/x-bmp" などの非標準表記を標準表記に直す。
// - MIME が空、または "application/octet-stream"（種類不明）のときだけ、拡張子から推定する。
//   別の具体的な MIME（例: "image/tiff"）が付いていれば、拡張子に関係なく対応外とする。
export function normalizeImageMediaType(
  mediaType: string,
  fileName = '',
): string | undefined {
  const normalized = mediaType.trim().toLowerCase();
  if (normalized === 'image/jpg') return 'image/jpeg';
  if (normalized === 'image/x-bmp' || normalized === 'image/x-ms-bmp') {
    return 'image/bmp';
  }
  if (SUPPORTED_IMAGE_MIME_TYPES.has(normalized)) return normalized;
  if (normalized && normalized !== 'application/octet-stream') {
    return undefined;
  }
  const extension = fileName.split('.').pop()?.toLowerCase();
  return extension ? IMAGE_MIME_BY_EXTENSION[extension] : undefined;
}

// 【補足】以下の 3 つは「テキストファイルとして扱う」判定用の一覧（MIME タイプ、拡張子、拡張子なしの
// よく知られたファイル名）。テキストと判定されたファイルは text/* の MIME で送られ、モデルが中身を読める。
const TEXT_MIME_TYPES: ReadonlySet<string> = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/x-sh',
  'application/sql',
]);

const TEXT_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  'log',
  'txt',
  'text',
  'md',
  'markdown',
  'json',
  'jsonl',
  'ndjson',
  'csv',
  'tsv',
  'xml',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'config',
  'env',
  'properties',
  'sh',
  'bash',
  'zsh',
  'py',
  'js',
  'mjs',
  'cjs',
  'jsx',
  'ts',
  'mts',
  'cts',
  'tsx',
  'java',
  'go',
  'rs',
  'c',
  'h',
  'cpp',
  'cc',
  'cxx',
  'hpp',
  'cs',
  'rb',
  'php',
  'swift',
  'kt',
  'scala',
  'sql',
  'html',
  'htm',
  'svg',
  'css',
  'scss',
  'less',
  'vue',
  'svelte',
  'diff',
  'patch',
]);

const TEXT_FILENAMES: ReadonlySet<string> = new Set([
  'dockerfile',
  'makefile',
  'license',
  'readme',
  'gemfile',
  'procfile',
  'vagrantfile',
]);

export function normalizeTextMediaType(
  mediaType: string,
  fileName = '',
): string | undefined {
  const normalized = mediaType.trim().toLowerCase();
  if (normalized.startsWith('text/')) return normalized;
  if (TEXT_MIME_TYPES.has(normalized)) return normalized;
  // Extension and well-known-name fallbacks run even when the OS reports a
  // conflicting MIME (`.ts`/`video/mp2t`, `.csv`/`vnd.ms-excel`).
  // 拡張子とよく知られたファイル名によるフォールバックは、OS が食い違う MIME を報告した場合でも実行する
  // （`.ts` が `video/mp2t`（動画の MPEG-TS）、`.csv` が `vnd.ms-excel` と報告される例がある）。
  const extension = fileName.split('.').pop()?.toLowerCase();
  if (extension && TEXT_FILE_EXTENSIONS.has(extension)) return 'text/plain';
  if (TEXT_FILENAMES.has(fileName.trim().toLowerCase())) return 'text/plain';
  return undefined;
}

// 【補足】以下はファイル名のサニタイズ用。CONTROL_CHAR_RE は制御文字・孤立サロゲート・ゼロ幅文字・
// 双方向制御文字（bidi: 文字の表示順を入れ替えて "exe.txt" を偽装する攻撃に使われる）を除去する。
// INVALID_ATTACHMENT_NAME_RE は Windows でファイル名に使えない文字、WINDOWS_RESERVED_NAME_RE は
// Windows の予約デバイス名（CON, NUL など）。名前の上限は UTF-8 で 255 バイト。
/* eslint-disable no-control-regex -- intentionally strips C0/DEL controls and invisible bidi/zero-width format chars from dropped file names */
const CONTROL_CHAR_RE =
  /[\u0000-\u001f\u007f\ud800-\udfff\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu;
/* eslint-enable no-control-regex */
const INVALID_ATTACHMENT_NAME_RE = /[<>:"|?*]/g;
const WINDOWS_RESERVED_NAME_RE =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const MAX_ATTACHMENT_NAME_BYTES = 255;

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

// 【補足】UTF-8 のバイト数が maxBytes 以下になるよう、文字の途中で切らずに切り詰める
// （for...of は文字列をコードポイント単位で回すので、絵文字が分断されない）。
function truncateUtf8(value: string, maxBytes: number): string {
  let bytes = 0;
  let result = '';
  for (const character of value) {
    const characterBytes = utf8Length(character);
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

// 【補足】添付ファイル名を安全な形にする。手順:
// 1. パス部分（最後の / や \ まで）を除去（"../../etc/passwd" のようなパス指定を防ぐ）。
// 2. 前後の空白を除き、危険な制御文字を削除、使えない記号を "_" に置換、末尾のドットと空白を除去。
// 3. Windows の予約名なら先頭に "_" を付ける。
// 4. 255 バイトに切り詰め、空になったら "attachment"。
export function sanitizeAttachmentName(name: string): string {
  let cleaned = name
    .replace(/^.*[\\/]/, '')
    .trim()
    .replace(CONTROL_CHAR_RE, '')
    .replace(INVALID_ATTACHMENT_NAME_RE, '_')
    .replace(/[. ]+$/u, '');
  if (WINDOWS_RESERVED_NAME_RE.test(cleaned)) cleaned = `_${cleaned}`;
  cleaned = truncateUtf8(cleaned, MAX_ATTACHMENT_NAME_BYTES).replace(
    /[. ]+$/u,
    '',
  );
  return cleaned || 'attachment';
}

// 【補足】すでに使われている名前と重なったら "name (1).txt"、"name (2).txt" … と番号を付ける。
// 番号を付けても 255 バイトを超えないよう、拡張子と幹の部分をそれぞれ切り詰める。
export function dedupeAttachmentName(
  name: string,
  taken: ReadonlySet<string>,
): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  for (let i = 1; ; i += 1) {
    const suffix = ` (${i})`;
    const extensionBudget = MAX_ATTACHMENT_NAME_BYTES - utf8Length(suffix) - 1;
    const safeExtension = truncateUtf8(extension, extensionBudget).replace(
      /[. ]+$/u,
      '',
    );
    const stemBudget =
      MAX_ATTACHMENT_NAME_BYTES -
      utf8Length(suffix) -
      utf8Length(safeExtension);
    const candidate = `${truncateUtf8(stem, stemBudget)}${suffix}${safeExtension}`;
    if (!taken.has(candidate)) return candidate;
  }
}

// 【補足】DataTransfer がファイルを含むか。ブラウザによって files / types / items のどこに
// 現れるかが異なるため、3 通りで確認する。
export function hasFileTransferPayload(dataTransfer: DataTransfer): boolean {
  if (dataTransfer.files.length > 0) return true;
  if (Array.from(dataTransfer.types).some((type) => type === 'Files')) {
    return true;
  }
  return Array.from(dataTransfer.items).some((item) => item.kind === 'file');
}

// 【補足】ファイルを画像候補かその他ファイル候補に振り分ける。その他ファイルの MIME は、
// テキストと判定できれば text 系、できなければ申告どおり、それもなければ application/octet-stream。
function classifyFile(
  file: File,
  typeHint: string,
  result: ExtractedFileTransfer,
) {
  const imageMediaType = normalizeImageMediaType(typeHint, file.name);
  if (imageMediaType) {
    result.imageCandidates.push({ file, mediaType: imageMediaType });
    return;
  }
  result.fileCandidates.push({
    file,
    mediaType:
      normalizeTextMediaType(typeHint, file.name) ||
      typeHint ||
      'application/octet-stream',
  });
}

export function extractFiles(files: readonly File[]): ExtractedFileTransfer {
  const result: ExtractedFileTransfer = {
    claimed: files.length > 0,
    imageCandidates: [],
    fileCandidates: [],
    rejected: [],
  };
  for (const file of files) classifyFile(file, file.type, result);
  return result;
}

// 【補足】貼り付け/ドロップの DataTransfer からファイルを取り出す。files が空のブラウザでは items から
// getAsFile() で取り出す。貼り付けで「ファイルがあるはずなのに何も取り出せなかった」場合は、
// 黙って何もしないのではなく unavailable として拒否を報告する。
export function extractFileTransfer(
  dataTransfer: DataTransfer,
  source: 'paste' | 'drop',
): ExtractedFileTransfer {
  const result: ExtractedFileTransfer = {
    claimed: false,
    imageCandidates: [],
    fileCandidates: [],
    rejected: [],
  };

  if (dataTransfer.files.length > 0) {
    for (const file of Array.from(dataTransfer.files)) {
      classifyFile(file, file.type, result);
    }
  } else {
    for (const item of Array.from(dataTransfer.items)) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (!file) {
        result.rejected.push({ reason: 'unavailable' });
        continue;
      }
      classifyFile(file, file.type || item.type, result);
    }
  }

  const claimed = hasFileTransferPayload(dataTransfer);
  if (
    source === 'paste' &&
    claimed &&
    result.imageCandidates.length === 0 &&
    result.fileCandidates.length === 0 &&
    result.rejected.length === 0
  ) {
    result.rejected.push({ reason: 'unavailable' });
  }
  return { ...result, claimed };
}

// 【補足】FileReader（コールバック型の API）で画像を Data URL として読み、"data:image/png;base64,"
// の後ろの Base64 部分だけを取り出して Promise で返す。
// settled フラグで、onload / onerror / onabort のどれが来ても 1 回だけ決着させ、
// 後片付け（ハンドラー解除、onReaderSettled 通知）を行う。
function readImage(
  candidate: ImageFileCandidate,
  lifecycle: ReaderLifecycle,
): Promise<PromptImage> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    let settled = false;
    lifecycle.onReaderCreated?.(reader);

    const settle = (result?: PromptImage) => {
      if (settled) return;
      settled = true;
      lifecycle.onReaderSettled?.(reader);
      reader.onload = null;
      reader.onerror = null;
      reader.onabort = null;
      if (result) {
        resolve(result);
      } else {
        reject(new Error('Failed to read image file'));
      }
    };

    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      const commaIndex = dataUrl.indexOf(',');
      const data = commaIndex >= 0 ? dataUrl.slice(commaIndex + 1) : '';
      settle(
        data
          ? {
              data,
              media_type: candidate.mediaType,
            }
          : undefined,
      );
    };
    reader.onerror = () => settle();
    reader.onabort = () => settle();

    try {
      reader.readAsDataURL(candidate.file);
    } catch {
      settle();
    }
  });
}

// 【補足】画像候補をまとめて読み込む。手順:
// 1. サイズ上限を超えるものは too-large として除外。
// 2. 最大 4 つの「ワーカー」（readNext）を並行に起動し、各ワーカーが共有カウンタ nextIndex から
//    次の候補を取って順に読む（簡易的な並行数制限。JS はシングルスレッドなので nextIndex++ は競合しない）。
// 3. 結果は元の順序で settled 配列に格納し、成功は accepted、失敗は read-failed として返す。
// isCancelled が true になったら新しい読み込みを始めない。
export async function readImageTransfer(
  imageCandidates: readonly ImageFileCandidate[],
  lifecycle: ReaderLifecycle = {},
): Promise<ImageIngestionBatchResult> {
  const candidates: ImageFileCandidate[] = [];
  const rejected: ImageIngestionRejection[] = [];
  const maxBytes = lifecycle.maxBytes ?? MAX_IMAGE_ATTACHMENT_DATA_BYTES;
  for (const candidate of imageCandidates) {
    if (candidate.file.size > maxBytes) {
      rejected.push({ name: candidate.file.name, reason: 'too-large' });
      continue;
    }
    candidates.push(candidate);
  }

  const settled: Array<PromiseSettledResult<PromptImage>> = new Array(
    candidates.length,
  );
  let nextIndex = 0;
  const readNext = async () => {
    while (nextIndex < candidates.length) {
      if (lifecycle.isCancelled?.()) break;
      const index = nextIndex++;
      try {
        settled[index] = {
          status: 'fulfilled',
          value: await readImage(candidates[index]!, lifecycle),
        };
      } catch (reason) {
        settled[index] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(MAX_CONCURRENT_IMAGE_READERS, candidates.length) },
      readNext,
    ),
  );
  const accepted: PromptImage[] = [];
  settled.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      accepted.push(result.value);
    } else {
      rejected.push({
        name: candidates[index]?.file.name,
        reason: 'read-failed',
      });
    }
  });
  return { accepted, rejected };
}

// 【補足】画像以外のファイルを添付として受け付ける（中身はここでは読まず File のまま渡す）。
// 拡張子は画像なのに申告された MIME が画像でない（または別の画像形式の）場合は、名前の末尾に ".file" を
// 付ける（shieldedName）。【推測】後段で拡張子から画像と誤認され、画像として解釈・送信されるのを防ぐため。
// 戻り値は同期的に決まるが、readImageTransfer と呼び出し方を揃えるため Promise で返している。
export function readFileTransfer(
  fileCandidates: readonly AttachmentFileCandidate[],
  options: { maxBytes?: number } = {},
): Promise<FileIngestionBatchResult> {
  const accepted: PromptFile[] = [];
  const rejected: ImageIngestionRejection[] = [];
  const maxBytes = options.maxBytes ?? MAX_FILE_ATTACHMENT_DATA_BYTES;
  for (const candidate of fileCandidates) {
    if (candidate.file.size > maxBytes) {
      rejected.push({ name: candidate.file.name, reason: 'too-large' });
      continue;
    }
    const name = sanitizeAttachmentName(candidate.file.name);
    const nameImageType = normalizeImageMediaType('', name);
    const declaredImageType = normalizeImageMediaType(candidate.mediaType);
    const shieldedName =
      nameImageType && nameImageType !== declaredImageType
        ? `${truncateUtf8(name, MAX_ATTACHMENT_NAME_BYTES - utf8Length('.file')).replace(/[. ]+$/u, '') || 'attachment'}.file`
        : name;
    accepted.push({
      name: shieldedName,
      media_type: declaredImageType ?? candidate.mediaType,
      data: candidate.file,
      size: candidate.file.size,
    });
  }
  return Promise.resolve({ accepted, rejected });
}
