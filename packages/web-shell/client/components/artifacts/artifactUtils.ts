// 【補足】このファイルの役割: 成果物（artifact）関連の共通ユーティリティ集。主な内容:
// - 種類判定・ラベル: artifactKindLabel / isExcelFile / isDocxFile / isPdfArtifact / isDownloadOnlyWorkspaceArtifact 等
// - ワークスペースファイルの読み込み: readWorkspaceFileAsBlob（チャンク分割読み込み + 変更検知）、downloadWorkspaceFile
// - パス処理: normalizePath / stripWorkspacePath / isSamePath（turnOutputSelectors.ts・workspace-file-changes.ts も使用）
// - HTML 成果物の安全なプレビュー: CSP 付きのサンドボックス iframe に包む（artifactPreviewDocument 等）
// - daemon の HTTP エラー解析、成果物ライブラリからセッションへジャンプする手順の制御
// 主な呼び出し元: ArtifactPanel.tsx、TurnOutputs.tsx、WorkspaceArtifactLibraryPage.tsx、App.tsx、
// preview/SavedWebPreview.tsx など。
import type {
  DaemonSessionArtifact,
  DaemonWorkspaceFileBytes,
} from '@qwen-code/sdk/daemon';
import type { DaemonWorkspaceActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { escapeAttribute } from '../preview/web-preview.js';
import {
  AUDIO_EXTENSIONS,
  isAudioArtifact,
  normalizeArtifactMimeType,
  pathExtension,
  workspaceFileExtension,
} from './artifact-mime.js';

export { isAudioArtifact, normalizeArtifactMimeType, pathExtension };

// 【補足】成果物の表示用の種類ラベル（'HTML'・'PDF'・'Image' 等）を返す。まず拡張子で判定し、
// 判定できなければ daemon が付けた kind（'html'・'notebook' 等）で判定、それも無ければ kind そのもの。
export function artifactKindLabel(
  kind: string,
  workspacePath?: string,
): string {
  const ext = pathExtension(workspacePath);
  if (AUDIO_EXTENSIONS.has(ext)) return 'Audio';
  switch (ext) {
    case '.htm':
    case '.html':
      return 'HTML';
    case '.md':
    case '.markdown':
    case '.mdx':
      return 'Markdown';
    case '.pdf':
      return 'PDF';
    case '.avif':
    case '.bmp':
    case '.gif':
    case '.ico':
    case '.jpeg':
    case '.jpg':
    case '.png':
    case '.svg':
    case '.webp':
      return 'Image';
    case '.mov':
    case '.mp4':
    case '.webm':
      return 'Video';
    case '.doc':
    case '.docx':
    case '.docm':
    case '.dotx':
    case '.odt':
      return 'Word';
    case '.xls':
    case '.xlsx':
    case '.xlsm':
    case '.xlsb':
    case '.ods':
      return 'Excel';
    case '.ppt':
    case '.pptx':
    case '.pptm':
    case '.odp':
      return 'PowerPoint';
    case '.csv':
      return 'CSV';
    default:
      break;
  }
  switch (kind) {
    case 'html':
      return 'HTML';
    case 'pdf':
      return 'PDF';
    case 'notebook':
      return 'Notebook';
    case 'document':
      return 'Document';
    default:
      return kind || 'artifact';
  }
}

// Keep in sync with OFFICE_DOCUMENT_EXTENSIONS in
// packages/core/src/utils/workspace-artifact-directory.ts
// packages/core/src/utils/workspace-artifact-directory.ts の OFFICE_DOCUMENT_EXTENSIONS と同期を保つこと。
// 【補足】Web Shell のクライアントは core パッケージを import できないため、同じ定義を複製している。
const OFFICE_DOCUMENT_EXTENSIONS = new Set([
  '.doc',
  '.docx',
  '.docm',
  '.dotx',
  '.xls',
  '.xlsx',
  '.xlsm',
  '.xlsb',
  '.ppt',
  '.pptx',
  '.pptm',
  '.odt',
  '.ods',
  '.odp',
]);

// Previewable Office types are allowed before this shared fallback is checked.
// プレビュー可能な Office 形式（.xlsx・.docx）は、この共通のフォールバック判定より前に許可される。
// 【補足】isDownloadOnlyWorkspaceArtifact() で先に Excel/Word を false にしてから、このセットで判定する。
const DOWNLOAD_ONLY_EXTENSIONS = new Set([
  ...OFFICE_DOCUMENT_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
  '.mp4',
  '.mov',
  '.webm',
]);

export function isOfficeDocumentPath(workspacePath?: string): boolean {
  return OFFICE_DOCUMENT_EXTENSIONS.has(pathExtension(workspacePath));
}

// 【補足】Excel プレビュー対象か。拡張子があれば .xlsx のみ（.xls 等の旧形式は ExcelJS が読めない）、拡張子が無ければ MIME タイプで判定する。
export function isExcelFile(
  workspacePath?: string,
  mimeType?: string,
): boolean {
  const extension = workspaceFileExtension(workspacePath);
  return extension
    ? extension === '.xlsx'
    : normalizeArtifactMimeType(mimeType) ===
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
}

export const DOCX_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

// 【補足】Word（.docx）プレビュー対象か。判定方法は isExcelFile と同じ（拡張子優先、無ければ MIME タイプ）。
export function isDocxFile(workspacePath?: string, mimeType?: string): boolean {
  const extension = workspaceFileExtension(workspacePath);
  return extension
    ? extension === '.docx'
    : normalizeArtifactMimeType(mimeType) === DOCX_MIME_TYPE;
}

export function isPdfArtifact(artifact: {
  kind?: string;
  workspacePath?: string;
  mimeType?: string;
}): boolean {
  return (
    workspaceFileExtension(artifact.workspacePath) === '.pdf' ||
    normalizeArtifactMimeType(artifact.mimeType) === 'application/pdf' ||
    artifact.kind === 'pdf'
  );
}

// 【補足】プレビューせず「ダウンロードのみ」にすべき成果物か。判定順:
// 1. Excel（.xlsx）→ プレビュー可（false）
// 2. SVG → ダウンロードのみ（true）。【推測】SVG はスクリプトを含められるため安全側に倒している
// 3. Word（.docx）→ プレビュー可
// 4. その他の Office・音声・動画の拡張子 → ダウンロードのみ
// 5. PDF・画像・Markdown・HTML → プレビュー可
// 6. kind が image / document / video / audio で上に当てはまらないもの → ダウンロードのみ
// 7. それ以外（テキスト・コード等）→ プレビュー可
export function isDownloadOnlyWorkspaceArtifact(artifact: {
  kind?: string;
  workspacePath?: string;
  mimeType?: string;
}): boolean {
  if (isExcelFile(artifact.workspacePath, artifact.mimeType)) return false;
  const extension = workspaceFileExtension(artifact.workspacePath);
  const mimeType = normalizeArtifactMimeType(artifact.mimeType);
  if (extension === '.svg' || mimeType === 'image/svg+xml') {
    return true;
  }
  if (isDocxFile(artifact.workspacePath, artifact.mimeType)) return false;
  if (DOWNLOAD_ONLY_EXTENSIONS.has(extension)) return true;
  if (
    isPdfArtifact(artifact) ||
    getArtifactImageMimeType(artifact) ||
    extension === '.md' ||
    extension === '.markdown' ||
    extension === '.html' ||
    extension === '.htm' ||
    mimeType === 'text/markdown' ||
    mimeType === 'text/html'
  ) {
    return false;
  }
  if (
    artifact.kind === 'image' ||
    artifact.kind === 'document' ||
    artifact.kind === 'video' ||
    artifact.kind === 'audio'
  ) {
    return true;
  }
  return false;
}

// Mirrors WORKSPACE_CONTENT_SHA256_METADATA_KEY in the core package, which the
// Web Shell client cannot import.
// core パッケージの WORKSPACE_CONTENT_SHA256_METADATA_KEY の複製（Web Shell クライアントからは core を import できないため）。
const WORKSPACE_CONTENT_SHA256_METADATA_KEY = 'qwen.workspace.sha256';

// 【補足】成果物の「新しさ」を表すキー（状態:更新時刻:内容ハッシュ）。ArtifactPanel.tsx が、このキーが
// 変わったときにプレビューを読み直すために使う。ファイル内容の SHA-256 も含めるので、更新時刻が同じでも
// 内容が変われば検知できる。
export function getArtifactFreshnessKey(
  artifact: Pick<DaemonSessionArtifact, 'status' | 'updatedAt' | 'metadata'>,
): string {
  const workspaceHash =
    artifact.metadata?.[WORKSPACE_CONTENT_SHA256_METADATA_KEY];
  const hash = typeof workspaceHash === 'string' ? workspaceHash : '';
  return `${artifact.status}:${artifact.updatedAt}:${hash}`;
}

// 【補足】メタデータの artifactType（'code_review' 等）があればそれを、無ければ artifactKindLabel() の結果を返す。
export function getArtifactTypeLabel(artifact: DaemonSessionArtifact): string {
  const artifactType = artifact.metadata?.['artifactType'];
  return typeof artifactType === 'string' && artifactType
    ? artifactType
    : artifactKindLabel(
        artifact.kind,
        artifact.workspacePath ?? artifact.url ?? artifact.title,
      );
}

// 【補足】バイト数を B / KB / MB の表示文字列にする（1024 単位、小数 1 桁）。undefined なら空文字。
export function formatArtifactSize(sizeBytes: number | undefined): string {
  if (sizeBytes === undefined) return '';
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / 1024 / 1024).toFixed(1)} MB`;
}

// 【補足】インライン表示を許可する画像形式（拡張子 → MIME タイプ）。SVG は含めない（スクリプト実行のリスクがあるため）。
const IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  ico: 'image/x-icon',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

// 【補足】ブラウザーへ読み込むファイルの上限（100 MiB）と、daemon から 1 回に読むチャンクサイズ（256 KiB）。
export const MAX_WORKSPACE_FILE_BLOB_BYTES = 100 * 1024 * 1024;
const WORKSPACE_FILE_BLOB_CHUNK_BYTES = 256 * 1024;

// 【補足】成果物の画像 MIME タイプを返す。MIME タイプが image/* なら許可リストにあるものだけ（image/jpg は image/jpeg に正規化）、無ければパスの拡張子から推定する。
export function getArtifactImageMimeType(
  artifact: Pick<DaemonSessionArtifact, 'mimeType' | 'workspacePath'>,
): string | undefined {
  const mimeType = normalizeArtifactMimeType(artifact.mimeType);
  if (mimeType.startsWith('image/')) {
    if (mimeType === 'image/jpg') return 'image/jpeg';
    return Object.values(IMAGE_MIME_TYPES).includes(mimeType)
      ? mimeType
      : undefined;
  }
  return getImageMimeTypeFromPath(artifact.workspacePath ?? '');
}

export function getImageMimeTypeFromPath(path: string): string | undefined {
  const normalizedPath = path.toLowerCase();
  const extension = normalizedPath.includes('.')
    ? normalizedPath.split('.').pop()
    : undefined;
  return extension ? IMAGE_MIME_TYPES[extension] : undefined;
}

// 【補足】コードレビュー成果物のダウンロード時の MIME タイプ。.html / .htm なら HTML、それ以外は Markdown とみなす。
export function getReviewDownloadMimeType(value: string): string {
  return /\.html?$/i.test(value) ? 'text/html' : 'text/markdown';
}

interface WorkspaceFileBlobStat {
  sizeBytes: number;
  modifiedMs: number;
  type?: string;
}

// 【補足】daemon 経由でワークスペースのファイルを少しずつ読み、Blob（ブラウザー上のバイナリデータ）にまとめる。手順:
// 1. 最初に stat（サイズ・更新時刻）を取得し、ディレクトリや上限超過なら例外。
// 2. 256 KiB ずつ readFileBytes（base64 で返る）を呼び、atob でバイト列に戻して chunks に溜める。
// 3. 各チャンクでサイズが最初の stat と違えば「読み込み中に変更された」として例外。進まなければ例外（無限ループ防止）。
// 4. 読み終わったら再度 stat し、サイズか更新時刻が変わっていれば例外（途中で書き換えられた不整合なデータを返さない）。
// isCancelled は呼び出し側（React コンポーネントのアンマウント等）が中断を伝えるためのコールバックで、
// 各 await の後に確認する。DocxPreview.tsx・SpreadsheetPreview.tsx・ArtifactPanel.tsx 等から呼ばれる。
// `Uint8Array<ArrayBuffer>` はジェネリクスで「SharedArrayBuffer ではない通常の ArrayBuffer を持つ」ことを明示した型。
export async function readWorkspaceFileAsBlob(
  readFileBytes: (
    filePath: string,
    opts?: { offset?: number; maxBytes?: number },
  ) => Promise<
    Pick<
      DaemonWorkspaceFileBytes,
      'contentBase64' | 'offset' | 'returnedBytes' | 'sizeBytes'
    >
  >,
  filePath: string,
  mimeType: string,
  options: {
    statFile: (filePath: string) => Promise<WorkspaceFileBlobStat>;
    initialStat?: WorkspaceFileBlobStat;
    isCancelled?: () => boolean;
    maxBytes?: number;
  },
): Promise<Blob> {
  const chunks: Array<Uint8Array<ArrayBuffer>> = [];
  const maxBytes = options.maxBytes ?? MAX_WORKSPACE_FILE_BLOB_BYTES;
  const initialStat = options.initialStat ?? (await options.statFile(filePath));
  if (options.isCancelled?.()) {
    throw new Error('File loading was cancelled.');
  }
  if (initialStat.type === 'directory') {
    throw new Error('Directories cannot be opened or downloaded as artifacts.');
  }
  if (initialStat.sizeBytes > maxBytes) {
    throw new Error('File is too large to preview or download.');
  }
  let offset = 0;
  while (true) {
    if (options.isCancelled?.()) {
      throw new Error('File loading was cancelled.');
    }
    const file = await readFileBytes(filePath, {
      offset,
      maxBytes: WORKSPACE_FILE_BLOB_CHUNK_BYTES,
    });
    if (options.isCancelled?.()) {
      throw new Error('File loading was cancelled.');
    }
    if (file.sizeBytes !== initialStat.sizeBytes) {
      throw new Error('File changed while loading. Please retry.');
    }
    if (file.returnedBytes <= 0 && offset < initialStat.sizeBytes) {
      throw new Error('File loading made no progress.');
    }
    const binary = atob(file.contentBase64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
      bytes[index] = binary.charCodeAt(index);
    }
    chunks.push(bytes);
    offset = file.offset + file.returnedBytes;
    if (offset >= initialStat.sizeBytes) {
      const finalStat = await options.statFile(filePath);
      if (options.isCancelled?.()) {
        throw new Error('File loading was cancelled.');
      }
      if (
        finalStat.sizeBytes !== initialStat.sizeBytes ||
        finalStat.modifiedMs !== initialStat.modifiedMs
      ) {
        throw new Error('File changed while loading. Please retry.');
      }
      return new Blob(chunks, { type: mimeType });
    }
  }
}

// 【補足】ワークスペースのファイルをブラウザーのダウンロードとして保存させる。readWorkspaceFileAsBlob で
// 読み込み → URL.createObjectURL で一時 URL を作成 → 非表示の <a download> を生成してクリック → 後片付け。
// 一時 URL は 1 秒後に revokeObjectURL で解放する（直後に解放するとダウンロード開始前に無効になり得るため）。
export async function downloadWorkspaceFile(
  workspaceActions: Pick<DaemonWorkspaceActions, 'readFileBytes' | 'stat'>,
  workspacePath: string,
  mimeType = 'application/octet-stream',
  isCancelled?: () => boolean,
): Promise<void> {
  const blob = await readWorkspaceFileAsBlob(
    (filePath, opts) => workspaceActions.readFileBytes(filePath, opts),
    workspacePath,
    mimeType,
    {
      statFile: (filePath) => workspaceActions.stat(filePath),
      isCancelled,
    },
  );
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = workspaceFileName(workspacePath) ?? workspacePath;
    // Prevent embedding hosts from replacing the native download with navigation.
    // Web Shell を埋め込んだホストページが、ネイティブのダウンロードを画面遷移に置き換えないようにする。
    // 【補足】クリックイベントの伝播（バブリング）を止め、ホスト側のリンク横取り処理に届かせない。
    link.addEventListener('click', (event) => event.stopPropagation());
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

// 【補足】成果物の所在を表す文字列（ワークスペースパス > URL > managedId の順）。
export function getArtifactLocation(artifact: DaemonSessionArtifact): string {
  return artifact.workspacePath ?? artifact.url ?? artifact.managedId ?? '';
}

/**
 * Workspace files are shown by filename. Links and managed artifacts have no
 * file, so they keep the stored title.
 *
 * 日本語
 * ワークスペースのファイルはファイル名で表示する。リンクや managed（daemon 管理）の成果物には
 * ファイルが無いので、保存されているタイトルを使う。
 */
export function artifactDisplayName(
  artifact: Pick<DaemonSessionArtifact, 'title'> & {
    workspacePath?: string;
  },
): string {
  return (
    workspaceFileName(artifact.workspacePath) || artifact.title || 'Artifact'
  );
}

/** A backslash stays in the name, matching `path.posix.basename`. （`path.posix.basename` と同じく、バックスラッシュは名前の一部として残す） */
export function workspaceFileName(
  workspacePath: string | undefined,
): string | undefined {
  const filename = workspacePath?.split('/').at(-1);
  return filename || undefined;
}

// 【補足】パス文字列を比較用に正規化する: '\' を '/' に、先頭の './' と末尾の '/' を除去し、'.' を除き、
// '..' は直前の要素と相殺する（絶対パスではルートより上に出られないので捨て、相対パスでは残す）。
// 例: 'a/./b/../c/' → 'a/c'、'/x/../../y' → '/y'、'../z' → '../z'。
// ファイルシステムには問い合わせない純粋な文字列処理（シンボリックリンクは解決しない）。
export function normalizePath(value: string | undefined): string {
  const normalized = (value ?? '')
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  const isAbsolute = normalized.startsWith('/');
  const parts: string[] = [];
  for (const part of normalized.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts.at(-1) !== '..') {
        parts.pop();
      } else if (!isAbsolute) {
        parts.push(part);
      }
      continue;
    }
    parts.push(part);
  }
  const path = parts.join('/');
  return isAbsolute ? `/${path}` : path;
}

// 【補足】正規化したパスからワークスペースのルート部分を取り除き、相対パスにする。ルート配下でなければ
// 正規化したパスをそのまま返す。パスがルートそのものなら最後の要素（ディレクトリ名）を返す。
export function stripWorkspacePath(
  path: string,
  workspaceCwd?: string,
): string {
  const normalizedPath = normalizePath(path);
  const normalizedCwd = normalizePath(workspaceCwd);
  if (!normalizedCwd) return normalizedPath;
  if (normalizedPath === normalizedCwd) {
    return normalizedPath.split('/').pop() ?? normalizedPath;
  }
  const prefix = `${normalizedCwd}/`;
  return normalizedPath.startsWith(prefix)
    ? normalizedPath.slice(prefix.length)
    : normalizedPath;
}

// 【補足】2 つのパスがワークスペース相対で同じファイルを指すか。空のパス同士は一致とみなさない。
export function isSamePath(
  left: string | undefined,
  right: string | undefined,
  workspaceCwd?: string,
): boolean {
  const normalizedLeft = stripWorkspacePath(left ?? '', workspaceCwd);
  const normalizedRight = stripWorkspacePath(right ?? '', workspaceCwd);
  return Boolean(normalizedLeft) && normalizedLeft === normalizedRight;
}

// 【補足】HTML 成果物のプレビューに適用するコンテンツセキュリティポリシー（CSP）。既定ですべて禁止し、
// インラインのスクリプト/スタイルと data: / blob: の画像・フォント等だけを許可する。外部への通信
// （fetch・画像読み込み等）やフォーム送信、<base> による URL 書き換えはできない。
// エージェントが生成した（＝信頼できない）HTML から情報が外部に漏れないようにするため。
const ARTIFACT_PREVIEW_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data:;";

// 【補足】HTML を同期的にプレビュー用ドキュメントへ変換する（SavedWebPreview.tsx 等から呼ばれる）。
export function artifactPreviewDocument(html: string, title: string): string {
  return wrapArtifactPreview(prepareArtifactPreview(html), title);
}

function wrapArtifactPreview(preview: string, title: string): string {
  // A frame's own CSP cannot block its self-navigation. Keep a trusted parent
  // policy around the opaque content frame, including when the shell allows live URLs.
  // フレーム自身の CSP では、そのフレーム自体のナビゲーション（自己遷移）を止められない。そのため、
  // 不透明な（opaque origin の）コンテンツフレームの外側に、信頼できる親側のポリシーを置く。
  // シェルがライブ URL を許可している場合も同様にする。
  // 【補足】構造: 外側の HTML（CSP で frame-src 'none'）→ sandbox="allow-scripts" の iframe（srcdoc に中身）。
  // allow-same-origin を付けないので、中のスクリプトは親ページの Cookie や DOM にアクセスできない。
  return `<!doctype html><html><head>
