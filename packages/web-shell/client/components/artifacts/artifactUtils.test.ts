// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonHttpError,
  isSessionLevelNotFound,
  type DaemonSessionArtifact,
} from '@qwen-code/sdk/daemon';
import {
  artifactDisplayName,
  artifactKindLabel,
  artifactPreviewDocument,
  loadArtifactPreviewDocument,
  downloadWorkspaceFile,
  getArtifactFreshnessKey,
  getArtifactImageMimeType,
  getArtifactTypeLabel,
  getReviewDownloadMimeType,
  isArtifactSnapshotUnavailableError,
  isDownloadOnlyWorkspaceArtifact,
  isOfficeDocumentPath,
  isExcelFile,
  isDocxFile,
  isPdfArtifact,
  isSessionNotFoundArtifactError,
  normalizePath,
  readDaemonHttpErrorInfo,
  readWorkspaceFileAsBlob,
} from './artifactUtils';

// 【補足】このファイルの役割: artifactUtils.ts（成果物 artifact 関連の共通ユーティリティ集。ArtifactPanel.tsx、
// TurnOutputs.tsx、WorkspaceArtifactLibraryPage.tsx、App.tsx などが使う）のテスト。検証の柱は次の 4 つ:
// 1. 種類判定とラベル付け（Excel/Word/PDF/画像/SVG 等、プレビュー可能か「ダウンロードのみ」か）
// 2. ワークスペースファイルのチャンク分割読み込み（サイズ上限・キャンセル・読み込み中の変更検知）とダウンロード
// 3. HTML 成果物の安全なプレビュー（CSP 付きのサンドボックス iframe に閉じ込める、危険なメタ情報の除去、
//    transcript エクスポートの外部リソースを SRI で検証して埋め込む）
// 4. daemon の HTTP エラー判定（セッション消失 404 などの識別）
// 先頭の `@vitest-environment jsdom` により DOM API（DOMParser、HTMLAnchorElement 等）が使える。

