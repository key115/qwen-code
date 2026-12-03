/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo } from 'react';
import { useDaemonWorkspaceEventSignals } from '../../session/DaemonSessionProvider.js';
import { useDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';
import { useWorkspaceEventReload } from './useWorkspaceEventReload.js';

// 【補足】このファイルの役割: エージェントの「メモリ」ファイル（QWEN.md など、毎回プロンプトに読み込まれる
// 永続的な指示・知識。global = ユーザーのホーム配下、workspace = ワークスペース配下）の一覧を読み込み、
// ファイル内容の読み取り・メモリへの書き込み関数と一緒に返す React フック。
// daemon-react-sdk.ts では useMemory として公開される。memoryVersion（メモリ関連イベント）で自動再読み込みする。

interface DaemonMemoryOptions extends DaemonResourceOptions {
  workspaceCwd?: string;
}

export function useDaemonMemory(options: DaemonMemoryOptions = {}) {
  const { actions: workspaceActions, client } = useDaemonWorkspace();
  const { workspaceCwd: requestedWorkspaceCwd, ...resourceOptions } = options;
  const workspaceClient = useMemo(
    () =>
      requestedWorkspaceCwd
        ? client.workspaceByCwd(requestedWorkspaceCwd)
        : undefined,
    [client, requestedWorkspaceCwd],
  );
  const load = useCallback(
    () =>
      workspaceClient
        ? workspaceClient.workspaceMemory()
        : workspaceActions.loadMemoryStatus(),
    [workspaceActions, workspaceClient],
  );
  const result = useDaemonResource(load, resourceOptions);
  // 【補足】ワークスペースの /file ルートでファイルを読む。readOptions が undefined のときは
  // 第 2 引数自体を渡さない（「引数なし」と「undefined を渡す」を区別する実装やテストのモック検証に配慮【推測】）。
  // `useCallback<typeof x>` は型引数でコールバックの型を workspaceActions.readWorkspaceFile と同じに揃えている。
  const readFile = useCallback<typeof workspaceActions.readWorkspaceFile>(
    (filePath, readOptions) => {
      if (workspaceClient) {
        return readOptions === undefined
          ? workspaceClient.readWorkspaceFile(filePath)
          : workspaceClient.readWorkspaceFile(filePath, readOptions);
      }
      return readOptions === undefined
        ? workspaceActions.readWorkspaceFile(filePath)
        : workspaceActions.readWorkspaceFile(filePath, readOptions);
    },
    [workspaceActions, workspaceClient],
  );
  // Read through the memory route, not the sandboxed file API: the global
  // file sits outside the bound workspace, and `GET /file` refuses it.
  // Daemons that predate `includeContent` omit `content`, so fall back.
  //
  // 日本語
  // サンドボックス化されたファイル API ではなくメモリ用ルート経由で読む: グローバルのメモリファイルは
  // バインドされたワークスペースの外にあり、`GET /file` はそれを拒否するため。
  // `includeContent` 対応前のデーモンは `content` を返さないので、その場合はフォールバックする。
  // 【補足】判定の順序:
  //   1. content が文字列で返ってきた → そのまま返す（truncated フラグ付き）。
  //   2. content なしで truncated=true → 安全に置き換え可能な内容が得られなかったので空文字＋truncated を返す。
  //   3. global スコープ → 旧デーモン向けに actions（プライマリ）の readWorkspaceFile で読む。
  //   4. それ以外 → 対象ワークスペースの /file ルート（readFile）で読む。
  const readMemoryFile = useCallback(
    async (filePath: string) => {
      const status = workspaceClient
        ? await workspaceClient.workspaceMemory({ includeContent: true })
        : await workspaceActions.loadMemoryStatus({
            includeContent: true,
          });
      const file = status.files.find((item) => item.path === filePath);
      if (typeof file?.content === 'string') {
        return { content: file.content, truncated: file.truncated === true };
      }
      if (file?.truncated === true) {
        // The daemon could not provide a safely replaceable snapshot.
        // Preserve its read-only marker for withheld content or a torn read.
        // 日本語
        // デーモンは安全に置き換え可能なスナップショットを提供できなかった。
        // 内容が伏せられた場合や読み込み途中で変更された（torn read）場合に備え、読み取り専用の印を保持する。
        return { content: '', truncated: true };
      }
      if (file?.scope === 'global') {
        // A workspace-scoped `/file` route cannot read the user's home
        // QWEN.md on legacy daemons that omit inline memory content.
        // 日本語
        // インラインのメモリ内容を返さない旧デーモンでは、ワークスペース限定の `/file` ルートから
        // ユーザーのホームにある QWEN.md を読めない。
        return workspaceActions.readWorkspaceFile(filePath);
      }
      return readFile(filePath);
    },
    [readFile, workspaceActions, workspaceClient],
  );
  // 【補足】メモリへの書き込み。workspace スコープかつ別ワークスペースのときだけそのクライアントで書き、
  // global スコープやプライマリワークスペースは actions.writeMemory を使う。
  const writeMemory = useCallback<typeof workspaceActions.writeMemory>(
    (req) => {
      if (req.scope === 'workspace' && workspaceClient) {
        return workspaceClient.writeWorkspaceMemory({
          mode: req.mode,
          content: req.content,
          scope: 'workspace',
        });
      }
      return workspaceActions.writeMemory(req);
    },
    [workspaceActions, workspaceClient],
  );
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(
    signals?.memoryVersion,
    result.reload,
    resourceOptions.autoLoad === true || result.data !== undefined,
  );
  return {
    ...result,
    status: result.data,
    files: result.data?.files ?? [],
    readFile,
    readMemoryFile,
    writeMemory,
  };
}
