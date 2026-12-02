// 【補足】このファイルの役割: TurnOutputs.tsx が export する純粋なヘルパー関数（DOM を使わない部分）の単体テスト。
// 検証対象は次のとおり。
// - 折りたたみ時の表示件数（visibleTurnOutputs / TURN_OUTPUT_VISIBLE_LIMIT）
// - 成果物・差分レビューのプレビュー内容の取り出し（getArtifactPreviewContent / getFileChangePreviewContent）
// - プレビュー・ダウンロード可否の拡張子判定、アイコン種別（ArtifactIcon.tsx の getArtifactIconKind）
// - ワークスペース成果物を開けるかの判定と、外部 URL として開くリンク成果物の判定
// 描画を伴うテストは TurnOutputs.dom.test.tsx 側にある。
import { describe, expect, it } from 'vitest';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import {
  canOpenWorkspaceArtifact,
  getArtifactExternalUrl,
  getArtifactPreviewContent,
  getFileChangePreviewContent,
  getWorkspaceArtifactOpenBlockReason,
  isDownloadableReviewFilePath,
  isRenderedFilePath,
  TURN_OUTPUT_VISIBLE_LIMIT,
  visibleTurnOutputs,
  type TurnOutputFileChange,
} from './TurnOutputs';
import { getArtifactIconKind } from './ArtifactIcon';