describe('artifactUtils', () => {
  // 【補足】表示名: ワークスペースパスがあればそのファイル名（'/' 区切りの末尾）、無ければタイトルを使う。
  // バックスラッシュは区切りとみなさない（POSIX パスとして扱う）ことも確認している。
  it('shows a workspace file by filename and keeps a title without a file', () => {
    expect(
      artifactDisplayName({
        title: 'Pretty name',
        workspacePath: 'reports/summary.html',
      }),
    ).toBe('summary.html');
    expect(
      artifactDisplayName({
        title: 'Pretty name',
        workspacePath: 'reports\\summary.html',
      }),
    ).toBe('reports\\summary.html');
    expect(
      artifactDisplayName({
        title: 'Table details',
      }),
    ).toBe('Table details');
    expect(
      artifactDisplayName({
        title: 'Fallback',
        workspacePath: '',
      }),
    ).toBe('Fallback');
  });

  // 【補足】各テストで vi.stubGlobal()（fetch、URL、DOMParser などのグローバルを差し替える）した内容を元に戻す。
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 【補足】プレビューの再読み込み要否を判定するキーが「状態:更新時刻:内容ハッシュ(sha256)」で作られることを確認する。
  // ハッシュが無い場合は末尾が空になる。
  it('builds a preview freshness key from status, updatedAt, and content hash', () => {
    expect(
      getArtifactFreshnessKey({
        status: 'changed',
        updatedAt: '2026-08-24T00:00:00.000Z',
        metadata: { 'qwen.workspace.sha256': 'abc' },
      }),
    ).toBe('changed:2026-08-24T00:00:00.000Z:abc');
    expect(
      getArtifactFreshnessKey({
        status: 'available',
        updatedAt: '2026-08-24T00:00:01.000Z',
      }),
    ).toBe('available:2026-08-24T00:00:01.000Z:');
  });

  // 【補足】Office 文書のラベル（Excel/Word/PowerPoint）がパスまたは種類から決まること、拡張子の大文字小文字を
  // 区別しないこと、xlsx・pdf・png・md はダウンロードのみではない（アプリ内でプレビューできる）ことを確認する。
  it('labels office documents from path or kind', () => {
    expect(artifactKindLabel('file', 'data/table.xlsx')).toBe('Excel');
    expect(artifactKindLabel('document', 'brief.docx')).toBe('Word');
    expect(artifactKindLabel('document', 'deck.pptx')).toBe('PowerPoint');
    expect(artifactKindLabel('document')).toBe('Document');
    expect(isOfficeDocumentPath('reports/a.XLSX')).toBe(true);
    expect(
      isDownloadOnlyWorkspaceArtifact({
        kind: 'file',
        workspacePath: 'a.xlsx',
      }),
    ).toBe(false);
    expect(
      isDownloadOnlyWorkspaceArtifact({
        kind: 'pdf',
        workspacePath: 'paper.pdf',
      }),
    ).toBe(false);
    expect(
      isDownloadOnlyWorkspaceArtifact({
        kind: 'image',
        workspacePath: 'photo.png',
      }),
    ).toBe(false);
    expect(
      isDownloadOnlyWorkspaceArtifact({
        kind: 'file',
        workspacePath: 'notes.md',
      }),
    ).toBe(false);
  });

  // 【補足】Excel 判定: .xlsx 拡張子、または拡張子の無い添付ファイルなら MIME タイプで判定する。
  // 旧形式 .xls や別拡張子は、MIME が Excel でも Excel 扱いしない（実際の拡張子を優先）。
  it('recognizes xlsx paths and extensionless Excel attachments', () => {
    const mime =
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    expect(isExcelFile('reports/Q3.XLSX', 'application/octet-stream')).toBe(
      true,
    );
    expect(isExcelFile('attachment-id', mime)).toBe(true);
    expect(isExcelFile(undefined, `${mime}; charset=utf-8`)).toBe(true);
    expect(isExcelFile('legacy.xls', mime)).toBe(false);
    expect(isExcelFile('notes.txt', mime)).toBe(false);
    expect(isExcelFile('attachment-id', 'application/octet-stream')).toBe(
      false,
    );
  });

  // 【補足】PDF 判定のパラメータ化テスト（%j は値を JSON で表示）。拡張子・MIME タイプ・種類（kind）のいずれかで
  // PDF と認識されること、ただし 'report.pdf?download=1#page=2' のように '?' や '#' 以降も含めて
  // パスの文字どおりの末尾で判定する（URL として解釈しない）ことを確認する。
  // 末尾の `as const` は配列をリテラル型の読み取り専用タプルとして推論させる指定。
  it.each([
    [{ workspacePath: 'reports/Q3.PDF', mimeType: 'text/markdown' }, true],
    [{ workspacePath: 'report.pdf?download=1#page=2' }, false],
    [
      {
        workspacePath: 'attachment-id',
        mimeType: 'APPLICATION/PDF; charset=binary',
      },
      true,
    ],
    [{ workspacePath: 'report', kind: 'pdf' }, true],
    [
      { workspacePath: 'notes.txt', mimeType: 'application/pdf', kind: 'pdf' },
      true,
    ],
    [{ workspacePath: 'report.docx', mimeType: 'application/pdf' }, true],
    [{ workspacePath: 'graphic.svg', mimeType: 'application/pdf' }, true],
    [{ workspacePath: 'report', mimeType: 'application/octet-stream' }, false],
  ] as const)(
    'recognizes PDF extensions, MIME types and artifact kinds: %j',
    (artifact, expected) => {
      expect(isPdfArtifact(artifact)).toBe(expected);
    },
  );

  // 【補足】'#' や '?' を含むパスでも URL のフラグメント/クエリとして切り落とさず、ファイル名の文字どおりの末尾
  // （.pdf）で PDF と判定すること。ワークスペースのファイル名には '#' や '?' を含められるため。
  it.each([
    'reports/Q3#final.pdf',
    'reports/Q3?final.PDF',
    'reports#approved/report.pdf',
    'reports?approved/report.pdf',
    'reports.xlsx#approved/report.pdf',
    'reports.xlsx?approved/report.pdf',
    'reports/report.svg#final.pdf',
    'reports/report.docx?final.pdf',
    'reports\\Q3#final.PDF',
  ])('previews the literal PDF workspace path %s', (workspacePath) => {
    expect(isPdfArtifact({ workspacePath })).toBe(true);
    expect(isExcelFile(workspacePath)).toBe(false);
    expect(
      isDownloadOnlyWorkspaceArtifact({ kind: 'document', workspacePath }),
    ).toBe(false);
  });

  // 【補足】逆に、途中に '.pdf' があっても実際の末尾が .svg / .docm ならば PDF とみなさず、MIME が PDF でも
  // ダウンロードのみ扱いにする（偽装した拡張子でプレビューに通さない）。
  it.each(['reports/report.pdf#final.svg', 'reports/report.pdf?final.docm'])(
    'keeps the actual non-PDF suffix download-only: %s',
    (workspacePath) => {
      expect(isPdfArtifact({ workspacePath })).toBe(false);
      expect(
        isDownloadOnlyWorkspaceArtifact({
          workspacePath,
          mimeType: 'application/pdf',
        }),
      ).toBe(true);
    },
  );

  // 【補足】ディレクトリ名に '.pdf' を含んでいても、実際のファイル名（report.xlsx）で Excel と判定することを確認する。
  it('keeps Excel classification on the actual filename', () => {
    const workspacePath = 'reports.pdf#approved/report.xlsx';
    expect(isPdfArtifact({ workspacePath })).toBe(false);
    expect(isExcelFile(workspacePath)).toBe(true);
    expect(isDownloadOnlyWorkspaceArtifact({ workspacePath })).toBe(false);
  });

  // 【補足】DOCX 判定: 拡張子（大文字含む・'#' '?' を含むファイル名でも文字どおりの末尾）または拡張子の無い添付の
  // MIME タイプ（大文字・パラメータ付きでも可）で DOCX と認識し、プレビュー可能になることを確認する。
  it.each([
    ['reports/Report.DOCX', 'application/octet-stream'],
    ['reports/Q3#final.docx', undefined],
    ['reports/Q3?final.docx', undefined],
    ['reports.xlsx#approved/report.docx', undefined],
    ['reports/report.svg#final.docx', undefined],
    [
      'attachment-id',
      'APPLICATION/VND.OPENXMLFORMATS-OFFICEDOCUMENT.WORDPROCESSINGML.DOCUMENT; charset=binary',
    ],
  ])('previews the literal DOCX file %s', (workspacePath, mimeType) => {
    expect(isDocxFile(workspacePath, mimeType)).toBe(true);
    expect(
      isDownloadOnlyWorkspaceArtifact({
        kind: 'document',
        workspacePath,
        mimeType,
      }),
    ).toBe(false);
  });

  // 【補足】実際の拡張子が .doc/.docm/.dotx/.pdf 等の場合は、DOCX の MIME が付いていても DOCX 扱いしない。
  // .docm はマクロ付き文書なので特に安全上プレビュー対象から外す必要がある【推測】。
  it.each([
    'report.doc',
    'report.docm',
    'report.dotx',
    'report.pdf',
    'report.docx#final.svg',
    'report.docx?final.doc',
  ])(
    'does not override the actual suffix of %s with DOCX MIME',
    (workspacePath) => {
      expect(
        isDocxFile(
          workspacePath,
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        ),
      ).toBe(false);
    },
  );

  // 【補足】MIME が SVG の場合や、拡張子も MIME も判別できない一般の document は DOCX プレビューに回さず
  // ダウンロードのみにすることを確認する。
  it('keeps SVG metadata and generic document kinds outside DOCX preview', () => {
    expect(
      isDownloadOnlyWorkspaceArtifact({
        workspacePath: 'report.docx',
        mimeType: 'image/svg+xml',
      }),
    ).toBe(true);
    expect(isDocxFile('attachment-id', 'application/octet-stream')).toBe(false);
    expect(
      isDownloadOnlyWorkspaceArtifact({
        kind: 'document',
        workspacePath: 'attachment-id',
      }),
    ).toBe(true);
  });

  // 【補足】ラベルは成果物の kind より、認識できたファイル形式（Markdown/HTML/Image/PDF）を優先する。
  // 認識できない拡張子なら kind（'file'）をそのまま使う。
  it('prefers recognized file types before the artifact kind', () => {
    expect(artifactKindLabel('file', 'todolist.md')).toBe('Markdown');
    expect(artifactKindLabel('file', 'preview.html')).toBe('HTML');
    expect(artifactKindLabel('file', 'photo.png')).toBe('Image');
    expect(artifactKindLabel('link', 'report.pdf?download=1')).toBe('PDF');
    expect(artifactKindLabel('file', 'unknown.custom')).toBe('file');
  });

  // 【補足】kind が 'document' の Markdown・HTML（拡張子または MIME で判定）はプレビュー可能であることを確認する。
  it.each([
    { workspacePath: 'notes.md' },
    { workspacePath: 'notes.markdown' },
    { workspacePath: 'notes', mimeType: 'text/markdown' },
    { workspacePath: 'notes', mimeType: 'text/markdown; charset=utf-8' },
    { workspacePath: 'report.html' },
    { workspacePath: 'report.htm' },
    { workspacePath: 'report', mimeType: 'text/html' },
    { workspacePath: 'report', mimeType: 'text/html; charset=utf-8' },
  ])('previews document-classified text artifacts', (artifact) => {
    expect(
      isDownloadOnlyWorkspaceArtifact({ kind: 'document', ...artifact }),
    ).toBe(false);
  });

  // 【補足】kind が 'document' でもラスター画像（PNG 等）はプレビュー可能であることを確認する。
  it.each([
    { workspacePath: 'photo.png' },
    { workspacePath: 'photo', mimeType: 'image/png' },
  ])('previews document-classified raster image artifacts', (artifact) => {
    expect(
      isDownloadOnlyWorkspaceArtifact({ kind: 'document', ...artifact }),
    ).toBe(false);
  });

  // 【補足】SVG はスクリプトを埋め込めるため、kind や MIME に関係なく常にダウンロードのみにすることを確認する。
  it.each([
    ['document', 'graphic.svg', 'image/svg+xml'],
    ['image', 'graphic.svg', 'image/svg+xml'],
    ['file', 'graphic.svg', 'image/svg+xml'],
    ['image', 'graphic.svg', 'image/png'],
    ['image', 'graphic.svg', 'text/html'],
    ['file', 'graphic', 'image/svg+xml'],
  ])('keeps SVG artifacts download-only', (kind, workspacePath, mimeType) => {
    expect(
      isDownloadOnlyWorkspaceArtifact({ kind, workspacePath, mimeType }),
    ).toBe(true);
  });

  // 【補足】ダウンロードのみの拡張子（.doc/.docm/.svg/.xls/.mp4）に、プレビュー可能な MIME（HTML/PDF/PNG）を
  // 付けても上書きされないこと。MIME の偽装でプレビューさせる抜け道を塞ぐ。
  it.each([
    ['report.doc', 'text/html'],
    ['report.docm', 'application/pdf'],
    ['graphic.svg', 'application/pdf'],
    ['report.xls', 'image/png'],
    ['clip.mp4', 'image/png'],
  ])(
    'does not let previewable MIME types override download-only paths',
    (workspacePath, mimeType) => {
      expect(isDownloadOnlyWorkspaceArtifact({ workspacePath, mimeType })).toBe(
        true,
      );
    },
  );

  // 【補足】stat でディレクトリと分かったら、バイト読み込みを一切せずにエラーにすることを確認する。
  it('rejects directory stats before reading bytes', async () => {
    const readFileBytes = vi.fn();
    const statFile = vi.fn().mockResolvedValue({
      sizeBytes: 0,
      modifiedMs: 1,
      type: 'directory',
    });

    await expect(
      readWorkspaceFileAsBlob(
        readFileBytes,
        'exports',
        'application/octet-stream',
        {
          statFile,
        },
      ),
    ).rejects.toThrow('Directories cannot be opened');
    expect(readFileBytes).not.toHaveBeenCalled();
  });

  // 【補足】normalizePath が '..' や '.' を解決すること、先頭の '..'（ルートより上）はそのまま残すことを確認する。
  it('resolves parent path segments', () => {
    expect(normalizePath('src/foo/../bar.ts')).toBe('src/bar.ts');
    expect(normalizePath('/workspace/app/../app/src/./main.ts')).toBe(
      '/workspace/app/src/main.ts',
    );
    expect(normalizePath('../outside/file.ts')).toBe('../outside/file.ts');
  });

  // 【補足】種類ラベルは metadata.artifactType があればそれを優先する。
  it('prefers the artifact type from metadata', () => {
    const artifact = {
      kind: 'other',
      metadata: { artifactType: 'Diagram' },
    } as DaemonSessionArtifact;

    expect(getArtifactTypeLabel(artifact)).toBe('Diagram');
  });

  // 【補足】metadata が無ければ kind のラベルにフォールバックする。
  it('falls back to the artifact kind label without metadata', () => {
    const artifact = { kind: 'other' } as DaemonSessionArtifact;

    expect(getArtifactTypeLabel(artifact)).toBe('other');
  });

  // 【補足】画像プレビュー用の MIME 判定: MIME のパラメータを落とし、拡張子からも推定し、'image/jpg' を正規の
  // 'image/jpeg' に直す。SVG（スクリプト実行の危険がある）は拡張子が .jpg でも画像扱いしない（undefined）。
  it('detects safe raster image artifacts from MIME type or path', () => {
    expect(
      getArtifactImageMimeType({
        mimeType: 'image/webp; charset=binary',
      } as DaemonSessionArtifact),
    ).toBe('image/webp');
    expect(
      getArtifactImageMimeType({
        workspacePath: 'images/photo.JPG',
      } as DaemonSessionArtifact),
    ).toBe('image/jpeg');
    expect(
      getArtifactImageMimeType({
        mimeType: 'image/svg+xml',
        workspacePath: 'diagram.jpg',
      } as DaemonSessionArtifact),
    ).toBeUndefined();
    expect(
      getArtifactImageMimeType({
        mimeType: 'image/jpg',
      } as DaemonSessionArtifact),
    ).toBe('image/jpeg');
  });

  // 【補足】レビュー成果物のダウンロード時の MIME を拡張子（大文字小文字を区別しない）から HTML/Markdown に決める。
  it('maps review downloads to HTML or Markdown by extension', () => {
    expect(getReviewDownloadMimeType('report.html')).toBe('text/html');
    expect(getReviewDownloadMimeType('report.htm')).toBe('text/html');
    expect(getReviewDownloadMimeType('REPORT.HTML')).toBe('text/html');
    expect(getReviewDownloadMimeType('notes.md')).toBe('text/markdown');
    expect(getReviewDownloadMimeType('notes.markdown')).toBe('text/markdown');
  });

  // 【補足】チャンク分割読み込みの終了条件: daemon が truncated: true を返し続けても、stat で得たファイルサイズ
  // （5 バイト）に達したら読み込みを止める。各チャンクは 256 KiB 上限・offset 指定で要求されること、
  // 読み込み前後で stat を 2 回呼ぶ（途中で変更されていないか確認する）ことも検証する。
  // mockResolvedValueOnce は呼び出しごとに異なる戻り値を順に返すモック設定。
  it('stops at the file size even when byte windows stay truncated', async () => {
    const statFile = vi.fn().mockResolvedValue({
      sizeBytes: 5,
      modifiedMs: 1,
    });
    const readFileBytes = vi
      .fn()
      .mockResolvedValueOnce({
        contentBase64: btoa('ab'),
        offset: 0,
        returnedBytes: 2,
        sizeBytes: 5,
        truncated: true,
      })
      .mockResolvedValueOnce({
        contentBase64: btoa('cde'),
        offset: 2,
        returnedBytes: 3,
        sizeBytes: 5,
        truncated: true,
      });

    const blob = await readWorkspaceFileAsBlob(
      readFileBytes,
      'photo.jpg',
      'image/jpeg',
      { statFile },
    );

    expect(blob).toMatchObject({ size: 5, type: 'image/jpeg' });
    expect(statFile).toHaveBeenCalledTimes(2);
    expect(readFileBytes).toHaveBeenNthCalledWith(1, 'photo.jpg', {
      offset: 0,
      maxBytes: 256 * 1024,
    });
    expect(readFileBytes).toHaveBeenNthCalledWith(2, 'photo.jpg', {
      offset: 2,
      maxBytes: 256 * 1024,
    });
  });

  // 【補足】isCancelled コールバックが true を返したら、次のチャンクを読まずに 'cancelled' エラーで中断することを確認する
  // （プレビューを閉じた・別ファイルに切り替えた場合に無駄な読み込みを続けないため）。
  it('stops reading image chunks after cancellation', async () => {
    let cancelled = false;
    const statFile = vi.fn().mockResolvedValue({
      sizeBytes: 5,
      modifiedMs: 1,
    });
    const readFileBytes = vi.fn().mockImplementation(async () => {
      cancelled = true;
      return {
        contentBase64: btoa('ab'),
        offset: 0,
        returnedBytes: 2,
        sizeBytes: 5,
      };
    });

    await expect(
      readWorkspaceFileAsBlob(readFileBytes, 'photo.jpg', 'image/jpeg', {
        statFile,
        isCancelled: () => cancelled,
      }),
    ).rejects.toThrow('cancelled');
    expect(readFileBytes).toHaveBeenCalledTimes(1);
  });

  // 【補足】stat のサイズが maxBytes（プレビュー上限）を超えていたら、読み込む前に 'too large' で拒否することを確認する。
  it('rejects images larger than the configured preview limit', async () => {
    const statFile = vi.fn().mockResolvedValue({
      sizeBytes: 5,
      modifiedMs: 1,
    });
    const readFileBytes = vi.fn().mockResolvedValue({
      contentBase64: btoa('ab'),
      offset: 0,
      returnedBytes: 2,
      sizeBytes: 5,
    });

    await expect(
      readWorkspaceFileAsBlob(readFileBytes, 'photo.jpg', 'image/jpeg', {
        statFile,
        maxBytes: 4,
      }),
    ).rejects.toThrow('too large');
    expect(readFileBytes).not.toHaveBeenCalled();
  });

  // 【補足】ダウンロード処理の検証。Blob URL を作って一時的な <a download> 要素をクリックするが:
  // (1) クリック時は要素が DOM に接続されている、(2) クリック後は要素を取り除く、
  // (3) ホストページ（Web Shell を埋め込んだ側）の window の click ハンドラーに横取りされない、
  // (4) Blob URL はすぐには revoke（解放）せず、タイマー経過後に解放する（ブラウザーがダウンロードを
  //     開始する前に URL を無効化しないため）。vi.useFakeTimers() で時間経過を制御している。
  it('downloads without host link interception and retains the URL until the browser can consume it', async () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn().mockReturnValue('blob:workspace-file');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    const hostClick = vi.fn((event: Event) => event.preventDefault());
    window.addEventListener('click', hostClick);
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        expect(this.isConnected).toBe(true);
        expect(this.href).toBe('blob:workspace-file');
        expect(
          this.dispatchEvent(
            new Event('click', { bubbles: true, cancelable: true }),
          ),
        ).toBe(true);
      });
    try {
      await downloadWorkspaceFile(
        {
          stat: vi.fn().mockResolvedValue({ sizeBytes: 2, modifiedMs: 1 }),
          readFileBytes: vi.fn().mockResolvedValue({
            contentBase64: btoa('ab'),
            offset: 0,
            returnedBytes: 2,
            sizeBytes: 2,
          }),
        },
        'reports/result.txt',
        'text/plain',
      );
      expect(click).toHaveBeenCalledOnce();
      expect(document.querySelector('a[download="result.txt"]')).toBeNull();
      expect(hostClick).not.toHaveBeenCalled();
      expect(revokeObjectURL).not.toHaveBeenCalled();
      vi.runAllTimers();
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:workspace-file');
    } finally {
      window.removeEventListener('click', hostClick);
      click.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】既定の Blob 上限（100 MiB）を超えるファイルは、読み込む前にダウンロードを拒否することを確認する
  // （ブラウザーのメモリに全体を載せるため）。
  it('rejects downloads larger than the default Blob limit', async () => {
    const readFileBytes = vi.fn();
    const stat = vi.fn().mockResolvedValue({
      sizeBytes: 100 * 1024 * 1024 + 1,
      modifiedMs: 1,
    });

    await expect(
      downloadWorkspaceFile({ readFileBytes, stat }, 'video.mp4'),
    ).rejects.toThrow('too large');
    expect(readFileBytes).not.toHaveBeenCalled();
  });

  // 【補足】読み込み前後の stat で modifiedMs（更新時刻）が変わったら、異なる版のファイルのチャンクを
  // 継ぎ合わせた壊れたデータになるため 'changed while loading' エラーにすることを確認する。
  it('rejects chunks read across different file versions', async () => {
    const statFile = vi
      .fn()
      .mockResolvedValueOnce({ sizeBytes: 2, modifiedMs: 1 })
      .mockResolvedValueOnce({ sizeBytes: 2, modifiedMs: 2 });
    const readFileBytes = vi.fn().mockResolvedValue({
      contentBase64: btoa('ab'),
      offset: 0,
      returnedBytes: 2,
      sizeBytes: 2,
    });

    await expect(
      readWorkspaceFileAsBlob(readFileBytes, 'photo.jpg', 'image/jpeg', {
        statFile,
      }),
    ).rejects.toThrow('changed while loading');
    expect(statFile).toHaveBeenCalledTimes(2);
  });

  // 【補足】HTML プレビューの二重構造の検証: 外側（親）文書はスクリプトを持たず CSP で frame-src 'none' 等を
  // 指定し、ユーザーの HTML は sandbox="allow-scripts"（allow-same-origin なし = オリジンが不透明）の
  // 子 iframe の srcdoc に入れる。これでユーザーのスクリプトは動くが Web Shell 本体には触れられない。
  // タイトルの引用符や山括弧が正しくエスケープされることも確認する。
  it('keeps user HTML inside an opaque child with a restrictive parent policy', () => {
    const title = 'Page "quoted" <title>';
    const output = artifactPreviewDocument(
      '<p>Hello</p><script>let n=0</script>',
      title,
    );
    const parent = new DOMParser().parseFromString(output, 'text/html');
    const child = parent.querySelector('iframe')!;
    expect(parent.querySelector('script')).toBeNull();
    expect(parent.querySelector('meta')?.content).toContain("frame-src 'none'");
    expect(child.title).toBe(title);
    expect(child.getAttribute('sandbox')).toBe('allow-scripts');
    expect(child.srcdoc).toContain('<p>Hello</p><script>let n=0</script>');
    expect(child.srcdoc).toContain("default-src 'none'");
  });

  // 【補足】ユーザー HTML 内の危険なメタ情報を除去すること: 独自の CSP（report-uri で外部へ通報させる）や
  // meta refresh（外部サイトへの自動遷移）、noscript 内に隠した refresh を取り除き、
  // プレビュー用の CSP（default-src 'none' と インラインスクリプトのみ許可）を注入する。
  it('injects preview CSP and strips unsafe metadata', () => {
    const wrapped = artifactPreviewDocument(
      `
      <html>
        <head>
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; report-uri https://example.com/report">
          <meta http-equiv="refresh" content="0; url=https://example.com">
        </head>
        <body>
          <noscript><meta http-equiv="refresh" content="0; url=https://example.com"></noscript>
          <p>Hello</p>
        </body>
      </html>
    `,
      'Preview',
    );
    const output = new DOMParser()
      .parseFromString(wrapped, 'text/html')
      .querySelector('iframe')!.srcdoc;

    expect(output).toContain('Content-Security-Policy');
    expect(output).toContain("default-src 'none'");
    expect(output).toContain("script-src 'unsafe-inline'");
    expect(output).not.toContain('report-uri');
    expect(output).not.toMatch(/http-equiv=["']?refresh/i);
    expect(output).not.toMatch(/<noscript\b/i);
    expect(output).toContain('<p>Hello</p>');
  });

  // 【補足】通常の HTML では DOMParser による解析が 1 回だけで、外部リソースの fetch を一切しないことを確認する
  // （エクスポート文書用の特別処理が通常の HTML に誤って働かないこと）。
  it('parses ordinary HTML only once without fetching resources', async () => {
    const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      await loadArtifactPreviewDocument(
        '<p>Hello</p>',
        'Preview',
        new AbortController().signal,
      );
      expect(parse).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  // 【補足】transcript エクスポート文書のプレビュー。エクスポート HTML は unpkg.com 上の同じバージョンの
  // JS/CSS を参照するが、プレビューの CSP は外部通信を禁止するため、Web Shell が代わりに fetch して
  // data: URL として埋め込む。その際の安全条件を検証する:
  // - fetch するのは id 付きの決まったリソース（js と css の 2 つ）だけで、SRI（integrity: サブリソース
  //   完全性ハッシュ）を指定し、Cookie 送信なし・リファラーなし・リダイレクト禁止で取得する
  // - 親子どちらの CSP にも unpkg.com を許可しない（data: とインラインのみ）
  // - バージョン違い（latest、0.23.3、接尾辞付き）、偽ドメイン、クエリ付き、integrity 欠落、
  //   別ファイル名のリソースは 'Unsupported export preview resource' で拒否し、fetch もしない
  // __WEB_SHELL_VERSION__ はビルド時に埋め込まれるバージョン定数をテスト用に差し替えたもの。
  it('loads only exact export resources with SRI and embeds them in offline frames', async () => {
    vi.stubGlobal('__WEB_SHELL_VERSION__', '0.23.4');
    const base = 'https://unpkg.com/@qwen-code/qwen-code@0.23.4/';
    const integrity = `sha384-${'a'.repeat(64)}`;
    const html = `<script id="transcript-document" type="application/json">{}</script>
      <script id="transcript-renderer" integrity="${integrity}" crossorigin="anonymous" src="${base}export-transcript-document.js"></script>
      <link id="transcript-stylesheet" rel="stylesheet" integrity="${integrity}" href="${base}export-transcript-document.css">
      <script src="${base}export-transcript-document.js?probe=blocked"></script>`;
    const fetchMock = vi
      .fn()
      .mockImplementation(async () => new Response('verified bytes'));
    vi.stubGlobal('fetch', fetchMock);
    const signal = new AbortController().signal;
    const parent = new DOMParser().parseFromString(
      await loadArtifactPreviewDocument(html, 'Export', signal),
      'text/html',
    );
    const child = new DOMParser().parseFromString(
      parent.querySelector('iframe')!.srcdoc,
      'text/html',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const extension of ['js', 'css']) {
      expect(fetchMock).toHaveBeenCalledWith(
        `${base}export-transcript-document.${extension}`,
        {
          integrity,
          signal,
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          redirect: 'error',
        },
      );
    }
    for (const document of [parent, child]) {
      const policy = document.querySelector('meta')!.content;
      expect(policy).toContain("script-src 'unsafe-inline' data:;");
      expect(policy).toContain("style-src 'unsafe-inline' data:;");
      expect(policy).toContain("default-src 'none'");
      expect(policy).not.toContain('unpkg.com');
    }
    expect(
      child.querySelector('#transcript-renderer')?.getAttribute('src'),
    ).toBe(`data:text/javascript;base64,${btoa('verified bytes')}`);
    expect(
      child.querySelector('#transcript-stylesheet')?.getAttribute('href'),
    ).toBe(`data:text/css;base64,${btoa('verified bytes')}`);
    for (const { invalid, blockedExtension } of [
      { invalid: html.replace('0.23.4/', 'latest/'), blockedExtension: 'js' },
      {
        invalid: html.replace('0.23.4/', '0.23.4-secret-data/'),
        blockedExtension: 'js',
      },
      { invalid: html.replace('0.23.4/', '0.23.3/'), blockedExtension: 'js' },
      {
        invalid: html.replace('unpkg.com/', 'unpkg.com.evil.example/'),
        blockedExtension: 'js',
      },
      { invalid: html.replace('.js"', '.js?x=1"'), blockedExtension: 'js' },
      {
        invalid: html.replace(`integrity="${integrity}"`, ''),
        blockedExtension: 'js',
      },
      {
        invalid: html.replace('export-transcript-document.css', 'evil.css'),
        blockedExtension: 'css',
      },
      {
        invalid: html.replace(
          `rel="stylesheet" integrity="${integrity}"`,
          'rel="stylesheet"',
        ),
        blockedExtension: 'css',
      },
    ]) {
      fetchMock.mockClear();
      await expect(
        loadArtifactPreviewDocument(invalid, 'Export', signal),
      ).rejects.toThrow('Unsupported export preview resource');
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).endsWith(`.${blockedExtension}`),
        ),
      ).toBe(false);
    }
  });

  // 【補足】JS と CSS を並行して fetch する際、片方（JS）が失敗したら、もう片方（CSS）の fetch も
  // AbortSignal 経由で中断することを確認する（不要な通信を残さないため）。
  it('aborts the sibling asset fetch when one arm rejects', async () => {
    vi.stubGlobal('__WEB_SHELL_VERSION__', '0.23.4');
    const base = 'https://unpkg.com/@qwen-code/qwen-code@0.23.4/';
    const integrity = `sha384-${'a'.repeat(64)}`;
    const html = `<script id="transcript-document" type="application/json">{}</script>
      <script id="transcript-renderer" integrity="${integrity}" src="${base}export-transcript-document.js"></script>
      <link id="transcript-stylesheet" rel="stylesheet" integrity="${integrity}" href="${base}export-transcript-document.css">`;
    let cssSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(
      async (url: unknown, init?: RequestInit): Promise<Response> => {
        if (String(url).endsWith('.js')) {
          throw new TypeError('Integrity mismatch');
        }
        cssSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve, reject) => {
          cssSignal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
          setTimeout(() => resolve(new Response('css')), 10);
        });
      },
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      loadArtifactPreviewDocument(html, 'Export', new AbortController().signal),
    ).rejects.toThrow('Integrity mismatch');
    expect(cssSignal?.aborted).toBe(true);
  });

  // 【補足】SRI の整合性チェックが失敗（fetch が reject）したら、エクスポート文書を表示せずにエラーにする。
  it('does not render an export when its resource integrity check fails', async () => {
    vi.stubGlobal('__WEB_SHELL_VERSION__', '0.23.4');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new TypeError('Integrity mismatch')),
    );
    const html = `<script id="transcript-document" type="application/json">{}</script><script id="transcript-renderer" integrity="sha384-${'a'.repeat(64)}" src="https://unpkg.com/@qwen-code/qwen-code@0.23.4/export-transcript-document.js"></script>`;
    await expect(
      loadArtifactPreviewDocument(html, 'Export', new AbortController().signal),
    ).rejects.toThrow('Integrity mismatch');
  });

  // 【補足】DOMParser が使えない環境（グローバルを undefined に差し替えて模倣）でも、文字列処理による
  // フォールバックで同じ無害化（CSP 注入・危険なメタ情報除去）が行われることを確認する。
  it('uses the same sanitization when DOMParser is unavailable', () => {
    const parser = new DOMParser();
    vi.stubGlobal('DOMParser', undefined);

    const wrapped = artifactPreviewDocument(
      `
      <meta http-equiv="Content-Security-Policy" content="report-uri https://example.com/report">
      <noscript><meta http-equiv="refresh" content="0; url=https://example.com"></noscript>
      <meta http-equiv="refresh" content="0; url=https://example.com">
      <p>Hello</p>
    `,
      'Preview',
    );
    const output = parser
      .parseFromString(wrapped, 'text/html')
      .querySelector('iframe')!.srcdoc;

    expect(output).toContain('Content-Security-Policy');
    expect(output).toContain("default-src 'none'");
    expect(output).toContain("script-src 'unsafe-inline'");
    expect(output).not.toContain('report-uri');
    expect(output).not.toMatch(/http-equiv=["']?refresh/i);
    expect(output).not.toMatch(/<noscript\b/i);
    expect(output).toContain('<p>Hello</p>');
  });

  // 【補足】artifactUtils の isSessionNotFoundArtifactError は、SDK の DaemonHttpError クラスを実行時に import せずに
  // （バンドルを軽くするため【推測】）同等の判定をする。SDK 側の isSessionLevelNotFound と同じ結果になることを
  // 表形式のケースで検証する: セッション単位の 404（toolCallId が無い/null）だけが true で、サブエージェントの
  // 404（toolCallId が文字列）や他のステータス・コード、status を持つだけの普通の Error は false。
  // readDaemonHttpErrorInfo（status・code・message の抽出）と isArtifactSnapshotUnavailableError も確認する。
  it('matches DaemonHttpError and isSessionLevelNotFound semantics without importing daemon runtime classes', () => {
    const plainWithStatus = Object.assign(new Error('not daemon'), {
      status: 404,
      body: { code: 'session_not_found' },
    });
    const cases: Array<{ label: string; error: unknown; expected: boolean }> = [
      {
        label: 'session-level 404',
        error: new DaemonHttpError(404, { code: 'session_not_found' }, 'gone'),
        expected: true,
      },
      {
        label: 'session-level 404 with null toolCallId',
        error: new DaemonHttpError(
          404,
          { code: 'session_not_found', toolCallId: null },
          'gone',
        ),
        expected: true,
      },
      {
        label: 'subagent 404 with string toolCallId',
        error: new DaemonHttpError(
          404,
          { code: 'session_not_found', toolCallId: 'call-1' },
          'subagent gone',
        ),
        expected: false,
      },
      {
        label: 'non-404 status',
        error: new DaemonHttpError(500, { code: 'session_not_found' }, 'boom'),
        expected: false,
      },
      {
        label: 'different 404 code',
        error: new DaemonHttpError(
          404,
          { code: 'artifact_snapshot_unavailable' },
          'missing',
        ),
        expected: false,
      },
      {
        label: 'plain Error with status 404',
        error: plainWithStatus,
        expected: false,
      },
      {
        label: 'non-Error string',
        error: 'session_not_found',
        expected: false,
      },
    ];

    for (const entry of cases) {
      expect({
        label: entry.label,
        result: isSessionNotFoundArtifactError(entry.error),
      }).toEqual({ label: entry.label, result: entry.expected });
      expect({
        label: entry.label,
        result: isSessionNotFoundArtifactError(entry.error),
      }).toEqual({
        label: entry.label,
        result: isSessionLevelNotFound(entry.error),
      });
    }

    expect(
      readDaemonHttpErrorInfo(
        new DaemonHttpError(
          404,
          {
            code: 'artifact_snapshot_unavailable',
            message: 'snapshot evicted',
          },
          'fallback',
        ),
      ),
    ).toEqual({
      status: 404,
      code: 'artifact_snapshot_unavailable',
      message: 'snapshot evicted',
    });
    expect(
      isArtifactSnapshotUnavailableError(
        new DaemonHttpError(
          404,
          { code: 'artifact_snapshot_unavailable' },
          'missing',
        ),
      ),
    ).toBe(true);
    expect(readDaemonHttpErrorInfo(plainWithStatus)).toEqual({
      message: 'not daemon',
    });

    // Recognizes an error whose prototype chain is broken while preserving
    // `name === 'DaemonHttpError'` (intentionally diverges from
    // `isSessionLevelNotFound`, which uses `instanceof DaemonHttpError`).
    // プロトタイプチェーンが壊れていても `name === 'DaemonHttpError'` を保っているエラーは認識する
    // （`instanceof DaemonHttpError` を使う `isSessionLevelNotFound` とは意図的に挙動を変えている）。
    // 【補足】別バンドルに読み込まれた同名クラスのインスタンスなど、instanceof が効かないケースを想定している。
    const foreignClassError = Object.assign(new Error('gone'), {
      name: 'DaemonHttpError',
      status: 404,
      body: { code: 'session_not_found' },
    });
    expect(isSessionNotFoundArtifactError(foreignClassError)).toBe(true);
    expect(readDaemonHttpErrorInfo(foreignClassError)).toEqual({
      status: 404,
      code: 'session_not_found',
      message: 'gone',
    });
  });
});
