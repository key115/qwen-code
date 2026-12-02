/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 成果物パネル等がワークスペースのファイルを読み書きするための
// 「対象ワークスペース（target）」と、その操作群（actions）を解決する。daemon は複数ワークスペースを
// 扱えるため、指定 cwd が「信頼済みで一意に特定できるワークスペースか」を capabilities から検証し、
// 主（primary）ワークスペースなら既存の主ワークスペース用 actions を、そうでなければ
// workspaceByCwd() で得たワークスペース限定クライアントを使い分ける。
// 主な利用元: useArtifactWorkspaceTarget.ts（React コンテキストから呼ぶ薄いラッパー）、
// TurnOutputs.tsx・messages/ToolFilePreviewButton.tsx（useArtifactWorkspaceTargetFromRuntime を直接使用）、
// ArtifactPanel.tsx・readContextInstructionFile.ts（resolveArtifactWorkspaceOwner を使用）。
// 【補足】セキュリティ上の要点: 各操作は実行前後に「所有者（authority）がまだ有効か」を確認し、
// ワークスペース切替後に古い参照から誤ったワークスペースを操作しないようにしている。

import type {
  DaemonCapabilities,
  DaemonWorkspaceCapability,
  WorkspaceDaemonClient,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonDirectoryListing,
  DaemonFileStat,
  DaemonWorkspaceActions,
  DaemonWorkspaceContextValue,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useEffect, useMemo, useRef } from 'react';
import type { FileUploadClient } from '../../hooks/useFileUpload';

// 【補足】成果物機能が使うワークスペース操作の型。Pick で daemon の操作群から必要なものだけを選び、
// 削除・アップロード・作成系は Partial（任意）にしている。daemon の機能（features）や
// ワークスペースの種類によっては提供されないため、利用側は存在確認してからボタンを出す。
// `&` は交差型（intersection type）で、複数の型のメンバーをすべて持つ型を表す。
export type ArtifactWorkspaceActions = Pick<
  DaemonWorkspaceActions,
  | 'readWorkspaceFile'
  | 'readFileBytes'
  | 'stat'
  | 'listDirectory'
  | 'listScheduledTasks'
  | 'updateScheduledTask'
  | 'deleteScheduledTask'
> &
  Partial<Pick<WorkspaceDaemonClient, 'deleteWorkspaceFile'>> &
  Partial<FileUploadClient> & {
    createFile?(path: string): Promise<void>;
    createDirectory?(path: string): Promise<void>;
    deleteDirectory?(path: string): Promise<void>;
  };

// 【補足】解決されたワークスペースの所有者情報。id は複数ワークスペース対応 daemon のみが持ち、
// primary は daemon 起動時の主ワークスペースかどうか。
export interface ArtifactWorkspaceOwner {
  cwd: string;
  id?: string;
  primary: boolean;
}

// 【補足】「この所有者に対して操作してよい」という権限トークン。オブジェクトの参照同一性で
// 有効性を判定するため、わざわざ owner を包んだ別オブジェクトにしている。
interface ArtifactWorkspaceAuthority {
  owner: ArtifactWorkspaceOwner;
}

// 【補足】フックの戻り値。cwd・workspaceId・主ワークスペースか・操作群をまとめたもの。
export interface ArtifactWorkspaceTarget {
  workspaceCwd: string;
  workspaceId?: string;
  primary?: boolean;
  actions: ArtifactWorkspaceActions;
}

// 【補足】capabilities（daemon が公開する機能・ワークスペース一覧）から、cwd に対応する所有者を解決する。
// 複数ワークスペース対応（workspaces が広告されている）場合は、次をすべて満たすときだけ採用する:
// 1. cwd が一致するエントリがちょうど 1 件で、id を持ち、信頼済み（trusted === true）である。
// 2. その id を持つエントリも 1 件だけ（id の重複が無い）。
// 3. primary フラグが「daemon の主 cwd と一致するか」と矛盾しない。
// 曖昧・未信頼の場合は undefined を返し、主ワークスペースへ黙ってフォールバックしない（誤操作防止）。
// workspaces 非対応の旧 daemon では、主 cwd と一致する場合だけ主ワークスペースとして扱う。
export function resolveArtifactWorkspaceOwner(
  capabilities: DaemonCapabilities | undefined,
  workspaceCwd: string | undefined,
): ArtifactWorkspaceOwner | undefined {
  if (!capabilities || !workspaceCwd) return undefined;
  const advertised = capabilities.workspaces;
  if (advertised) {
    const matches = advertised.filter((entry) => entry.cwd === workspaceCwd);
    const match = matches[0];
    if (matches.length !== 1 || !match?.id || match.trusted !== true) {
      return undefined;
    }
    if (advertised.filter((entry) => entry.id === match.id).length !== 1) {
      return undefined;
    }
    if (match.primary !== (match.cwd === capabilities.workspaceCwd)) {
      return undefined;
    }
    return workspaceOwner(match);
  }
  if (capabilities.workspaceCwd !== workspaceCwd) return undefined;
  return {
    cwd: workspaceCwd,
    primary: true,
  };
}

