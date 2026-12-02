// 【補足】このファイルの役割: Managed エージェントのツール実行結果（tool result）と、その出力
// アーティファクト（artifact: stdout/stderr 等のストリームを保存したもの）を閲覧するダイアログ。
// - ManagedToolResultPanel: 特定ツール呼び出し（itemId）の結果、または Session 全体のアーティファクト一覧を表示。
//   呼び出し元: ManagedSessionsPage.tsx（「出力を見る」操作で outputTarget を設定したとき）。
// - ManagedArtifactContent: 1 つのアーティファクトを 64KiB 単位でページ読み込みし、テキストとして表示・ダウンロード。
//   ManagedTaskPanel.tsx / ManagedArtifactLibraryPage.tsx からも再利用される。
// データ取得はすべて ManagedToolResultReader（managed-tool-result-types.ts）経由で、AbortController で中断可能。
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { ManagedToolResultSummary } from './ManagedToolResultSummary';
import type {
  ManagedArtifact,
  ManagedArtifactResponse,
  ManagedToolResult,
  ManagedToolResultReader,
} from './managed-tool-result-types';

// 【補足】1 ページで読み込むバイト数（64KiB）。MAX_CACHE_BYTES はページキャッシュの上限で、
// 「本体 64KiB + UTF-8 境界補正用の先頭 3 バイト」×4 ページ分。超えると古いページから捨てる。
export const MANAGED_OUTPUT_PAGE_BYTES = 64 * 1024;
const MAX_CACHE_BYTES = 4 * (MANAGED_OUTPUT_PAGE_BYTES + 3);