describe('TurnOutputs helpers', () => {
  // 【補足】折りたたみ時は先頭 3 件だけ、展開時は全件を返すこと。残り件数（「さらに 2 件」表示）の計算も確認する。
  it('caps collapsed turn outputs at three items', () => {
    const items = [1, 2, 3, 4, 5];
    expect(visibleTurnOutputs(items, false)).toEqual([1, 2, 3]);
    expect(visibleTurnOutputs(items, true)).toEqual(items);
    expect(TURN_OUTPUT_VISIBLE_LIMIT).toBe(3);
    expect(items.length - TURN_OUTPUT_VISIBLE_LIMIT).toBe(2);
  });

  // 【補足】成果物はワークスペース相対パス、ファイル変更は絶対パスで記録される。
  // workspaceCwd を使って両者を同一ファイルと照合し、全内容差分（fullContent）の newText をプレビューに使うことを確認する。
  // `as DaemonSessionArtifact` は型アサーション（Java のキャストに近いが実行時チェックは無い）で、必要なフィールドだけのテスト用オブジェクトを作っている。
  it('uses workspace cwd when matching artifact preview content', () => {
    const artifact = {
      id: 'artifact-1',
      kind: 'html',
      workspacePath: 'reports/summary.html',
    } as DaemonSessionArtifact;
    const changes: TurnOutputFileChange[] = [
      {
        path: '/workspace/project/reports/summary.html',
        status: 'modified',
        toolCallId: 'tool-1',
        isArtifact: true,
        diffs: [
          {
            oldText: '<html>old</html>',
            newText: '<html>new</html>',
            fullContent: true,
          },
        ],
      },
    ];

    expect(
      getArtifactPreviewContent(artifact, changes, '/workspace/project'),
    ).toBe('<html>new</html>');
  });

  // 【補足】kind が 'file' でも拡張子 .md なら描画対象として扱い、Markdown の新しい内容を返すこと。
  it('uses changed Markdown content for artifact previews', () => {
    const artifact = {
      id: 'artifact-1',
      kind: 'file',
      workspacePath: 'notes.md',
    } as DaemonSessionArtifact;
    const change: TurnOutputFileChange = {
      path: '/workspace/project/notes.md',
      status: 'modified',
      toolCallId: 'tool-1',
      isArtifact: true,
      diffs: [
        {
          oldText: '# Old',
          newText: '# New',
          fullContent: true,
        },
      ],
    };

    expect(
      getArtifactPreviewContent(artifact, [change], '/workspace/project'),
    ).toBe('# New');
  });

  it('captures preview content for a parameterised-mime HTML artifact', () => {
    // normalizeArtifactMimeType maps text/html; charset=utf-8 to text/html; a
    // raw toLowerCase comparison would silently lose this inline preview.
    // 日本語
    // normalizeArtifactMimeType は text/html; charset=utf-8 を text/html に正規化する。
    // 単純な toLowerCase 比較だと、このインラインプレビューが黙って失われてしまう。
    // 【補足】パスに拡張子が無いので、MIME タイプだけで HTML と判定できることを確認するテスト。
    const artifact = {
      id: 'html-param',
      kind: 'file',
      workspacePath: 'out/page-param',
      mimeType: 'text/html; charset=utf-8',
    } as DaemonSessionArtifact;
    const change: TurnOutputFileChange = {
      path: '/workspace/project/out/page-param',
      status: 'modified',
      toolCallId: 'tool-1',
      isArtifact: true,
      diffs: [
        {
          oldText: '<html>old</html>',
          newText: '<html>new</html>',
          fullContent: true,
        },
      ],
    };

    expect(
      getArtifactPreviewContent(artifact, [change], '/workspace/project'),
    ).toBe('<html>new</html>');
  });

  it('captures preview content for an image identified by mime alone', () => {
    // The image/* mime arm renders an extensionless path; dropping that arm
    // would silently return undefined for this shape.
    // 日本語
    // image/* の MIME による分岐があるので、拡張子の無いパスでも描画対象になる。
    // その分岐を消すと、この形のデータに対して黙って undefined が返るようになる。
    const artifact = {
      id: 'image-mime',
      kind: 'image',
      workspacePath: 'out/diagram',
      mimeType: 'image/png',
    } as DaemonSessionArtifact;
    const change: TurnOutputFileChange = {
      path: '/workspace/project/out/diagram',
      status: 'modified',
      toolCallId: 'tool-1',
      isArtifact: true,
      diffs: [
        { oldText: '', newText: 'captured-image-content', fullContent: true },
      ],
    };

    expect(
      getArtifactPreviewContent(artifact, [change], '/workspace/project'),
    ).toBe('captured-image-content');
  });

  it('stays undefined for an svg mime', () => {
    // getArtifactImageMimeType deliberately excludes svg, so the preview
    // content guard must not let it through.
    // 日本語
    // getArtifactImageMimeType は意図的に svg を除外しているので、プレビュー内容のガードも svg を通してはならない。
    // 【補足】SVG はスクリプトを含められるため、インライン画像として扱わない設計と考えられる【推測】。
    const artifact = {
      id: 'svg-artifact',
      kind: 'image',
      workspacePath: 'out/diagram',
      mimeType: 'image/svg+xml',
    } as DaemonSessionArtifact;
    const change: TurnOutputFileChange = {
      path: '/workspace/project/out/diagram',
      status: 'modified',
      toolCallId: 'tool-1',
      isArtifact: true,
      diffs: [{ oldText: '', newText: '<svg/>', fullContent: true }],
    };

    expect(
      getArtifactPreviewContent(artifact, [change], '/workspace/project'),
    ).toBeUndefined();
  });

  // 【補足】差分が複数あるとき、末尾から探して最も新しい「全内容」差分（fullContent: true）を採用すること。
  // 途中の部分編集（'partial'）や古い全内容（'first'）は使わない。
  it('uses the latest full file content for review previews', () => {
    const change: TurnOutputFileChange = {
      path: 'report.html',
      status: 'modified',
      toolCallId: 'tool-1',
      isArtifact: false,
      diffs: [
        { oldText: 'old', newText: 'first', fullContent: true },
        { oldText: 'first', newText: 'partial' },
        { oldText: 'partial', newText: 'latest', fullContent: true },
      ],
    };

    expect(getFileChangePreviewContent(change)).toBe('latest');
  });

  // 【補足】拡張子判定は大文字小文字を区別しないこと、ラスタ画像（PNG 等）は対象だが SVG とソースコードは対象外であることを確認する。
  it('enables review previews for rendered documents and raster images', () => {
    expect(isRenderedFilePath('REPORT.HTML')).toBe(true);
    expect(isRenderedFilePath('notes.markdown')).toBe(true);
    expect(isRenderedFilePath('screenshots/result.PNG')).toBe(true);
    expect(isRenderedFilePath('diagram.svg')).toBe(false);
    expect(isRenderedFilePath('source.ts')).toBe(false);
  });

  // 【補足】差分レビュー画面のダウンロードは HTML と Markdown のみ。画像はプレビュー対象でもダウンロード対象ではない。
  it('enables review downloads for HTML and Markdown files', () => {
    expect(isDownloadableReviewFilePath('REPORT.HTML')).toBe(true);
    expect(isDownloadableReviewFilePath('notes.markdown')).toBe(true);
    expect(isDownloadableReviewFilePath('screenshots/result.PNG')).toBe(false);
    expect(isDownloadableReviewFilePath('source.ts')).toBe(false);
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。各行は
  // [kind, workspacePath, mimeType, 期待するアイコン種別]。kind・拡張子・MIME のどれを優先して
  // アイコンを決めるかを確認する（例: kind が 'html' でも .md なら 'md'、.docm/.xlsm もマクロ付き Office として扱う）。
  it.each([
    ['link', 'result', undefined, 'link'],
    ['html', 'result', undefined, 'html'],
    ['file', 'notes.md', undefined, 'md'],
    ['file', 'data.csv', undefined, 'csv'],
    ['document', 'report.docx', undefined, 'word'],
    ['file', 'budget.xlsx', undefined, 'spreadsheet'],
    ['pdf', 'report', undefined, 'pdf'],
    ['file', 'result', 'image/png', 'image'],
    ['file', 'result', 'video/mp4', 'video'],
    ['file', 'result', 'text/markdown; charset=utf-8', 'md'],
    ['html', 'notes.md', undefined, 'md'],
    ['file', 'report.docm', undefined, 'word'],
    ['file', 'budget.xlsm', undefined, 'spreadsheet'],
    ['file', 'photo.gif', undefined, 'image'],
    ['other', 'result', undefined, 'file'],
  ])(
    'selects the %s artifact icon for %s',
    (kind, workspacePath, mimeType, expected) => {
      expect(
        getArtifactIconKind({
          kind,
          workspacePath,
          mimeType,
          title: workspacePath,
        } as DaemonSessionArtifact),
      ).toBe(expected);
    },
  );

  // 【補足】ワークスペース保存の成果物は status が available のときだけ開ける（missing / blocked は不可）。
  // 開けない理由の文言には記録されたパスが埋め込まれること。t はテスト用の簡易翻訳関数（i18n の代用）。
  it('disables opening missing workspace artifacts', () => {
    const missing = {
      id: 'missing-1',
      kind: 'file',
      storage: 'workspace',
      status: 'missing',
      title: 'Missing report',
      workspacePath: 'w/agent/report.csv',
    } as DaemonSessionArtifact;
    const available = {
      ...missing,
      id: 'available-1',
      status: 'available',
      workspacePath: 'report.csv',
    } as DaemonSessionArtifact;
    const t = (key: string, vars?: Record<string, string | number>) =>
      key === 'turnOutputs.artifactUnavailable' && vars?.path
        ? `File not found in the workspace · ${vars.path}`
        : key;

    expect(canOpenWorkspaceArtifact(missing)).toBe(false);
    expect(canOpenWorkspaceArtifact(available)).toBe(true);
    expect(
      canOpenWorkspaceArtifact({
        ...missing,
        status: 'blocked',
      } as DaemonSessionArtifact),
    ).toBe(false);
    expect(getWorkspaceArtifactOpenBlockReason(missing, t)).toBe(
      'File not found in the workspace · w/agent/report.csv',
    );
    expect(getWorkspaceArtifactOpenBlockReason(available, t)).toBeUndefined();
  });

  // 【補足】古いデータなどで workspacePath が無い場合も、パス無し版の文言（artifactMissing）で理由を示すこと。
  it('names a missing workspace artifact even without a recorded path', () => {
    const missing = {
      id: 'missing-2',
      kind: 'file',
      storage: 'workspace',
      status: 'missing',
      title: 'Legacy missing',
    } as DaemonSessionArtifact;
    const t = (key: string) =>
      key === 'turnOutputs.artifactMissing'
        ? 'File not found in the workspace'
        : key;

    expect(canOpenWorkspaceArtifact(missing)).toBe(false);
    expect(getWorkspaceArtifactOpenBlockReason(missing, t)).toBe(
      'File not found in the workspace',
    );
  });

  // 【補足】リンク成果物を新しいページで開ける URL の判定。各行は [storage, url, 期待値]。
  // 前後空白は trim される、mailto: は許可、published はパネル側で扱うので undefined、
  // javascript: のような危険なスキームや相対パス・URL 無しも undefined になる（セキュリティ上の確認）。
  // `...(cond ? {} : { url })` は条件付きでプロパティを含めるスプレッド構文。
  it.each([
    [
      'external_url',
      'https://platform.example.com/detail?id=7',
      'https://platform.example.com/detail?id=7',
    ],
    [
      'external_url',
      '  https://example.com/detail  ',
      'https://example.com/detail',
    ],
    ['external_url', 'mailto:owner@example.com', 'mailto:owner@example.com'],
    ['published', 'https://example.com/detail', undefined],
    ['external_url', 'javascript:alert(1)', undefined],
    ['external_url', 'w/agent/report.html', undefined],
    ['external_url', undefined, undefined],
  ])(
    'opens a %s link artifact with %s in a new page',
    (storage, url, expected) => {
      expect(
        getArtifactExternalUrl({
          id: 'link-1',
          kind: 'link',
          storage,
          status: 'available',
          title: 'Detail page',
          ...(url === undefined ? {} : { url }),
        } as DaemonSessionArtifact),
      ).toBe(expected);
    },
  );

  // 【補足】kind が link 以外（ここでは html）なら、URL があってもサイドパネルで開く（外部 URL を返さない）こと。
  it('keeps non-link artifacts on the panel path', () => {
    expect(
      getArtifactExternalUrl({
        id: 'page-1',
        kind: 'html',
        storage: 'external_url',
        status: 'available',
        title: 'Published page',
        url: 'https://example.com/page',
      } as DaemonSessionArtifact),
    ).toBeUndefined();
  });
});
