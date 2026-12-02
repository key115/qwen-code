// 【補足】このファイルの役割: ファイル名（拡張子）と MIME タイプからファイル種類のアイコンを選んで描画する。
// まず artifacts/ArtifactIcon.tsx の専用カラー画像アイコン（csv / pdf / word など）を優先し、
// 該当しなければ lucide-react の汎用線画アイコンを使う。
// 主な呼び出し元: FileAttachmentContent.tsx、ChatEditor.tsx、messages/UserMessage.tsx、
// sources/SourceList.tsx、panels/EnvironmentPanel.tsx。
import {
  BracesIcon,
  FileArchiveIcon,
  FileAudioIcon,
  FileCode2Icon,
  FileIcon,
  FileImageIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  FileVideoIcon,
  PresentationIcon,
  type LucideIcon,
} from 'lucide-react';
import type { ComponentProps } from 'react';
import {
  ARTIFACT_ICON_URLS,
  getArtifactIconKind,
} from './artifacts/ArtifactIcon';

// 【補足】「拡張子の集合 → lucide アイコン」の対応表。配列の先頭から順に照合し、最初に一致したものを使う。
// 型 `[ReadonlySet<string>, LucideIcon]` はタプル型（要素ごとに型が決まった固定長配列。Java には直接の対応がない）。
const EXTENSION_ICONS: ReadonlyArray<[ReadonlySet<string>, LucideIcon]> = [
  [new Set(['json', 'jsonl', 'geojson']), BracesIcon],
  [
    new Set([
      'js',
      'jsx',
      'ts',
      'tsx',
      'mjs',
      'cjs',
      'css',
      'html',
      'htm',
      'xml',
      'svg',
      'py',
      'rb',
      'go',
      'rs',
      'java',
      'c',
      'cc',
      'cpp',
      'h',
      'hpp',
      'sh',
      'sql',
      'yaml',
      'yml',
      'toml',
    ]),
    FileCode2Icon,
  ],
  [
    new Set(['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar']),
    FileArchiveIcon,
  ],
  [new Set(['csv', 'tsv', 'xls', 'xlsx', 'ods']), FileSpreadsheetIcon],
  [new Set(['ppt', 'pptx', 'odp']), PresentationIcon],
  [
    new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'tif', 'tiff']),
    FileImageIcon,
  ],
  [new Set(['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac']), FileAudioIcon],
  [new Set(['mp4', 'mov', 'webm', 'avi', 'mkv']), FileVideoIcon],
  [
    new Set(['txt', 'md', 'mdx', 'log', 'pdf', 'doc', 'docx', 'rtf']),
    FileTextIcon,
  ],
];

// 【補足】lucide アイコンの選択: 拡張子で一致 → MIME タイプの大分類（image/audio/video/text）→ 汎用 FileIcon。
function iconForFile(name: string, mimeType?: string): LucideIcon {
  const extension = name.split('.').pop()?.toLowerCase() ?? '';
  for (const [extensions, Icon] of EXTENSION_ICONS) {
    if (extensions.has(extension)) return Icon;
  }
  if (mimeType?.startsWith('image/')) return FileImageIcon;
  if (mimeType?.startsWith('audio/')) return FileAudioIcon;
  if (mimeType?.startsWith('video/')) return FileVideoIcon;
  if (mimeType?.startsWith('text/')) return FileTextIcon;
  return FileIcon;
}

export function FileTypeIcon({
  name,
  mimeType,
  size = 24,
  absoluteStrokeWidth,
  ...props
}: ComponentProps<LucideIcon> & { name: string; mimeType?: string }) {
  // 【補足】props の残り（...props）は SVG 属性（aria-hidden、className など）としてそのまま渡す。
  const Icon = iconForFile(name, mimeType);
  const kind = getArtifactIconKind({
    kind: 'file',
    title: name.replace(/[?#]/g, '_'),
    mimeType,
  });
  // 【補足】getArtifactIconKind に渡すタイトルから "?" と "#" を置換しているのは、
  // URL のクエリ/フラグメントとして解釈されて拡張子判定がずれるのを防ぐため【推測】。
  // 専用アイコン種別が見つかった場合、または lucide 側でも汎用アイコンしか無い場合は、
  // ArtifactIcon の画像（汎用 'file' 画像を含む）を <svg><image> で描画する。
  // それ以外（コードや JSON など lucide 側に専用アイコンがある場合）は lucide アイコンを使う。
  if (kind !== 'file' || Icon === FileIcon) {
    return (
      <svg width={size} height={size} {...props} data-file-type-icon={kind}>
        <image href={ARTIFACT_ICON_URLS[kind]} width="100%" height="100%" />
      </svg>
    );
  }
  return (
    <Icon size={size} absoluteStrokeWidth={absoluteStrokeWidth} {...props} />
  );
}