// 【補足】出力ダイアログ本体。itemId があればそのツール結果（getResult）を、無ければ Session 全体の
// アーティファクト一覧（listArtifacts、カーソル方式のページング）を読み込む。
// props の型はインライン（無名のオブジェクト型）で宣言されている。
export function ManagedToolResultPanel({
  reader,
  sessionId,
  clientId,
  itemId,
  onClose,
}: {
  reader: ManagedToolResultReader;
  sessionId: string;
  clientId: string;
  itemId?: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [result, setResult] = useState<ManagedToolResult>();
  const [artifacts, setArtifacts] = useState<ManagedArtifact[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [nextCursor, setNextCursor] = useState<string>();
  const pageAbort = useRef<AbortController | undefined>(undefined);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  // 【補足】owner は「現在の state がどの (reader, sessionId, itemId) 向けに読み込まれたか」の記録。
  // props が切り替わった直後の 1 回の描画では、state にまだ前の対象のデータが残っているため、
  // ownsContent が false の間は内容を表示せず「読み込み中」を出す（別 Session の出力が一瞬見える事故を防ぐ）。
  const [owner, setOwner] = useState({ reader, sessionId, itemId });
  const ownsContent =
    owner.reader === reader &&
    owner.sessionId === sessionId &&
    owner.itemId === itemId;

  // 【補足】初回読み込み。revision は「更新」ボタンで増え、依存配列に含めることで再読み込みを起こす。
  // 非同期処理は即時実行 async 関数 `(async () => {...})()` で書き、abort 後の state 更新を全て防いでいる。
  useEffect(() => {
    const abort = new AbortController();
    const options = { clientId, signal: abort.signal };
    setOwner({ reader, sessionId, itemId });
    setLoading(true);
    setError(undefined);
    setResult(undefined);
    setArtifacts([]);
    setSelectedId(undefined);
    setNextCursor(undefined);
    void (async () => {
      if (itemId) {
        const response = await reader.getResult(sessionId, itemId, options);
        if (abort.signal.aborted) return;
        setResult(response.result);
        setArtifacts(response.result.artifacts);
        setSelectedId(response.result.artifacts[0]?.id);
      } else {
        const page = await reader.listArtifacts(sessionId, {
          ...options,
          limit: 50,
        });
        if (abort.signal.aborted) return;
        setArtifacts(page.data.map((entry) => entry.artifact));
        setSelectedId(page.data[0]?.artifact.id);
        setNextCursor(
          page.hasMore ? (page.nextCursor ?? undefined) : undefined,
        );
      }
    })()
      .catch((failure: unknown) => {
        if (!abort.signal.aborted) setError(failure);
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => {
      abort.abort();
      pageAbort.current?.abort();
    };
  }, [reader, sessionId, clientId, itemId, revision]);

  // 【補足】一覧の次ページを読み込む。既存の一覧と結合し、Map を使って artifact.id で重複除去する
  // （ページ間で同じアーティファクトが重複して返っても 1 つにまとまる。Map は挿入順を保つ）。
  const loadMore = async () => {
    if (!nextCursor || loading) return;
    const abort = new AbortController();
    pageAbort.current = abort;
    setLoading(true);
    setError(undefined);
    try {
      const page = await reader.listArtifacts(sessionId, {
        clientId,
        signal: abort.signal,
        cursor: nextCursor,
        limit: 50,
      });
      if (abort.signal.aborted) return;
      setArtifacts((current) => [
        ...new Map(
          [...current, ...page.data.map((entry) => entry.artifact)].map(
            (artifact) => [artifact.id, artifact],
          ),
        ).values(),
      ]);
      setNextCursor(page.hasMore ? (page.nextCursor ?? undefined) : undefined);
    } catch (failure) {
      if (!abort.signal.aborted) setError(failure);
    } finally {
      if (!abort.signal.aborted) setLoading(false);
    }
  };

  // 【補足】選択中のアーティファクト。下の ManagedArtifactContent には key に revision 等を含めて渡すので、
  // 対象や「更新」回数が変わるとコンポーネントが作り直され、内部キャッシュも捨てられる。
  const selected = ownsContent
    ? artifacts.find((artifact) => artifact.id === selectedId)
    : undefined;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="max-h-[calc(90vh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto sm:max-w-3xl"
        aria-describedby="managed-output-description"
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>{t('managed.result.outputs')}</DialogTitle>
          <DialogDescription id="managed-output-description">
            {t('managed.result.description')}
          </DialogDescription>
        </DialogHeader>
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            onClick={() => {
              setRevision((value) => value + 1);
            }}
          >
            {t('managed.result.refresh')}
          </Button>
          <Button variant="ghost" onClick={onClose}>
            {t('managed.result.close')}
          </Button>
        </div>
        {(loading || !ownsContent) && (
          <p role="status">{t('managed.loading')}</p>
        )}
        {ownsContent && error !== undefined && <ResultError error={error} />}
        {ownsContent && result && <ManagedToolResultSummary result={result} />}
        {ownsContent && result?.preview && (
          <section aria-label={t('managed.result.preview')}>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap">
              {sanitizeControlChars(result.preview.text)}
            </pre>
            {result.preview.truncated && (
              <p>{t('managed.result.previewTruncated')}</p>
            )}
          </section>
        )}
        {ownsContent &&
          !loading &&
          error === undefined &&
          artifacts.length === 0 && <p>{t('managed.result.empty')}</p>}
        {ownsContent && artifacts.length > 0 && (
          <div
            className="flex flex-wrap gap-2"
            role="group"
            aria-label={t('managed.result.outputs')}
          >
            {artifacts.map((artifact) => (
              <Button
                key={artifact.id}
                variant={artifact.id === selectedId ? 'secondary' : 'outline'}
                aria-pressed={artifact.id === selectedId}
                onClick={() => setSelectedId(artifact.id)}
              >
                {artifact.stream_role} · {artifact.byte_length.toLocaleString()}{' '}
                B
              </Button>
            ))}
          </div>
        )}
        {ownsContent && nextCursor && (
          <Button
            variant="outline"
            disabled={loading}
            onClick={() => void loadMore()}
          >
            {t('managed.more')}
          </Button>
        )}
        {selected && (
          <ManagedArtifactContent
            key={`${sessionId}:${selected.id}:${selected.revision}:${revision}`}
            artifact={selected}
            reader={reader}
            clientId={clientId}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

// 【補足】キャッシュする 1 ページ分のデータ。bytes はそのページ本体、prefix は直前ページ末尾の
// 最大 3 バイト（UTF-8 の多バイト文字がページ境界で分断された場合に正しくデコードするため）。
interface CachedPage {
  bytes: Uint8Array;
  prefix: Uint8Array;
}

// 【補足】1 つのアーティファクトの内容表示。処理の流れ:
// 1. getArtifact でメタデータ（権限・可用性・revision・sha256）を取得し、一覧時点と変わっていれば 412 扱い。
// 2. offset（バイト位置）ごとに readRange で 64KiB を取得し、キャッシュ（Map）に保存。
// 3. TextDecoder でテキスト化し、制御文字を除去して <pre> に表示。前後ページ・ダウンロードボタンを提供。
export function ManagedArtifactContent({
  artifact,
  reader,
  clientId,
}: {
  artifact: ManagedArtifact;
  reader: ManagedToolResultReader;
  clientId: string;
}) {
  const { t } = useI18n();
  const [metadata, setMetadata] = useState<ManagedArtifactResponse>();
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<CachedPage>();
  const [loading, setLoading] = useState(true);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<unknown>();
  const [downloadError, setDownloadError] = useState<unknown>();
  // 【補足】cache は offset → ページのマップ（再描画を起こさないよう ref に保持）。
  // lifetime はメタデータ取得 effect の AbortController で、ダウンロードもこのコンポーネントの寿命に連動させる。
  const cache = useRef(new Map<number, CachedPage>());
  const lifetime = useRef<AbortController | undefined>(undefined);

  // 【補足】メタデータ取得。一覧で得た revision / sha256 と一致しなければ内容が差し替わっているので、
  // 412（artifact_revision_changed）のエラーを自前で投げ、ResultError で「変更された」と表示させる。
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    void reader
      .getArtifact(artifact.session_id, artifact.id, {
        clientId,
        signal: abort.signal,
      })
      .then((response) => {
        if (abort.signal.aborted) return;
        if (
          response.artifact.revision !== artifact.revision ||
          response.artifact.sha256 !== artifact.sha256
        ) {
          throw new JavaManagedAgentHttpError(
            412,
            'artifact_revision_changed',
            'Artifact revision changed',
          );
        }
        setMetadata(response);
      })
      .catch((failure: unknown) => {
        if (!abort.signal.aborted) {
          setError(failure);
          setLoading(false);
        }
      });
    const pages = cache.current;
    return () => {
      abort.abort();
      pages.clear();
    };
  }, [reader, artifact, clientId]);

  // 【補足】ページ読み込み。読み取り権限が無い／利用不可なら何も読まない。キャッシュに無ければ取得し、
  // 合計サイズが MAX_CACHE_BYTES を超えたら Map の挿入順で最も古いページから削除する（簡易 FIFO キャッシュ）。
  useEffect(() => {
    if (!metadata) return undefined;
    const abort = new AbortController();
    setPage(undefined);
    setError(undefined);
    if (
      !metadata.access.can_read_content ||
      metadata.artifact.availability !== 'available'
    ) {
      setLoading(false);
      return () => abort.abort();
    }
    setLoading(true);
    void (async () => {
      let loaded = cache.current.get(offset);
      if (!loaded) {
        const options = { clientId, signal: abort.signal };
        const bytes =
          artifact.byte_length === 0
            ? new Uint8Array()
            : await reader.readRange(
                artifact,
                offset,
                MANAGED_OUTPUT_PAGE_BYTES,
                options,
              );
        const previous = cache.current.get(offset - MANAGED_OUTPUT_PAGE_BYTES);
        // A UTF-8 character spans at most 4 bytes, so the previous page's last
        // 3 bytes can be an incomplete character; they prime this page's
        // TextDecoder (whose output for them is discarded — those bytes were
        // already rendered with the previous page) so a character split across
        // the page boundary stays whole.
        //
        // 日本語
        // UTF-8 の 1 文字は最大 4 バイトなので、前ページ末尾の 3 バイトは不完全な文字の可能性がある。
        // それをこのページ用 TextDecoder の「呼び水」として先に流す（その出力は捨てる。前ページで既に
        // 表示済みのバイトだから）。こうすればページ境界をまたいで分断された文字も正しく 1 文字になる。
        // 前ページがキャッシュに無ければ、直前 3 バイトだけを追加で readRange して取得する。
        const prefix =
          offset === 0
            ? new Uint8Array()
            : previous
              ? previous.bytes.slice(-3)
              : await reader.readRange(artifact, offset - 3, 3, options);
        loaded = { bytes, prefix };
        if (abort.signal.aborted) return;
        cache.current.set(offset, loaded);
        let total = [...cache.current.values()].reduce(
          (sum, entry) =>
            sum + entry.bytes.byteLength + entry.prefix.byteLength,
          0,
        );
        while (total > MAX_CACHE_BYTES) {
          const first = cache.current.entries().next().value;
          if (!first) break;
          total -= first[1].bytes.byteLength + first[1].prefix.byteLength;
          cache.current.delete(first[0]);
        }
      }
      if (!abort.signal.aborted) setPage(loaded);
    })()
      .catch((failure: unknown) => {
        if (!abort.signal.aborted) setError(failure);
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [reader, artifact, clientId, metadata, offset]);

  const canRead =
    metadata?.access.can_read_content &&
    metadata.artifact.availability === 'available';
  // 【補足】ダウンロード。ユーザー操作による中断（AbortError）はエラー表示しない。
  const download = async () => {
    const abort = lifetime.current;
    if (!abort || abort.signal.aborted || !canRead || downloading) return;
    setDownloading(true);
    setDownloadError(undefined);
    try {
      await reader.downloadArtifact(artifact, {
        clientId,
        signal: abort.signal,
      });
    } catch (failure) {
      if (
        !abort.signal.aborted &&
        !(failure instanceof DOMException && failure.name === 'AbortError')
      )
        setDownloadError(failure);
    } finally {
      if (!abort.signal.aborted) setDownloading(false);
    }
  };

  // 【補足】ページのバイト列をテキストに変換する（useMemo で page/offset が変わったときだけ再計算）。
  // prefix を stream: true で先に流して捨て、本体をデコードする。最終ページ以外は stream: true にして、
  // 末尾の不完全な文字を置換文字（U+FFFD）にせず保留させる（次ページの prefix で補われる）。
  const text = useMemo(() => {
    if (!page) return '';
    const decoder = new TextDecoder();
    decoder.decode(page.prefix, { stream: true });
    return sanitizeControlChars(
      decoder.decode(page.bytes, {
        stream: offset + page.bytes.byteLength < artifact.byte_length,
      }),
    );
  }, [page, offset, artifact.byte_length]);
  return (
    <section className="min-w-0 space-y-3" aria-label={artifact.stream_role}>
      {loading && <p role="status">{t('managed.result.reading')}</p>}
      {error !== undefined && <ResultError error={error} />}
      {metadata && !metadata.access.can_read_content && (
        <p>{t('managed.result.forbidden')}</p>
      )}
      {metadata?.artifact.availability === 'unavailable' && (
        <p>{t('managed.result.unavailable')}</p>
      )}
      {page && (
        <>
          <p className="text-xs text-muted-foreground">
            {t('managed.result.range', {
              start: offset,
              end: offset + page.bytes.byteLength,
              total: artifact.byte_length,
            })}
          </p>
          <pre
            className="max-h-[45vh] overflow-auto whitespace-pre-wrap break-all rounded border p-3"
            data-managed-output-bytes={page.bytes.byteLength}
          >
            {artifact.byte_length === 0
              ? t('managed.result.emptyStream')
              : text}
          </pre>
        </>
      )}
      {canRead && (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={loading || offset === 0}
            onClick={() =>
              setOffset((value) =>
                Math.max(0, value - MANAGED_OUTPUT_PAGE_BYTES),
              )
            }
          >
            {t('managed.result.previous')}
          </Button>
          <Button
            variant="outline"
            disabled={
              loading ||
              offset + MANAGED_OUTPUT_PAGE_BYTES >= artifact.byte_length
            }
            onClick={() =>
              setOffset((value) => value + MANAGED_OUTPUT_PAGE_BYTES)
            }
          >
            {t('managed.result.next')}
          </Button>
          {reader.canDownload ? (
            <Button disabled={downloading} onClick={() => void download()}>
              {t(downloading ? 'common.downloading' : 'common.download')}
            </Button>
          ) : (
            <p className="text-xs text-muted-foreground">
              {t('managed.result.downloadUnsupported')}
            </p>
          )}
        </div>
      )}
      {downloadError !== undefined && <ResultError error={downloadError} />}
    </section>
  );
}

// 【補足】エラー表示。HTTP ステータスに応じて翻訳済みメッセージに変換する
// （410=期限切れ、412=内容が変更された、403=権限なし、それ以外は Error.message をそのまま）。
// ネストした三項演算子は if-else if の連鎖と同じ意味。
function ResultError({ error }: { error: unknown }) {
  const { t } = useI18n();
  const message =
    error instanceof JavaManagedAgentHttpError && error.status === 410
      ? t('managed.result.expired')
      : error instanceof JavaManagedAgentHttpError && error.status === 412
        ? t('managed.result.changed')
        : error instanceof JavaManagedAgentHttpError && error.status === 403
          ? t('managed.result.forbidden')
          : error instanceof Error
            ? error.message
            : String(error);
  return (
    <p role="alert" className="text-destructive">
      {message}
    </p>
  );
}
