import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import {
  FileAudioIcon,
  FileTextIcon,
  NotebookTabsIcon,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { useWebShellCustomization } from '../../customization';
import csvIcon from '../../assets/artifacts/csv.svg';
import fileIcon from '../../assets/artifacts/file.svg';
import htmlIcon from '../../assets/artifacts/html.svg';
import imageIcon from '../../assets/artifacts/image.svg';
import linkIcon from '../../assets/artifacts/link.svg';
import mdIcon from '../../assets/artifacts/md.svg';
import pdfIcon from '../../assets/artifacts/pdf.svg';
import spreadsheetIcon from '../../assets/artifacts/spreadsheet.svg';
import videoIcon from '../../assets/artifacts/video.svg';
import wordIcon from '../../assets/artifacts/word.svg';
import {
  isAudioArtifact,
  normalizeArtifactMimeType,
  pathExtension,
} from './artifact-mime';

// 【補足】このファイルの役割: セッションの成果物（artifact。エージェントが生成・参照したファイルや URL）に
// 対応するアイコンを決定・描画する。
//   - getArtifactIconKind(): 拡張子 → MIME タイプ → artifact.kind の順でアイコン種別を決める純粋関数。
//   - ArtifactIcon: 埋め込み側のカスタマイズ（renderImage）を優先し、なければ SVG 画像か
//     lucide-react のアイコン（旧来の種別向け）を描画する React コンポーネント。
// 主な呼び出し元: artifacts/TurnOutputs.tsx（ターンの出力一覧）、artifacts/ArtifactPanel.tsx（タブのアイコン）、
// components/FileTypeIcon.tsx（getArtifactIconKind をファイル種別アイコンに流用）。
// `import csvIcon from '....svg'` はバンドラー（Vite 等）が SVG を URL 文字列として解決する import。

// 【補足】専用のカラー SVG アイコンが用意されている種別のユニオン型。
export type ArtifactIconKind =
  | 'csv'
  | 'file'
  | 'html'
  | 'image'
  | 'link'
  | 'md'
  | 'pdf'
  | 'spreadsheet'
  | 'video'
  | 'word';

// 【補足】種別 → SVG の URL の対応表。Record<ArtifactIconKind, string> なので全種別のキーが必須になり、
// 種別を追加したのに画像を登録し忘れるとコンパイルエラーで気付ける。Readonly で書き換えも禁止している。
export const ARTIFACT_ICON_URLS: Readonly<Record<ArtifactIconKind, string>> = {
  csv: csvIcon,
  file: fileIcon,
  html: htmlIcon,
  image: imageIcon,
  link: linkIcon,
  md: mdIcon,
  pdf: pdfIcon,
  spreadsheet: spreadsheetIcon,
  video: videoIcon,
  word: wordIcon,
};

// 【補足】artifact.kind（デーモンが付けた分類名）→ アイコン種別。拡張子・MIME で判定できなかった場合の最終手段。
// 'markdown' と 'md' のように別名も同じアイコンに寄せている。
const KIND_ICONS: Readonly<Record<string, ArtifactIconKind>> = {
  csv: 'csv',
  html: 'html',
  image: 'image',
  link: 'link',
  markdown: 'md',
  md: 'md',
  pdf: 'pdf',
  spreadsheet: 'spreadsheet',
  video: 'video',
  word: 'word',
};

// 【補足】専用 SVG が無い旧来の種別（音声・文書・ノートブック）は lucide-react のアイコンコンポーネントで描画する。
// 値は文字列ではなくコンポーネント（関数）そのもの。
const LEGACY_KIND_ICONS: Readonly<Record<string, LucideIcon>> = {
  audio: FileAudioIcon,
  document: FileTextIcon,
  notebook: NotebookTabsIcon,
};

// 【補足】拡張子（先頭の '.' を除いた小文字）→ アイコン種別。判定で最優先に使われる。
const EXTENSION_ICONS: Readonly<Record<string, ArtifactIconKind>> = {
  avif: 'image',
  bmp: 'image',
  csv: 'csv',
  doc: 'word',
  docm: 'word',
  docx: 'word',
  dotx: 'word',
  gif: 'image',
  htm: 'html',
  html: 'html',
  ico: 'image',
  jpeg: 'image',
  jpg: 'image',
  md: 'md',
  markdown: 'md',
  mdx: 'md',
  mov: 'video',
  mp4: 'video',
  ods: 'spreadsheet',
  odt: 'word',
  pdf: 'pdf',
  png: 'image',
  svg: 'image',
  webm: 'video',
  webp: 'image',
  xls: 'spreadsheet',
  xlsb: 'spreadsheet',
  xlsm: 'spreadsheet',
  xlsx: 'spreadsheet',
};

// 【補足】成果物のアイコン種別を決める。判定順:
//   1. artifact が無ければ 'file'
//   2. workspacePath → url → title の順で最初に存在する値から拡張子を取り出し、EXTENSION_ICONS を引く
//   3. MIME タイプ（パラメータ除去・小文字化済み）で判定（pdf / image/* / video/* / csv / 表計算 / Word / html / markdown）
//   4. artifact.kind で KIND_ICONS を引き、それも無ければ 'file'
// 引数型の Pick<...> は、判定に必要な 5 プロパティだけを要求する（FileTypeIcon.tsx から部分的なオブジェクトで呼ぶため）。
export function getArtifactIconKind(
  artifact?: Pick<
    DaemonSessionArtifact,
    'kind' | 'title' | 'workspacePath' | 'url' | 'mimeType'
  >,
): ArtifactIconKind {
  if (!artifact) return 'file';

  const name = artifact.workspacePath ?? artifact.url ?? artifact.title;
  // 【補足】pathExtension は '.csv' のようにドット付きで返すため、slice(1) でドットを落とす。
  const extension = pathExtension(name).slice(1);
  if (extension && EXTENSION_ICONS[extension]) {
    return EXTENSION_ICONS[extension];
  }

  const mimeType = normalizeArtifactMimeType(artifact.mimeType);
  if (mimeType === 'application/pdf') return 'pdf';
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType === 'text/csv') return 'csv';
  if (mimeType.includes('spreadsheet') || mimeType.includes('ms-excel')) {
    return 'spreadsheet';
  }
  if (
    mimeType.includes('wordprocessingml') ||
    mimeType === 'application/msword'
  ) {
    return 'word';
  }
  if (mimeType === 'text/html') return 'html';
  if (mimeType === 'text/markdown') return 'md';
  return KIND_ICONS[artifact.kind] ?? 'file';
}

