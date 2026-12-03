/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ドラッグ＆ドロップやファイル選択で受け取ったファイルを、
// daemon 経由でワークスペースへ 1 件ずつ順番にアップロードするキューを管理するフック。
// 各ファイルの進捗・状態（pending/uploading/done/error）を UI 表示用の配列として返す。
// - 呼び出し元: client/components/ChatEditor.tsx（入力欄へのファイル添付）、
//   client/components/artifacts/WorkspaceFileBrowser.tsx（ファイルブラウザへのアップロード）
// - daemon 停止の検出・通知: client/utils/service-availability.js
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  isServiceUnavailableError,
  useServiceAvailabilityController,
} from '../utils/service-availability.js';
import type {
  DaemonWorkspaceFileUploadRequest,
  DaemonWorkspaceFileUploadResult,
} from '@qwen-code/sdk/daemon';

/**
 * Minimal structural client for uploads. Both `DaemonClient`
 * (legacy-primary) and `WorkspaceDaemonClient` (workspace-qualified) satisfy
 * it; the caller resolves the correct target before constructing the hook.
 *
 * 日本語
 * アップロードに必要な最小限の構造的なクライアント型。`DaemonClient`（従来の主ワークスペース向け）と
 * `WorkspaceDaemonClient`（ワークスペース指定付き）の両方がこれを満たす。正しい送信先の解決は、
 * フックを使う前に呼び出し側が行う。
 * 【補足】TypeScript は構造的型付け（structural typing）なので、Java と違い implements 宣言が
 * なくても、同じ形のメソッドを持てばこのインターフェースとして扱える。
 */
export interface FileUploadClient {
  uploadWorkspaceFile(
    req: DaemonWorkspaceFileUploadRequest,
    clientId?: string,
  ): Promise<DaemonWorkspaceFileUploadResult>;
}

export type FileUploadStatus = 'pending' | 'uploading' | 'done' | 'error';

/** Machine-readable failure codes; the render site localizes them. （機械可読な失敗コード。表示側で多言語化する） */
export type FileUploadErrorCode = 'tooLarge' | 'noDaemon' | 'tooManyFiles';

export interface FileUploadItem {
  id: string;
  file: File;
  /** Requested relative path in the target workspace. （送信先ワークスペース内で要求した相対パス） */
  targetPath: string;
  status: FileUploadStatus;
  /** 0–1. （進捗率。0〜1 の範囲） */
  progress: number;
  /** Set for locally classified failures; localized at the render site. （クライアント側で分類した失敗のときに設定。表示側で多言語化） */
  errorCode?: FileUploadErrorCode;
  /** Raw failure message (server-side errors). （生の失敗メッセージ。サーバー側エラー用） */
  error?: string;
  /** Server-confirmed final path (may be auto-numbered). （サーバーが確定した最終パス。重複時は自動で連番が付くことがある） */
  resultPath?: string;
  /** Set on a `tooManyFiles` notice row: how many files were not queued. （`tooManyFiles` の通知行で設定。キューに入れなかったファイル数） */
  skippedCount?: number;
}

export interface UseFileUploadOptions {
  client: FileUploadClient | undefined;
  maxBytes: number;
  /**
   * Identity of the target workspace AND the session composing into it.
   * When it changes (or the hook unmounts), in-flight uploads are aborted
   * and the queue is cleared, so an upload started for workspace A cannot
   * insert a path into workspace B, and an upload started in one session
   * cannot append its reference to another session's draft after a switch.
   *
   * 日本語
   * 送信先ワークスペース「および」そこへ入力しているセッションの識別子。これが変わると
   * （またはフックがアンマウントされると）、進行中のアップロードを中断しキューを空にする。
   * これにより、ワークスペース A 向けに開始したアップロードがワークスペース B にパスを挿入したり、
   * あるセッションで開始したアップロードが切り替え後に別セッションの下書きへ参照を追記したりしない。
   */
  targetKey: string;
}

