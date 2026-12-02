// @vitest-environment jsdom
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { WebShellCustomizationProvider } from '../../customization';
import { ArtifactIcon } from './ArtifactIcon';

// 【補足】このファイルの役割: ArtifactIcon.tsx（セッション成果物＝artifact のアイコン描画コンポーネント。
// artifacts/ArtifactPanel.tsx や artifacts/TurnOutputs.tsx から使われる）のテスト。
// renderToStaticMarkup で React 要素を HTML 文字列に変換し、文字列に含まれる属性
// （data-artifact-icon="種別"、lucide アイコンのクラス名 lucide-*）でどのアイコンが選ばれたかを判定する。
// アイコン選択の優先順位（実装 ArtifactIcon / getArtifactIconKind の仕様）:
//   1. ホスト（埋め込み先アプリ）の renderImage カスタマイズが値を返せばそれを使う
//   2. 拡張子 → MIME タイプ → artifact.kind の順で専用 SVG の種別を決める
//   3. 専用 SVG が無い（'file' になった）場合だけ、旧来（legacy）の lucide アイコン（音声・文書・ノートブック）を使う
//   4. それも無ければ汎用の file.svg
// `{ ... } as DaemonSessionArtifact` は型アサーション（Java のキャストに近いが実行時チェックは無い）で、
// 必須プロパティを省いた部分的なフィクスチャを成果物型として渡すために使っている。

describe('ArtifactIcon', () => {
  // 【補足】ホストによる差し替えの検証。WebShellCustomizationProvider で renderImage を注入すると、
  //   - renderImage が成果物レコード全体（metadata 等も含む同じオブジェクト）を引数に呼ばれる
  //   - その戻り値（カスタム span）が描画され、既定アイコン（data-artifact-icon 付き）は出ない
  // ホスト側が metadata など任意の情報を使って独自アイコンを描けることを保証する。
  it('lets the host replace the image with the complete artifact record', () => {
    const artifact = {
      id: 'artifact-1',
      kind: 'html',
      title: 'Report',
      workspacePath: 'report.html',
      metadata: { audience: 'reviewer' },
    } as DaemonSessionArtifact;
    const renderImage = vi.fn(() => <span data-custom-image="report" />);

    const html = renderToStaticMarkup(
      <WebShellCustomizationProvider value={{ artifact: { renderImage } }}>
        <ArtifactIcon artifact={artifact} />
      </WebShellCustomizationProvider>,
    );

    expect(renderImage).toHaveBeenCalledWith(artifact);
    expect(html).toContain('data-custom-image="report"');
    expect(html).not.toContain('data-artifact-icon');
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。各行 [kind, className] ごとに
  // テストが 1 件生成され、タイトルの %s に kind が埋め込まれる。
  // 拡張子も MIME も無い成果物で、kind が audio / document / notebook のときは
  // 専用 SVG が無いため旧来の lucide アイコンが使われ、data-artifact-icon にその kind が入ることを確認する。
  it.each([
    ['audio', 'lucide-file-headphone'],
    ['document', 'lucide-file-text'],
    ['notebook', 'lucide-notebook-tabs'],
  ])('keeps the legacy %s icon when no SVG matches', (kind, className) => {
    const html = renderToStaticMarkup(
      <ArtifactIcon
        artifact={{ kind, title: 'Untitled' } as DaemonSessionArtifact}
      />,
    );

    expect(html).toContain(className);
    expect(html).toContain(`data-artifact-icon="${kind}"`);
  });

  // 【補足】未知の kind（'other'）で拡張子・MIME も無い場合、専用 SVG にも旧来アイコンにも当たらず、
  // 最終フォールバックの汎用 file.svg（data-artifact-icon="file"）になることの検証。
  it('uses file.svg when neither SVG nor legacy icon matches', () => {
    const html = renderToStaticMarkup(
      <ArtifactIcon
        artifact={{ kind: 'other', title: 'Untitled' } as DaemonSessionArtifact}
      />,
    );

    expect(html).toContain('data-artifact-icon="file"');
  });

  // 【補足】kind が汎用の 'file' でも、音声ファイルと判定できれば音声アイコンを使うことの検証。
  // 判定材料は拡張子（song.mp3）と MIME タイプ（audio/mpeg）の 2 通りで、どちらでも同じ結果になる
  // （実装では artifact-mime.ts の isAudioArtifact で判定）。第 1 要素 _label はタイトル表示専用で、
  // 本体では使わないため `_` 接頭辞で未使用であることを示している。
  it.each([
    ['audio extension', { workspacePath: 'song.mp3' }],
    ['audio MIME type', { mimeType: 'audio/mpeg' }],
  ])('uses the legacy audio icon for an %s', (_label, fields) => {
    const html = renderToStaticMarkup(
      <ArtifactIcon
        artifact={
          { kind: 'file', title: 'Song', ...fields } as DaemonSessionArtifact
        }
      />,
    );

    expect(html).toContain('lucide-file-headphone');
    expect(html).toContain('data-artifact-icon="audio"');
  });

  // 【補足】優先順位の検証。kind が 'audio' でも、パスの拡張子 .pdf から専用 SVG（pdf）が決まれば
  // そちらが優先され、旧来の音声アイコンは使われない（拡張子判定が kind より先に評価されるため）。
  it('keeps a matching SVG ahead of the legacy kind icon', () => {
    const html = renderToStaticMarkup(
      <ArtifactIcon
        artifact={
          {
            kind: 'audio',
            title: 'Transcript',
            workspacePath: 'transcript.pdf',
          } as DaemonSessionArtifact
        }
      />,
    );

    expect(html).toContain('data-artifact-icon="pdf"');
    expect(html).not.toContain('lucide-file-headphone');
  });

  // 【補足】artifact prop 自体が無い（undefined）場合でも例外にならず、汎用 file.svg を描くことの検証。
  it('uses file.svg without an artifact', () => {
    expect(renderToStaticMarkup(<ArtifactIcon />)).toContain(
      'data-artifact-icon="file"',
    );
  });

  // 【補足】ホストの renderImage が false を返した場合は「カスタム描画なし」とみなし、
  // 既定のアイコン選択（ここでは notes.md の拡張子から md の SVG）にフォールバックすることの検証。
  // ホストが一部の成果物だけ独自アイコンにし、残りは既定に任せる使い方を保証する。
  it('uses the built-in icon when the host renderer returns false', () => {
    const html = renderToStaticMarkup(
      <WebShellCustomizationProvider
        value={{ artifact: { renderImage: () => false } }}
      >
        <ArtifactIcon
          artifact={
            {
              kind: 'file',
              title: 'Notes',
              workspacePath: 'notes.md',
            } as DaemonSessionArtifact
          }
        />
      </WebShellCustomizationProvider>,
    );

    expect(html).toContain('data-artifact-icon="md"');
  });
});
