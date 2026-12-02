import { bundledLanguages } from './pierre-resources';
import {
  DIFFS_TAG_NAME,
  getFiletypeFromFileName,
  VirtualizedFile,
  Virtualizer,
} from '@pierre/diffs';
import { useEffect, useRef } from 'react';
import { useTheme } from '../../themeContext';

// 【補足】このファイルの役割: ワークスペースのテキスト/ソースファイルを、@pierre/diffs ライブラリの
// 仮想スクロール（virtualization: 見えている行だけ DOM を作る方式）付きビューアで、
// シンタックスハイライト（Shiki）して表示する。
// 主な呼び出し元: ./ArtifactPanel.tsx の WorkspaceFilePreview（lazy() による遅延読み込み）。
// default export なのは React.lazy(() => import('./PierreFilePreview')) で読み込むため。

// 【補足】ファイル名からハイライト言語を決める。yml→yaml、kts→kotlin に読み替え、
// 同梱言語（./pierre-resources.ts の bundledLanguages）に無ければ 'text'（ハイライトなし）。
// `keyof typeof bundledLanguages` は「そのオブジェクトのキー名のユニオン型」。
// 下の `@internal` は内部 API の印（テスト等からのみ使う想定）。
/** @internal */
export function getPreviewLanguage(
  path: string,
): keyof typeof bundledLanguages | 'text' {
  // Fold case on the extension only: a whole-path toLowerCase() would break
  // the detector's uppercase-only whole-name keys (Gemfile, BUILD, ...).
  // 日本語
  // 大文字小文字の正規化は拡張子だけに行う。パス全体を toLowerCase() すると、判定器が持つ
  // 大文字のファイル名全体キー（Gemfile, BUILD など）に一致しなくなる。
  const detected = getFiletypeFromFileName(
    path.replace(/\.([^./\\]+)$/, (dot) => dot.toLowerCase()),
  );
  const language =
    detected === 'yml' ? 'yaml' : detected === 'kts' ? 'kotlin' : detected;
  return Object.hasOwn(bundledLanguages, language)
    ? (language as keyof typeof bundledLanguages)
    : 'text';
}

// 【補足】themeRef は effect 内から最新テーマを読むための参照（テーマ変更で全体を作り直さないため、
// 本体の effect の依存配列には theme を入れない）。appliedThemeRef は実際にビューへ適用済みのテーマ。
export default function PierreFilePreview({
  path,
  content,
}: {
  path: string;
  content: string;
}) {
  const theme = useTheme();
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const appliedThemeRef = useRef(theme);
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<VirtualizedFile | undefined>(undefined);
  // 【補足】path / content が変わるたびにビューアを作り直す effect。
  // host 内に contentContainer と Pierre 用カスタム要素（DIFFS_TAG_NAME）を作り、Virtualizer と
  // VirtualizedFile を初期化して描画する。1 MiB 超の内容はハイライトを諦めて 'text' にする（性能対策）。
  // 初期化中の例外は後片付けしてから再スロー（Error Boundary へ伝える）。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const contentContainer = document.createElement('div');
    const fileContainer = document.createElement(DIFFS_TAG_NAME);
    // Pierre anchors zero-height files at their bottom during async highlighting.
    // 日本語: Pierre は非同期ハイライト中、高さ 0 のファイルを下端に固定してしまう（そのため最小高さ 1px を与える）。
    fileContainer.style.display = 'block';
    fileContainer.style.minHeight = '1px';
    contentContainer.appendChild(fileContainer);
    host.replaceChildren(contentContainer);
    const virtualizer = new Virtualizer();
    let view: VirtualizedFile | undefined;
    const cleanUp = () => {
      viewRef.current = undefined;
      view?.cleanUp();
      virtualizer.cleanUp();
      host.replaceChildren();
    };
    try {
      virtualizer.setup(host, contentContainer);
      view = new VirtualizedFile(
        {
          theme: { light: 'github-light', dark: 'github-dark' },
          themeType: themeRef.current,
          disableErrorHandling: true,
          preferredHighlighter: 'shiki-js',
          overflow: 'wrap',
          disableFileHeader: true,
          enableLineSelection: true,
          tokenizeMaxLength: 10_000,
        },
        virtualizer,
      );
      viewRef.current = view;
      appliedThemeRef.current = themeRef.current;
      view.render({
        file: {
          name: path,
          contents: content,
          lang:
            content.length > 1024 * 1024 ? 'text' : getPreviewLanguage(path),
        },
        fileContainer,
      });
    } catch (error) {
      cleanUp();
      throw error;
    }
    return cleanUp;
  }, [path, content]);
  // 【補足】テーマ（ライト/ダーク）だけが変わった場合は、ビューを作り直さず setThemeType で切り替える。
  useEffect(() => {
    if (appliedThemeRef.current !== theme) {
      viewRef.current?.setThemeType(theme);
      appliedThemeRef.current = theme;
    }
  }, [theme, path, content]);
  return (
    <div
      ref={hostRef}
      className="h-full overflow-auto"
      data-testid="pierre-file-preview"
    />
  );
}