export interface UseFileUploadReturn {
  uploads: FileUploadItem[];
  /** True while any item is pending or in flight; gates composer submit. （待機中または送信中の項目があれば true。入力欄の送信可否の判定に使う） */
  isBusy: boolean;
  /**
   * Queue `files` for sequential upload into `targetDir` (relative to the
   * target workspace root; `'.'` for the root). `onUploaded` fires exactly
   * once per successful upload with the server-confirmed final path.
   * Returns how many files were actually queued (locally rejected files,
   * e.g. oversized ones, become error rows without queueing).
   *
   * 日本語
   * `files` を `targetDir`（送信先ワークスペースのルートからの相対パス。ルートなら `'.'`）への
   * 逐次アップロード用にキューへ入れる。`onUploaded` は成功したアップロードごとにちょうど 1 回、
   * サーバーが確定した最終パスを引数に呼ばれる。戻り値は実際にキューに入れたファイル数
   * （クライアント側で拒否したファイル、例えばサイズ超過のものは、キューに入らずエラー行になる）。
   */
  uploadFiles: (
    files: File[],
    targetDir: string,
    onUploaded?: (path: string) => void,
  ) => number;
  /** Remove a row and abort it if it is pending or in flight. （行を削除し、待機中/送信中ならそのアップロードを中断する） */
  removeUpload: (id: string) => void;
}

// 【補足】内部キューの要素。項目ごとに AbortController を持ち、個別にキャンセルできる。
interface QueuedUpload {
  id: string;
  file: File;
  targetPath: string;
  controller: AbortController;
  onUploaded?: (path: string) => void;
}

let uploadIdCounter = 0;
const SUCCESS_DISMISS_MS = 3000;
/**
 * Cap on files accepted per drop/picker batch. Unbounded batches render one
 * strip row per file and keep the strictly-sequential queue busy for hours;
 * overflow is surfaced as a single notice row instead.
 *
 * 日本語
 * 1 回のドロップ/ファイル選択で受け付けるファイル数の上限。無制限だとファイルごとに
 * 1 行ずつ表示され、厳密に逐次処理するキューが何時間も埋まってしまう。
 * 超過分は代わりに 1 行の通知として表示する。
 */
const MAX_FILES_PER_BATCH = 100;

// 【補足】末尾のスラッシュを除いたディレクトリとファイル名を連結する。'' や '.' ならファイル名のみ。
function joinTargetPath(targetDir: string, filename: string): string {
  const dir = targetDir.replace(/\/+$/, '');
  if (dir === '' || dir === '.') return filename;
  return `${dir}/${filename}`;
}

