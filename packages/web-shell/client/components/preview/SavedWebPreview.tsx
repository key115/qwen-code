// 【補足】このファイルの役割: セッションに保存された「Web プレビューのスナップショット」成果物（artifact）を
// デーモンから取得し、サンドボックス化した iframe で表示するコンポーネント。
// - artifacts/ArtifactPanel.tsx から、成果物の種類が Web プレビュー保存版のときに描画される。
// - HTML 本文は client.readSessionArtifactContent() でデーモンから取得し、
//   artifacts/artifactUtils.ts の artifactPreviewDocument() で CSP 付きドキュメントに包んで srcDoc に渡す。
// - ライブ表示（実 URL を iframe で開く）は WebPreviewPanel.tsx 側の担当。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import {
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import {
  artifactPreviewDocument,
  isArtifactSnapshotUnavailableError,
  isSessionNotFoundArtifactError,
} from '../artifacts/artifactUtils';
import { Button } from '../ui/button';

// 【補足】props:
// - artifact: 表示対象の成果物メタデータ（id・作成日時など）。
// - sourceSessionId: 成果物が属するセッション ID。省略時は現在接続中のセッション。
// - onSessionNotFound: セッションが既に存在しない（削除済み等）とき親へ通知するコールバック。
export function SavedWebPreview({
  artifact,
  sourceSessionId,
  onSessionNotFound,
}: {
  artifact: DaemonSessionArtifact;
  sourceSessionId?: string;
  onSessionNotFound?: () => void;
}) {
  const { t } = useI18n();
  const { client } = useWorkspace();
  const connection = useConnection();
  const sessionId = sourceSessionId ?? connection.sessionId;
  // 【補足】clientId は現在接続中のセッションを読む場合だけ送る（別セッションの成果物には自分の clientId は無関係）。
  const clientId =
    sessionId === connection.sessionId ? connection.clientId : undefined;
  // 【補足】コールバックを ref に入れておくことで、親が毎回新しい関数を渡しても
  // 下の useEffect の依存配列に含めずに済む（不要な再取得を防ぐ「最新値 ref」パターン）。
  const onSessionNotFoundRef = useRef(onSessionNotFound);
  onSessionNotFoundRef.current = onSessionNotFound;
  // 【補足】attempt: 再取得（リトライ）回数。増やすと key が変わり、effect が再実行される。
  // frameRevision: 取得済み HTML のまま iframe だけ作り直す（再読み込み）ための番号。
  // result: 取得結果。どのリクエストの結果かを key で記録し、古い結果を表示しないようにする。
  const [attempt, setAttempt] = useState(0);
  const [frameRevision, setFrameRevision] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    html?: string;
    failed?: 'unavailable' | 'request';
  }>();
  const key = `${sessionId}:${artifact.id}:${attempt}`;
  // 【補足】成果物 HTML の取得処理。
  // 1. AbortController（中断シグナル）を用意し、アンマウントや key 変化時の cleanup で abort する。
  // 2. セッション ID が無ければ即 'request' 失敗扱い。
  // 3. 成功時は HTML を保存。失敗時は「セッションが無い」なら親へ通知、
  //    「スナップショットが利用不可」なら 'unavailable'（リトライボタンを出さない）、それ以外は 'request'。
  // abort 後に届いた結果は捨てる（古いリクエストの結果で状態を上書きしない）。
  useEffect(() => {
    const controller = new AbortController();
    if (!sessionId) {
      setResult({ key, failed: 'request' });
      return;
    }
    void client
      .readSessionArtifactContent(sessionId, artifact.id, {
        clientId,
        signal: controller.signal,
      })
      .then(
        (html) => {
          if (!controller.signal.aborted) setResult({ key, html });
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          if (
            isSessionNotFoundArtifactError(error) &&
            onSessionNotFoundRef.current
          ) {
            onSessionNotFoundRef.current();
            return;
          }
          setResult({
            key,
            failed: isArtifactSnapshotUnavailableError(error)
              ? 'unavailable'
              : 'request',
          });
        },
      );
    return () => controller.abort();
  }, [artifact.id, client, clientId, key, sessionId]);
  // 【補足】現在の key に一致する結果だけを採用する（key が変わった直後は読み込み中として扱う）。
  const current = result?.key === key ? result : undefined;
  const title = t('webPreview.savedFrame');
  const previewDocument = useMemo(
    () =>
      current?.html === undefined
        ? undefined
        : artifactPreviewDocument(current.html, title),
    [current?.html, title],
  );

  // 【補足】描画: ヘッダー（保存日時と、再読み込み/リトライボタン）＋ 本体（エラー / iframe / 読み込み中）。
  // ボタンは HTML 取得済みなら iframe の再生成（frameRevision）、未取得・失敗時は再取得（attempt）を行う。
  // iframe の sandbox は "allow-scripts" のみで allow-same-origin を付けないため、
  // 保存 HTML 内のスクリプトは Web Shell 本体の origin（Cookie や API）にアクセスできない。
  return (
    <section
      className="flex h-full min-h-0 flex-col gap-3"
      data-web-shell-saved-preview
    >
      <div className="flex shrink-0 items-center justify-between gap-2 text-xs text-muted-foreground">
        <p>
          {t('webPreview.saved')} ·{' '}
          <time dateTime={artifact.createdAt}>
            {new Date(artifact.createdAt).toLocaleString()}
          </time>
        </p>
        {current?.failed !== 'unavailable' && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (current?.html !== undefined) {
                setFrameRevision((value) => value + 1);
              } else {
                setAttempt((value) => value + 1);
              }
            }}
          >
            {t(current?.failed ? 'common.retry' : 'webPreview.refresh')}
          </Button>
        )}
      </div>
      {current?.failed ? (
        <p role="alert" className="text-sm text-destructive">
          {t(
            current.failed === 'unavailable'
              ? 'webPreview.savedUnavailable'
              : 'webPreview.savedLoadFailed',
          )}
        </p>
      ) : current?.html !== undefined ? (
        <iframe
          key={frameRevision}
          className="min-h-0 w-full flex-1 rounded-lg border border-border bg-white"
          title={t('webPreview.savedFrame')}
          referrerPolicy="no-referrer"
          sandbox="allow-scripts"
          srcDoc={previewDocument}
        />
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          {t('common.loading')}
        </p>
      )}
    </section>
  );
}