function workspaceOwner(
  workspace: DaemonWorkspaceCapability,
): ArtifactWorkspaceOwner {
  return {
    cwd: workspace.cwd,
    id: workspace.id,
    primary: workspace.primary,
  };
}

// 【補足】cwd・id・primary がすべて一致するか。型ガード（`current is ...`）なので、
// true のとき current が undefined でないと TS が理解する。
function isSameWorkspaceOwner(
  current: ArtifactWorkspaceOwner | undefined,
  expected: ArtifactWorkspaceOwner,
): current is ArtifactWorkspaceOwner {
  return (
    current?.cwd === expected.cwd &&
    current.id === expected.id &&
    current.primary === expected.primary
  );
}

// 【補足】ワークスペースのランタイム情報（capabilities・client）と主ワークスペースの操作群から、
// 指定 cwd 用の ArtifactWorkspaceTarget を作る React フック。解決できなければ undefined。
// React コンテキストに依存しないため、コンテキストが任意（optional）の場所（TurnOutputs.tsx など）でも使える。
export function useArtifactWorkspaceTargetFromRuntime(
  workspace:
    | Pick<DaemonWorkspaceContextValue, 'capabilities' | 'client'>
    | undefined,
  primaryActions: DaemonWorkspaceActions | undefined,
  workspaceCwd: string | undefined,
): ArtifactWorkspaceTarget | undefined {
  const capabilities = workspace?.capabilities;
  const workspaceClient = workspace?.client;
  const owner = useMemo(
    () => resolveArtifactWorkspaceOwner(capabilities, workspaceCwd),
    [capabilities, workspaceCwd],
  );
  // 【補足】書き込み系の操作（削除・作成）を許可するかの判定。条件:
  // - トランスクリプト閲覧専用ビルド（MODE === 'transcript'）ではない。
  // - id 付きワークスペースで、daemon がワークスペース限定 REST（workspace_qualified_rest_core）に対応。
  // - SSH 経由のリモートワークスペースではない。
  // さらに操作ごとに対応する feature（workspace_file_delete 等）が必要。
  // 各 ...Ref は「最新の許可状態」を保持し、実行中の非同期操作が完了時点で許可が外れていないか再確認するために使う。
  const localOwner =
    import.meta.env.MODE !== 'transcript' &&
    Boolean(
      owner?.id &&
        capabilities?.features?.includes('workspace_qualified_rest_core') &&
        !capabilities?.workspaces?.find((entry) => entry.id === owner.id)?.ssh,
    );
  const canDelete =
    localOwner &&
    Boolean(capabilities?.features?.includes('workspace_file_delete'));
  const deleteAllowedRef = useRef(canDelete);
  deleteAllowedRef.current = canDelete;
  const canCreateFile =
    localOwner &&
    Boolean(capabilities?.features?.includes('workspace_file_write'));
  const canCreateDirectory =
    localOwner &&
    Boolean(capabilities?.features?.includes('workspace_directory_create'));
  const canDeleteDirectory =
    localOwner &&
    Boolean(capabilities?.features?.includes('workspace_directory_delete'));
  const deletionAllowedRef = useRef(canDeleteDirectory);
  deletionAllowedRef.current = canDeleteDirectory;
  const creationAllowedRef = useRef({
    file: canCreateFile,
    directory: canCreateDirectory,
  });
  creationAllowedRef.current = {
    file: canCreateFile,
    directory: canCreateDirectory,
  };
  const canUpload =
    import.meta.env.MODE !== 'transcript' &&
    Boolean(
      owner?.id &&
        capabilities?.features?.includes('workspace_file_upload') &&
        capabilities?.features?.includes('workspace_qualified_rest_core'),
    );
  const uploadAllowedRef = useRef(canUpload);
  uploadAllowedRef.current = canUpload;
  // 【補足】権限トークンの管理。所有者が変わったときだけ新しいトークンを作り（参照が変わる）、
  // 所有者・クライアント・主 actions のいずれかが無くなったら即座に無効化する。
  // レンダー中に ref を書き換えているのは、次の操作から即座に新しい所有者を反映するため。
  const authorityRef = useRef<ArtifactWorkspaceAuthority | undefined>(
    undefined,
  );
  if (!owner || !workspaceClient || !primaryActions) {
    authorityRef.current = undefined;
  } else if (!isSameWorkspaceOwner(authorityRef.current?.owner, owner)) {
    authorityRef.current = { owner };
  }
  const authority = authorityRef.current;
  // 【補足】アンマウント時にトークンを失効させるエフェクト。lifetime は毎回新しく作る空オブジェクトで、
  // 「どのセットアップに属するクリーンアップか」を参照比較で識別する印として使う。
  const authorityLifetimeRef = useRef<object | undefined>(undefined);
  useEffect(() => {
    if (!authority) {
      authorityLifetimeRef.current = undefined;
      return undefined;
    }
    const lifetime = {};
    authorityLifetimeRef.current = lifetime;
    return () => {
      // StrictMode immediately replays setup after cleanup. Defer revocation so
      // that replay can replace the lifetime token; a real unmount still
      // revokes the authority as soon as that replay window closes.
      // 日本語
      // StrictMode はクリーンアップの直後にセットアップを即座に再実行する。失効を遅らせることで、
      // その再実行が lifetime トークンを置き換えられるようにする。本当のアンマウントでは、
      // その再実行の猶予期間が終わり次第すぐに権限を失効させる。
      // 【補足】queueMicrotask は現在の同期処理の直後（マイクロタスクキュー）にコールバックを実行する。
      queueMicrotask(() => {
        if (
          authorityLifetimeRef.current === lifetime &&
          authorityRef.current === authority
        ) {
          authorityRef.current = undefined;
        }
      });
    };
  }, [authority]);

  // 【補足】操作群の生成。共通パターンは「実行前に requireOwner() → 非同期処理 → 実行後に再度 requireOwner()」。
  // 処理中にワークスペースが切り替わる・アンマウントされる・権限が外れると、結果を返さずに例外にする
  // （古いワークスペースの結果を新しい画面に反映させないため）。
  // - 読み取り系（listDirectory / readWorkspaceFile / readFileBytes / stat）: 主ワークスペースなら主 actions、
  //   それ以外は workspaceByCwd() のワークスペース限定クライアントを使う（listDirectory は id の有無で分岐）。
  // - スケジュールタスク系: 常に主 actions を使うが、workspaceId が所有者と一致することを確認する。
  // - 書き込み系（削除・作成・アップロード）: 許可されているときだけプロパティ自体を含める。
  const actions = useMemo<ArtifactWorkspaceActions | undefined>(() => {
    if (!authority || !workspaceClient || !primaryActions) return undefined;
    const expectedAuthority = authority;
    const requireOwner = () => {
      const current = authorityRef.current;
      if (current !== expectedAuthority) {
        throw new Error('Workspace artifact owner is no longer available');
      }
      return current.owner;
    };
    const requireScheduledTaskOwner = (workspaceId: string | undefined) => {
      const current = requireOwner();
      const matchesPrimaryRoute = current.primary && workspaceId === undefined;
      if (!matchesPrimaryRoute && current.id !== workspaceId) {
        throw new Error('Scheduled task workspace owner no longer matches');
      }
      return current;
    };
    const create = async (kind: 'file' | 'directory', path: string) => {
      const requireCreationOwner = () => {
        const current = requireOwner();
        if (!creationAllowedRef.current[kind])
          throw new Error('Workspace creation is no longer available');
        return current;
      };
      const current = requireCreationOwner();
      const client = workspaceClient.workspaceByCwd(current.cwd);
      if (kind === 'file')
        await client.writeWorkspaceFile({ path, content: '', mode: 'create' });
      else await client.createWorkspaceDirectory(path);
      requireCreationOwner();
    };
    return {
      ...(canDelete
        ? {
            async deleteWorkspaceFile(path: string) {
              const current = requireOwner();
              if (!deleteAllowedRef.current)
                throw new Error(
                  'Workspace file deletion is no longer available',
                );
              await workspaceClient
                .workspaceByCwd(current.cwd)
                .deleteWorkspaceFile(path);
              requireOwner();
              if (!deleteAllowedRef.current)
                throw new Error(
                  'Workspace file deletion is no longer available',
                );
            },
          }
        : {}),
      ...(canCreateFile
        ? { createFile: (path: string) => create('file', path) }
        : {}),
      ...(canCreateDirectory
        ? { createDirectory: (path: string) => create('directory', path) }
        : {}),
      ...(canDeleteDirectory
        ? {
            async deleteDirectory(path: string) {
              const requireDeletionOwner = () => {
                const current = requireOwner();
                if (!deletionAllowedRef.current)
                  throw new Error('Workspace deletion is no longer available');
                return current;
              };
              const current = requireDeletionOwner();
              await workspaceClient
                .workspaceByCwd(current.cwd)
                .deleteWorkspaceDirectory(path);
              requireDeletionOwner();
            },
          }
        : {}),
      ...(canUpload
        ? ({
            async uploadWorkspaceFile(req, clientId) {
              const current = requireOwner();
              if (!uploadAllowedRef.current) {
                throw new Error('Workspace file upload is no longer available');
              }
              const result = await workspaceClient
                .workspaceByCwd(current.cwd)
                .uploadWorkspaceFile(req, clientId);
              requireOwner();
              if (!uploadAllowedRef.current) {
                throw new Error('Workspace file upload is no longer available');
              }
              return result;
            },
          } satisfies FileUploadClient)
        : {}),
      async listDirectory(path) {
        const current = requireOwner();
        const result = await (current.id
          ? (workspaceClient
              .workspaceByCwd(current.cwd)
              .dirList(path) as Promise<DaemonDirectoryListing>)
          : primaryActions.listDirectory(path));
        requireOwner();
        return result;
      },
      async readWorkspaceFile(filePath, opts) {
        const current = requireOwner();
        const result = await (current.primary
          ? primaryActions.readWorkspaceFile(filePath, opts)
          : workspaceClient
              .workspaceByCwd(current.cwd)
              .readWorkspaceFile(filePath, opts));
        requireOwner();
        return result;
      },
      async readFileBytes(filePath, options) {
        const current = requireOwner();
        const result = await (current.primary
          ? primaryActions.readFileBytes(filePath, options)
          : workspaceClient
              .workspaceByCwd(current.cwd)
              .readWorkspaceFileBytes(filePath, options));
        requireOwner();
        return result;
      },
      async stat(filePath) {
        const current = requireOwner();
        const result = await (current.primary
          ? primaryActions.stat(filePath)
          : (workspaceClient
              .workspaceByCwd(current.cwd)
              .fileStat(filePath) as Promise<DaemonFileStat>));
        requireOwner();
        return result;
      },
      async listScheduledTasks(workspaceId) {
        requireScheduledTaskOwner(workspaceId);
        const result = await primaryActions.listScheduledTasks(workspaceId);
        requireScheduledTaskOwner(workspaceId);
        return result;
      },
      async updateScheduledTask(id, update, workspaceId, expectedSessionId) {
        requireScheduledTaskOwner(workspaceId);
        const result = await primaryActions.updateScheduledTask(
          id,
          update,
          workspaceId,
          expectedSessionId,
        );
        requireScheduledTaskOwner(workspaceId);
        return result;
      },
      async deleteScheduledTask(id, workspaceId, expectedSessionId) {
        requireScheduledTaskOwner(workspaceId);
        await primaryActions.deleteScheduledTask(
          id,
          workspaceId,
          expectedSessionId,
        );
        requireScheduledTaskOwner(workspaceId);
      },
    };
  }, [
    authority,
    primaryActions,
    workspaceClient,
    canDelete,
    canCreateFile,
    canCreateDirectory,
    canDeleteDirectory,
    canUpload,
  ]);

  // 【補足】権限が有効なときだけターゲットを返す。workspaceId は id があるときだけ含める。
  if (!authority || !actions) return undefined;
  return {
    workspaceCwd: authority.owner.cwd,
    ...(authority.owner.id ? { workspaceId: authority.owner.id } : {}),
    primary: authority.owner.primary,
    actions,
  };
}