<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_PREVIEW_CSP} frame-src 'none';">
<style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block;overflow:hidden}</style>
</head><body><iframe title="${escapeAttribute(title)}" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${escapeAttribute(preview)}"></iframe></body></html>`;
}

// The panel's source/rendered toggle unmounts the preview component on every
// switch, so a remount would otherwise re-run the whole pipeline — both
// renderer asset fetches, the base64 encodes, the DOM parse. The toggle
// always returns to the same (content, title), so one slot covers it; a
// different document simply replaces the slot.
// パネルのソース表示/レンダリング表示の切り替えは、切り替えのたびにプレビューコンポーネントをアンマウントする。
// そのため再マウント時にはパイプライン全体（レンダラー資産 2 つの取得、base64 エンコード、DOM 解析）が
// 再実行されてしまう。切り替えは常に同じ (content, title) に戻るので 1 スロットのキャッシュで足り、
// 別のドキュメントが来たら単にスロットを置き換える。
let lastBuiltPreviewDocument:
  | { content: string; title: string; document: string }
  | undefined;

// 【補足】キャッシュ付きでプレビュー用ドキュメントを非同期に作る（ArtifactPanel.tsx から呼ばれる）。signal は中断用の AbortSignal。
export async function loadArtifactPreviewDocument(
  html: string,
  title: string,
  signal: AbortSignal,
): Promise<string> {
  if (
    lastBuiltPreviewDocument?.content === html &&
    lastBuiltPreviewDocument.title === title
  ) {
    return lastBuiltPreviewDocument.document;
  }
  const document = await buildArtifactPreviewDocument(html, title, signal);
  lastBuiltPreviewDocument = { content: html, title, document };
  return document;
}

