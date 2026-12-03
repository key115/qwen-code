// @vitest-environment jsdom
// 【補足】このファイルの役割: FileTypeIcon.tsx（ファイル名 / MIME タイプからアイコンを選ぶコンポーネント）のテスト。
// 1. 専用画像アイコン（ARTIFACT_ICON_URLS）が対応する拡張子では、その SVG 画像が使われること
// 2. 拡張子が無いファイルでは MIME タイプから種類を判定すること
// 3. 専用アイコンが無い拡張子では、従来どおり lucide-react の汎用アイコンにフォールバックすること
// renderToStaticMarkup は React 要素を HTML 文字列に変換する（状態を持たない描画結果だけを検査したいので十分）。
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FileTypeIcon } from './FileTypeIcon';
import { ARTIFACT_ICON_URLS } from './artifacts/ArtifactIcon';

describe('FileTypeIcon', () => {
  // 【補足】it.each は表形式のパラメタライズドテスト（JUnit の @ParameterizedTest に相当）。%s にファイル名が入る。
  // 大文字拡張子（.HTML）、名前中の '#' や '?'、ドット付きフォルダ名の拡張子なしファイルなど、
  // 拡張子の取り出しを誤りやすい入力も含めている。`as const` で kind をリテラル型に固定し、
  // ARTIFACT_ICON_URLS[kind] のキーとして型チェックが通るようにしている。
  it.each([
    ['report.HTML', 'html'],
    ['C#guide.pdf', 'pdf'],
    ['data?.csv', 'csv'],
    ['folder.with.dot/README', 'file'],
    ['report.pdf', 'pdf'],
    ['notes.md', 'md'],
    ['report.docx', 'word'],
    ['data.csv', 'csv'],
    ['data.xlsx', 'spreadsheet'],
    ['photo.svg', 'image'],
    ['movie.mp4', 'video'],
    ['unknown', 'file'],
  ] as const)('uses the artifact SVG for %s', (name, kind) => {
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(
      <FileTypeIcon name={name} size={16} />,
    );
    expect(container.querySelector('image')?.getAttribute('href')).toBe(
      ARTIFACT_ICON_URLS[kind],
    );
    expect(container.querySelector('svg')?.getAttribute('width')).toBe('16');
  });

  // 【補足】拡張子の無い名前でも、MIME タイプ（大文字・パラメータ付きでも）から html と判定されることを確認する。
  it('uses the artifact MIME fallback for files without extensions', () => {
    const html = renderToStaticMarkup(
      <FileTypeIcon name="report" mimeType="TEXT/HTML; charset=utf-8" />,
    );
    expect(html).toContain('data-file-type-icon="html"');
  });

  // 【補足】専用アイコンの無い種類（json / ts / zip）は lucide の既存アイコン（クラス名 lucide-<名前>）のままであることを確認する。
  it.each([
    ['config.json', 'braces'],
    ['script.ts', 'file-code-corner'],
    ['archive.zip', 'file-archive'],
  ])('keeps the existing fallback for %s', (name, icon) => {
    expect(renderToStaticMarkup(<FileTypeIcon name={name} />)).toContain(
      `lucide-${icon}`,
    );
  });
});