export function useFileUpload(
  options: UseFileUploadOptions,
): UseFileUploadReturn {
  const { client, maxBytes, targetKey } = options;
  const availability = useServiceAvailabilityController();
  const [uploads, setUploads] = useState<FileUploadItem[]>([]);
  // 【補足】状態の二重管理: uploadsRef が「正」のデータで、非同期処理の中から同期的に読み書きする。
  // commit() でそのコピーを useState に反映して再描画を起こす（state はクロージャで古くなるため）。
  const uploadsRef = useRef<FileUploadItem[]>([]);
  const queueRef = useRef<QueuedUpload[]>([]);
  const activeUploadRef = useRef<QueuedUpload | undefined>(undefined);
  const processingRef = useRef(false);
  const generationRef = useRef(0);
  const prevTargetKeyRef = useRef(targetKey);
  // Invalidate the generation synchronously when the target changes:
  // `clientRef` is reassigned during render, so an in-flight completion
  // landing between commit and the reset effect below would otherwise pass
  // the old-generation guard while already holding the NEW target's client.
  // 送信先が変わったら、描画中に同期的に世代番号を無効化する: `clientRef` は描画中に
  // 再代入されるため、コミットから下のリセット用 effect までの間に届いた進行中の完了処理が、
  // 既に「新しい」送信先のクライアントを持った状態で旧世代のガードを通過してしまうのを防ぐ。
  if (prevTargetKeyRef.current !== targetKey) {
    prevTargetKeyRef.current = targetKey;
    generationRef.current += 1;
    activeUploadRef.current?.controller.abort();
    for (const queued of queueRef.current) queued.controller.abort();
  }
  const clientRef = useRef<FileUploadClient | undefined>(client);
  clientRef.current = client;
  const maxBytesRef = useRef(maxBytes);
  maxBytesRef.current = maxBytes;

  const commit = useCallback(() => {
    setUploads([...uploadsRef.current]);
  }, []);

  const patchItem = useCallback(
    (id: string, patch: Partial<FileUploadItem>) => {
      uploadsRef.current = uploadsRef.current.map((item) =>
        item.id === id ? { ...item, ...patch } : item,
      );
      commit();
    },
    [commit],
  );

  // 【補足】キュー処理ループ。processingRef で同時に 1 つだけ実行し、1 件ずつ await する（逐次）。
  // 各 await の後で generation を確認し、送信先が変わっていたら即座に終了する。
  // 成功した行は SUCCESS_DISMISS_MS 後に自動で消える。
  const processQueue = useCallback(async () => {
    if (processingRef.current) return;
    processingRef.current = true;
    const generation = generationRef.current;
    try {
      while (queueRef.current.length > 0) {
        if (generationRef.current !== generation) return;
        const next = queueRef.current.shift();
        if (!next) return;
        const { id, file, targetPath, controller, onUploaded } = next;
        if (controller.signal.aborted) continue;
        const activeClient = clientRef.current;
        if (!activeClient) {
          patchItem(id, { status: 'error', errorCode: 'noDaemon' });
          continue;
        }
        activeUploadRef.current = next;
        patchItem(id, { status: 'uploading', progress: 0 });
        const availabilityGeneration = availability?.getGeneration();
        try {
          availability?.assertAvailable();
          const result = await activeClient.uploadWorkspaceFile({
            path: targetPath,
            data: file,
            signal: controller.signal,
            // The caller's AbortController owns cancellation; a valid
            // max-size upload can exceed the SDK's general default timeout.
            // キャンセルは呼び出し側の AbortController が担う。上限サイズぎりぎりの正当な
            // アップロードは SDK の一般的な既定タイムアウトを超え得るため、0（無制限）にする。
            timeoutMs: 0,
            onProgress: (event) => {
              if (generationRef.current !== generation) return;
              const progress =
                event.total > 0 ? Math.min(1, event.loaded / event.total) : 0;
              const last =
                uploadsRef.current.find((item) => item.id === id)?.progress ??
                0;
              // Chunk arrivals fire tens of sub-percentage events per second;
              // commit only visible advances (>= 2%) and the final value so
              // the composer tree does not re-render for every chunk.
              // チャンク到着ごとに 1 秒あたり数十回、1% 未満の進捗イベントが発生する。
              // 目に見える前進（2% 以上）と最終値だけを反映し、チャンクのたびに
              // 入力欄のコンポーネントツリーが再描画されないようにする。
              if (progress < 1 && progress >= last && progress - last < 0.02) {
                return;
              }
              patchItem(id, { progress });
            },
          });
          if (generationRef.current !== generation) return;
          if (controller.signal.aborted) continue;
          patchItem(id, {
            status: 'done',
            progress: 1,
            resultPath: result.path,
          });
          setTimeout(() => {
            if (generationRef.current !== generation) return;
            uploadsRef.current = uploadsRef.current.filter(
              (item) => item.id !== id,
            );
            commit();
          }, SUCCESS_DISMISS_MS);
          try {
            onUploaded?.(result.path);
          } catch (err) {
            console.error('Failed to handle uploaded file', err);
          }
        } catch (err) {
          availability?.reportFailure(
            err,
            controller.signal,
            availabilityGeneration,
          );
          if (generationRef.current !== generation) return;
          if (controller.signal.aborted) {
            // Canceled/removed: drop the row. A late server publish is best
            // effort and cannot be recalled, but no reference is inserted.
            // キャンセル/削除された場合: 行を消す。サーバー側で遅れて公開されたファイルは
            // ベストエフォートで取り消せないが、参照（パス）は挿入されない。
            uploadsRef.current = uploadsRef.current.filter(
              (item) => item.id !== id,
            );
            commit();
            continue;
          }
          patchItem(
            id,
            isServiceUnavailableError(err)
              ? { status: 'error', errorCode: 'noDaemon', error: undefined }
              : {
                  status: 'error',
                  error: err instanceof Error ? err.message : String(err),
                },
          );
        } finally {
          if (activeUploadRef.current === next) {
            activeUploadRef.current = undefined;
          }
        }
      }
    } finally {
      processingRef.current = false;
      // Items may have been queued while this loop was winding down.
      // このループの終了処理中に新しい項目がキューに入った可能性があるので、再起動する。
      if (queueRef.current.length > 0) void processQueue();
    }
  }, [availability, commit, patchItem]);

  // 【補足】受け付け処理: 上限件数で切り詰め → サイズ超過はエラー行に → 残りをキューへ →
  // 超過件数があれば通知行を 1 つ追加 → 表示を更新してキュー処理を開始（await しない）。
  const uploadFiles = useCallback(
    (files: File[], targetDir: string, onUploaded?: (path: string) => void) => {
      if (files.length === 0) return 0;
      const limit = maxBytesRef.current;
      const accepted = files.slice(0, MAX_FILES_PER_BATCH);
      const skipped = files.length - accepted.length;
      let queuedCount = 0;
      for (const file of accepted) {
        uploadIdCounter += 1;
        const id = `upload-${uploadIdCounter}`;
        const targetPath = joinTargetPath(targetDir, file.name);
        if (file.size > limit) {
          uploadsRef.current = [
            ...uploadsRef.current,
            {
              id,
              file,
              targetPath,
              status: 'error',
              progress: 0,
              errorCode: 'tooLarge',
            },
          ];
          continue;
        }
        uploadsRef.current = [
          ...uploadsRef.current,
          { id, file, targetPath, status: 'pending', progress: 0 },
        ];
        queueRef.current.push({
          id,
          file,
          targetPath,
          controller: new AbortController(),
          onUploaded,
        });
        queuedCount += 1;
      }
      if (skipped > 0) {
        uploadIdCounter += 1;
        uploadsRef.current = [
          ...uploadsRef.current,
          {
            id: `upload-${uploadIdCounter}`,
            file: files[accepted.length] as File,
            targetPath: '',
            status: 'error',
            progress: 0,
            errorCode: 'tooManyFiles',
            skippedCount: skipped,
          },
        ];
      }
      commit();
      void processQueue();
      return queuedCount;
    },
    [commit, processQueue],
  );

  const removeUpload = useCallback(
    (id: string) => {
      if (activeUploadRef.current?.id === id) {
        activeUploadRef.current.controller.abort();
      }
      const queued = queueRef.current.find((q) => q.id === id);
      if (queued) {
        queued.controller.abort();
        queueRef.current = queueRef.current.filter((q) => q.id !== id);
      }
      uploadsRef.current = uploadsRef.current.filter((item) => item.id !== id);
      commit();
    },
    [commit],
  );

  // Reset the queue when the target workspace changes; abort anything in
  // flight so a stale upload cannot land in (or insert into) the new target.
  // 送信先ワークスペースが変わったらキューをリセットする。進行中のものは中断し、
  // 古いアップロードが新しい送信先に届いたり（パスを挿入したり）しないようにする。
  useEffect(() => {
    generationRef.current += 1;
    activeUploadRef.current?.controller.abort();
    for (const queued of queueRef.current) queued.controller.abort();
    queueRef.current = [];
    uploadsRef.current = [];
    commit();
    return () => {
      generationRef.current += 1;
      activeUploadRef.current?.controller.abort();
      for (const queued of queueRef.current) queued.controller.abort();
    };
  }, [targetKey, commit]);

  const isBusy = uploads.some(
    (item) => item.status === 'pending' || item.status === 'uploading',
  );

  return { uploads, isBusy, uploadFiles, removeUpload };
}