// 【補足】プレビュー用ドキュメントの実際の構築。`/export html` で出力された会話ログ HTML
// （script#transcript-document を含むもの）は、レンダラーの JS/CSS を unpkg CDN から読む作りになっているが、
// CSP で外部通信を禁止しているためそのままでは動かない。そこで:
// 1. 参照 URL が現在の Web Shell バージョンの想定 URL と一致し、SRI（integrity の sha384 ハッシュ）を
//    持つことを確認する（任意の URL を読み込ませない）。
// 2. 親側（信頼できるコード）で fetch し、ハッシュ検証済みの内容を data: URL に変換して埋め込む。
// 3. JS と CSS の 2 つを Promise.all で並列取得。どちらかが失敗したら他方も中断する。
// DOMParser が無い環境（テスト等）では同期版にフォールバックする。
async function buildArtifactPreviewDocument(
  html: string,
  title: string,
  signal: AbortSignal,
): Promise<string> {
  if (typeof DOMParser === 'undefined')
    return artifactPreviewDocument(html, title);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (
    !doc.querySelector('script#transcript-document[type="application/json"]')
  ) {
    return wrapArtifactPreview(prepareArtifactPreview(doc), title);
  }
  // A rejected arm must stop the sibling: Promise.all settles immediately
  // but would otherwise let the other megabyte-sized asset download and
  // base64 encode run to completion for a document already discarded. The
  // caller's own abort still applies through the forwarded listener.
  // 一方が失敗（reject）したら、もう一方も止めなければならない。Promise.all 自体はすぐ確定するが、
  // 放っておくと、既に破棄されたドキュメントのために、もう一方の数 MB の資産のダウンロードと
  // base64 エンコードが最後まで走ってしまう。呼び出し側自身の中断は、転送用リスナー経由で引き続き効く。
  // 【補足】linked は内部用の AbortController。外側の signal の abort を linked に転送し、finally で
  // linked.abort() して残りの fetch を必ず止める（成功時は全て完了済みなので実害なし）。
  const linked = new AbortController();
  const forwardAbort = () => linked.abort();
  signal.addEventListener('abort', forwardAbort, { once: true });
  if (signal.aborted) linked.abort();
  try {
    await Promise.all(
      [
        ['script#transcript-renderer', 'src', 'js', 'text/javascript'],
        [
          'link#transcript-stylesheet[rel="stylesheet"]',
          'href',
          'css',
          'text/css',
        ],
      ].map(async ([selector, attribute, extension, mimeType]) => {
        const asset = doc.querySelector(selector);
        const url = asset?.getAttribute(attribute) ?? '';
        const integrity = asset?.getAttribute('integrity') ?? '';
        if (!asset) return;
        const expectedUrl = `https://unpkg.com/@qwen-code/qwen-code@${__WEB_SHELL_VERSION__}/export-transcript-document.${extension}`;
        if (
          url !== expectedUrl ||
          !/^sha384-[A-Za-z0-9+/]{64}$/.test(integrity)
        ) {
          throw new Error(
            'Unsupported export preview resource; use an export matching the current Web Shell version.',
          );
        }
        // Fetch outside the untrusted document: URL-based CSP would also allow
        // its own scripts to send arbitrary query strings to the CDN.
        // 信頼できないドキュメントの外側で取得する。URL ベースの CSP で CDN を許可すると、ドキュメント自身の
        // スクリプトも CDN に任意のクエリ文字列を送れて（情報を持ち出せて）しまうため。
        // 【補足】credentials: 'omit'（Cookie を送らない）、redirect: 'error'（別 URL への転送を拒否）、
        // integrity（内容のハッシュ検証）で、取得内容の改ざんと情報漏えいを防ぐ。
        const response = await fetch(url, {
          integrity,
          signal: linked.signal,
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          redirect: 'error',
        });
        if (!response.ok)
          throw new Error(
            `Could not load export renderer (${response.status}).`,
          );
        const blob = new Blob([await response.arrayBuffer()], {
          type: mimeType,
        });
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
        asset.setAttribute(attribute, dataUrl);
        asset.removeAttribute('integrity');
        asset.removeAttribute('crossorigin');
      }),
    );
  } finally {
    signal.removeEventListener('abort', forwardAbort);
    linked.abort();
  }
  return wrapArtifactPreview(prepareArtifactPreview(doc), title);
}

