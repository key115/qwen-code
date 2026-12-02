import { randomUUID } from '../../utils/random-uuid.js';
import { useEffect, useMemo, useRef } from 'react';
import { fileReferenceInsertText } from '../../hooks/useAtMentionSources';
import type { FileUploadClient } from '../../hooks/useFileUpload';
import type { WebShellComposerTag } from '../../customization';
import type {
  ManagedAgentProvider,
  ManagedWorkspaceFileLocator,
} from './managed-agent-provider';

// 【補足】このファイルの役割: 入力欄からファイルを Managed セッションのワークスペースへアップロードし、
// アップロード済みファイルを入力欄のタグ（@ ファイル参照）として挿入できるようにする React フック
// useManagedFileUpload を提供する。
// 主な呼び出し元: use-managed-file-references.ts（uploadTarget として利用）。
// 戻り値は FileUploadClient（hooks/useFileUpload.ts の共通インターフェース）を含むオブジェクトで、
// 条件を満たさない（API 非対応・スコープ不明・上限サイズ不正など）場合は undefined。

// 【補足】アップロード済みファイルを参照するためのメタデータ。入力欄タグの metadata.managedUpload に入れて
// 送信時にサーバー側で「このスコープ（リビジョン）でアップロードしたファイル」と照合できるようにする。
export interface ManagedUploadReference {
  version: 1;
  source: string;
  scopeRevision: string;
  path: string;
}

// 【補足】`A & B` は交差型（intersection type）: 両方のプロパティを併せ持つ型。
// ファイルの場所（workspaceId + cwdRelative、または sessionId）に、参照元・スコープのリビジョン・
// アップロード上限バイト数を加えたもの。
type UploadScope = ManagedWorkspaceFileLocator & {
  source: string;
  scopeRevision: string;
  maxUploadBytes: number;
};

export function useManagedFileUpload(
  provider: ManagedAgentProvider,
  clientId: string,
  scope: UploadScope | undefined,
) {
  const api = provider.workspaceFiles;
  const workspaceId = scope?.workspaceId;
  const cwdRelative = scope?.cwdRelative;
  const sessionId = scope?.sessionId;
  const source = scope?.source;
  const scopeRevision = scope?.scopeRevision;
  const targetKey =
    source && scopeRevision
      ? JSON.stringify([source, scopeRevision])
      : undefined;
  // 【補足】currentTarget は「現在の」アップロード先キー。アップロードの途中でワークスペースが
  // 切り替わったら（targetKey が変わったら）、古いアップロード結果を使わないよう assertCurrent で例外にする。
  const currentTarget = useRef(targetKey);
  currentTarget.current = targetKey;
  useEffect(() => {
    currentTarget.current = targetKey;
    return () => {
      if (currentTarget.current === targetKey)
        currentTarget.current = undefined;
    };
  }, [targetKey]);
  const maxBytes = scope?.maxUploadBytes;
  // 【補足】上限サイズは 1〜8 MiB の安全な整数でなければ機能を無効化する（サーバー値の防御的検証）。
  return useMemo(() => {
    if (
      !api?.upload ||
      (!sessionId && (!workspaceId || !cwdRelative)) ||
      !source ||
      !scopeRevision ||
      !targetKey ||
      !maxBytes ||
      maxBytes <= 0 ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes > 8 * 1024 * 1024
    )
      return undefined;
    // 【補足】パス → アップロード参照。createReference で、実際にアップロード完了したパスかを確認するのに使う。
    const uploaded = new Map<string, ManagedUploadReference>();
    function assertCurrent(signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (currentTarget.current !== targetKey)
        throw new Error('Workspace changed; select the file again.');
    }
    const client: FileUploadClient = {
      // 【補足】アップロード処理の流れ:
      // 1) データを Blob に正規化（Uint8Array はコピーして ArrayBuffer 化）
      // 2) クライアント側でランダムな uploadId を採番して api.upload で送信
      // 3) 失敗時: 4xx は即エラー。5xx やネットワーク断など結果が分からない場合は
      //    api.queryUpload(uploadId) で実際に完了したかを問い合わせて回復を試みる
      // 4) 応答の uploadId / path / サイズ / スコープリビジョン / SHA-256 形式を検証
      // 5) uploaded に記録し、hash 付きのアップロード結果を返す
      async uploadWorkspaceFile(request) {
        assertCurrent(request.signal);
        const data =
          request.data instanceof Blob
            ? request.data
            : new Blob([
                request.data instanceof Uint8Array
                  ? new Uint8Array(request.data).buffer
                  : request.data,
              ]);
        const uploadId = randomUUID();
        // 【補足】Awaited<ReturnType<NonNullable<typeof api.upload>>> は「api.upload が返す Promise の中身の型」を
        // 型演算で取り出したもの（NonNullable で undefined を除き、ReturnType で戻り値、Awaited で Promise を剥がす）。
        let result: Awaited<ReturnType<NonNullable<typeof api.upload>>>;
        try {
          result = await api.upload!(
            {
              ...(sessionId
                ? { sessionId }
                : { workspaceId: workspaceId!, cwdRelative: cwdRelative! }),
              path: request.path,
              expectedScopeRevision: scopeRevision,
              uploadId,
            },
            data,
            { clientId, signal: request.signal },
          );
        } catch (error) {
          assertCurrent(request.signal);
          const status =
            error && typeof error === 'object' && 'status' in error
              ? Number(error.status)
              : undefined;
          if ((status && status < 500) || !api.queryUpload) throw error;
          const recovered = await api.queryUpload(uploadId, {
            clientId,
            signal: request.signal,
          });
          if (recovered.state !== 'completed')
            throw new Error(
              recovered.state === 'pending'
                ? 'Upload outcome is not confirmed. Check the Workspace files before trying again.'
                : 'The file could not be uploaded. Try again.',
            );
          result = recovered;
        }
        assertCurrent(request.signal);
        if (
          result.uploadId !== uploadId ||
          result.path !== request.path ||
          result.sizeBytes !== data.size ||
          result.scopeRevision !== scopeRevision ||
          !/^[a-f0-9]{64}$/.test(result.sha256)
        )
          throw new Error('The uploaded file could not be confirmed.');
        uploaded.set(result.path, {
          version: 1,
          source,
          scopeRevision,
          path: result.path,
        });
        return {
          kind: 'file_upload',
          path: result.path,
          sizeBytes: result.sizeBytes,
          hash: `sha256:${result.sha256}`,
        };
      },
    };
    return {
      client,
      targetKey,
      maxBytes,
      // 【補足】アップロード済みのパスから入力欄のファイル参照タグを作る（未完了ならエラー）。
      createReference(path: string): WebShellComposerTag {
        assertCurrent();
        const managedUpload = uploaded.get(path);
        if (!managedUpload) throw new Error('The upload has not completed.');
        const serialized = fileReferenceInsertText(path).trim();
        return {
          id: `file:${serialized}`,
          kind: 'file',
          value: path,
          serialized,
          metadata: { fileKind: 'file', filePath: path, managedUpload },
        };
      },
    };
  }, [
    api,
    clientId,
    workspaceId,
    cwdRelative,
    sessionId,
    source,
    scopeRevision,
    maxBytes,
    targetKey,
  ]);
}