// 【補足】成果物アイコンを描画するコンポーネント。
// 埋め込み先（ホストアプリ）が WebShell のカスタマイズで artifact.renderImage を提供していれば、それを最優先で使う。
// renderImage が null / undefined / false を返した場合は「カスタム描画なし」とみなし、既定のアイコンにフォールバックする。
export function ArtifactIcon({
  artifact,
  className,
}: {
  artifact?: DaemonSessionArtifact;
  className?: string;
}): ReactNode {
  const { artifact: customization } = useWebShellCustomization();
  const customIcon = artifact
    ? customization?.renderImage?.(artifact)
    : undefined;
  if (customIcon !== null && customIcon !== undefined && customIcon !== false) {
    return customIcon;
  }

  const kind = getArtifactIconKind(artifact);
  const name = artifact
    ? (artifact.workspacePath ?? artifact.url ?? artifact.title)
    : undefined;
  // 【補足】専用 SVG が無い（kind === 'file'）場合に限り、音声ファイルなら 'audio'、それ以外は artifact.kind を
  // 旧来アイコンのキーとして使う。三項演算子が入れ子になっている点に注意。
  const legacyKind =
    kind === 'file' && artifact
      ? isAudioArtifact(name, artifact.mimeType)
        ? 'audio'
        : artifact.kind
      : undefined;
  const LegacyIcon = legacyKind ? LEGACY_KIND_ICONS[legacyKind] : undefined;
  if (LegacyIcon) {
    return (
      <LegacyIcon
        className={className}
        data-artifact-icon={legacyKind}
        aria-hidden="true"
      />
    );
  }
  // 【補足】alt="" は装飾画像であることを示し、スクリーンリーダーに読み上げさせないため。
  return (
    <img
      className={className}
      src={ARTIFACT_ICON_URLS[kind]}
      data-artifact-icon={kind}
      alt=""
    />
  );
}
