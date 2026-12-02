/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CSI マウント上の作業ディレクトリに対して、read_file / write_file /
// edit の 3 ツールとファイル編集履歴（ManagedRuntimeFileHistory）を組み立てる（compose）。
// ファイル I/O はすべて ManagedCsiFileBackend（managed-csi-file-backend.ts）経由になるよう
// Config.setFileSystemService() で差し替えている。
// 呼び出し元: managed-csi-file-worker.ts の history バインド処理（composeManagedCsiFiles(...)）。
// 戻り値の tools は ManagedToolExecutor（managed-runtime-tool-executor.ts）が使い、
// observe / retirementInventory / retirementCloseInspection はワーカーの履歴観測・退役処理が使う。
import { isDeepStrictEqual } from 'node:util';
import { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { ReadFileTool } from '@qwen-code/qwen-code-core/tools/read-file.js';
import { WriteFileTool } from '@qwen-code/qwen-code-core/tools/write-file.js';
import { EditTool } from '@qwen-code/qwen-code-core/tools/edit.js';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';
import { ManagedCsiFileBackend } from './managed-csi-file-backend.js';
import { matchesCsiFilesProfile } from './managed-csi-file-profile.js';
import type { ManagedCsiMount } from './managed-csi-mount.js';
import { ManagedRuntimeFileHistory } from './managed-runtime-file-history.js';
import type { ManagedToolSet } from './managed-runtime-tool-executor.js';

// 【補足】戻り値の型注釈について: ReturnType<X['m']> は「クラス X のメソッド m の戻り値型」、
// Awaited<...> は Promise を剥がした中身の型。型を別途定義せず実装から導出している
// （Java ではメソッドの戻り値型を型引数として参照する手段がない点が異なる）。
//
// 【補足】処理の流れ:
//   1. 所有セッション ID と実行セッション ID が一致し、UUID 形式で、プロファイルとダイジェストが
//      整合することを確認（どれか欠ければ即 throw）。
//   2. mount.withVerifiedRoot() 内（マウントルートが検証済みの間）でバックエンドを開き、
//      Config・履歴・ツール群を構築して返す。
//   3. 途中で失敗したらバックエンドとマウントを閉じ、元の例外と close 失敗をまとめて
//      AggregateError で投げる。
export async function composeManagedCsiFiles(options: {
  mount: ManagedCsiMount;
  ownerSessionId: string;
  runtimeSessionId: string;
  profile: string;
  capabilityDigest: string;
}): Promise<{
  tools: ManagedToolSet;
  history: ManagedRuntimeFileHistory;
  observe: () => Promise<{
    history: ReturnType<ManagedRuntimeFileHistory['state']>;
    storage: Awaited<ReturnType<ManagedCsiFileBackend['observeRetained']>>;
  }>;
  close: () => Promise<void>;
  retirementInventory: () => Promise<{
    history: ReturnType<ManagedRuntimeFileHistory['state']>;
    backend: Awaited<ReturnType<ManagedCsiFileBackend['retirementInventory']>>;
    mount: Awaited<ReturnType<ManagedCsiMount['retirementInspection']>>;
  }>;
  retirementCloseInspection: () => Promise<{
    compositionClosed: boolean;
    backend: ReturnType<ManagedCsiFileBackend['retirementCloseInspection']>;
    mount: Awaited<ReturnType<ManagedCsiMount['retirementInspection']>>;
  }>;
}> {
  if (
    options.ownerSessionId !== options.runtimeSessionId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      options.ownerSessionId,
    ) ||
    !matchesCsiFilesProfile(options.profile, options.capabilityDigest)
  )
    throw new Error('Managed CSI file composition identity is unavailable.');

  let backend: ManagedCsiFileBackend | undefined;
  try {
    return await options.mount.withVerifiedRoot(async () => {
      backend = await ManagedCsiFileBackend.open(
        options.mount,
        options.ownerSessionId,
      );
      const storage = backend;
      const directory = storage.directory;
      const config = new Config({
        sessionId: options.runtimeSessionId,
        targetDir: directory,
        cwd: directory,
        includeDirectories: [directory],
        model: 'managed-runtime-worker',
        debugMode: false,
        usageStatisticsEnabled: false,
        approvalMode: ApprovalMode.YOLO,
        fileCheckpointingEnabled: false,
        fileReadCacheDisabled: true,
        // The CSI profile declares no record_artifact and its results carry
        // no artifact metadata to the host.
        // CSI プロファイルは record_artifact を宣言しておらず、その結果もホストへ
        // 成果物（artifact）メタデータを運ばない。
        artifactRecordingSupported: false,
      });
      // 【補足】ツールのファイル読み書きを、ローカル FS ではなく CSI バックエンド経由に差し替える。
      config.setFileSystemService(storage);
      const history = new ManagedRuntimeFileHistory(
        options.ownerSessionId,
        directory,
        null,
        storage,
      );
      await history.ready();
      // 【補足】closed は以後の observe などを拒否するフラグ。closing は close() の
      // 実行中/完了 Promise を保持し、二重 close でも後片付けを 1 回だけにするためのもの。
      let closed = false;
      let closing: Promise<void> | undefined;
      return {
        tools: {
          sessionId: options.runtimeSessionId,
          directory,
          workspaceRoot: directory,
          retainedFileHistory: storage,
          fileHistory: history,
          // 【補足】ツール実行を許可するのはこの作業ディレクトリと完全一致する場合だけ。
          // isActive はクローズ済み・ドレイン（排出）中・バックエンドのブロック中なら false。
          admitsDirectory: (candidate) => candidate === directory,
          isActive: () =>
            !closed &&
            !storage.getDrainInspection().blocked &&
            !storage.getDrainInspection().closed,
          tools: new Map(
            [
              new ReadFileTool(config),
              new WriteFileTool(config),
              new EditTool(config),
            ].map((tool): [string, AnyDeclarativeTool] => [tool.name, tool]),
          ),
        },
        history,
        // 【補足】observe: 保留中の履歴書き込みを drain してから履歴状態とストレージの保持状態を
        // 取得する。取得の前後で履歴が変わっていたら、一貫したスナップショットではないので拒否する。
        observe: async () => {
          if (closed)
            throw new Error('Managed CSI file composition is closed.');
          await history.history.drain();
          const result = history.state();
          const observation = await storage.observeRetained();
          if (closed || !isDeepStrictEqual(result, history.state()))
            throw new Error('Managed CSI history changed during observation.');
          return { history: result, storage: observation };
        },
        // 【補足】retirementInventory: 退役前の棚卸し。履歴が記録している各ファイルの
        // {digest, mode} と、バックエンドが現在の作業ファイルから計算した pin（digest・mode。
        // ファイルが無ければ null）が一致することを確認し、
        // 履歴・バックエンド・マウントの 3 つの状態をまとめて返す。不一致なら退役を中止させる。
        retirementInventory: async () => {
          if (closed)
            throw new Error('Managed CSI file composition is closed.');
          await history.history.drain();
          const state = history.state();
          const backendInventory = await storage.retirementInventory(
            Object.keys(state.files),
          );
          for (const file of backendInventory.files) {
            const expected = state.files[file.path];
            if (
              !isDeepStrictEqual(
                expected,
                file.pin
                  ? { digest: file.pin.digest, mode: file.pin.mode }
                  : null,
              )
            )
              throw new Error(
                'Managed CSI working file changed before retirement.',
              );
          }
          const mountInventory = await options.mount.retirementInspection();
          if (closed || !isDeepStrictEqual(state, history.state()))
            throw new Error('Managed CSI history changed before retirement.');
          return {
            history: state,
            backend: backendInventory,
            mount: mountInventory,
          };
        },
        retirementCloseInspection: async () => ({
          compositionClosed: closed,
          backend: storage.retirementCloseInspection(),
          mount: await options.mount.retirementInspection(),
        }),
        // 【補足】close: 履歴の drain とストレージの close を並行実行（Promise.allSettled で
        // 片方が失敗しても両方待つ）し、その後でマウントを閉じる。失敗はまとめて AggregateError。
        // ??= は「closing が null/undefined のときだけ代入」なので、2 回目以降は同じ Promise を返す。
        close: () => {
          closed = true;
          closing ??= (async () => {
            const joined = await Promise.allSettled([
              history.history.drain(),
              storage.close(),
            ]);
            const mountResult = await Promise.allSettled([
              options.mount.close(),
            ]);
            const errors = [...joined, ...mountResult].flatMap((result) =>
              result.status === 'rejected' ? [result.reason] : [],
            );
            if (errors.length)
              throw new AggregateError(
                errors,
                'Managed CSI file composition close failed.',
              );
          })();
          return closing;
        },
      };
    });
  } catch (error) {
    // 【補足】構築途中の失敗時の後片付け。backend?.close() はバックエンド未生成なら
    // undefined となり、allSettled ではそのまま fulfilled 扱いになる。
    const joined = await Promise.allSettled([backend?.close()]);
    const mountResult = await Promise.allSettled([options.mount.close()]);
    const errors = [
      error,
      ...[...joined, ...mountResult].flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      ),
    ];
    throw new AggregateError(errors, 'Managed CSI file composition failed.');
  }
}