// 【補足】プレビュー対象の HTML から危険な要素を除いて CSP の meta タグを先頭に挿入する。
// 除去するのは <noscript>、自動リダイレクト（meta refresh）、文書側の CSP meta（緩いポリシーで上書きさせない）。
// DOMParser が無い環境では、正規表現による簡易除去（stripUnsafePreviewMarkup）で代用する。
function prepareArtifactPreview(html: string | Document): string {
  if (typeof html === 'string' && typeof DOMParser === 'undefined') {
    return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_PREVIEW_CSP}"></head><body>${stripUnsafePreviewMarkup(html)}</body></html>`;
  }
  const doc =
    typeof html === 'string'
      ? new DOMParser().parseFromString(html, 'text/html')
      : html;
  doc
    .querySelectorAll(
      'noscript, meta[http-equiv="refresh" i], meta[http-equiv="Content-Security-Policy" i]',
    )
    .forEach((element) => element.remove());
  const meta = doc.createElement('meta');
  meta.httpEquiv = 'Content-Security-Policy';
  meta.content = ARTIFACT_PREVIEW_CSP;
  doc.head.prepend(meta);
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}

function stripUnsafePreviewMarkup(html: string) {
  return html
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .replace(/<meta\b(?=[^>]*\bhttp-equiv\s*=\s*["']?refresh["']?)[^>]*>/gi, '')
    .replace(
      /<meta\b(?=[^>]*\bhttp-equiv\s*=\s*["']?Content-Security-Policy["']?)[^>]*>/gi,
      '',
    );
}

// 【補足】以下 3 つは metadata.artifactType による成果物種別の判定（Web プレビューのスナップショット / コードレビュー / 自動化スナップショット）。
export function isWebPreviewSnapshotArtifact(
  artifact: Pick<DaemonSessionArtifact, 'metadata'>,
): boolean {
  return artifact.metadata?.['artifactType'] === 'web_preview_snapshot';
}

export function isCodeReviewArtifact(
  artifact: Pick<DaemonSessionArtifact, 'metadata'>,
): boolean {
  return artifact.metadata?.['artifactType'] === 'code_review';
}

export function isAutomationSnapshotArtifact(
  artifact: Pick<DaemonSessionArtifact, 'metadata'>,
): boolean {
  return artifact.metadata?.['artifactType'] === 'automation_snapshot';
}

// 【補足】ワークスペースに保存されたファイル成果物（パスあり）なら、ファイル内容を読んでプレビューできる。
export function canPreviewWorkspaceArtifact(
  artifact: Pick<DaemonSessionArtifact, 'storage' | 'workspacePath'>,
): boolean {
  return artifact.storage === 'workspace' && Boolean(artifact.workspacePath);
}

// 【補足】成果物をクリックしたときの動作の種類（判別可能なユニオン型）:
// workspace_preview = ファイルをプレビュー、live_web_preview_snapshot = 接続中セッションでスナップショット表示、
// jump_web_preview_snapshot = 先にセッションへ移動してから表示、metadata_detail = メタデータだけの詳細表示。
export type WorkspaceArtifactDispatchAction =
  | { kind: 'workspace_preview' }
  | { kind: 'live_web_preview_snapshot' }
  | { kind: 'jump_web_preview_snapshot' }
  | { kind: 'metadata_detail' };

/**
 * Shared dispatch classification for session and workspace artifact views.
 * Saved web-preview snapshots (`metadata.artifactType === 'web_preview_snapshot'`,
 * stored with `storage: 'published'`) require a live attached session for the
 * snapshot content route; cold/archived sessions must jump to the session
 * first. Metadata-only `storage: 'managed'` artifacts render straight from the
 * envelope descriptor without loading a session or hitting the content route.
 *
 * 日本語
 * セッション/ワークスペースの成果物ビューで共有する、クリック時の振り分け分類。保存済みの
 * Web プレビュースナップショット（`metadata.artifactType === 'web_preview_snapshot'`、`storage: 'published'`
 * で保存）は、スナップショット内容のルートを使うためにセッションが稼働・接続中である必要があり、
 * 休止中/アーカイブ済みのセッションでは先にそのセッションへ移動しなければならない。メタデータのみの
 * `storage: 'managed'` 成果物は、セッションを読み込んだり内容ルートにアクセスしたりせず、
 * エンベロープの記述子（descriptor）から直接描画する。
 * 【補足】WorkspaceArtifactLibraryPage.tsx から呼ばれる。
 */
export function classifyWorkspaceArtifactDispatch(
  artifact: DaemonSessionArtifact,
  isSessionLive: boolean,
): WorkspaceArtifactDispatchAction {
  if (isWebPreviewSnapshotArtifact(artifact)) {
    return isSessionLive
      ? { kind: 'live_web_preview_snapshot' }
      : { kind: 'jump_web_preview_snapshot' };
  }
  if (canPreviewWorkspaceArtifact(artifact) || isCodeReviewArtifact(artifact)) {
    return { kind: 'workspace_preview' };
  }
  return { kind: 'metadata_detail' };
}

// 【補足】daemon の HTTP エラーから取り出した表示用情報（ステータス・エラーコード・メッセージ）。
export interface DaemonHttpErrorInfo {
  status?: number;
  code?: string;
  message: string;
}

// 【補足】SDK の DaemonHttpError らしいか（name と数値の status で判定）を確かめる型ガード。
// クラスを instanceof で判定しないのは、【推測】バンドルが異なると同名クラスでも別物になり instanceof が
// 失敗し得るため（ダックタイピングで判定）。
function isDaemonHttpErrorLike(
  error: unknown,
): error is Error & { status: number; body: unknown } {
  return (
    error instanceof Error &&
    error.name === 'DaemonHttpError' &&
    typeof (error as { status?: unknown }).status === 'number'
  );
}

// 【補足】任意のエラーから DaemonHttpErrorInfo を作る。応答ボディの code（無ければ error）をコードとし、
// message（無ければ error、それも無ければ例外のメッセージ）をメッセージとする。hooks/useWorkspaceArtifactLibrary.ts から使われる。
export function readDaemonHttpErrorInfo(error: unknown): DaemonHttpErrorInfo {
  if (isDaemonHttpErrorLike(error)) {
    const body =
      typeof error.body === 'object' &&
      error.body !== null &&
      !Array.isArray(error.body)
        ? (error.body as Record<string, unknown>)
        : undefined;
    const code =
      typeof body?.['code'] === 'string'
        ? body['code']
        : typeof body?.['error'] === 'string'
          ? body['error']
          : undefined;
    const message =
      typeof body?.['message'] === 'string' && body['message'].length > 0
        ? body['message']
        : typeof body?.['error'] === 'string' && body['error'].length > 0
          ? body['error']
          : error.message;
    return {
      status: error.status,
      ...(code ? { code } : {}),
      message,
    };
  }
  return {
    message: error instanceof Error ? error.message : String(error),
  };
}

// 【補足】「セッションが見つからない」404 エラーか。ボディに toolCallId が付いている場合は
// 【推測】特定のツール呼び出し/成果物が見つからないケースなので、セッション自体の不在とは区別して false にする。
export function isSessionNotFoundArtifactError(error: unknown): boolean {
  if (!isDaemonHttpErrorLike(error) || error.status !== 404) {
    return false;
  }
  const body =
    typeof error.body === 'object' &&
    error.body !== null &&
    !Array.isArray(error.body)
      ? (error.body as Record<string, unknown>)
      : undefined;
  if (body?.['code'] !== 'session_not_found') return false;
  const toolCallId = body['toolCallId'];
  return toolCallId === undefined || toolCallId === null;
}

// 【補足】成果物のスナップショットが取得できない（404 + artifact_snapshot_unavailable）エラーか。
export function isArtifactSnapshotUnavailableError(error: unknown): boolean {
  const info = readDaemonHttpErrorInfo(error);
  return info.status === 404 && info.code === 'artifact_snapshot_unavailable';
}

// 【補足】「セッションへ移動した後に、この成果物のタブを開く」という保留中の要求。
export interface PendingArtifactJumpOpenRequest {
  readonly sessionId: string;
  readonly artifactId: string;
}

/**
 * Decides whether a session-keyed post-jump artifact open request should wait,
 * open now, or be canceled because the user switched to another session
 * mid-load. Opening before the target session's right-panel restore commits
 * would have its tab wiped by the restore effect's reset.
 *
 * 日本語
 * セッションをキーとした「移動後に成果物を開く」要求について、待つ（wait）・今開く（open）・
 * 読み込み中にユーザーが別セッションへ切り替えたので取り消す（cancel）のいずれかを決める。
 * 移動先セッションの右パネル状態の復元が確定する前に開くと、復元処理のリセットでそのタブが消されてしまう。
 * 【補足】判定順: 要求なし → 'none'、別セッションへ切替中 → 'cancel'、まだ目的セッションでない →
 * 切替中なら 'wait' / そうでなければ 'cancel'、接続・ログ読込・成果物読込・パネル復元のどれかが未完了 → 'wait'、
 * すべて完了 → 'open'。App.tsx の useEffect から状態変化のたびに呼ばれる。
 */
export function resolvePendingArtifactJumpOpen(
  pending: PendingArtifactJumpOpenRequest | undefined,
  state: {
    currentSessionId: string | undefined;
    switchingSessionId: string | null | undefined;
    panelStateKey: string | undefined;
    restoredSessionKey: string | undefined;
    panelRestoring: boolean;
    loadingTranscript: boolean | undefined;
    artifactsLoading: boolean;
    connected: boolean;
  },
): 'none' | 'wait' | 'open' | 'cancel' {
  if (!pending) return 'none';
  if (
    state.switchingSessionId !== undefined &&
    state.switchingSessionId !== null &&
    state.switchingSessionId !== pending.sessionId
  ) {
    return 'cancel';
  }
  if (state.currentSessionId !== pending.sessionId) {
    return state.switchingSessionId === pending.sessionId ? 'wait' : 'cancel';
  }
  if (
    !state.connected ||
    state.loadingTranscript ||
    state.artifactsLoading ||
    state.panelRestoring ||
    !state.panelStateKey ||
    state.restoredSessionKey !== state.panelStateKey
  ) {
    return 'wait';
  }
  return 'open';
}

// 【補足】runArtifactLibrarySessionJump() に渡す依存関係（関数・値）の束。App.tsx の状態や daemon 操作を
// 関数として注入することで、この手順をテストしやすい純粋な関数に保っている（依存性注入: DI）。
export interface ArtifactLibrarySessionJumpDeps {
  sessionId: string;
  archiveState: 'active' | 'archived';
  artifactId?: string;
  targetCwd: string | undefined;
  primaryCwd: string | undefined;
  showChat: () => void;
  unarchivePrimarySession: (sessionId: string) => Promise<unknown>;
  unarchiveWorkspaceSessions: (
    workspaceCwd: string,
    sessionIds: string[],
  ) => Promise<{
    unarchived: string[];
    alreadyActive: string[];
    notFound: string[];
    errors: Array<{ sessionId: string; error: string }>;
  }>;
  getPendingJumpArtifactOpen: () => PendingArtifactJumpOpenRequest | undefined;
  setPendingJumpArtifactOpen: (
    request: PendingArtifactJumpOpenRequest | undefined,
  ) => void;
  isCurrent: () => boolean;
  loadSidebarSession: (
    sessionId: string,
    workspaceCwd?: string,
  ) => Promise<void>;
  reportError: (error: unknown, fallbackMessage: string) => void;
}

/**
 * Orchestrates opening a session (and optionally arming a post-jump artifact
 * tab open) from the workspace artifact library. For archived sessions, the
 * pending artifact open is armed only AFTER unarchive resolves and immediately
 * before `loadSidebarSession`, so `resolvePendingArtifactJumpOpen` does not
 * cancel the request while the shell is still parked on the old session during
 * the awaited unarchive RPC. `isCurrent()` is checked after the awaited
 * unarchive so a navigation started meanwhile is never overridden.
 *
 * 日本語
 * ワークスペースの成果物ライブラリからセッションを開く（必要なら移動後に成果物タブを開く予約もする）手順を制御する。
 * アーカイブ済みセッションでは、成果物を開く予約はアーカイブ解除が完了した後、`loadSidebarSession` の直前に
 * 初めて設定する。これにより、await 中のアーカイブ解除 RPC の間にシェルがまだ古いセッションに留まっていても、
 * `resolvePendingArtifactJumpOpen` がその要求を取り消さない。`isCurrent()` はアーカイブ解除の await 後に
 * 確認するので、その間に始まった別の画面遷移を上書きすることはない。
 * 【補足】手順: (1) チャット表示に切り替え、(2) アーカイブ済みなら解除（主ワークスペースか別ワークスペースかで
 * API を使い分け）、(3) 成果物 ID があれば開く予約、(4) セッションを読み込む。失敗時は自分が設定した予約だけを
 * 取り消してエラーを報告する（別の操作が設定した予約は消さない）。App.tsx から呼ばれる。
 */
export async function runArtifactLibrarySessionJump(
  deps: ArtifactLibrarySessionJumpDeps,
): Promise<void> {
  const {
    sessionId,
    archiveState,
    artifactId,
    targetCwd,
    primaryCwd,
    showChat,
    unarchivePrimarySession,
    unarchiveWorkspaceSessions,
    getPendingJumpArtifactOpen,
    setPendingJumpArtifactOpen,
    isCurrent,
    loadSidebarSession,
    reportError,
  } = deps;
  showChat();
  try {
    if (archiveState === 'archived') {
      if (targetCwd && primaryCwd && targetCwd !== primaryCwd) {
        const result = await unarchiveWorkspaceSessions(targetCwd, [sessionId]);
        if (result.errors.length > 0) {
          throw new Error(result.errors[0]!.error);
        }
        if (result.notFound.includes(sessionId)) {
          throw new Error(`${sessionId}: not found in its workspace catalog`);
        }
      } else {
        await unarchivePrimarySession(sessionId);
      }
      if (!isCurrent()) return;
    }
    if (artifactId) {
      setPendingJumpArtifactOpen({ sessionId, artifactId });
    }
    await loadSidebarSession(sessionId, targetCwd);
  } catch (error) {
    if (!isCurrent()) return;
    const current = getPendingJumpArtifactOpen();
    if (
      current?.sessionId === sessionId &&
      current?.artifactId === artifactId
    ) {
      setPendingJumpArtifactOpen(undefined);
    }
    reportError(error, 'Failed to open session');
  }
}
