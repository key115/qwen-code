// 【補足】このファイルの役割: ワークスペース上の大きな PDF を、ファイル全体をダウンロードせずに
// 必要なバイト範囲だけ daemon から読み込んで 1 ページずつ <canvas> に描画するプレビュー。
// PDF.js（pdfjs-dist）の PDFDataRangeTransport（範囲読み込み用のトランスポート）を使い、
// PDF.js が要求した範囲を workspaceActions.readFileBytes(offset, maxBytes) でチャンク単位に読む。
// ArtifactPanel.tsx から lazy(() => import('./WorkspacePdfRangePreview')) で遅延読み込みされる
// （PDF.js は大きいため、必要になるまでバンドルを読み込まない）。
// 「全体を開く」ボタン（onOpenFull）で通常の全体読み込みプレビューに切り替えられる。
// 【補足】import の `?url` / `?worker&inline` は Vite（ビルドツール）の拡張構文で、それぞれ
// 「ファイルの URL を得る」「Web Worker をバンドルにインライン化して生成クラスを得る」という意味。

import { useEffect, useRef, useState } from 'react';
import {
  getDocument,
  PDFDataRangeTransport,
  PDFWorker,
  type PDFDocumentProxy,
  type RenderTask,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import jbig2Url from 'pdfjs-dist/wasm/jbig2.wasm?url';
import openJpegUrl from 'pdfjs-dist/wasm/openjpeg.wasm?url';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { Button } from '../ui/button';
import type { ArtifactWorkspaceActions } from './useArtifactWorkspaceTarget';
import PdfWorker from './pdf-preview.worker?worker&inline';

// 【補足】1 回の読み込み単位（256 KiB）。PDF.js の rangeChunkSize にも同じ値を渡して要求範囲を揃える。
const CHUNK_BYTES = 256 * 1024;

// 【補足】props:
// - workspacePath: 表示する PDF のワークスペース内パス。
// - workspaceActions: stat（サイズ・更新時刻の取得）と readFileBytes（範囲読み込み）だけを使う。
// - initialStat: 開いた時点のサイズと更新時刻。読み込み中にファイルが変わったら検出してエラーにする。
// - onOpenFull: 範囲読み込みをやめて全体を開く。
export default function WorkspacePdfRangePreview({
  workspacePath,
  workspaceActions,
  initialStat,
  onOpenFull,
}: {
  workspacePath: string;
  workspaceActions: Pick<ArtifactWorkspaceActions, 'stat' | 'readFileBytes'>;
  initialStat: { sizeBytes: number; modifiedMs: number };
  onOpenFull: () => void;
}) {
  const { t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [document, setDocument] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [readyPage, setReadyPage] = useState(0);
  const [error, setError] = useState<string>();

  // 【補足】PDF 文書の読み込みエフェクト（パスや初期 stat が変わるたびにやり直す）。処理の流れ:
  // 1. 専用の Web Worker（PdfWorker）を起動し、PDF.js の PDFWorker にポートとして渡す。
  // 2. PDFDataRangeTransport を作り、PDF.js からの範囲要求（requestDataRange）を readRange() で処理する。
  // 3. getDocument() で読み込みを開始し、完了したら document state に保存する（描画は別エフェクト）。
  // 4. クリーンアップ（dispose）で読み込みタスク・Worker を破棄する。disposed フラグで破棄後の
  //    非同期処理が state を更新しないようにする。
  useEffect(() => {
    let disposed = false;
    let port: Worker | undefined;
    let worker: PDFWorker | undefined;
    let loading: ReturnType<typeof getDocument> | undefined;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      if (loading) {
        void loading
          .destroy()
          .catch(() => undefined)
          .finally(() => {
            worker?.destroy();
            port?.terminate();
          });
      } else {
        worker?.destroy();
        port?.terminate();
      }
    };
    // 【補足】エラーを表示して全リソースを破棄する。最初の 1 回だけ有効（以後は disposed で無視）。
    const fail = (reason: unknown) => {
      if (disposed) return;
      setError(extractErrorDetail(reason));
      dispose();
    };

    // 【補足】PDF.js が追加リソース（CMap フォント対応表・画像デコード用 WASM）を取得するときに使う
    // ファクトリ（getDocument の BinaryDataFactory に渡す）。外部 CMap は取得せずエラーにし、
    // WASM はバンドル済みの jbig2 / openjpeg だけを許可する。任意の外部 URL へのアクセスを防ぐ意図【推測】。
    class PdfResources {
      async fetch({ kind, filename }: { kind: string; filename: string }) {
        if (kind === 'cMapUrl') {
          const error = new Error(t('pdf.externalFontMap'));
          fail(error);
          throw error;
        }
        const url =
          kind === 'wasmUrl' &&
          (filename === 'jbig2.wasm'
            ? jbig2Url
            : filename === 'openjpeg.wasm'
              ? openJpegUrl
              : undefined);
        if (!url) throw new Error(`PDF resource is unavailable: ${filename}`);
        const response = await fetch(url);
        if (!response.ok)
          throw new Error(`Could not load PDF resource: ${filename}`);
        return new Uint8Array(await response.arrayBuffer());
      }
    }

    const { sizeBytes, modifiedMs } = initialStat;

    // 【補足】[begin, end) のバイト範囲を CHUNK_BYTES ずつ読み、PDF.js に渡す。
    // - readFileBytes は Base64 で返すため atob() でバイナリ文字列に戻し、1 バイトずつ Uint8Array に詰める。
    // - 各チャンクでファイルサイズ・オフセット・返却バイト数を検証し、途中でファイルが変わっていたらエラー。
    // - 最後に stat でサイズと更新時刻を再確認してから onDataRange() で PDF.js に渡す
    //   （異なる版の断片を混ぜて壊れた描画をしないため）。
    async function readRange(begin: number, end: number) {
      const bytes = new Uint8Array(end - begin);
      for (let offset = begin; offset < end; offset += CHUNK_BYTES) {
        if (disposed) return;
        const maxBytes = Math.min(CHUNK_BYTES, end - offset);
        const file = await workspaceActions.readFileBytes(workspacePath, {
          offset,
          maxBytes,
        });
        if (disposed) return;
        const binary = atob(file.contentBase64);
        if (
          file.sizeBytes !== sizeBytes ||
          file.offset !== offset ||
          file.returnedBytes !== maxBytes ||
          binary.length !== maxBytes
        ) {
          throw new Error(t('pdf.fileChanged'));
        }
        for (let index = 0; index < binary.length; index++) {
          bytes[offset - begin + index] = binary.charCodeAt(index);
        }
      }
      if (disposed) return;
      const stat = await workspaceActions.stat(workspacePath);
      if (stat.sizeBytes !== sizeBytes || stat.modifiedMs !== modifiedMs) {
        throw new Error(t('pdf.fileChanged'));
      }
      if (!disposed) range.onDataRange(begin, bytes);
    }

    // 【補足】初期データ無し（null）で範囲トランスポートを作り、範囲要求ハンドラを差し替える。
    const range = new PDFDataRangeTransport(sizeBytes, null);
    range.requestDataRange = (begin, end) => {
      if (!disposed) void readRange(begin, end).catch(fail);
    };

    // 【補足】新しいファイルを開くので表示状態をリセットしてから読み込みを開始する。
    // Worker の error / messageerror イベントは Worker 自体の失敗を示すので、即座にエラー表示する。
    // disableAutoFetch / disableStream で、表示に必要な範囲以外を先読みしないよう PDF.js に指示する。
    setDocument(undefined);
    setPage(1);
    setReadyPage(0);
    setError(undefined);
    try {
      port = new PdfWorker();
      const failWorker = () => {
        fail(new Error(t('pdf.workerFailed')));
        worker?.destroy();
        port?.terminate();
      };
      port.addEventListener('error', failWorker, { once: true });
      port.addEventListener('messageerror', failWorker, { once: true });
      worker = PDFWorker.create({ port });
      loading = getDocument({
        range,
        worker,
        rangeChunkSize: CHUNK_BYTES,
        disableAutoFetch: true,
        disableStream: true,
        BinaryDataFactory: PdfResources,
        stopAtErrors: true,
      });
      void loading.promise.then((loaded) => {
        if (!disposed) setDocument(loaded);
      }, fail);
    } catch (reason) {
      fail(reason);
    }
    return dispose;
  }, [workspacePath, workspaceActions, initialStat, t]);

  // 【補足】ページ描画エフェクト。文書とページ番号が揃ったら、そのページを取得し、
  // 長辺が最大 1600px（拡大率は最大 2 倍）になるよう倍率を決めて canvas に描画する。
  // 描画完了後に readyPage を更新し、それまでは「読み込み中」を表示して前後ページボタンを無効にする。
  // ページ切替やアンマウント時には cancelled を立て、進行中の描画タスクをキャンセルする。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!document || !canvas) return;
    let cancelled = false;
    let render: RenderTask | undefined;
    void (async () => {
      const pdfPage = await document.getPage(page);
      if (cancelled) return;
      const base = pdfPage.getViewport({ scale: 1 });
      const viewport = pdfPage.getViewport({
        scale: Math.min(2, 1600 / Math.max(base.width, base.height)),
      });
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      render = pdfPage.render({ canvas, viewport });
      await render.promise;
      pdfPage.cleanup();
      if (!cancelled) setReadyPage(page);
    })().catch((reason: unknown) => {
      if (!cancelled)
        setError((current) => current ?? extractErrorDetail(reason));
    });
    return () => {
      cancelled = true;
      render?.cancel();
    };
  }, [document, page]);

  // 【補足】描画: 上部ツールバー（前へ／ページ番号／次へ、全体を開く）と、エラー表示または canvas。
  // canvas に key={page} を付け、ページごとに新しい要素にしている（前ページの描画を引きずらないため【推測】）。
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-1 border-b border-border p-1">
        {document && !error && (
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              disabled={page === 1 || readyPage !== page}
              onClick={() => setPage(page - 1)}
            >
              {t('pdf.previousPage')}
            </Button>
            <span className="text-sm" aria-live="polite">
              {page} / {document.numPages}
            </span>
            <Button
              variant="ghost"
              size="sm"
              disabled={page === document.numPages || readyPage !== page}
              onClick={() => setPage(page + 1)}
            >
              {t('pdf.nextPage')}
            </Button>
          </div>
        )}
        <Button variant="ghost" size="sm" onClick={onOpenFull}>
          {t('pdf.openFull')}
        </Button>
      </div>
      {error ? (
        <div role="alert" className="p-4 text-sm text-destructive">
          {error}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          {readyPage !== page && (
            <div className="p-4 text-sm" role="status">
              {t('attachment.loadingPreview')}
            </div>
          )}
          <canvas
            key={page}
            ref={canvasRef}
            className="mx-auto block h-auto max-w-full"
            hidden={readyPage !== page}
            aria-label={t('pdf.page', { page })}
          />
        </div>
      )}
    </div>
  );
}
