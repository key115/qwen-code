// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useManagedFileUpload } from './use-managed-file-upload';
import type { ManagedAgentProvider } from './managed-agent-provider';

// 【補足】このファイルの役割: use-managed-file-upload.ts の useManagedFileUpload フックの単体テスト。
// 1 行目の `@vitest-environment jsdom` は、このファイルだけブラウザ風の DOM 環境（jsdom）で
// 実行させる vitest の指定（React フックを renderHook で描画するために必要）。
// ここでは「HTTPS でない画面（非セキュアコンテキスト）でもアップロード ID を生成できるか」だけを検証する。
// ID 生成は utils/random-uuid.ts の randomUUID() が担い、crypto.randomUUID が無い場合は
// crypto.getRandomValues で UUID v4 形式の文字列を自前で組み立てる。

describe('useManagedFileUpload', () => {
  // 【補足】Web Shell はリモートホストから平文 HTTP で配信されることがあり、その場合ブラウザは
  // crypto.randomUUID を公開しない。テスト中だけ randomUUID を undefined に差し替えて、
  // フォールバック経路でも UUID v4 形式の uploadId が作られ、アップロード結果が
  // kind: 'file_upload' の参照として返ることを確認する。
  it('mints an upload id without crypto.randomUUID (non-secure context)', async () => {
    // 【補足】provider.workspaceFiles.upload のモック。受け取った request をそのまま反映した
    // アップロード結果（サイズは Blob のバイト数）を返すので、フックが渡した値を後で検証できる。
    // `as unknown as ManagedAgentProvider` は、必要なプロパティだけ持つ部分オブジェクトを
    // 型チェックをすり抜けて本物の型として扱うための二段キャスト（Java の強制キャストに近い）。
    const upload = vi.fn(
      async (request: { uploadId: string; path: string }, data: Blob) => ({
        uploadId: request.uploadId,
        path: request.path,
        sizeBytes: data.size,
        scopeRevision: 'rev-1',
        sha256: 'a'.repeat(64),
      }),
    );
    const provider = {
      workspaceFiles: { upload },
    } as unknown as ManagedAgentProvider;
    const { result, unmount } = renderHook(() =>
      useManagedFileUpload(provider, 'client-1', {
        sessionId: 'session-1',
        source: 'workspace',
        scopeRevision: 'rev-1',
        maxUploadBytes: 1024 * 1024,
      }),
    );
    // 【補足】元のプロパティ記述子（descriptor）を保存してから randomUUID を消し、finally で必ず
    // 復元する。グローバルな crypto を書き換えたままにすると、後続のテストに影響するため。
    const cryptoObject = globalThis.crypto;
    const descriptor = Object.getOwnPropertyDescriptor(
      cryptoObject,
      'randomUUID',
    );
    Object.defineProperty(cryptoObject, 'randomUUID', {
      value: undefined,
      configurable: true,
    });
    try {
      expect(result.current).toBeDefined();
      const uploaded = await result.current!.client.uploadWorkspaceFile({
        path: 'notes.txt',
        data: new Uint8Array([1, 2, 3]),
      });
      expect(upload).toHaveBeenCalledTimes(1);
      // 【補足】UUID v4 の形式（13 文字目が 4、17 文字目が 8/9/a/b）であることを正規表現で確認する。
      expect(upload.mock.calls[0]![0].uploadId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(uploaded).toMatchObject({
        kind: 'file_upload',
        path: 'notes.txt',
        sizeBytes: 3,
      });
    } finally {
      if (descriptor) {
        Object.defineProperty(cryptoObject, 'randomUUID', descriptor);
      } else {
        delete (cryptoObject as { randomUUID?: unknown }).randomUUID;
      }
      unmount();
    }
  });
});
